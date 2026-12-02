// Private channel with exactly one contact (an AI agent), built on whatsapp-web.js
// Usage:  $env:TARGET_PHONE='<country code + number, digits only>'; node supervise.js
//
// Receiving: every message from the target is logged to inbox/log.jsonl, and every file it sends is saved in inbox/
// Sending:   drop a .txt file into outbox/ and the bot sends its content to the target (and only to the target)
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { startApi } = require('./api');
const qrcode = require('qrcode-terminal');
const { makeGuardedSend } = require('./guard');
const { restoreFormat } = require('./restore-format');

const TARGET_PHONE = (process.env.TARGET_PHONE || '').replace(/\D/g, '');
if (!TARGET_PHONE) throw new Error('Set TARGET_PHONE (country code + number, digits only)');

const INBOX = path.join(__dirname, 'inbox');
const OUTBOX = path.join(__dirname, 'outbox');
const SENT = path.join(OUTBOX, 'sent');
const LOG = path.join(INBOX, 'log.jsonl');
for (const d of [INBOX, OUTBOX, SENT]) fs.mkdirSync(d, { recursive: true });

const client = new Client({
    authStrategy: new LocalAuth({
        clientId: 'private-channel',
        // short path: on Windows a path that is too long breaks Chrome's storage and WhatsApp logs out
        dataPath: process.env.WA_DATA || path.join(os.homedir(), '.wa-private-channel'),
    }),
    webVersionCache: { type: 'none' },
    puppeteer: { headless: process.env.HEADLESS !== '0', args: ['--no-sandbox'] },
});

const allowed = new Set();
const guardedSend = makeGuardedSend(client, allowed);
let targetChatId = null;

const seen = new Set(
    fs.existsSync(LOG)
        ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).id)
        : [],
);

function safeName(s) {
    return s.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80);
}

const replies = new EventEmitter(); // the API listens here for the agent's replies

// API key: from WA_API_KEY, or created once and saved in .api-key
const KEY_FILE = path.join(__dirname, '.api-key');
const API_KEY = process.env.WA_API_KEY || (fs.existsSync(KEY_FILE) ? fs.readFileSync(KEY_FILE, 'utf8').trim() : null) || (() => {
    const k = 'wa-' + crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(KEY_FILE, k);
    return k;
})();
let apiStarted = false;

// Record a message from the target: text to the log, files to the folder
async function record(msg, source) {
    const id = msg.id._serialized;
    if (seen.has(id)) return;
    seen.add(id);
    const entry = {
        id,
        time: new Date(msg.timestamp * 1000).toISOString(),
        direction: msg.fromMe ? 'out' : 'in',
        type: msg.type,
        body: msg.body,
        file: null,
        source,
    };
    if (msg.hasMedia && !msg.fromMe) {
        try {
            const media = await msg.downloadMedia();
            if (media) {
                const ext = (media.mimetype.split('/')[1] || 'bin').split(';')[0];
                // the message id makes the name unique: several images can arrive in the same second
                const uid = id.split('_').pop().slice(-8);
                const name = `${entry.time.replace(/[:.]/g, '-')}_${uid}_${safeName(media.filename || msg.type)}${media.filename ? '' : '.' + ext}`;
                const file = path.join(INBOX, name);
                fs.writeFileSync(file, Buffer.from(media.data, 'base64'));
                entry.file = file;
                // the agent sends every file as .txt: restore the real extension (html, svg, json...)
                const restored = restoreFormat(file);
                if (restored) entry.restored = restored;
            }
        } catch (e) {
            entry.file = `DOWNLOAD FAILED: ${e.message}`;
        }
    }
    fs.appendFileSync(LOG, JSON.stringify(entry) + '\n');
    replies.emit('reply', entry);
    if (entry.direction === 'in') {
        console.log(`\x07[REPLY ${entry.time}] ${entry.type}: ${entry.body?.slice(0, 300) || ''}${entry.file ? `\n   file: ${entry.file}` : ''}${entry.restored ? `\n   as:   ${entry.restored}` : ''}`);
    }
}

// A new scan is needed (first run, or WhatsApp ended the session): print the QR, and also save a screenshot
// of WhatsApp Web's own QR as qr.png and open it once, because a terminal is often too small for the code.
const QR_FILE = path.join(__dirname, 'qr.png');
let needsScan = false;
let qrOpened = false;
client.on('qr', async (qr) => {
    needsScan = true;
    qrcode.generate(qr, { small: true });
    try {
        const page = client.pupPage;
        const canvas = page && (await page.$('canvas'));
        if (canvas) {
            const box = await canvas.boundingBox();
            await page.screenshot({ path: QR_FILE, clip: { x: box.x - 24, y: box.y - 24, width: box.width + 48, height: box.height + 48 } });
            console.log(`\x07WhatsApp needs a new scan: ${QR_FILE}  (WhatsApp > Settings > Linked devices > Link a device)`);
            if (!qrOpened && process.env.WA_OPEN_QR !== '0' && process.platform === 'win32') {
                qrOpened = true;
                require('child_process').spawn('cmd', ['/c', 'start', '', QR_FILE], { detached: true, stdio: 'ignore' }).unref();
            }
        }
    } catch (e) {
        console.log('Could not save the QR image:', e.message);
    }
});

client.on('ready', async () => {
    needsScan = false;
    qrOpened = false;
    fs.rmSync(QR_FILE, { force: true });
    await client.sendPresenceUnavailable();
    const numberId = await client.getNumberId(TARGET_PHONE);
    if (!numberId) throw new Error('The number is not on WhatsApp');
    allowed.add(numberId._serialized);
    const [ids] = await client.getContactLidAndPhone(numberId._serialized);
    if (ids?.lid) allowed.add(ids.lid);
    if (ids?.pn) allowed.add(ids.pn);
    targetChatId = numberId._serialized;
    console.log('Ready. Listening only to:', [...allowed]);

    // Catch-up: once at startup (what arrived while the bot was off),
    // and then every 30 seconds, because the library's message event sometimes misses messages.
    // Duplicates are not recorded, because record() skips ids it has already seen.
    // A message caught this way is recorded as 'live', so a waiting API request receives it too.
    let catchingUp = false;
    let failures = 0;
    const catchUp = async (source) => {
        if (catchingUp) return;
        catchingUp = true;
        try {
            const chat = await client.getChatById(targetChatId);
            const recent = await chat.fetchMessages({ limit: 5 });
            for (const m of recent) if (!m.fromMe) await record(m, source);
            failures = 0;
        } catch (e) {
            console.log('Catch-up failed:', e.message);
            // WhatsApp's page detached: there is no way to recover in-process, so exit and let supervise.js restart
            if (/detached Frame|Session closed|Target closed|Protocol error/i.test(e.message) && ++failures >= 2) die('page lost: ' + e.message);
        } finally {
            catchingUp = false;
        }
    };
    await catchUp('catch-up');
    setInterval(() => catchUp('live'), 30000);
    setInterval(drainOutbox, 2000);
});

// The API starts right away, before WhatsApp is connected: the /fallback proxy passes requests through to
// Anthropic without needing WhatsApp at all, and Instinct requests wait for WhatsApp (re)connection.
if (!apiStarted && process.env.WA_API !== '0') {
    apiStarted = true;
    startApi({
        port: +(process.env.WA_API_PORT || 8787),
        apiKey: API_KEY,
        send: (text) => guardedSend(targetChatId, text, { sendSeen: false }),
        sendMedia: (f, caption) =>
            guardedSend(targetChatId, new MessageMedia(f.mimetype, f.data, f.filename), {
                caption: caption || undefined,
                sendSeen: false,
                sendMediaAsDocument: !/^image\//.test(f.mimetype),
            }),
        replies,
        stateFile: path.join(__dirname, '.conversation-state.json'),
        isReady: async () => {
            if (!targetChatId) return false;
            try {
                return (await Promise.race([client.getState(), new Promise((r) => setTimeout(() => r('TIMEOUT'), 5000))])) === 'CONNECTED';
            } catch {
                return false;
            }
        },
        needsScan: () => needsScan,
    });
    console.log(`API key is in ${KEY_FILE}`);
}

client.on('message', async (msg) => {
    if (!allowed.has(msg.from) || msg.author) return; // anyone other than the target is ignored
    await record(msg, 'live');
});

// Sending from the outbox folder: only to the target, through the guard
let draining = false;
async function drainOutbox() {
    if (draining || !targetChatId) return;
    draining = true;
    try {
        for (const f of fs.readdirSync(OUTBOX).filter((f) => f.endsWith('.txt'))) {
            const p = path.join(OUTBOX, f);
            const text = fs.readFileSync(p, 'utf8').trim();
            if (text) {
                await guardedSend(targetChatId, text, { sendSeen: false });
                console.log(`[SENT] ${f}`);
            }
            fs.renameSync(p, path.join(SENT, `${Date.now()}_${f}`));
        }
    } catch (e) {
        console.log('Outbox error:', e.message);
    } finally {
        draining = false;
    }
}

function die(reason) {
    console.log(`Exiting (${reason}), the supervisor will restart the bot`);
    client.destroy().catch(() => {}).finally(() => process.exit(1));
    setTimeout(() => process.exit(1), 8000);
}
client.on('disconnected', (reason) => die('disconnected: ' + reason));
client.initialize();
