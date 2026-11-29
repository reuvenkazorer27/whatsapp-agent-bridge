// Tests for the Claude Code additions (no WhatsApp): parallel tool calls, images in tool results, count_tokens.
import { EventEmitter } from 'events';
import { createRequire } from 'module';
import Anthropic from '@anthropic-ai/sdk';
const require = createRequire(import.meta.url);
const { startApi } = require('./api.js');

const replies = new EventEmitter();
const sent = [];
const media = [];
let n = 0;
const T = '```';
const reply = (body) => setTimeout(() => replies.emit('reply', { id: 'x' + n++, direction: 'in', source: 'live', body, type: 'chat' }), 80);
const send = async (text) => {
    sent.push(text);
    if (text.startsWith('[tool result')) return reply('Got both results and the screenshot. <<END>>');
    reply(`Checking both at once.\n${T}tool\n{"name":"get_stock","input":{"item":"olive oil"}}\n${T}\n${T}tool\n{"name":"get_stock","input":{"item":"za'atar"}}\n${T}\n<<END>>`);
};
// one image with short text is sent as an image with a caption, so the simulated agent answers here too
const sendMedia = async (f, caption) => {
    media.push({ mimetype: f.mimetype, bytes: Buffer.from(f.data, 'base64').length, caption });
    if (caption) await send(caption);
};
const server = startApi({ port: 8789, apiKey: 'k', send, sendMedia, replies, isReady: async () => true });
const client = new Anthropic({ baseURL: 'http://127.0.0.1:8789', apiKey: 'k' });
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
await new Promise((r) => setTimeout(r, 200));

const tools = [{ name: 'get_stock', description: 'stock of an item', input_schema: { type: 'object', properties: { item: { type: 'string' } }, required: ['item'] } }];
const m1 = await client.messages.create({ model: 'whatsapp-agent', max_tokens: 100, tools, messages: [{ role: 'user', content: 'olive oil and za\'atar?' }] });
const uses = m1.content.filter((b) => b.type === 'tool_use');
ok(uses.length === 2 && uses[0].input.item === 'olive oil' && uses[1].input.item === "za'atar" && m1.content[0].text === 'Checking both at once.', 'parallel: two tool blocks -> two tool_use');

// results with a screenshot: the text is sent, and the image is sent as real media
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const m2 = await client.messages.create({
    model: 'whatsapp-agent', max_tokens: 100, tools,
    messages: [
        { role: 'user', content: 'olive oil and za\'atar?' },
        { role: 'assistant', content: m1.content },
        { role: 'user', content: [
            { type: 'tool_result', tool_use_id: uses[0].id, content: '17 in stock' },
            { type: 'tool_result', tool_use_id: uses[1].id, content: [{ type: 'text', text: '52 in stock' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }] },
        ] },
    ],
});
const lastText = sent.at(-1);
ok(m2.whatsapp.history === 'continued' && lastText.includes('17 in stock') && lastText.includes('52 in stock') && lastText.includes('[image]'), 'results of both calls sent together, image marked in text');
ok(media.length === 1 && media[0].mimetype === 'image/png' && media[0].bytes > 50, 'screenshot in a tool result is sent to the agent as a real image');

const ct = await client.messages.countTokens({ model: 'whatsapp-agent', messages: [{ role: 'user', content: 'hello world, how many tokens?' }], tools });
ok(ct.input_tokens > 5 && ct.input_tokens < 200, `count_tokens works (${ct.input_tokens})`);

server.close();
