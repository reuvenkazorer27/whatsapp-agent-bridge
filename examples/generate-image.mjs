// Image generation through the OpenAI SDK, the same way as with DALL-E / gpt-image
import OpenAI from 'openai';
import fs from 'fs';
const client = new OpenAI({ baseURL: 'http://127.0.0.1:8787/v1', apiKey: fs.readFileSync(new URL('../.api-key', import.meta.url), 'utf8').trim(), timeout: 900000 });
const prompt = process.argv[2] || 'A minimalist isometric 3D illustration of a small glowing lighthouse on a floating island, soft pastel colors, studio lighting.';
const t0 = Date.now();
const img = await client.images.generate({ model: 'whatsapp-agent', prompt, size: '1024x1024' });
const buf = Buffer.from(img.data[0].b64_json, 'base64');
const ext = buf[0] === 0xff ? 'jpg' : buf[0] === 0x89 ? 'png' : 'webp';
const out = new URL(`../generated-${Date.now()}.${ext}`, import.meta.url);
fs.writeFileSync(out, buf);
console.log(`saved ${decodeURIComponent(out.pathname).slice(1)} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log('agent:', JSON.stringify(img.whatsapp?.files?.map((f) => f.filename)), 'ended_by:', img.whatsapp?.ended_by);
