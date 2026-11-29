// Tests with the official Anthropic and OpenAI SDKs against a simulated agent (no WhatsApp, nothing is sent):
// streaming, history, and two sessions in parallel.
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
const require = createRequire(import.meta.url);
const { startApi } = require('./api.js');

const replies = new EventEmitter();
const sent = [];
let n = 0;
const reply = (body, ms) => setTimeout(() => replies.emit('reply', { id: 'r' + n++, direction: 'in', source: 'live', body, type: 'chat' }), ms);
// the simulated agent answers in three separate messages, the last one with the end marker
const tmpImg = path.join(os.tmpdir(), 'wa-sdk-img.png');
fs.writeFileSync(tmpImg, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
const send = async (text) => {
    sent.push(text);
    if (text.includes('Prompt: ')) {
        if (text.includes('refuse')) return reply('Should I make it? <<END>>', 100);
        setTimeout(() => replies.emit('reply', { id: 'img' + n++, direction: 'in', source: 'live', body: '', type: 'image', file: tmpImg }), 200);
        return reply('<<END>>', 300);
    }
    const tag = text.split('\n').at(-1).slice(0, 20);
    reply(`Part 1 for ${tag}`, 150);
    reply('Part 2', 450);
    reply('Part 3 <<END>>', 750);
};
const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sdk-')), 'state.json');
const KEY = 'sdk-test-key';
const server = startApi({ port: 8798, apiKey: KEY, send, sendMedia: send, replies, isReady: async () => true, stateFile });
const anthropic = new Anthropic({ baseURL: 'http://127.0.0.1:8798', apiKey: KEY });
const openai = new OpenAI({ baseURL: 'http://127.0.0.1:8798/v1', apiKey: KEY });
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const FULL = (tag) => `Part 1 for ${tag}\n\nPart 2\n\nPart 3`;
await new Promise((r) => setTimeout(r, 200));

// 1. Anthropic streaming: the text arrives in chunks, in arrival order
{
    const t0 = Date.now();
    const times = [];
    const stream = anthropic.messages.stream({ model: 'whatsapp-agent', max_tokens: 100, messages: [{ role: 'user', content: 'Q1' }] });
    stream.on('text', (t) => times.push([Date.now() - t0, t]));
    const final = await stream.finalMessage();
    ok(times.length === 3 && times[0][0] < 400 && times[2][0] > 600, `anthropic stream: 3 chunks as they arrive (${times.map((x) => x[0]).join('ms, ')}ms)`);
    ok(final.content[0].text === FULL('Q1') && final.stop_reason === 'end_turn', 'anthropic stream: finalMessage text + stop_reason');
}

// 2. History: a direct continuation of the conversation -> only the new message is sent
{
    const first = await anthropic.messages.create({ model: 'whatsapp-agent', max_tokens: 100, system: 'Be brief.', messages: [{ role: 'user', content: 'A1' }] });
    ok(sent.at(-1).includes('Instructions:\nBe brief.') && sent.at(-1).endsWith('New message:\nA1'), 'new system prompt -> sent once as context');
    const second = await anthropic.messages.create({
        model: 'whatsapp-agent', max_tokens: 100, system: 'Be brief.',
        messages: [{ role: 'user', content: 'A1' }, { role: 'assistant', content: first.content }, { role: 'user', content: 'A2' }],
    });
    ok(sent.at(-1) === 'A2' && second.whatsapp.history === 'continued', 'continuation -> only the new message is sent');
}

// 3. OpenAI streaming + continuation
{
    let text = '';
    let chunks = 0;
    const stream = await openai.chat.completions.create({ model: 'whatsapp-agent', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'O1' }] });
    let usage = null;
    for await (const c of stream) { const d = c.choices[0]?.delta?.content; if (d) { text += d; chunks++; } if (c.usage) usage = c.usage; }
    ok(text === FULL('O1') && chunks === 3 && usage?.completion_tokens > 0, 'openai stream: 3 chunks, usage at the end');
    await openai.chat.completions.create({ model: 'whatsapp-agent', messages: [{ role: 'user', content: 'O1' }, { role: 'assistant', content: text }, { role: 'user', content: 'O2' }] });
    ok(sent.at(-1) === 'O2', 'openai: continuation from a streamed answer -> only the new message');
}

// 4. Two sessions in parallel: requests go one at a time, and every switch between sessions sends that session's history
{
    const a1 = await anthropic.messages.create({ model: 'whatsapp-agent', max_tokens: 9, messages: [{ role: 'user', content: 'S-A first' }] });
    const b1 = await anthropic.messages.create({ model: 'whatsapp-agent', max_tokens: 9, messages: [{ role: 'user', content: 'S-B first' }] });
    const before = sent.length;
    const [a2, b2] = await Promise.all([
        anthropic.messages.create({ model: 'whatsapp-agent', max_tokens: 9, messages: [{ role: 'user', content: 'S-A first' }, { role: 'assistant', content: a1.content }, { role: 'user', content: 'S-A second' }] }),
        anthropic.messages.create({ model: 'whatsapp-agent', max_tokens: 9, messages: [{ role: 'user', content: 'S-B first' }, { role: 'assistant', content: b1.content }, { role: 'user', content: 'S-B second' }] }),
    ]);
    const [sa, sb] = sent.slice(before);
    ok(sa.includes('User: S-A first') && sa.endsWith('S-A second') && sb.endsWith('S-B second'), 'parallel sessions: serialized, the session that is not current gets its history as context');
    ok(a2.content[0].text.includes('S-A second') && b2.content[0].text.includes('S-B second'), 'parallel sessions: each answer goes back to its own session');
}

// 5. Image generation through openai.images.generate
{
    const img = await openai.images.generate({ model: 'whatsapp-agent', prompt: 'a red cube', size: '1024x1024' });
    ok(img.data.length === 1 && Buffer.from(img.data[0].b64_json, 'base64').subarray(1, 4).toString() === 'PNG' && sent.at(-1).includes('Prompt: a red cube') && sent.at(-1).includes('1024x1024'), 'images.generate: returns the image as b64_json');
    let e = null;
    try { await openai.images.generate({ model: 'whatsapp-agent', prompt: 'refuse this' }); } catch (x) { e = x; }
    ok(e?.status === 504 && /without an image/.test(e.message), 'images.generate: agent answers without an image -> clear error, no 10 min hang');
}

server.close();
