// API layer tests against a simulated agent (no WhatsApp, nothing is sent)
const { EventEmitter } = require('events');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { startApi } = require('./api');

const replies = new EventEmitter();
const sent = [];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-api-'));
let n = 0;
const fakeReply = (body, file) => replies.emit('reply', { id: 'r' + n++, direction: 'in', source: 'live', body, file, type: file ? 'document' : 'chat' });

const send = async (text) => {
    sent.push(text);
    if (text === 'silent') return;
    if (text === 'marker') { setTimeout(() => fakeReply('Part one.'), 100); setTimeout(() => fakeReply('Part two.\n<<END>>'), 300); return; }
    if (text === 'marker-alone') { setTimeout(() => fakeReply('Answer.'), 100); setTimeout(() => fakeReply('<<END>>'), 200); return; }
    setTimeout(() => fakeReply('Working on it.'), 100);
    if (text.includes('file')) {
        const f = path.join(tmp, 'deck.txt'); fs.writeFileSync(f, '<!doctype html><title>x</title>');
        const h = path.join(tmp, 'deck.html'); fs.writeFileSync(h, '<!doctype html><title>x</title>');
        setTimeout(() => replies.emit('reply', { id: 'f', direction: 'in', source: 'live', body: '', file: f, restored: h }), 700);
    } else setTimeout(() => fakeReply('Hello from the agent'), 300);
};
const sendMedia = async (f, cap) => { sent.push(`[media ${f.mimetype} ${f.filename}] ${cap}`); setTimeout(() => fakeReply('Got your image'), 100); };

const KEY = 'test-key-123';
const server = startApi({ port: 8799, apiKey: KEY, send, sendMedia, replies, isReady: () => true });
const call = (p, body, headers = {}) => fetch('http://127.0.0.1:8799' + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) }).then(async (r) => ({ status: r.status, json: await r.json() }));
const ok = (c, m) => console.log((c ? 'PASS ' : 'FAIL ') + m) || (c || (process.exitCode = 1));

(async () => {
    await new Promise((r) => setTimeout(r, 200));
    const a = { 'x-api-key': KEY };
    let r = await call('/v1/messages', { model: 'x', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': 'wrong' });
    ok(r.status === 401 && r.json.type === 'error', 'wrong key -> 401 anthropic error');
    r = await call('/v1/messages', { model: 'whatsapp-agent', max_tokens: 100, metadata: { idle_ms: 500 }, messages: [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'x' }, { role: 'user', content: 'hi there' }] }, a);
    ok(r.status === 200 && r.json.type === 'message' && r.json.content[0].text === 'Working on it.\n\nHello from the agent', 'anthropic: collects both replies -> ' + JSON.stringify(r.json.content[0].text));
    ok(sent.at(-1).includes('Conversation so far') && sent.at(-1).includes('User: old') && sent.at(-1).endsWith('New message:\nhi there'), 'unknown history -> sent as context');
    r = await call('/v1/chat/completions', { model: 'whatsapp-agent', idle_ms: 500, messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'hey' }] }, { authorization: 'Bearer ' + KEY });
    ok(r.status === 200 && r.json.choices[0].message.content.includes('Hello from the agent'), 'openai: chat.completion');
    r = await call('/v1/messages', { model: 'x', max_tokens: 100, metadata: { idle_ms: 300, wait_for_file: true }, messages: [{ role: 'user', content: 'send file' }] }, a);
    const att = r.json.whatsapp?.attachments?.[0];
    ok(r.status === 200 && att && att.filename === 'deck.html' && att.media_type === 'text/html' && Buffer.from(att.data_base64, 'base64').toString().startsWith('<!doctype'), 'wait_for_file: waits past idle, returns restored html attachment');
    r = await call('/v1/messages', { model: 'x', max_tokens: 100, messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }] }], metadata: { idle_ms: 300 } }, a);
    ok(r.status === 200 && sent.at(-1).startsWith('[media image/png') && sent.at(-1).endsWith('look'), 'image block -> sent as media with caption');
    r = await call('/v1/messages', { model: 'x', max_tokens: 100, metadata: { idle_ms: 200, timeout_ms: 800 }, messages: [{ role: 'user', content: 'silent' }] }, a);
    ok(r.status === 504, 'no reply -> 504 timeout');
    const [p1, p2] = await Promise.all([
        call('/v1/messages', { model: 'x', max_tokens: 9, metadata: { idle_ms: 400 }, messages: [{ role: 'user', content: 'q1' }] }, a),
        call('/v1/messages', { model: 'x', max_tokens: 9, metadata: { idle_ms: 400 }, messages: [{ role: 'user', content: 'q2' }] }, a),
    ]);
    ok(p1.status === 200 && p2.status === 200 && sent.slice(-2).join() === 'q1,q2', 'concurrent requests are serialized');
    let t = Date.now();
    r = await call('/v1/messages', { model: 'x', max_tokens: 9, metadata: { idle_ms: 20000 }, messages: [{ role: 'user', content: 'marker' }] }, a);
    ok(r.status === 200 && Date.now() - t < 2000 && r.json.content[0].text === 'Part one.\n\nPart two.' && r.json.whatsapp.ended_by === 'end_marker', `end marker: returns at once (${Date.now() - t} ms, idle was 20s), marker stripped`);
    t = Date.now();
    r = await call('/v1/chat/completions', { model: 'x', idle_ms: 20000, messages: [{ role: 'user', content: 'marker-alone' }] }, a);
    ok(r.status === 200 && Date.now() - t < 2000 && r.json.choices[0].message.content === 'Answer.', 'marker as its own message: returns at once, no empty text');
    r = await call('/v1/models', null, a);
    ok(r.json.data[0].id === 'whatsapp-agent', '/v1/models');
    server.close(); fs.rmSync(tmp, { recursive: true });
})();
