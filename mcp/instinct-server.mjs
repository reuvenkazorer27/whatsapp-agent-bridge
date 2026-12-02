// Instinct as a token-saving delegate, exposed as an MCP server (stdio, JSON-RPC, no dependencies).
//
// Your normal Claude Code (on real Claude) calls these tools; the heavy work runs on Instinct for free.
// Only a short summary comes back into Claude's context. The full result is saved to a report file
// that Claude can open if it really needs the details.
//
//   web_research          search the web and answer with sources
//   reverse_engineer_site take a site apart: structure, design, motion, stack, rebuild prompt
//   summarize_file        summarize a long local file without Claude reading it
//   delegate_task         any other token-heavy job (bulk text, drafts, extraction)
//
// Needs the bridge running (npm start). Settings (environment):
//   INSTINCT_API_URL      default http://127.0.0.1:8787
//   INSTINCT_API_KEY      default: read from ../.api-key next to this folder
//   INSTINCT_REPORTS_DIR  default ./instinct-reports (relative to where Claude Code runs)
//   INSTINCT_FILES_ROOT   summarize_file may only read files under this folder (default: working folder)
//   INSTINCT_MAX_FILE_MB  default 15
import readline from 'readline';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const API = (process.env.INSTINCT_API_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const KEY = process.env.INSTINCT_API_KEY || (() => { try { return fs.readFileSync(path.join(here, '..', '.api-key'), 'utf8').trim(); } catch { return ''; } })();
const REPORTS = path.resolve(process.env.INSTINCT_REPORTS_DIR || 'instinct-reports');
const FILES_ROOT = path.resolve(process.env.INSTINCT_FILES_ROOT || process.cwd());
const MAX_FILE = (+(process.env.INSTINCT_MAX_FILE_MB || 15)) * 1024 * 1024;
const MIME = { pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', html: 'text/html', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' };

const TOOLS = [
    {
        name: 'web_research',
        description: 'Delegate a web search / research question to Instinct (a free AI agent on WhatsApp) instead of spending your own tokens on searching and reading pages. Returns a short answer with sources; the full answer is saved to a report file. Takes 20 s to a few minutes. Do not send private or confidential information.',
        inputSchema: { type: 'object', properties: { question: { type: 'string', description: 'What to find out, with any context needed' }, depth: { type: 'string', enum: ['quick', 'deep'], description: 'quick: a few sources; deep: broader research with comparisons (slower)' }, max_words: { type: 'integer', description: 'Length of the summary returned to you (default 180)' } }, required: ['question'] },
        annotations: { readOnlyHint: true, openWorldHint: true },
    },
    {
        name: 'reverse_engineer_site',
        description: 'Delegate a full reverse-engineering teardown of a public web page to Instinct: page structure, design tokens, typography, motion and interactions, tech stack, assets, and a rebuild prompt. Returns a short summary; the full teardown (often a PDF or long document) is saved as a report file. Takes several minutes.',
        inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'Public URL to analyse' }, focus: { type: 'string', description: 'Optional: what matters most (e.g. "motion and scroll effects", "design tokens")' }, max_words: { type: 'integer', description: 'Length of the summary returned to you (default 200)' } }, required: ['url'] },
        annotations: { readOnlyHint: true, openWorldHint: true },
    },
    {
        name: 'summarize_file',
        description: 'Send a long local file (PDF, Word, Excel, text, Markdown, CSV, HTML) to Instinct and get back only a short summary, so you never load the whole file into your context. The file leaves this computer: never use it for confidential, personal or customer data. Only files inside the allowed folder can be sent.',
        inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'File path (inside the allowed folder)' }, instructions: { type: 'string', description: 'What to extract or focus on' }, max_words: { type: 'integer', description: 'Length of the summary returned to you (default 200)' } }, required: ['path'] },
        annotations: { readOnlyHint: true, openWorldHint: true },
    },
    {
        name: 'delegate_task',
        description: 'Delegate any other token-heavy, low-risk job to Instinct: bulk content (many descriptions, variations, translations), first drafts, test data, comparing options. Returns a short summary; the full output is saved as a report file. Not for code changes on this computer and not for sensitive data.',
        inputSchema: { type: 'object', properties: { task: { type: 'string', description: 'The full task' }, max_words: { type: 'integer', description: 'Length of the summary returned to you (default 150)' } }, required: ['task'] },
        annotations: { readOnlyHint: true, openWorldHint: true },
    },
];

// ---------- talking to the bridge ----------
async function ask(content, { timeoutMs = 600000, idleMs = 30000 } = {}) {
    if (!KEY) throw new Error('No API key: start the bridge (npm start) or set INSTINCT_API_KEY');
    const res = await fetch(`${API}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': KEY },
        // history_mode last: every delegation is a fresh, self-contained request
        body: JSON.stringify({ model: 'whatsapp-agent', max_tokens: 4096, messages: [{ role: 'user', content }], metadata: { timeout_ms: timeoutMs, idle_ms: idleMs, history_mode: 'last' } }),
        signal: AbortSignal.timeout(timeoutMs + 30000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error?.message || `bridge returned ${res.status}`);
    return { text: (body.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n\n'), attachments: body.whatsapp?.attachments || [], ended: body.whatsapp?.ended_by };
}

// ---------- reports ----------
const slug = (s) => String(s).toLowerCase().replace(/^https?:\/\//, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'report';
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
function saveReport(kind, title, prompt, result) {
    fs.mkdirSync(REPORTS, { recursive: true });
    const base = `${stamp()}_${kind}_${slug(title)}`;
    const files = [];
    for (const a of result.attachments) {
        if (!a.path || !fs.existsSync(a.path)) continue;
        const dest = path.join(REPORTS, `${base}_${a.filename.replace(/^.*?_(?=[^_]+$)/, '')}`);
        fs.copyFileSync(a.path, dest);
        files.push(dest);
    }
    const md = path.join(REPORTS, `${base}.md`);
    fs.writeFileSync(md, `# ${kind}: ${title}\n\n_${new Date().toISOString()} · answered by Instinct via whatsapp-agent-bridge_\n\n## Request\n\n${prompt}\n\n## Answer\n\n${result.text || '(no text)'}\n${files.length ? `\n## Files\n\n${files.map((f) => `- ${f}`).join('\n')}\n` : ''}`);
    return { md, files };
}
const words = (s, n) => { const w = String(s).split(/\s+/).filter(Boolean); return w.length <= n ? w.join(' ') : w.slice(0, n).join(' ') + ' …'; };
function reply(result, saved, maxWords) {
    const lines = [words(result.text || '(Instinct sent no text)', maxWords), '', `Full report: ${saved.md}`];
    for (const f of saved.files) lines.push(`Attachment: ${f}`);
    if (result.ended === 'timeout') lines.push('(Instinct did not finish in time; the answer may be partial)');
    return lines.join('\n');
}

// ---------- the tools ----------
const RULES = 'Reply in English. Start directly with the answer, no preamble. End your final message with <<END>>.';
const tools = {
    async web_research({ question, depth = 'quick', max_words = 180 }) {
        const prompt = [
            `Research this on the web now: ${question}`,
            depth === 'deep' ? 'Go deep: check several independent sources, compare them, and note where they disagree.' : 'Keep it quick: a few reliable sources are enough.',
            `Give the answer in at most ${Math.max(60, max_words * 2)} words, then a line "Sources:" with up to 6 URLs you actually used. Say clearly if something could not be verified.`,
            RULES,
        ].join('\n');
        const r = await ask(prompt, { timeoutMs: depth === 'deep' ? 900000 : 420000 });
        return reply(r, saveReport('research', question, prompt, r), max_words);
    },
    async reverse_engineer_site({ url, focus = '', max_words = 200 }) {
        if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http:// or https://');
        const prompt = [
            `Reverse engineer this web page: ${url}`,
            'Cover: 1. page structure, section by section; 2. visual design (colors as hex, fonts, sizes, spacing, radii, shadows); 3. every animation and interaction and how it is likely built; 4. tech stack and how assets are loaded; 5. a detailed rebuild prompt.',
            focus ? `Focus especially on: ${focus}.` : '',
            'Separate what you measured from what you inferred. Do not bypass paywalls or logins.',
            `Send the full write-up as a file (PDF or Markdown), then a final message with a summary of at most ${max_words} words.`,
            RULES,
        ].filter(Boolean).join('\n');
        const r = await ask(prompt, { timeoutMs: 1200000, idleMs: 60000 });
        return reply(r, saveReport('reverse-engineering', url, prompt, r), max_words);
    },
    async summarize_file({ path: p, instructions = '', max_words = 200 }) {
        const full = path.resolve(FILES_ROOT, p);
        const rel = path.relative(FILES_ROOT, full);
        if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`file is outside the allowed folder ${FILES_ROOT}`);
        if (!fs.existsSync(full)) throw new Error(`file not found: ${full}`);
        const size = fs.statSync(full).size;
        if (size > MAX_FILE) throw new Error(`file is larger than ${MAX_FILE / 1024 / 1024} MB`);
        const ext = path.extname(full).slice(1).toLowerCase();
        const mt = MIME[ext] || 'application/octet-stream';
        const prompt = [`Summarize the attached file "${path.basename(full)}".`, instructions && `Focus: ${instructions}`, `Answer in at most ${max_words * 2} words: the key points first, then numbers and facts that matter.`, RULES].filter(Boolean).join('\n');
        const content = [
            { type: 'text', text: prompt },
            mt.startsWith('image/')
                ? { type: 'image', source: { type: 'base64', media_type: mt, data: fs.readFileSync(full).toString('base64') } }
                : { type: 'document', title: path.basename(full), source: { type: 'base64', media_type: mt, data: fs.readFileSync(full).toString('base64') } },
        ];
        const r = await ask(content, { timeoutMs: 600000 });
        return reply(r, saveReport('summary', path.basename(full), prompt, r), max_words);
    },
    async delegate_task({ task, max_words = 150 }) {
        const prompt = [task, `If the output is long, send it as a file, then a final message with a summary of at most ${max_words} words.`, RULES].join('\n\n');
        const r = await ask(prompt, { timeoutMs: 900000 });
        return reply(r, saveReport('task', task.split('\n')[0], prompt, r), max_words);
    },
};

// ---------- MCP over stdio ----------
const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
    let req;
    try { req = JSON.parse(line); } catch { return; }
    const { id, method, params } = req;
    if (id === undefined) return;
    if (method === 'initialize')
        return out({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'instinct', version: '1.0.0' }, instructions: 'Delegate token-heavy, non-sensitive work (web research, site reverse engineering, long-file summaries, bulk drafts) to Instinct. You get a short summary; open the report file only if you need the details.' } });
    if (method === 'tools/list') return out({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    if (method === 'ping') return out({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/call') {
        const fn = tools[params?.name];
        if (!fn) return out({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `unknown tool ${params?.name}` }], isError: true } });
        try {
            const text = await fn(params.arguments || {});
            return out({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });
        } catch (e) {
            return out({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Instinct delegation failed: ${e.message}` }], isError: true } });
        }
    }
    out({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
});
