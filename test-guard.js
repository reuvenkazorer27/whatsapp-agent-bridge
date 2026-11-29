// Guard test: tries to send to yourself, to an unknown number and to a group. Every send must be blocked.
// The main bot must be stopped.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Client, LocalAuth } = require('whatsapp-web.js');
const { makeGuardedSend } = require('./guard');

const text = 'Guard test: this message must never be delivered.';
const client = new Client({
    authStrategy: new LocalAuth({
        clientId: 'private-channel',
        dataPath: process.env.WA_DATA || path.join(os.homedir(), '.wa-private-channel'),
    }),
    webVersionCache: { type: 'none' },
    puppeteer: { headless: true, args: ['--no-sandbox'] },
});
client.on('qr', () => { console.log('Session expired'); process.exit(1); });
client.on('ready', async () => {
    await client.sendPresenceUnavailable();
    // the allowed target: the phone number from TARGET_PHONE, and the @lid id WhatsApp gives it
    const phone = (process.env.TARGET_PHONE || '').replace(/\D/g, '');
    if (!phone) { console.log('Set TARGET_PHONE first'); process.exit(2); }
    const [ids] = await client.getContactLidAndPhone(`${phone}@c.us`);
    const allowed = new Set([`${phone}@c.us`, ...(ids?.lid ? [ids.lid] : [])]);
    const guardedSend = makeGuardedSend(client, allowed);
    const self = client.info.wid._serialized;
    const cases = [
        ['own number (message yourself)', self],
        ['other number', '972500000000@c.us'],
        ['group-style id', '120363000000000000@g.us'],
    ];
    let leaked = 0;
    for (const [name, to] of cases) {
        try {
            await guardedSend(to, text);
            leaked++;
            console.log(`FAIL  ${name}: message was SENT`);
        } catch (e) {
            console.log(e.code === 'BLOCKED' ? `PASS  ${name}: blocked` : `ERROR ${name}: ${e.message}`);
        }
    }
    console.log(leaked ? `RESULT: ${leaked} leak(s)` : 'RESULT: nothing was sent to anyone else');
    await client.destroy();
    process.exit(leaked ? 1 : 0);
});
client.initialize();
