<div align="center">

<img src="assets/instinct-logo.png" alt="Instinct" width="96">

# 🔌 WhatsApp Agent Bridge

**Use Instinct, a free AI agent that lives in a WhatsApp chat, as if it were an LLM.**
An Anthropic- and OpenAI-compatible local API, so Claude Code, the official SDKs, MCP servers and skills can use it as their model.

![Node](https://img.shields.io/badge/node-%E2%89%A520-339933?logo=node.js&logoColor=white)
![Anthropic API](https://img.shields.io/badge/API-Anthropic%20Messages-d97757)
![OpenAI API](https://img.shields.io/badge/API-OpenAI%20Chat%20%2B%20Images-412991)
![Claude Code](https://img.shields.io/badge/works%20with-Claude%20Code-d97757)
![MCP](https://img.shields.io/badge/MCP-supported-0f766e)
![Tests](https://img.shields.io/badge/tests-35%20passing-2ea44f)
![Status](https://img.shields.io/badge/status-limited%20preview-orange)

**▶ [Watch the 50-second demo](assets/demo.mp4)**

</div>

> [!IMPORTANT]
> **This is a limited, experimental version.** It works, but it is slow, its memory is the weak spot, and the model runs on someone else's servers. Read [Limitations](#%EF%B8%8F-limitations) and the [Disclaimer](#%EF%B8%8F-disclaimer) before using it.

---

## 💡 Why

**Instinct** is a free AI agent you talk to in WhatsApp. This project turns it into a regular model endpoint. It was built and tested against Instinct, and the same approach works with any agent that answers in a WhatsApp chat.

The practical value: **when your Claude (or other) usage quota runs out, you can keep working.** Point Claude Code or your own code at the local API and Instinct takes over: chat, tool use, MCP, skills and image generation, at no extra cost.

---

## 🧭 How it works

```mermaid
flowchart LR
    subgraph PC["Your computer"]
        CC["Claude Code<br/>/ Anthropic SDK<br/>/ OpenAI SDK"]
        API["Local API · 127.0.0.1:8787<br/>/v1/messages<br/>/v1/chat/completions<br/>/v1/images/generations"]
        BOT["WhatsApp bot<br/>whatsapp-web.js<br/>send guard: one number only"]
        MCP["MCP servers<br/>skills · local tools"]
        CC -- "HTTP: streaming, tools, images" --> API
        API --> BOT
        CC <--> MCP
    end
    BOT <-- "one private chat" --> AG["🤖 Instinct<br/>free AI agent on WhatsApp<br/>(runs on its operator's servers)"]
```

1. **`bot.js`** connects to WhatsApp Web through [`whatsapp-web.js`](https://github.com/wwebjs/whatsapp-web.js) as a linked device, and talks to **exactly one number**. Every send goes through a guard that refuses any other recipient.
2. **`api.js`** exposes that chat as an LLM API in Anthropic and OpenAI formats.
3. Each request is sent as a WhatsApp message. Replies are collected until the agent's **end marker** and returned as a normal API response, or streamed as SSE.
4. **`tools.js`** adds tool calling on top of an agent that only speaks free text. Tools become short instructions, and the agent answers with a fenced `tool` JSON block that is turned into `tool_use` / `tool_calls`.

| Capability | How it maps onto a WhatsApp chat |
|---|---|
| 💬 **Chat** | The new user turn is sent as a WhatsApp message; replies are collected until the end marker |
| ⚡ **Streaming (SSE)** | Each WhatsApp message from the agent is streamed as a chunk as soon as it arrives |
| 🧠 **History** | A fingerprint detects continuations, so only the new turn is sent; unknown history is sent once as context |
| 🛠️ **Tool use** | Compact tool instructions in, `tool` JSON blocks out; several calls per reply run in parallel |
| 🖼️ **Images** | Images in prompts and in tool results (e.g. screenshots) are sent as real images; images from the agent come back as attachments |
| 🎨 **Image generation** | `POST /v1/images/generations` (OpenAI format) returns the agent's image as `b64_json` |
| 📎 **Files** | Files from the agent are saved locally; files it can only send as `.txt` (HTML, SVG, JSON…) get their real extension back |
| 🔒 **One-number lock** | A send guard refuses every recipient except the configured one |

---

## ✅ What was verified

Measured against **Instinct** over real WhatsApp, not only mocks:

| Scenario | Result |
|---|---|
| Plain request through the API | **9.7 s** with the end marker (25.6 s without it) |
| Official Anthropic SDK, `messages.create` | ✔ `stop_reason: end_turn`, 11.1 s |
| Streaming two-turn chat | ✔ the agent remembered the previous turn |
| Image generation with `openai.images.generate` | ✔ image returned in 66 s |
| **Claude Code** with Instinct as its model, read-only task | ✔ Instinct chose `Read` by itself, 28 s |
| **Claude Code** editing task (restyle a landing page) | ✔ 11 CSS edits, page content untouched |
| **MCP** server (test inventory server) | ✔ 5 MCP calls, correct answer, 52 s |
| **Skills**: Excel / Word / PowerPoint | ✔ real `=SUM()` formula, report with a table, 3-slide deck with a native chart |
| Send guard | ✔ 3 of 3 blocked: own number, unknown number, group |

---

## 🚀 Quick start

> **Requirements:** Node 20+, a WhatsApp account for the bot (a **separate number** is strongly recommended), and the number of the agent you want to talk to.

```powershell
git clone https://github.com/reuvenkazorer27/whatsapp-agent-bridge
cd whatsapp-agent-bridge
npm install

$env:TARGET_PHONE = '<country code + number, digits only>'
npm start    # supervise.js runs bot.js and restarts it if WhatsApp drops
```

1. Scan the QR code from WhatsApp: **Settings → Linked devices → Link a device**.
2. Wait for `Ready. Listening only to: [...]` and `API listening on http://127.0.0.1:8787`.
3. Your API key is generated into `.api-key` (git-ignored).
4. **Once**, ask the agent to end every reply with the end marker. This is what makes replies fast:

```powershell
$key  = Get-Content .api-key
$body = @{ model = 'whatsapp-agent'; max_tokens = 200
           messages = @(@{ role = 'user'; content = 'From now on, end every reply with <<END>> on its own last line. Confirm briefly.' }) } | ConvertTo-Json -Depth 5
Invoke-RestMethod http://127.0.0.1:8787/v1/messages -Method Post -Headers @{ 'x-api-key' = $key } -ContentType 'application/json' -Body $body
```

All settings are listed in [`.env.example`](.env.example).

---

## 📦 Dependencies

Installed with npm from the lockfile, so everyone gets the same versions:

```powershell
npm ci                 # everything, including the SDKs used by tests and examples
npm ci --omit=dev      # only what the bridge needs to run
```

| Package | Kind | Why it is here |
|---|---|---|
| [`whatsapp-web.js`](https://github.com/wwebjs/whatsapp-web.js) | runtime | The WhatsApp client. It drives WhatsApp Web in a headless Chrome through Puppeteer, so **the first install downloads Chrome** (a few hundred MB) |
| `qrcode-terminal` | runtime | Prints the login QR code in the terminal |
| `mime` | runtime | Media types for files sent to and from the agent |
| `@anthropic-ai/sdk` | dev | Tests and examples, to prove the official Anthropic SDK works unchanged |
| `openai` | dev | Tests and examples for the OpenAI-compatible endpoints |

`claude-wa.ps1` also needs [Claude Code](https://docs.claude.com/en/docs/claude-code) installed (`claude` on the PATH).

> [!NOTE]
> `npm audit` reports known vulnerabilities in packages that `whatsapp-web.js` pulls in through Puppeteer (for example `basic-ftp`, `extract-zip`, `glob`). They are not in this project's code, and the fixes need breaking upgrades of those packages. Another reason to run the bridge on a machine and number you can afford to lose.

---

## 📚 The WhatsApp library: what to know

The bridge uses [`whatsapp-web.js`](https://github.com/wwebjs/whatsapp-web.js), an **unofficial** client that controls WhatsApp Web. A few things we learned the hard way:

- **It logs in as a linked device.** Scan the QR once; the session is then stored locally and reused. Default location: `~/.wa-private-channel` (change it with `WA_DATA`). Anyone with that folder can use the account, so treat it like a password.
- **Keep the session path short on Windows.** A long path broke Chrome's storage and WhatsApp logged out right after start. That is why the default lives in your home folder and not next to the code.
- **The newest WhatsApp Web is loaded** (`webVersionCache: none`). The version pinned inside the library was too old and kept logging out.
- **One person has two ids:** `<number>@c.us` and a newer `<id>@lid`. The bot looks up both at start and accepts messages from either; sends always go to the number.
- **The live message event sometimes misses messages.** The bot also reads the last 5 messages of the chat at start and every 30 seconds, and skips any it has already recorded.
- **The page can detach** (sleep, network change). The bot then exits on purpose and `supervise.js` starts it again with a growing delay. `/health` reports whether WhatsApp is really connected.
- **Sending does not mark the chat as read** (`sendSeen: false`) and the bot sets its presence to unavailable, so it does not show you as online.

---

## 📬 The file channel (inbox / outbox)

Besides the API, the bot keeps a simple file channel, useful for scripts and for seeing what happened:

| Folder | What happens |
|---|---|
| `inbox/log.jsonl` | Every message from the agent: time, type, text, file path |
| `inbox/` | Every file the agent sends. Files that arrive as `.txt` but are really HTML, SVG, JSON, CSS or Markdown also get a copy with the right extension (`restore-format.js`) |
| `outbox/` | Drop a `.txt` file here and the bot sends its text to the agent (and only to the agent), then moves it to `outbox/sent/` |

`send.js` sends one message from the command line (stop the bot first, they share the session). `test-guard.js` checks against the real account that sends to your own number, an unknown number and a group are all blocked.

All three folders and files are git-ignored: they hold your private conversation.

---

## 🤖 Use it from Claude Code

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\claude-wa.ps1 "your task"
```

`claude-wa.ps1` points Claude Code at the local API and keeps it apart from your normal setup:

- 🗂️ **Own config folder** (`.claude-wa-config`): your usual settings, memory and `CLAUDE.md` files are **not** sent to the agent.
- 📉 **No side traffic** (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`): otherwise every background request would become a WhatsApp message.
- ✋ **Approvals stay on**: Claude Code still asks before every edit or command.

**With MCP servers:**

```powershell
.\claude-wa.ps1 "How much olive oil is in stock?" -McpConfig mcp\inventory.example.json
```

MCP tools are passed to the agent directly (tool search is turned off), because every extra round trip through WhatsApp costs 10–30 s.

**With skills:** put skills in the project's `.claude/skills/` folder (for example `xlsx`, `docx`, `pptx`). Claude Code loads them through its `Skill` tool, and the agent follows them like any model would.

---

## 💸 Save Claude tokens and keep working past the limit

Two ways to use Instinct next to your normal Claude Code, on your own account. Both start with one launcher, run from your project folder:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File <path>\claude-auto.ps1
```

### 1. Offload token-heavy work while Claude still works

The launcher adds an **`instinct` MCP server** ([`mcp/instinct-server.mjs`](mcp/instinct-server.mjs)). Claude calls it like any tool, Instinct does the reading and writing for free, and **only a short summary comes back into Claude's context**. The full result is saved under `instinct-reports/`, so Claude opens it only when it needs a detail.

| Tool | What Instinct does | What comes back to Claude |
|---|---|---|
| `web_research` | searches and reads the web (`depth: quick \| deep`) | an answer of ~180 words with sources |
| `reverse_engineer_site` | a full teardown of a public page: structure, design tokens, motion, stack, rebuild prompt | a summary, plus the PDF / document path |
| `summarize_file` | reads a long PDF, Word, Excel or text file (only from the allowed folder) | the key points |
| `delegate_task` | bulk text, drafts, test data | a summary, plus the full output file |

Copy [`skills/instinct-offload`](skills/instinct-offload) into `~/.claude/skills/` so Claude knows when to delegate, and when not to (anything confidential).

### 2. Switch to Instinct when the Claude limit is reached

The launcher routes Claude Code through the bridge's **`/fallback` proxy**. Requests go to Anthropic untouched (your own login or key); the bridge only steps in when Anthropic says the quota is used up.

| You want | Run |
|---|---|
| **Automatic:** Instinct answers by itself when the limit is reached, until the reset time Anthropic gave, then back to Claude | `claude-auto.ps1` |
| **Ask first:** Claude Code shows its own limit menu; press <kbd>Esc</kbd>, then **Switch to Instinct** above the prompt, or type `/instinct` | `claude-auto.ps1 -Ask` |
| **Claude Code already closed:** reopen the same conversation on Instinct, now | `claude-auto.ps1 -Instinct -Continue` |

- Claude Code's own limit menu cannot be extended by plugins, so the switch is a row above the prompt and an `/instinct` command, from the [`instinct-switch`](mod/instinct-switch) mod the launcher loads. `/instinct off` goes back to Claude.
- If Claude Code closes after the limit was reached, the launcher asks **"Continue this conversation with Instinct?"** and reopens it with `--continue`.
- **Session started with plain `claude`?** Add the [`limit-hook`](hooks/limit-hook.ps1) to `~/.claude/settings.json` (below). When any session stops at the limit, a new window asks whether to continue that conversation on Instinct, and on **y** reopens a copy of it there. Normal Claude work never goes through the bridge; if the bridge is down, the hook does nothing.
- A short `429` (throttling for seconds) is passed through for Claude Code to retry; only a used-up quota or credit balance switches.
- **WhatsApp down or waiting for a new QR scan?** Normal Claude requests are not affected: the proxy does not need WhatsApp. Requests for Instinct **wait up to 10 minutes** for you to scan (`qr.png` opens by itself) and then continue; after that they return `529`, which Claude Code retries.
- A manual switch (button, `/instinct`, or **y** in the hook's window) is bridge-wide: until it ends, **every** session started with the launcher goes to Instinct, `-Ask` ones too. `/instinct off` ends it.
- The switch is remembered across bot restarts. Status: `http://127.0.0.1:8787/fallback-status`.

```json
"hooks": {
  "StopFailure": [{
    "matcher": "rate_limit|billing_error",
    "hooks": [{
      "type": "command",
      "command": "powershell",
      "args": ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "<path>\\hooks\\limit-hook.ps1"],
      "timeout": 15
    }]
  }]
}
```

> [!WARNING]
> While on Instinct, **everything Claude Code sends goes to Instinct's operator**: the whole conversation, your `CLAUDE.md` and memory, and the files it reads. Use `-Ask` if you want to decide each time, and don't use either mode on confidential projects.

---

## 🧩 Use it from code

<details>
<summary><b>Anthropic SDK</b>: the same code as for Claude, two lines changed</summary>

```js
import Anthropic from '@anthropic-ai/sdk';
const client = new Anthropic({ baseURL: 'http://127.0.0.1:8787', apiKey: KEY });

const msg = await client.messages.create({
  model: 'whatsapp-agent',
  max_tokens: 1024,
  messages: [{ role: 'user', content: 'Hello!' }],
});

// streaming
const stream = client.messages.stream({ model: 'whatsapp-agent', max_tokens: 1024, messages });
stream.on('text', (t) => process.stdout.write(t));
```
</details>

<details>
<summary><b>OpenAI SDK</b>: chat and image generation</summary>

```js
import OpenAI from 'openai';
const client = new OpenAI({ baseURL: 'http://127.0.0.1:8787/v1', apiKey: KEY });

const res = await client.chat.completions.create({ model: 'whatsapp-agent', messages, stream: true });
const img = await client.images.generate({ model: 'whatsapp-agent', prompt: 'a lighthouse on a floating island' });
```
</details>

<details>
<summary><b>Small local agent with approvals</b>: <code>agent.mjs</code></summary>

A tiny coding agent that uses the WhatsApp agent as its brain. It only sees one folder; reading is free, and **every write, edit or command needs your `y`**.

```powershell
node agent.mjs --root C:\path\to\folder "the task"
node agent.mjs --root C:\path\to\folder --claude "the task"   # same agent, real Claude
```
</details>

More in [`examples/`](examples).

---

## 🔌 API reference

Base URL `http://127.0.0.1:8787` (port: `WA_API_PORT`). Every endpoint except `/health` needs the key from `.api-key`, as `x-api-key: <key>` or `Authorization: Bearer <key>`. Use any model name; `whatsapp-agent` is the convention.

| Endpoint | Format | Notes |
|---|---|---|
| `POST /v1/messages` | Anthropic Messages | text, images, documents, `tools`, `tool_choice`, `stream: true` |
| `POST /v1/messages/count_tokens` | Anthropic | estimate only (characters ÷ 4) |
| `POST /v1/chat/completions` | OpenAI Chat Completions | `tools` / `tool_calls`, `image_url` (base64 data URLs), `stream`, `stream_options.include_usage` |
| `POST /v1/images/generations` | OpenAI Images | `prompt`, `n` (1–4), `size`, `quality`, `style`; returns `b64_json` (or a local `file://` url with `response_format: "url"`) |
| `GET /v1/models` | both | lists `whatsapp-agent` |
| `GET /health` | – | `{ ok, ready }`; 503 when WhatsApp is not connected |

### Channel options

WhatsApp is not a normal model, so a few extra options control the waiting. Pass them in `metadata` (Anthropic), in the body (OpenAI, via `extra_body` in the Python SDK), or as headers:

| Option | Header | Default | Meaning |
|---|---|---|---|
| `idle_ms` | `x-wa-idle-ms` | `20000` | Fallback: return after this much silence if the end marker never comes |
| `timeout_ms` | `x-wa-timeout-ms` | `300000` | Give up after this long (`504` if nothing arrived) |
| `wait_for_file` | `x-wa-wait-for-file` | `false` | Keep waiting past silence until the agent sends a file |
| `history_mode` | `x-wa-history-mode` | `auto` | `auto`: send history only when the agent does not have it · `full`: always send it · `last`: only the last message |
| `include_file_data` | – | `true` | Include files from the agent as base64 in the response |

```js
await client.messages.create({
  model: 'whatsapp-agent', max_tokens: 1024, messages,
  metadata: { idle_ms: 15000, timeout_ms: 600000, wait_for_file: true },
});
```

### The extra `whatsapp` field

Responses carry a non-standard `whatsapp` object (SDKs keep unknown fields):

```json
"whatsapp": {
  "ended_by": "end_marker",          // end_marker | end_turn (silence) | files | timeout
  "history": "continued",             // continued | sent | system_only | none | skipped
  "messages": 2,                      // WhatsApp messages the reply was made of
  "attachments": [{ "filename": "deck.html", "media_type": "text/html", "path": "...", "data_base64": "..." }]
}
```

In streaming responses it arrives in the final event (`message_delta` / the last chunk).

---

## ⚙️ Under the hood

<details>
<summary><b>The path of one request</b></summary>

1. The client (Claude Code or an SDK) sends a normal `/v1/messages` request.
2. `tools.js` turns tool definitions into short instructions (the first sentences of each description plus a compact field list), and turns earlier `tool_use` / `tool_result` turns into canonical text.
3. `api.js` fingerprints the conversation. A continuation sends only the new turn; a new conversation sends its history and instructions once as context.
4. Prompts over 30,000 characters are split into "part 1/2…" messages; images are sent as WhatsApp media.
5. `bot.js` sends through the guard and records every reply. It also polls the chat every 30 s, because the library's live event sometimes misses messages.
6. Replies are collected until the end marker (or a quiet period as fallback), parsed for `tool` blocks with a string-aware JSON scanner, and returned as `text` / `tool_use` blocks or streamed as SSE.

</details>

<details>
<summary><b>Design decisions</b></summary>

- **End marker instead of silence detection.** Waiting for 20 s without new messages works but is slow. The marker cut a simple reply from 25.6 s to 9.7 s; silence stays as a fallback.
- **Compact tool schemas.** Claude Code's built-in tools are about 33 KB of JSON. Compacting them brought the first message from 51 K to 22 K characters (WhatsApp's limit is about 65 K).
- **String-aware tool parsing.** An early version cut a `Write` call in half because the HTML inside it contained three backticks. The parser now reads the JSON object up to its real closing brace.
- **Supervisor.** If WhatsApp Web's page detaches, the bot exits and `supervise.js` restarts it. `/health` reports the real connection state.

</details>

---

## ⚠️ Limitations

This is a **limited version**. The main constraints:

| | |
|---|---|
| 🧠 **Memory** | The hardest part. Instinct has one shared conversation and its own memory, which the bridge cannot control. It can forget standing instructions (like the end marker), lose earlier context in long tasks, and mix up parallel sessions. History is re-sent when it changes, which helps but costs time and message size |
| 🌍 **Runs elsewhere** | Instinct runs on its operator's servers, not on your machine. Availability, speed and behavior depend on them, and everything you send leaves your computer |
| 🐢 **Speed** | 10–30 s per step. Fine for small tasks; a long coding session takes many minutes |
| 🔁 **One conversation** | Requests are queued. Parallel sessions work but are serialized |
| 🎯 **Reliability** | The agent was not trained on this tool protocol. It usually follows it, but malformed replies are possible |
| 🔢 **Tokens** | `usage` and `count_tokens` are estimates (characters ÷ 4). Claude Code doesn't know the model and assumes a 200 K context window |

---

## 🔒 Security

> [!WARNING]
> **Everything the client sends goes to Instinct's operator.** With Claude Code that includes its system prompt, file paths and the contents of files it reads. Only use it on material you are willing to share with that agent.

> [!CAUTION]
> **A linked device syncs the whole account.** The bot only *acts* on one number, but WhatsApp still syncs the account's chats into the local session folder. Use a **dedicated number**, and when you are done, unlink the device and delete the session folder (`~/.wa-private-channel`).

- 🔐 The API binds to `127.0.0.1` only and requires a key (`x-api-key` or `Authorization: Bearer`).
- 🚧 The send guard refuses every recipient except `TARGET_PHONE` (see `test-guard.js`). It only protects code that goes through it.
- ✋ An agent that can run commands should get **approvals**, not blanket permissions. In non-interactive runs, allow only the exact commands a task needs.
- ⚠️ `whatsapp-web.js` is an **unofficial** client. WhatsApp does not allow bots on personal accounts, and the number can be banned.

---

## ⚖️ Disclaimer

> [!CAUTION]
> **Use at your own risk.** This project is provided "as is", for experimentation, without warranty of any kind. Using it carries real security and privacy risks, including the ones listed above. **Each user decides how to use it and is solely responsible for that use**, including compliance with WhatsApp's terms, the agent provider's terms and the law. **The author takes no responsibility** for any damage, data loss, data exposure, account bans or other consequences.

---

## 🧪 Tests

```powershell
npm test    # 35 tests against a simulated agent: nothing is sent on WhatsApp
```

| Suite | Covers |
|---|---|
| `test-api.js` | auth, end marker, files, timeouts, serialization |
| `test-sdk.mjs` | official SDKs, streaming, history, parallel sessions, image generation |
| `test-tools.mjs` | tool calling (Anthropic and OpenAI), local agent approvals, path guard |
| `test-extras.mjs` | parallel tool calls, images in tool results, `count_tokens` |
| `mock-server.mjs` | a simulated agent and request log, to see what a client such as Claude Code sends |

---

## 📁 Project layout

```
supervise.js        restarts the bot if WhatsApp drops
bot.js              WhatsApp client: one-number lock, inbox/outbox, catch-up polling
guard.js            the send guard
api.js              Anthropic + OpenAI compatible HTTP API (SSE, history, images)
tools.js            tool-calling protocol: compact schemas, parsing, canonical history
restore-format.js   files sent as .txt get their real extension back
send.js             send one message from the command line (bot stopped)
test-guard.js       check the send guard against the real account
mock-server.mjs     the API with a simulated agent, nothing goes to WhatsApp
agent.mjs           small local agent with per-change approvals
claude-wa.ps1       runs Claude Code with the WhatsApp agent as its model
claude-auto.ps1     your normal Claude Code with Instinct as offload + fallback
mod/instinct-switch the Switch to Instinct button and /instinct command
skills/             instinct-offload: when Claude should delegate to Instinct
mcp/                instinct-server.mjs (offload tools), a test MCP server, config example
examples/           SDK, streaming and image-generation examples
```

<div align="center">

MIT licensed · Not affiliated with Instinct, WhatsApp, Meta, Anthropic or OpenAI.

</div>
