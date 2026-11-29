// The same through the OpenAI SDK (Chat Completions)
import OpenAI from 'openai';
import fs from 'fs';

const client = new OpenAI({
    baseURL: 'http://127.0.0.1:8787/v1',
    apiKey: fs.readFileSync(new URL('../.api-key', import.meta.url), 'utf8').trim(),
});

const res = await client.chat.completions.create({
    model: 'whatsapp-agent',
    messages: [{ role: 'user', content: process.argv[2] || 'Say hello in one short sentence.' }],
    idle_ms: 15000,
});

console.log(res.choices[0].message.content);
for (const a of res.whatsapp?.attachments ?? []) console.log('file:', a.filename, a.media_type, a.path);
