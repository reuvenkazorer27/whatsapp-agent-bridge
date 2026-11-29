// Multi-turn chat with streaming through the Anthropic SDK, exactly like with Claude
import Anthropic from '@anthropic-ai/sdk';
import fs from 'fs';
const client = new Anthropic({ baseURL: 'http://127.0.0.1:8787', apiKey: fs.readFileSync(new URL('../.api-key', import.meta.url), 'utf8').trim(), timeout: 600000 });
const messages = [];
for (const q of process.argv.slice(2)) {
    messages.push({ role: 'user', content: q });
    const t0 = Date.now();
    process.stdout.write(`\n> ${q}\n`);
    const stream = client.messages.stream({ model: 'whatsapp-agent', max_tokens: 1024, messages });
    stream.on('text', (t) => process.stdout.write(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${t}`));
    const msg = await stream.finalMessage();
    messages.push({ role: 'assistant', content: msg.content });
    console.log(`\n(${msg.stop_reason}, history: ${msg.whatsapp?.history ?? '?'}, ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}
