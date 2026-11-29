// Tool calling on top of an agent that answers in free text.
// 1. The tool list becomes instructions for the agent: "to use a tool, reply with a ```tool block containing JSON".
// 2. A reply with such a block becomes tool_use (Anthropic) or tool_calls (OpenAI).
// 3. Tool results (tool_result / role:'tool') are sent to the agent as text in the next message.
// The text form of calls and results is fixed (canonical), so the history fingerprint recognizes a continuation.
const crypto = require('crypto');

const FENCE = '```';

function normalizeTools(kind, body) {
    const list = Array.isArray(body.tools) ? body.tools : [];
    return list
        .map((t) =>
            kind === 'openai' || t.type === 'function'
                ? { name: t.function?.name, description: t.function?.description || '', schema: t.function?.parameters || {} }
                : { name: t.name, description: t.description || '', schema: t.input_schema || {} },
        )
        .filter((t) => t.name);
}

function choiceText(kind, body) {
    const c = body.tool_choice;
    if (!c) return '';
    if (kind === 'anthropic') {
        if (c.type === 'tool') return `For this reply you MUST call the tool "${c.name}".`;
        if (c.type === 'any') return 'For this reply you MUST call one of the tools.';
        if (c.type === 'none') return 'Do not call any tool in this reply.';
    } else {
        if (c === 'required') return 'For this reply you MUST call one of the tools.';
        if (c === 'none') return 'Do not call any tool in this reply.';
        if (c?.function?.name) return `For this reply you MUST call the tool "${c.function.name}".`;
    }
    return '';
}

// Short description: the first paragraph, up to ~300 characters at a sentence boundary
function shortDescription(d) {
    const first = String(d || '').split(/\n\s*\n/)[0].replace(/\s+/g, ' ').trim();
    if (first.length <= 300) return first;
    const cut = first.slice(0, 300);
    const dot = cut.lastIndexOf('. ');
    return (dot > 120 ? cut.slice(0, dot + 1) : cut) + ' …';
}
// Compact schema: field name, type, allowed values, and a required marker
// Single type: ["array","null"] -> "array"; anyOf/oneOf -> the first option that is not null
function mainType(s) {
    if (!s || typeof s !== 'object') return {};
    const alt = (s.anyOf || s.oneOf || []).find((x) => x && x.type !== 'null');
    if (alt && !s.type) return mainType(alt);
    const type = Array.isArray(s.type) ? s.type.find((t) => t !== 'null') : s.type;
    return { ...s, type: type || (s.properties ? 'object' : s.items ? 'array' : undefined) };
}
function compactSchema(schema, depth = 0) {
    const s = mainType(schema);
    if (!s.type && !s.properties) return s.enum ? s.enum.map((v) => JSON.stringify(v)).join('|') : 'any';
    if (s.type === 'array') return `array of ${depth < 4 ? compactSchema(s.items || {}, depth) || 'any' : 'items'}`;
    if (s.type !== 'object') return s.enum ? s.enum.slice(0, 10).map((v) => JSON.stringify(v)).join('|') : s.type;
    if (!s.properties) return 'object';
    if (depth >= 4) return 'object';
    const req = new Set(s.required || []);
    const fields = Object.entries(s.properties).map(([k, v]) => `${k}${req.has(k) ? '' : '?'}: ${compactSchema(v, depth + 1)}`);
    return `{ ${fields.join(', ')} }`;
}

function instructions(tools, endMarker) {
    const full = process.env.WA_TOOL_DETAIL === 'full';
    const list = tools
        .map((t) => (full ? `- ${t.name}: ${t.description}\n  input JSON schema: ${JSON.stringify(t.schema)}` : `- ${t.name}: ${shortDescription(t.description)}\n  input: ${compactSchema(t.schema)}  (? = optional)`))
        .join('\n');
    return [
        'TOOLS. You are the reasoning engine of a small agent that runs on my computer. You cannot touch the computer yourself, but the agent can run these tools for you.',
        `To use a tool, reply with a block in this format and nothing after it:\n${FENCE}tool\n{"name": "<tool name>", "input": { ... }}\n${FENCE}`,
        'Rules: you may write a short sentence before the block. If several calls do not depend on each other, you may put several tool blocks one after another in the same reply, and they run in parallel. After the block(s), stop and wait: I will send you the results as "[tool result ...]". Images in results (screenshots, image files) are sent to you as real images right after the text. When the task is done, or no tool is needed, reply in plain text without a tool block.',
        `Always end every reply with ${endMarker}.`,
        `Available tools:\n${list}`,
    ].join('\n\n');
}

// Canonical form of a tool call and of a result
const renderCall = (c) => `${FENCE}tool\n${JSON.stringify({ id: c.id, name: c.name, input: c.input ?? {} })}\n${FENCE}`;
const resultText = (content) =>
    typeof content === 'string'
        ? content
        : (content || []).map((p) => (p.type === 'text' ? p.text : p.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n');
const renderResult = (r) => `[tool result${r.is_error ? ' (error)' : ''} for ${r.name || 'tool'} ${r.id}]\n${resultText(r.content)}`;

// Text of assistant content with tool calls (for the history)
function renderAssistant(text, calls) {
    return [text?.trim(), ...calls.map(renderCall)].filter(Boolean).join('\n\n');
}

const hasToolBlocks = (m) =>
    (Array.isArray(m.content) && m.content.some((p) => p.type === 'tool_use' || p.type === 'tool_result')) || m.tool_calls || m.role === 'tool';

// Rewrites the request so every tool message becomes text, and the tool instructions go into the system prompt.
// Returns a body in Anthropic format (system as a string), which the API then processes as usual.
function prepare(kind, body, endMarker) {
    const tools = normalizeTools(kind, body);
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    if (!tools.length && !msgs.some(hasToolBlocks)) return { body, tools: null };

    const names = {}; // tool_use id -> name
    const systemParts = [];
    if (kind === 'anthropic' && body.system) systemParts.push(typeof body.system === 'string' ? body.system : resultText(body.system));
    const out = [];
    const push = (role, content) => {
        const last = out.at(-1);
        // consecutive user messages are merged (e.g. several tool results in OpenAI format)
        if (last && last.role === role && typeof last.content === 'string' && typeof content === 'string') last.content += '\n\n' + content;
        else out.push({ role, content });
    };
    for (const m of msgs) {
        if (m.role === 'system' || m.role === 'developer') { systemParts.push(resultText(m.content)); continue; }
        if (m.role === 'tool') { push('user', renderResult({ id: m.tool_call_id, name: names[m.tool_call_id], content: m.content })); continue; }
        if (m.role === 'assistant' && (m.tool_calls || (Array.isArray(m.content) && m.content.some((p) => p.type === 'tool_use')))) {
            const calls = [];
            let text = '';
            if (m.tool_calls) {
                text = typeof m.content === 'string' ? m.content : resultText(m.content);
                for (const c of m.tool_calls) {
                    let input = {};
                    try { input = JSON.parse(c.function?.arguments || '{}'); } catch {}
                    calls.push({ id: c.id, name: c.function?.name, input });
                }
            } else {
                text = m.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n\n');
                for (const p of m.content) if (p.type === 'tool_use') calls.push({ id: p.id, name: p.name, input: p.input });
            }
            calls.forEach((c) => (names[c.id] = c.name));
            push('assistant', renderAssistant(text, calls));
            continue;
        }
        if (m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'tool_result')) {
            const parts = m.content.map((p) =>
                p.type === 'tool_result' ? renderResult({ id: p.tool_use_id, name: names[p.tool_use_id], content: p.content, is_error: p.is_error }) : p.type === 'text' ? p.text : '',
            );
            // images in results (screenshots, image files) are sent to the agent as real images, not just "[image]"
            const images = m.content.flatMap((p) => [
                ...(p.type === 'image' && p.source?.type === 'base64' ? [p] : []),
                ...(p.type === 'tool_result' && Array.isArray(p.content) ? p.content.filter((c) => c.type === 'image' && c.source?.type === 'base64') : []),
            ]);
            const text = parts.filter(Boolean).join('\n\n');
            if (images.length) out.push({ role: 'user', content: [{ type: 'text', text }, ...images] });
            else push('user', text);
            continue;
        }
        out.push(m);
    }
    if (tools.length) systemParts.push(instructions(tools, endMarker));
    const choice = choiceText(kind, body);
    if (choice) systemParts.push(choice);
    return { body: { ...body, system: systemParts.filter(Boolean).join('\n\n'), messages: out }, tools };
}

// Looks for tool calls in the agent's reply. Returns { text, calls }.
function parseReply(reply, tools) {
    if (!tools || !tools.length) return { text: reply, calls: [] };
    const known = new Set(tools.map((t) => t.name));
    // Find every ```tool / ```json opening and read a complete JSON object from it up to its matching closing brace.
    // Don't rely on the closing ```: code inside a tool input (HTML, JS, Markdown) can contain ``` itself.
    const candidates = [];
    const re = /```(?:tool|json)?[ \t]*\r?\n?/g;
    let m;
    while ((m = re.exec(reply))) {
        const open = reply.indexOf('{', re.lastIndex);
        if (open < 0 || reply.slice(re.lastIndex, open).trim()) continue; // the opening must be followed by '{'
        const json = extractJsonObject(reply, open);
        if (!json) continue;
        candidates.push({ start: m.index, json });
        re.lastIndex = open + json.length; // continue after the object (even if it contains ```)
    }
    if (!candidates.length) {
        // no fences: a bare JSON object starting with {"name"
        const i = reply.search(/\{\s*"name"\s*:/);
        const json = i >= 0 ? extractJsonObject(reply, i) : null;
        if (json) candidates.push({ start: i, json });
    }
    // all valid tool blocks in the reply (parallel calls); the text is whatever comes before the first block
    const calls = [];
    let firstStart = -1;
    for (const c of candidates) {
        let obj;
        try { obj = JSON.parse(c.json.trim()); } catch { continue; }
        const name = obj?.name || obj?.tool;
        if (!known.has(name)) continue;
        const input = obj.input ?? obj.arguments ?? obj.parameters ?? {};
        calls.push({ id: 'toolu_wa_' + crypto.randomBytes(10).toString('hex'), name, input: typeof input === 'string' ? safeJson(input) : input });
        if (firstStart < 0) firstStart = c.start;
    }
    if (calls.length) return { text: reply.slice(0, firstStart).trim(), calls };
    return { text: reply, calls: [] };
}

// Returns the object starting at text[start] ('{') up to its matching brace, ignoring braces inside strings
function extractJsonObject(text, start) {
    let depth = 0;
    let inStr = false;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inStr) {
            if (ch === '\\') i++;
            else if (ch === '"') inStr = false;
            continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}' && --depth === 0) return text.slice(start, i + 1);
    }
    return null;
}

function safeJson(s) {
    try { return JSON.parse(s); } catch { return { value: s }; }
}

module.exports = { prepare, parseReply, renderAssistant, renderCall };
