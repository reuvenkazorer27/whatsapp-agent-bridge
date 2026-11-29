// A small agent that works on this computer, using the WhatsApp agent as its model (through the local API, in Claude's format).
//
// Usage:  node agent.mjs --root "C:\path\to\folder" "the task"
//         add --claude to run the same agent against the real Claude (needs ANTHROPIC_API_KEY).
//
// Safety:
//  - The agent only sees and changes files inside the --root folder. Any path outside it is blocked.
//  - Reading, listing files and searching: no approval needed.
//  - Writing, editing and running a command: only after you approve (y). Without an interactive terminal, every change is denied.
//  - Every action is logged to agent-log.jsonl.
import Anthropic from '@anthropic-ai/sdk';
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

// ---------- arguments ----------
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
const useClaude = args.includes('--claude') && args.splice(args.indexOf('--claude'), 1);
const ROOT = path.resolve(flag('--root') || process.cwd());
const MAX_STEPS = +(flag('--max-steps') || 20);
const task = args.join(' ').trim();
if (!task) { console.error('usage: node agent.mjs --root <folder> "task"'); process.exit(2); }
if (!fs.existsSync(ROOT) || !fs.statSync(ROOT).isDirectory()) { console.error(`root folder not found: ${ROOT}`); process.exit(2); }

const here = path.dirname(fileURLToPath(import.meta.url));
const client = useClaude
    ? new Anthropic()
    : new Anthropic({ baseURL: process.env.WA_API_URL || 'http://127.0.0.1:8787', apiKey: process.env.WA_API_KEY || fs.readFileSync(path.join(here, '.api-key'), 'utf8').trim(), timeout: 15 * 60 * 1000 });
const MODEL = useClaude ? 'claude-opus-5-5' : 'whatsapp-agent';
const LOG = path.join(here, 'agent-log.jsonl');
const log = (e) => fs.appendFileSync(LOG, JSON.stringify({ time: new Date().toISOString(), root: ROOT, ...e }) + '\n');

// ---------- keep the agent inside the folder ----------
function inRoot(p) {
    const full = path.resolve(ROOT, p || '.');
    const rel = path.relative(ROOT, full);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`path is outside the allowed folder: ${p}`);
    return full;
}
const clip = (s, n = 12000) => (s.length > n ? s.slice(0, n) + `\n...[truncated ${s.length - n} chars]` : s);

// ---------- user approval ----------
const interactive = process.stdin.isTTY;
async function askUser(prompt) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise((r) => rl.question(prompt, r));
    rl.close();
    return answer.trim();
}
async function approve(what) {
    console.log(`\n\x1b[33m=== needs your approval ===\x1b[0m\n${what}`);
    if (!interactive) { console.log('(no interactive terminal: denied)'); return false; }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise((r) => rl.question('Allow? [y/N] ', r));
    rl.close();
    return /^y(es)?$/i.test(answer.trim());
}

// ---------- tools ----------
const TOOLS = [
    { name: 'list_dir', description: 'List files and folders in a directory (relative to the project folder).', input_schema: { type: 'object', properties: { path: { type: 'string', description: 'relative path, default "."' } } } },
    { name: 'read_file', description: 'Read a text file (relative path) with line numbers. Use start_line/end_line for big files. Very long lines (embedded images, minified code) are shown as a short placeholder. Returns up to 12000 characters.', input_schema: { type: 'object', properties: { path: { type: 'string' }, start_line: { type: 'integer', description: 'first line, 1-based (default 1)' }, end_line: { type: 'integer', description: 'last line (default: as many as fit)' } }, required: ['path'] } },
    { name: 'search_text', description: 'Search for a text (case-insensitive) in all text files under a directory. Returns matching lines with file:line.', input_schema: { type: 'object', properties: { query: { type: 'string' }, path: { type: 'string' } }, required: ['query'] } },
    { name: 'write_file', description: 'Create or overwrite a text file with the given content. Requires user approval.', input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
    { name: 'edit_file', description: 'Replace one exact occurrence of old_text with new_text in a file. Requires user approval.', input_schema: { type: 'object', properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } }, required: ['path', 'old_text', 'new_text'] } },
    { name: 'run_command', description: 'Run a PowerShell command in the project folder (60 s timeout). Requires user approval.', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
];

function walk(dir, out = [], depth = 0) {
    if (depth > 6 || out.length > 2000) return out;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', '.git'].includes(e.name)) continue;
        const p = path.join(dir, e.name);
        e.isDirectory() ? walk(p, out, depth + 1) : out.push(p);
    }
    return out;
}

const run = {
    list_dir({ path: p = '.' }) {
        const dir = inRoot(p);
        return fs.readdirSync(dir, { withFileTypes: true }).map((e) => (e.isDirectory() ? e.name + '/' : `${e.name} (${fs.statSync(path.join(dir, e.name)).size} B)`)).join('\n') || '(empty)';
    },
    read_file({ path: p, start_line = 1, end_line }) {
        const lines = fs.readFileSync(inRoot(p), 'utf8').split('\n');
        const from = Math.max(1, +start_line || 1);
        const to = Math.min(lines.length, +end_line || lines.length);
        const out = [];
        let size = 0;
        for (let i = from; i <= to; i++) {
            let l = lines[i - 1];
            // Huge lines (base64 images, minified code) are shown as a short placeholder so they don't waste context
            if (l.length > 1000) l = `${l.slice(0, 160)} …[long line: ${l.length} chars omitted; edit around it, do not rewrite it]`;
            const row = `${i}| ${l}`;
            if (size + row.length > 12000) { out.push(`…[stopped at line ${i - 1} of ${lines.length}; continue with start_line=${i}]`); break; }
            out.push(row);
            size += row.length + 1;
        }
        return `${p}: lines ${from}-${Math.min(to, from + out.length - 1)} of ${lines.length}\n` + out.join('\n');
    },
    search_text({ query, path: p = '.' }) {
        const q = String(query).toLowerCase();
        const hits = [];
        for (const f of walk(inRoot(p))) {
            if (fs.statSync(f).size > 2e6) continue;
            const lines = fs.readFileSync(f, 'utf8').split('\n');
            lines.forEach((l, i) => { if (hits.length < 200 && l.toLowerCase().includes(q)) hits.push(`${path.relative(ROOT, f)}:${i + 1}: ${l.trim().slice(0, 200)}`); });
        }
        return hits.join('\n') || 'no matches';
    },
    async write_file({ path: p, content }) {
        const full = inRoot(p);
        const exists = fs.existsSync(full);
        const ok = await approve(`${exists ? 'OVERWRITE' : 'CREATE'} file: ${path.relative(ROOT, full)}  (${String(content).length} chars)\n--- content ---\n${clip(String(content), 3000)}\n---------------`);
        log({ tool: 'write_file', path: full, approved: ok });
        if (!ok) return { error: 'The user denied this change.' };
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, String(content));
        return `${exists ? 'overwrote' : 'created'} ${path.relative(ROOT, full)}`;
    },
    async edit_file({ path: p, old_text, new_text }) {
        const full = inRoot(p);
        const text = fs.readFileSync(full, 'utf8');
        const count = text.split(old_text).length - 1;
        if (count !== 1) return { error: `old_text must appear exactly once, found ${count} times` };
        const ok = await approve(`EDIT file: ${path.relative(ROOT, full)}\n--- remove ---\n${clip(old_text, 1500)}\n--- insert ---\n${clip(new_text, 1500)}\n--------------`);
        log({ tool: 'edit_file', path: full, approved: ok });
        if (!ok) return { error: 'The user denied this change.' };
        fs.writeFileSync(full, text.replace(old_text, new_text));
        return `edited ${path.relative(ROOT, full)}`;
    },
    async run_command({ command }) {
        const ok = await approve(`RUN in ${ROOT}:\n  ${command}`);
        log({ tool: 'run_command', command, approved: ok });
        if (!ok) return { error: 'The user denied this command.' };
        const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
        return clip(`exit code: ${r.status}${r.error ? ` (${r.error.message})` : ''}\n${r.stdout || ''}${r.stderr ? '\n[stderr]\n' + r.stderr : ''}`, 8000);
    },
};

// ---------- agent loop ----------
const system = `You are a careful coding and file assistant working inside one project folder on the user's Windows computer: ${ROOT}. Use the tools to inspect before you change anything. Paths are relative to that folder. Make the smallest change that does the job. Do not ask for permission in plain text: when you call write_file, edit_file or run_command, the user is shown the exact change and approves or denies it right there, so just call the tool (a one-line reason before the tool block is fine). If a change is denied, adapt or stop. Keep working through the task one tool call at a time until it is fully done, then reply with a short summary in plain text.`;
const messages = [{ role: 'user', content: task }];
console.log(`model: ${MODEL} · folder: ${ROOT}\ntask: ${task}`);
log({ event: 'start', model: MODEL, task });

let finished = false;
for (let step = 1; step <= MAX_STEPS; step++) {
    const t0 = Date.now();
    process.stdout.write(`\n\x1b[2m[step ${step}] thinking...\x1b[0m`);
    const msg = await client.messages.create({ model: MODEL, max_tokens: 4096, system, tools: TOOLS, messages });
    process.stdout.write(`\x1b[2m ${((Date.now() - t0) / 1000).toFixed(1)}s\x1b[0m\n`);
    messages.push({ role: 'assistant', content: msg.content });
    for (const b of msg.content) if (b.type === 'text' && b.text) console.log(b.text);

    const calls = msg.content.filter((b) => b.type === 'tool_use');
    if (msg.stop_reason !== 'tool_use' || !calls.length) {
        // The agent answered in text: the conversation can continue from the terminal (empty Enter finishes)
        const more = interactive ? await askUser('\nYour reply (Enter to finish): ') : '';
        if (more) { messages.push({ role: 'user', content: more }); log({ event: 'user_reply', text: more }); continue; }
        log({ event: 'done', steps: step });
        finished = true;
        break;
    }

    const results = [];
    for (const c of calls) {
        console.log(`\x1b[36m→ ${c.name} ${JSON.stringify(c.input).slice(0, 200)}\x1b[0m`);
        let content;
        let is_error = false;
        try {
            if (!run[c.name]) throw new Error(`unknown tool ${c.name}`);
            const out = await run[c.name](c.input || {});
            if (out && typeof out === 'object' && out.error) { content = out.error; is_error = true; }
            else content = String(out);
        } catch (e) {
            content = e.message;
            is_error = true;
        }
        if (!['write_file', 'edit_file', 'run_command'].includes(c.name)) log({ tool: c.name, input: c.input, ok: !is_error });
        console.log(`\x1b[2m${clip(content, 600)}\x1b[0m`);
        results.push({ type: 'tool_result', tool_use_id: c.id, content, is_error });
    }
    messages.push({ role: 'user', content: results });
}
if (!finished) {
    console.log(`\nstopped after ${MAX_STEPS} steps`);
    log({ event: 'max_steps' });
    process.exitCode = 1;
}
