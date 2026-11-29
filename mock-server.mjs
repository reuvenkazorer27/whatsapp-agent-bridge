// API server with a simulated agent, to test clients (like Claude Code) without sending anything on WhatsApp.
// Every text that would go to the agent is logged in mock-sent.jsonl (length + start), and every request in mock-requests.jsonl.
// Usage: node mock-server.mjs [port]
import { EventEmitter } from 'events';
import fs from 'fs';
import http from 'http';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
process.env.WA_API_LOG = process.env.WA_API_LOG || 'mock-requests.jsonl';
const { startApi } = require('./api.js');

const port = +(process.argv[2] || 8790);
const replies = new EventEmitter();
let n = 0;
const send = async (text) => {
    fs.appendFileSync('mock-sent.jsonl', JSON.stringify({ time: new Date().toISOString(), chars: text.length, start: text.slice(0, 200), end: text.slice(-300) }) + '\n');
    // with MOCK_READ_FILE: the simulated agent first asks to read the file, then summarizes the result
    let body = 'Hello from the mock agent. <<END>>';
    const NL = String.fromCharCode(10);
    const FENCE = '`'.repeat(3);
    // MOCK_TOOL='{"name":...,"input":{...}}': the simulated agent asks for this tool, then returns its result
    if (process.env.MOCK_TOOL && text.startsWith('[tool result')) body = 'Tool said: ' + text.split(']' + NL).slice(1).join(' ').trim().slice(0, 200) + ' <<END>>';
    else if (process.env.MOCK_TOOL && text.includes('TOOLS.')) body = [FENCE + 'tool', process.env.MOCK_TOOL, FENCE, '<<END>>'].join(NL);
    else if (process.env.MOCK_READ_FILE && text.startsWith('[tool result')) body = 'The file says: ' + text.split(']' + NL).slice(1).join(' ').trim().slice(0, 200) + ' <<END>>';
    else if (process.env.MOCK_READ_FILE && text.includes('TOOLS.')) body = ['Reading it.', FENCE + 'tool', JSON.stringify({ name: 'Read', input: { file_path: process.env.MOCK_READ_FILE } }), FENCE, '<<END>>'].join(NL);
    setTimeout(() => replies.emit('reply', { id: 'm' + n++, direction: 'in', source: 'live', body, type: 'chat' }), 300);
};
// any request the API does not know (e.g. count_tokens) is logged before the 404
const origCreate = http.createServer;
http.createServer = (handler) => origCreate((req, res) => {
    if (!/^\/v1\/(messages|chat\/completions|models|images)\b/.test(req.url) || /count_tokens/.test(req.url))
        fs.appendFileSync('mock-requests.jsonl', JSON.stringify({ time: new Date().toISOString(), other: `${req.method} ${req.url}` }) + '\n');
    handler(req, res);
});
startApi({ port, apiKey: 'mock-key', send, sendMedia: send, replies, isReady: async () => true });
