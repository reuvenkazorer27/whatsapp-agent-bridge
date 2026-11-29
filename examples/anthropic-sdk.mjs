// Using the WhatsApp agent through the official Anthropic SDK, exactly like a Claude model
import Anthropic from '@anthropic-ai/sdk';
import fs from 'fs';

const client = new Anthropic({
    baseURL: 'http://127.0.0.1:8787',
    apiKey: fs.readFileSync(new URL('../.api-key', import.meta.url), 'utf8').trim(),
});

const msg = await client.messages.create({
    model: 'whatsapp-agent',
    max_tokens: 1024,
    messages: [{ role: 'user', content: process.argv[2] || 'Say hello in one short sentence.' }],
    // channel extensions: how long to wait for silence, overall timeout, and whether to wait for a file
    metadata: { idle_ms: 15000, timeout_ms: 300000 },
});

console.log(msg.content[0].text);
for (const a of msg.whatsapp?.attachments ?? []) console.log('file:', a.filename, a.media_type, a.path);
