// LLM-style API on top of the WhatsApp channel.
// Compatible with the Anthropic Messages API (POST /v1/messages) and OpenAI Chat Completions (POST /v1/chat/completions),
// including streaming (SSE) and conversation history, so the official SDK of either can be used with a local base_url.
//
// How it works: the message is sent to the WhatsApp agent, and its replies are collected until the end marker, silence (idle) or timeout.
// Requests are handled one after another, because there is only one conversation.
//
// History (history_mode):
//   auto (default): if the request continues exactly the last conversation that went through here, only the new message is sent
//                   (the agent already has the rest). If the history is new to it, it is sent as context with the message.
//   full: always send the history as context.   last: send only the last message.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const mime = require('mime');
const tools = require('./tools');

// End marker: the agent ends every reply with this marker, and the API returns as soon as it arrives (no waiting for silence)
const END_MARKER = process.env.WA_END_MARKER || '<<END>>';
const DEFAULTS = {
    idleMs: 20000,
    timeoutMs: 300000,
    waitForFile: false,
    maxInlineBytes: 10 * 1024 * 1024,
    historyMode: 'auto',
    maxHistoryChars: 24000,
    pingMs: 10000,
    maxMessageChars: +(process.env.WA_MAX_MESSAGE_CHARS || 30000),
};

function startApi({ port = 8787, host = '127.0.0.1', apiKey, modelId = 'whatsapp-agent', send, sendMedia, replies, isReady, stateFile, needsScan = () => false }) {
    // poll the WhatsApp connection until it is ready or the wait runs out
    let waitingLogged = 0;
    async function waitReady(maxMs) {
        const until = Date.now() + maxMs;
        for (;;) {
            if (await isReady()) return true;
            if (Date.now() >= until) return false;
            if (Date.now() - waitingLogged > 60000) {
                waitingLogged = Date.now();
                console.log(`[api] request waiting for WhatsApp${needsScan() ? ': scan the QR code (qr.png)' : ' to reconnect'}`);
            }
            await new Promise((r) => setTimeout(r, Math.min(3000, Math.max(0, until - Date.now()))));
        }
    }
    let chain = Promise.resolve();
    const serial = (fn) => {
        const p = chain.then(fn, fn);
        chain = p.catch(() => {});
        return p;
    };

    // ---------- conversation state (saved to a file to survive restarts) ----------
    let state = { lastFp: null, lastSystem: '' };
    if (stateFile && fs.existsSync(stateFile)) {
        try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch {}
    }
    const saveState = () => { if (stateFile) fs.writeFileSync(stateFile, JSON.stringify(state)); };

    // ---------- helpers ----------
    const json = (res, status, body) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
    };
    const readBody = (req) =>
        new Promise((resolve, reject) => {
            const chunks = [];
            let size = 0;
            req.on('data', (c) => {
                size += c.length;
                if (size > 60 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); }
                chunks.push(c);
            });
            req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            req.on('error', reject);
        });
    const authorized = (req) => {
        const k = req.headers['x-api-key'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        if (!k || k.length !== apiKey.length) return false;
        return crypto.timingSafeEqual(Buffer.from(k), Buffer.from(apiKey));
    };
    const estTokens = (s) => Math.ceil((s || '').length / 4);
    const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

    function options(body, req) {
        const m = body.metadata || {};
        const num = (v, d) => (Number.isFinite(+v) && +v > 0 ? +v : d);
        const mode = String(req.headers['x-wa-history-mode'] ?? m.history_mode ?? body.history_mode ?? DEFAULTS.historyMode);
        return {
            idleMs: num(req.headers['x-wa-idle-ms'] ?? m.idle_ms ?? body.idle_ms, DEFAULTS.idleMs),
            timeoutMs: num(req.headers['x-wa-timeout-ms'] ?? m.timeout_ms ?? body.timeout_ms, DEFAULTS.timeoutMs),
            waitForFile: String(req.headers['x-wa-wait-for-file'] ?? m.wait_for_file ?? body.wait_for_file ?? DEFAULTS.waitForFile) === 'true',
            includeFileData: String(m.include_file_data ?? body.include_file_data ?? 'true') !== 'false',
            historyMode: ['auto', 'full', 'last'].includes(mode) ? mode : 'auto',
        };
    }

    // ---------- input: system, conversation turns, and the last message ----------
    // Message content as text (for the fingerprint and history). Files are represented by name only.
    function contentText(content) {
        if (typeof content === 'string') return content.trim();
        return (content || [])
            .map((p) => (p.type === 'text' ? p.text : p.type === 'image' || p.type === 'image_url' ? '[image]' : p.type === 'document' ? '[document]' : ''))
            .filter(Boolean)
            .join('\n\n')
            .trim();
    }

    function parseConversation(kind, body) {
        const all = Array.isArray(body.messages) ? body.messages : [];
        let system = '';
        if (kind === 'anthropic') system = typeof body.system === 'string' ? body.system : contentText(body.system);
        const sys = all.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => contentText(m.content));
        if (sys.length) system = [system, ...sys].filter(Boolean).join('\n\n');
        const turns = all.filter((m) => m.role === 'user' || m.role === 'assistant');
        if (!turns.length) throw badRequest('messages must include a user message');
        if (turns.at(-1).role !== 'user') throw badRequest('the last message must be from the user (assistant prefill is not supported)');
        return { system: system.trim(), turns };
    }

    // The last user message: text + files (base64 images/documents)
    function userInput(message) {
        const parts = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content || [];
        const texts = [];
        const files = [];
        for (const p of parts) {
            if (p.type === 'text') texts.push(p.text);
            // Anthropic: {type:'image'|'document', source:{type:'base64', media_type, data}}
            else if ((p.type === 'image' || p.type === 'document') && p.source?.type === 'base64')
                files.push({ mimetype: p.source.media_type, data: p.source.data, filename: p.title || `${p.type}.${mime.getExtension(p.source.media_type) || 'bin'}` });
            else if (p.type === 'document' && p.source?.type === 'text')
                files.push({ mimetype: 'text/plain', data: Buffer.from(p.source.data).toString('base64'), filename: (p.title || 'document') + '.txt' });
            // OpenAI: {type:'image_url', image_url:{url:'data:...;base64,...'}}
            else if (p.type === 'image_url' && /^data:/.test(p.image_url?.url || '')) {
                const [, mt, data] = p.image_url.url.match(/^data:([^;]+);base64,(.*)$/) || [];
                if (mt) files.push({ mimetype: mt, data, filename: `image.${mime.getExtension(mt) || 'bin'}` });
            } else if (p.type === 'image_url' || p.source?.type === 'url') throw badRequest('only base64 files are supported (no URLs)');
        }
        const text = texts.join('\n\n').trim();
        if (!text && !files.length) throw badRequest('the last user message is empty');
        return { text, files };
    }

    // the fallback notice is stripped so that a reply shown with it still counts as a continuation
    const NOTICE_RE = /^⚠️ \[Instinct fallback\][^\n]*\n*/;
    const fingerprint = (system, turns) =>
        crypto.createHash('sha256').update(JSON.stringify([system, turns.map((t) => [t.role, contentText(t.content).replace(NOTICE_RE, '').trim()])])).digest('hex');

    // Decide what to send the agent: just the message, or the message with the history as context
    function plan(system, turns, mode) {
        const prior = turns.slice(0, -1);
        const input = userInput(turns.at(-1));
        const continues = prior.length > 0 && fingerprint(system, prior) === state.lastFp;
        let history = 'none';
        let text = input.text;

        if (mode === 'last' || (mode === 'auto' && continues)) {
            history = continues ? 'continued' : 'skipped';
        } else if (prior.length || system) { // new conversation with instructions: always send them
            history = prior.length ? 'sent' : 'system_only';
            let lines = prior.map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${contentText(t.content)}`);
            // trim from the start if the history is too long
            let dropped = 0;
            while (lines.join('\n\n').length > DEFAULTS.maxHistoryChars && lines.length > 1) { lines.shift(); dropped++; }
            const parts = ['[Context from my app. This is background for this conversation; reply only to the new message below.]'];
            if (system) parts.push(`Instructions:\n${system}`);
            if (lines.length) parts.push(`Conversation so far${dropped ? ` (${dropped} older turns omitted)` : ''}:\n${lines.join('\n\n')}`);
            parts.push(`New message:\n${input.text || '[see attached file]'}`);
            text = parts.join('\n\n---\n\n');
        }
        return { input: { ...input, text }, history };
    }

    function remember(system, turns, replyText) {
        state.lastFp = fingerprint(system, [...turns, { role: 'assistant', content: replyText }]);
        state.lastSystem = system;
        saveState();
    }

    // ---------- sending and collecting replies ----------
    function attachmentOf(entry, includeData) {
        if (!entry.file || String(entry.file).startsWith('DOWNLOAD FAILED')) return null;
        const p = entry.restored || entry.file;
        const size = fs.statSync(p).size;
        const a = { filename: path.basename(p), media_type: mime.getType(p) || 'application/octet-stream', path: p, size_bytes: size, original_path: entry.file };
        if (includeData && size <= DEFAULTS.maxInlineBytes) a.data_base64 = fs.readFileSync(p).toString('base64');
        return a;
    }

    // Send to the agent and collect replies until end marker / silence / file / timeout.
    // onPiece is called with each new piece of text as soon as it arrives (for streaming).
    // A message longer than WhatsApp's limit is sent in several parts, split at paragraph boundaries, and the agent is asked to wait for the last part
    async function sendLong(text) {
        const max = DEFAULTS.maxMessageChars;
        if (text.length <= max) return send(text);
        const chunks = [];
        let rest = text;
        while (rest.length > max) {
            let cut = rest.lastIndexOf('\n\n', max);
            if (cut < max * 0.5) cut = rest.lastIndexOf('\n', max);
            if (cut < max * 0.5) cut = max;
            chunks.push(rest.slice(0, cut));
            rest = rest.slice(cut).replace(/^\n+/, '');
        }
        chunks.push(rest);
        for (let i = 0; i < chunks.length; i++) {
            const last = i === chunks.length - 1;
            await send(`(part ${i + 1}/${chunks.length}${last ? '' : ', more parts follow, do not reply yet'})\n${chunks[i]}`);
        }
    }

    async function exchange(input, opt, onPiece = () => {}) {
        const pieces = [];
        const attachments = [];
        let messages = 0;
        let finish;
        const done = new Promise((r) => (finish = r));
        let idle = null;
        const piece = (t) => {
            if (!t) return;
            const delta = (pieces.length ? '\n\n' : '') + t;
            pieces.push(t);
            onPiece(delta);
        };
        const armIdle = () => {
            clearTimeout(idle);
            idle = setTimeout(() => {
                if (!opt.waitForFile || attachments.length >= (opt.minFiles || 1)) finish('end_turn');
            }, opt.idleMs);
        };
        const onReply = (entry) => {
            if (entry.direction !== 'in' || entry.source !== 'live') return;
            messages++;
            const ended = typeof entry.body === 'string' && entry.body.includes(END_MARKER);
            piece((ended ? entry.body.split(END_MARKER).join('') : entry.body || '').trim());
            const a = attachmentOf(entry, opt.includeFileData);
            if (a) { attachments.push(a); piece(`[file: ${a.filename} · ${a.media_type} · ${a.path}]`); }
            if (ended && (!opt.minFiles || attachments.length >= opt.minFiles || attachments.length === 0)) return finish('end_marker'); // reply complete: return at once
            if (opt.minFiles && attachments.length >= opt.minFiles) return finish('files'); // all expected files arrived
            armIdle(); // no marker: fall back to waiting for silence
        };
        replies.on('reply', onReply);
        const hard = setTimeout(() => finish('timeout'), opt.timeoutMs);
        try {
            if (input.files.length === 1 && input.text.length <= 1000) await sendMedia(input.files[0], input.text);
            else {
                if (input.text) await sendLong(input.text);
                for (const f of input.files) await sendMedia(f, '');
            }
            const reason = await done;
            return { reason, messages, attachments, text: pieces.join('\n\n') };
        } finally {
            replies.off('reply', onReply);
            clearTimeout(idle);
            clearTimeout(hard);
        }
    }

    // ---------- SSE ----------
    function sse(res) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
        let open = true;
        res.on('close', () => (open = false));
        return {
            event: (name, data) => open && res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`),
            data: (data) => open && res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`),
            comment: (t) => open && res.write(`: ${t}\n\n`),
            end: () => open && res.end(),
        };
    }

    // pre: { body, notice } when the request was already read and checked (the fallback proxy)
    async function handle(kind, req, res, pre) {
        const errorBody = (status, type, message) =>
            kind === 'anthropic' ? { type: 'error', error: { type, message } } : { error: { message, type, code: status } };
        if (!pre && !authorized(req)) return json(res, 401, errorBody(401, 'authentication_error', 'invalid api key'));
        // WhatsApp down (reconnecting, or waiting for a new QR scan): wait for it instead of failing at once.
        // Fallback requests wait longest, so running out of Claude quota during a re-scan does not stop the work.
        const maxWait = pre ? +(process.env.WA_FALLBACK_WAIT_MS ?? 600000) : +(process.env.WA_WAIT_READY_MS ?? 60000);
        if (!(await waitReady(maxWait))) {
            const why = needsScan() ? 'WhatsApp needs a new QR scan (see qr.png next to the bot)' : 'WhatsApp is not connected yet';
            // 529 overloaded: Claude Code and the SDKs retry this on their own
            return json(res, 529, errorBody(529, 'overloaded_error', `${why}; retry shortly`));
        }
        let body = pre?.body;
        if (!body) {
            try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, errorBody(400, 'invalid_request_error', 'body must be JSON')); }
        }
        const opt = options(body, req);
        let conv, tooling;
        try {
            // tool messages become text and tool instructions go into the system prompt (without tools the request is unchanged)
            tooling = tools.prepare(kind, body, END_MARKER);
            conv = parseConversation(tooling.body !== body ? 'anthropic' : kind, tooling.body);
            plan(conv.system, conv.turns, opt.historyMode);
        } catch (e) {
            return json(res, e.status || 400, errorBody(400, 'invalid_request_error', e.message));
        }
        const withTools = !!tooling.tools;
        if (process.env.WA_API_LOG) {
            // request log (metadata only), to understand what a client like Claude Code sends
            const last = conv.turns.at(-1);
            fs.appendFileSync(process.env.WA_API_LOG, JSON.stringify({
                time: new Date().toISOString(), kind, model: body.model, stream: !!body.stream, max_tokens: body.max_tokens,
                tools: (body.tools || []).length, tool_names: (body.tools || []).map((t) => t.name || t.function?.name).slice(0, 40),
                system_chars: conv.system.length, turns: conv.turns.length, tools_json_chars: JSON.stringify(body.tools || []).length, client_system_chars: JSON.stringify(body.system || '').length,
                tool_sizes: Object.fromEntries((body.tools || []).map((t) => [t.name || t.function?.name, (t.description || t.function?.description || '').length])),
                last_user: (typeof last.content === 'string' ? last.content : JSON.stringify(last.content)).slice(0, 300),
            }) + '\n');
        }

        const model = body.model || modelId;
        const id = (kind === 'anthropic' ? 'msg_wa_' : 'chatcmpl-wa-') + crypto.randomBytes(12).toString('hex');
        const created = Math.floor(Date.now() / 1000);

        // planning happens inside the queue, so a waiting request sees the state left by the request before it
        const run = (onPiece) =>
            serial(async () => {
                const { input, history } = plan(conv.system, conv.turns, opt.historyMode);
                // with tools, pieces are not streamed: the whole reply is needed to detect a tool call
                const result = await exchange(input, opt, withTools ? undefined : onPiece);
                let text = result.text;
                let calls = [];
                if (withTools) ({ text, calls } = tools.parseReply(result.text, tooling.tools));
                if (result.text) remember(conv.system, conv.turns, withTools ? tools.renderAssistant(text, calls) : result.text);
                // fallback notice: shown to the user, ignored by the history fingerprint (see NOTICE_RE)
                if (pre?.notice && (text || calls.length)) text = `${pre.notice}\n\n${text || ''}`.trim();
                return { ...result, text, calls, history, inTok: estTokens(input.text) };
            });
        const waInfo = (r) => ({ timed_out: r.reason === 'timeout', ended_by: r.reason, history: r.history, messages: r.messages, attachments: r.attachments });
        const anthropicBlocks = (r) => [
            ...(r.text ? [{ type: 'text', text: r.text }] : []),
            ...r.calls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input })),
        ];
        const openaiCalls = (r) => r.calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } }));
        const empty = (r) => !r.text && !r.calls.length;

        // ---------- streaming ----------
        if (body.stream) {
            const s = sse(res);
            const ping = setInterval(() => (kind === 'anthropic' ? s.event('ping', { type: 'ping' }) : s.comment('ping')), DEFAULTS.pingMs);
            let started = false;
            const start = () => {
                if (started) return;
                started = true;
                if (kind === 'anthropic') s.event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
            };
            if (kind === 'anthropic')
                s.event('message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
            else s.data({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });

            const onPiece = (delta) => {
                if (kind === 'anthropic') { start(); s.event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } }); }
                else s.data({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] });
            };
            try {
                // without tools the text streams piece by piece, so the fallback notice goes out first
                if (pre?.notice && !withTools) onPiece(pre.notice + '\n\n');
                const r = await run(onPiece);
                if (empty(r)) throw Object.assign(new Error(`no reply from the agent within ${opt.timeoutMs} ms`), { type: 'timeout_error' });
                const outTok = estTokens(r.text) + estTokens(JSON.stringify(r.calls));
                const stop = r.calls.length ? 'tool_use' : 'end_turn';
                if (kind === 'anthropic') {
                    if (withTools) {
                        // all blocks are sent at the end, each with start / delta / stop
                        anthropicBlocks(r).forEach((b, index) => {
                            if (b.type === 'text') {
                                s.event('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
                                s.event('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } });
                            } else {
                                s.event('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
                                s.event('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
                            }
                            s.event('content_block_stop', { type: 'content_block_stop', index });
                        });
                    } else s.event('content_block_stop', { type: 'content_block_stop', index: 0 });
                    s.event('message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { input_tokens: r.inTok, output_tokens: outTok }, whatsapp: waInfo(r) });
                    s.event('message_stop', { type: 'message_stop' });
                } else {
                    const chunk = (delta, finish_reason = null) => ({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason }] });
                    if (withTools) {
                        if (r.text) s.data(chunk({ content: r.text }));
                        if (r.calls.length) s.data(chunk({ tool_calls: openaiCalls(r).map((c, index) => ({ index, ...c })) }));
                    }
                    const last = { ...chunk({}, r.calls.length ? 'tool_calls' : 'stop'), whatsapp: waInfo(r) };
                    if (body.stream_options?.include_usage) last.usage = { prompt_tokens: r.inTok, completion_tokens: outTok, total_tokens: r.inTok + outTok };
                    s.data(last);
                    s.data('[DONE]');
                }
            } catch (e) {
                const type = e.type || 'api_error';
                const message = e.type ? e.message : `send failed: ${e.message}`;
                if (kind === 'anthropic') s.event('error', { type: 'error', error: { type, message } });
                else s.data({ error: { message, type } });
            } finally {
                clearInterval(ping);
                s.end();
            }
            return;
        }

        // ---------- non-streaming response ----------
        let r;
        try {
            r = await run();
        } catch (e) {
            return json(res, 502, errorBody(502, 'api_error', `send failed: ${e.message}`));
        }
        if (empty(r)) return json(res, 504, errorBody(504, 'timeout_error', `no reply from the agent within ${opt.timeoutMs} ms`));
        const outTok = estTokens(r.text) + estTokens(JSON.stringify(r.calls));

        if (kind === 'anthropic') {
            return json(res, 200, {
                id,
                type: 'message',
                role: 'assistant',
                model,
                content: anthropicBlocks(r),
                stop_reason: r.calls.length ? 'tool_use' : 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: r.inTok, output_tokens: outTok },
                whatsapp: waInfo(r),
            });
        }
        const message = { role: 'assistant', content: r.text || null };
        if (r.calls.length) message.tool_calls = openaiCalls(r);
        return json(res, 200, {
            id,
            object: 'chat.completion',
            created,
            model,
            choices: [{ index: 0, message, finish_reason: r.calls.length ? 'tool_calls' : 'stop' }],
            usage: { prompt_tokens: r.inTok, completion_tokens: outTok, total_tokens: r.inTok + outTok },
            whatsapp: waInfo(r),
        });
    }

    // ---------- image generation (OpenAI Images format: POST /v1/images/generations) ----------
    async function handleImages(req, res) {
        const err = (status, type, message) => json(res, status, { error: { message, type, code: status } });
        if (!authorized(req)) return err(401, 'authentication_error', 'invalid api key');
        if (!(await waitReady(+(process.env.WA_WAIT_READY_MS ?? 60000)))) return err(529, 'overloaded_error', needsScan() ? 'WhatsApp needs a new QR scan (qr.png)' : 'WhatsApp is not connected yet');
        let body;
        try { body = JSON.parse(await readBody(req)); } catch { return err(400, 'invalid_request_error', 'body must be JSON'); }
        const prompt = String(body.prompt || '').trim();
        if (!prompt) return err(400, 'invalid_request_error', 'prompt is required');
        const n = Math.max(1, Math.min(4, parseInt(body.n || 1, 10)));
        const opt = { ...options(body, req), waitForFile: true, includeFileData: true };
        if (!body.timeout_ms && !req.headers['x-wa-timeout-ms']) opt.timeoutMs = 600000;
        const ask = [
            `Please generate ${n === 1 ? 'this image' : `${n} different images of this`} now, no need to confirm first.`,
            body.size ? `Size / aspect: ${body.size}.` : '',
            body.quality ? `Quality: ${body.quality}.` : '',
            body.style ? `Style: ${body.style}.` : '',
            `Send only the image${n > 1 ? 's' : ''}, then a final message with ${END_MARKER}.`,
            '',
            `Prompt: ${prompt}`,
        ].filter((l) => l !== '').join('\n');

        let r;
        try {
            // wait until n files arrive (or end marker / timeout)
            r = await serial(() => exchange({ text: ask, files: [] }, { ...opt, minFiles: n }));
        } catch (e) {
            return err(502, 'api_error', `send failed: ${e.message}`);
        }
        const images = r.attachments.filter((a) => /^image\//.test(a.media_type));
        if (!images.length) return err(504, 'timeout_error', r.text ? `the agent replied without an image: ${r.text.slice(0, 300)}` : `no image within ${opt.timeoutMs} ms`);
        const url = body.response_format === 'url';
        return json(res, 200, {
            created: Math.floor(Date.now() / 1000),
            data: images.slice(0, n).map((a) => (url ? { url: require('url').pathToFileURL(a.path).href } : { b64_json: a.data_base64 })),
            whatsapp: { ended_by: r.reason, messages: r.messages, files: images.map(({ data_base64, ...a }) => a), text: r.text },
        });
    }

    // ---------- auto-fallback proxy: real Anthropic first, Instinct when the quota is used up ----------
    // Claude Code points ANTHROPIC_BASE_URL at http://127.0.0.1:<port>/fallback and sends our key in the
    // x-wa-key header (ANTHROPIC_CUSTOM_HEADERS). Every request is forwarded untouched to Anthropic.
    // If Anthropic answers with a quota / rate-limit / credit error, the same request is answered by Instinct
    // instead, and the bridge stays on Instinct until the reset time Anthropic reported.
    const UPSTREAM = (process.env.WA_UPSTREAM_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
    // saved next to the conversation state, so a bot restart does not forget that we are on Instinct
    const fbFile = stateFile && stateFile + '.fallback';
    const fb = { until: 0, reason: '', announced: false };
    let lastReset = 0; // the reset time of the last quota error, used by a manual switch
    if (fbFile && fs.existsSync(fbFile)) {
        try { const saved = JSON.parse(fs.readFileSync(fbFile, 'utf8')); Object.assign(fb, saved.fb); lastReset = saved.lastReset || 0; } catch {}
    }
    const saveFb = () => { if (fbFile) fs.writeFileSync(fbFile, JSON.stringify({ fb, lastReset })); };
    // A short 429 (throttling for seconds) is not a used-up quota: it is passed through and Claude Code retries it.
    const isQuotaError = (status, text, headers) => {
        if (status === 429) {
            const unified = headers['anthropic-ratelimit-unified-status'];
            if (unified) return unified === 'rejected';
            return /usage limit|quota|limit reached/i.test(text) || Number(headers['retry-after']) > 120 || Number(headers['anthropic-ratelimit-unified-reset']) > 1e9;
        }
        return (status === 400 || status === 402 || status === 403) && /credit balance|usage limit|quota|limit reached/i.test(text);
    };
    const PASS_DROP = ['content-encoding', 'content-length', 'transfer-encoding', 'connection'];
    const passHeaders = (h) => Object.fromEntries(Object.entries(h).filter(([k]) => !PASS_DROP.includes(k)));
    // Manual switch (the "Switch to Instinct" button, /instinct): POST { on: true|false, minutes? }
    async function fallbackSwitch(req, res) {
        if (!fallbackKeyOk(req)) return json(res, 401, { error: { message: 'missing or wrong x-wa-key header' } });
        let b = {};
        try { b = JSON.parse(await readBody(req)); } catch {}
        if (typeof b.on !== 'boolean') return json(res, 400, { error: { message: 'body must be { "on": true | false }' } });
        const now = Date.now();
        fb.until = !b.on ? 0 : Number(b.minutes) > 0 ? now + b.minutes * 60000 : lastReset > now ? lastReset : now + 5 * 3600000;
        fb.reason = b.on ? 'switched by you' : '';
        fb.announced = false;
        saveFb();
        console.log(`[fallback] manual switch: ${b.on ? 'Instinct until ' + new Date(fb.until).toISOString() : 'back to Claude'}`);
        return json(res, 200, fallbackStatus());
    }
    const fallbackStatus = () => ({ on_instinct: fb.until > Date.now(), until: fb.until > Date.now() ? new Date(fb.until).toISOString() : null, reason: fb.reason || null, quota_hit: lastReset > Date.now(), quota_resets: lastReset > Date.now() ? new Date(lastReset).toISOString() : null });
    function resetTimeFrom(headers) {
        const now = Date.now();
        const unified = Number(headers['anthropic-ratelimit-unified-reset']);
        if (unified > 1e9) return unified * 1000;
        for (const h of ['anthropic-ratelimit-requests-reset', 'anthropic-ratelimit-tokens-reset', 'anthropic-ratelimit-input-tokens-reset']) {
            const t = Date.parse(headers[h] || '');
            if (t > now) return t;
        }
        const ra = Number(headers['retry-after']);
        if (ra > 0) return now + ra * 1000;
        return now + (+(process.env.WA_FALLBACK_MINUTES || 30)) * 60000;
    }
    const hhmm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    function fallbackKeyOk(req) {
        const k = req.headers['x-wa-key'] || '';
        return k.length === apiKey.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(apiKey));
    }
    async function proxy(req, res, upstreamPath) {
        if (!fallbackKeyOk(req)) return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'missing or wrong x-wa-key header for the fallback proxy' } });
        const raw = await readBody(req);
        const isMessages = req.method === 'POST' && upstreamPath === '/v1/messages';
        const isCount = req.method === 'POST' && upstreamPath === '/v1/messages/count_tokens';
        const toInstinct = async () => {
            if (isCount) {
                let b = {};
                try { b = JSON.parse(raw); } catch {}
                return json(res, 200, { input_tokens: estTokens(JSON.stringify([b.system || '', b.messages || [], b.tools || []]).replace(/"data":"[A-Za-z0-9+/=]{200,}"/g, '"data":"<base64>"')) });
            }
            if (!isMessages) return json(res, 503, { type: 'error', error: { type: 'overloaded_error', message: 'Claude quota reached; only /v1/messages can fall back to Instinct' } });
            let body;
            try { body = JSON.parse(raw); } catch { return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'body must be JSON' } }); }
            const notice = fb.announced ? '' : `⚠️ [Instinct fallback] ${fb.reason === 'switched by you' ? 'Switched by you' : `Claude quota reached (${fb.reason})`}. Continuing with Instinct until about ${hhmm(fb.until)}.`;
            fb.announced = true;
            saveFb();
            return handle('anthropic', req, res, { body, notice });
        };
        // already in fallback mode: don't knock on Anthropic until the reset time
        if (fb.until > Date.now()) return toInstinct();
        if (fb.until) { fb.until = 0; fb.announced = false; saveFb(); console.log('[fallback] reset time passed, back to Claude'); }

        const headers = { ...req.headers };
        for (const h of ['host', 'content-length', 'x-wa-key', 'x-wa-mode', 'connection', 'accept-encoding']) delete headers[h];
        let up;
        try {
            up = await fetch(UPSTREAM + upstreamPath + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''), { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : raw, redirect: 'manual' });
        } catch (e) {
            return json(res, 502, { type: 'error', error: { type: 'api_error', message: `cannot reach ${UPSTREAM}: ${e.message}` } });
        }
        const upHeaders = Object.fromEntries(up.headers.entries());
        if (!up.ok) {
            const text = await up.text();
            if (isQuotaError(up.status, text, upHeaders)) {
                lastReset = resetTimeFrom(upHeaders);
                saveFb();
                // ask mode (claude-auto.ps1 -Ask): let Claude Code show its own limit menu; the person switches by hand
                if (req.headers['x-wa-mode'] === 'ask') {
                    console.log('[fallback] quota reached, waiting for a manual switch (ask mode)');
                    res.writeHead(up.status, passHeaders(upHeaders));
                    return res.end(text);
                }
                fb.until = lastReset;
                fb.reason = `${up.status}${/credit/i.test(text) ? ' credit balance' : ' usage limit'}`;
                console.log(`[fallback] Anthropic said ${up.status}: switching to Instinct until ${new Date(fb.until).toISOString()}`);
                return toInstinct();
            }
            res.writeHead(up.status, passHeaders(upHeaders));
            return res.end(text);
        }
        // pass-through: status, headers and body (streamed as it arrives, SSE included)
        res.writeHead(up.status, passHeaders(upHeaders));
        if (!up.body) return res.end();
        for await (const chunk of up.body) res.write(chunk);
        res.end();
    }

    const server = http.createServer(async (req, res) => {
        const url = req.url.split('?')[0].replace(/\/+$/, '');
        try {
            if (url === '/fallback' || url.startsWith('/fallback/')) return await proxy(req, res, url.slice('/fallback'.length) || '/');
            if (req.method === 'GET' && url === '/fallback-status') return json(res, 200, fallbackStatus());
            if (req.method === 'POST' && url === '/fallback-switch') return await fallbackSwitch(req, res);
            if (req.method === 'GET' && url === '/health') { const ready = await isReady(); return json(res, ready ? 200 : 503, { ok: ready, ready }); }
            if (req.method === 'GET' && url === '/v1/models') {
                if (!authorized(req)) return json(res, 401, { error: { message: 'invalid api key' } });
                return json(res, 200, { object: 'list', data: [{ id: modelId, object: 'model', type: 'model', display_name: 'WhatsApp agent', owned_by: 'local' }] });
            }
            if (req.method === 'POST' && url === '/v1/messages/count_tokens') {
                // estimate only (characters / 4): the WhatsApp agent has no real token counter
                if (!authorized(req)) return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid api key' } });
                let b = {};
                try { b = JSON.parse(await readBody(req)); } catch {}
                const text = JSON.stringify([b.system || '', b.messages || [], b.tools || []]).replace(/"data":"[A-Za-z0-9+/=]{200,}"/g, '"data":"<base64>"');
                return json(res, 200, { input_tokens: estTokens(text) });
            }
            if (req.method === 'POST' && url === '/v1/messages') return await handle('anthropic', req, res);
            if (req.method === 'POST' && url === '/v1/chat/completions') return await handle('openai', req, res);
            if (req.method === 'POST' && url === '/v1/images/generations') return await handleImages(req, res);
            json(res, 404, { error: { message: `no route ${req.method} ${url}` } });
        } catch (e) {
            if (!res.headersSent) json(res, 500, { error: { message: e.message } });
            else res.end();
        }
    });
    server.listen(port, host, () => console.log(`API listening on http://${host}:${port}  (model: ${modelId})`));
    return server;
}

module.exports = { startApi, DEFAULTS, END_MARKER };
