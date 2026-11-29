// One-off send to the target number only, through the bot's session
// Usage: $env:TARGET_PHONE='<digits>'; node send.js message.txt   (the main bot must be stopped)
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Client, LocalAuth } = require('whatsapp-web.js');

const TARGET_PHONE = (process.env.TARGET_PHONE || '').replace(/\D/g, '');
if (!TARGET_PHONE) throw new Error('Set TARGET_PHONE (country code + number, digits only)');
const TARGET = `${TARGET_PHONE}@c.us`;
const text = fs.readFileSync(process.argv[2], 'utf8').trim();

const client = new Client({
    authStrategy: new LocalAuth({
        clientId: 'private-channel',
        dataPath: process.env.WA_DATA || path.join(os.homedir(), '.wa-private-channel'),
    }),
    webVersionCache: { type: 'none' },
    puppeteer: { headless: true, args: ['--no-sandbox'] },
});
client.on('qr', () => { console.log('Session expired, run bot.js and scan again'); process.exit(1); });
client.on('ready', async () => {
    await client.sendPresenceUnavailable();
    const m = await client.sendMessage(TARGET, text, { waitUntilMsgSent: true });
    console.log('Sent:', m.id._serialized);
    await new Promise((r) => setTimeout(r, 3000));
    await client.destroy();
    process.exit(0);
});
client.initialize();
