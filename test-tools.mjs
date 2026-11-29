// Tool-calling tests against a simulated agent (no WhatsApp, nothing is sent):
// the Anthropic and OpenAI SDKs, streaming with tools, and the local agent agent.mjs denying changes.
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { createRequire } from 'module';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
const require = createRequire(import.meta.url);
const { startApi } = require('./api.js');

const replies = new EventEmitter();
const sent = [];
let n = 0;
const reply = (body, ms = 100) => setTimeout(() => replies.emit('reply', { id: 'r' + n++, direction: 'in', source: 'live', body, type: 'chat' }), ms);
const T = '```';
// the simulated agent: reacts to what it received, the way a real agent would with the instructions
const send = async (text) => {
    sent.push(text);
    if (text.includes('[tool result') && text.includes('notes.txt (')) return reply(`Let me read it.\n${T}tool\n{"name":"read_file","input":{"path":"notes.txt"}}\n${T}\n<<END>>`);
    if (text.includes('[tool result') && text.includes('alpha')) return reply(`I'll add a line.\n${T}tool\n{"name":"edit_file","input":{"path":"notes.txt","old_text":"alpha","new_text":"alpha\\nbeta"}}\n${T}\n<<END>>`);
    if (text.includes('[tool result (error)') && text.includes('denied')) return reply('The user denied the edit, so nothing was changed. notes.txt has 1 line: "alpha". <<END>>');
    if (text.includes('TOOLS.')) return reply(`${T}tool\n{"name":"list_dir","input":{"path":"."}}\n${T}\n<<END>>`);
    return reply('plain answer <<END>>');
};
const KEY = 'tools-key';
const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wa-tools-')), 'state.json');
const server = startApi({ port: 8797, apiKey: KEY, send, sendMedia: send, replies, isReady: async () => true, stateFile });
const anthropic = new Anthropic({ baseURL: 'http://127.0.0.1:8797', apiKey: KEY });
const openai = new OpenAI({ baseURL: 'http://127.0.0.1:8797/v1', apiKey: KEY });
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
await new Promise((r) => setTimeout(r, 200));

const tools = [{ name: 'list_dir', description: 'List a folder', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }, { name: 'read_file', description: 'Read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }];

// 1. Anthropic: tool call -> tool_use, then tool_result -> continuation (only the result is sent)
const m1 = await anthropic.messages.create({ model: 'whatsapp-agent', max_tokens: 100, tools, messages: [{ role: 'user', content: 'How many lines in notes.txt?' }] });
const tu = m1.content.find((b) => b.type === 'tool_use');
ok(m1.stop_reason === 'tool_use' && tu?.name === 'list_dir' && tu.input.path === '.' && sent.at(-1).includes('TOOLS.') && sent.at(-1).includes('read_file'), 'anthropic: tool instructions sent, reply parsed to tool_use');
const msgs = [{ role: 'user', content: 'How many lines in notes.txt?' }, { role: 'assistant', content: m1.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: tu.id, content: 'notes.txt (6 B)' }] }];
const m2 = await anthropic.messages.create({ model: 'whatsapp-agent', max_tokens: 100, tools, messages: msgs });
ok(m2.whatsapp.history === 'continued' && sent.at(-1).startsWith('[tool result for list_dir') && !sent.at(-1).includes('TOOLS.'), 'anthropic: tool_result continues the conversation, only the result is sent');
ok(m2.content[0].type === 'text' && m2.content[0].text === 'Let me read it.' && m2.content[1].type === 'tool_use' && m2.content[1].input.path === 'notes.txt', 'anthropic: text before the tool block becomes a text block');

// 2. Anthropic streaming with tools: the SDK builds tool_use with the full input
const s = anthropic.messages.stream({ model: 'whatsapp-agent', max_tokens: 100, tools, messages: [{ role: 'user', content: 'stream please' }] });
const fm = await s.finalMessage();
ok(fm.stop_reason === 'tool_use' && fm.content.find((b) => b.type === 'tool_use')?.input?.path === '.', 'anthropic stream: tool_use with parsed input');

// 3. OpenAI: tool_calls and a role:'tool' message
const otools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } }));
const o1 = await openai.chat.completions.create({ model: 'whatsapp-agent', tools: otools, messages: [{ role: 'user', content: 'openai: list it' }] });
const call = o1.choices[0].message.tool_calls?.[0];
ok(o1.choices[0].finish_reason === 'tool_calls' && call?.function.name === 'list_dir' && JSON.parse(call.function.arguments).path === '.', 'openai: tool_calls with JSON arguments');
const o2 = await openai.chat.completions.create({ model: 'whatsapp-agent', tools: otools, messages: [{ role: 'user', content: 'openai: list it' }, o1.choices[0].message, { role: 'tool', tool_call_id: call.id, content: 'notes.txt (6 B)' }] });
ok(o2.whatsapp.history === 'continued' && o2.choices[0].message.tool_calls?.[0]?.function.name === 'read_file', 'openai: role tool result continues, next tool call parsed');

// 4. The local agent: reads without approval, tries to edit -> without an interactive terminal the edit is denied and the file is unchanged
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-agent-root-'));
fs.writeFileSync(path.join(root, 'notes.txt'), 'alpha\n');
// async run: spawnSync would block the simulated server running in this same process
const r = await new Promise((resolve) => {
    const c = spawn(process.execPath, ['agent.mjs', '--root', root, 'How many lines are in notes.txt? Add a line beta.'], { env: { ...process.env, WA_API_URL: 'http://127.0.0.1:8797', WA_API_KEY: KEY } });
    let stdout = '', stderr = '';
    c.stdout.on('data', (d) => (stdout += d)); c.stderr.on('data', (d) => (stderr += d));
    c.stdin.end();
    const t = setTimeout(() => c.kill(), 60000);
    c.on('exit', (status) => { clearTimeout(t); resolve({ status, stdout, stderr }); });
});
const out = r.stdout + r.stderr; if (process.env.SHOW) console.log(out);
ok(r.status === 0 && out.includes('→ list_dir') && out.includes('→ read_file') && out.includes('→ edit_file') && out.includes('needs your approval') && out.includes('denied'), 'agent: read tools run, edit asks for approval and is denied without a terminal');
ok(fs.readFileSync(path.join(root, 'notes.txt'), 'utf8') === 'alpha\n', 'agent: the file was NOT changed');
ok(out.includes('nothing was changed'), 'agent: finishes with the model summary');

// 5. A path outside the folder is blocked
const esc = spawnSync(process.execPath, ['-e', `
  const path=require('path');const ROOT=${JSON.stringify(root)};
  const inRoot=(p)=>{const full=path.resolve(ROOT,p||'.');const rel=path.relative(ROOT,full);if(rel.startsWith('..')||path.isAbsolute(rel))throw new Error('outside');return full;};
  const res=[];for(const p of ['..\\\\x.txt','C:\\\\Windows\\\\win.ini','sub/../notes.txt']){try{inRoot(p);res.push('ok')}catch{res.push('blocked')}}console.log(res.join(','));`], { encoding: 'utf8' });
ok(esc.stdout.trim() === 'blocked,blocked,ok', 'path guard: ".." and absolute paths outside the folder are blocked');

server.close();
fs.rmSync(root, { recursive: true, force: true });
