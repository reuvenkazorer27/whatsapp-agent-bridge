// The exact code used to call Claude, with only two changes:
// a local baseURL and the model name whatsapp-agent. Everything else is the official Anthropic SDK.
import Anthropic from '@anthropic-ai/sdk';
import fs from 'fs';

const USE_WHATSAPP = true;

const client = USE_WHATSAPP
    ? new Anthropic({
          baseURL: 'http://127.0.0.1:8787',
          apiKey: fs.readFileSync(new URL('../.api-key', import.meta.url), 'utf8').trim(),
          timeout: 10 * 60 * 1000,
      })
    : new Anthropic(); // the real Claude, with ANTHROPIC_API_KEY

const model = USE_WHATSAPP ? 'whatsapp-agent' : 'claude-opus-5-5';

const t0 = Date.now();
const msg = await client.messages.create({
    model,
    max_tokens: 512,
    system: 'You are a concise assistant.',
    messages: [{ role: 'user', content: process.argv[2] || 'In one sentence: what is the capital of Japan?' }],
});

console.log('id:          ', msg.id);
console.log('model:       ', msg.model);
console.log('stop_reason: ', msg.stop_reason);
console.log('usage:       ', msg.usage);
console.log('ended_by:    ', msg.whatsapp?.ended_by);
console.log('seconds:     ', ((Date.now() - t0) / 1000).toFixed(1));
console.log('answer:      ', msg.content.map((b) => b.text).join('\n'));
