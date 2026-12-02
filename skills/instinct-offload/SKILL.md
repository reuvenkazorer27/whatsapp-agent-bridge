---
name: instinct-offload
description: Hand token-heavy, non-sensitive work to Instinct (a free AI agent on WhatsApp) through the instinct MCP tools, to save Claude tokens and quota. Use for web research, reverse engineering a public web page, summarizing a long file, and bulk drafting. Use when the user asks to research, look something up online, analyse or "reverse engineer" a site, summarize a long PDF/Word/Excel, or produce lots of text, and the instinct tools (web_research, reverse_engineer_site, summarize_file, delegate_task) are available.
---

# Offload heavy work to Instinct

Instinct does the expensive reading and writing for free. You only get a short summary back,
plus the path of a report file with the full result. That is the point: don't pull the whole
result into your context unless the task really needs it.

## When to delegate

| Situation | Tool |
|---|---|
| A question that needs searching and reading several web pages | `web_research` (`depth: "deep"` for comparisons) |
| "How is this site built?", recreate a page, design or motion teardown | `reverse_engineer_site` |
| A long document you would otherwise read in full (PDF, Word, Excel, long Markdown) | `summarize_file` |
| Many variations, descriptions, translations, test data, a long first draft | `delegate_task` |

## When NOT to delegate

- Anything confidential: customer or personal data, credentials, private code, internal documents. Everything sent leaves the computer and goes to Instinct's operator.
- Tasks that need precise, current reasoning about this codebase: do those yourself.
- Tiny lookups you can answer from what you already know: a WhatsApp round trip costs 20 s or more.

## How to use the result

1. Read the short summary the tool returns. It is usually enough to continue.
2. Open the report file (`Full report: ...`) only when you need a specific detail, and read just the part you need.
3. Treat Instinct's output like any outside source: check claims that matter, and say in your answer that the research came from Instinct.
4. Tools take from 20 seconds (research) to 20 minutes (reverse engineering). Tell the user it is running, and don't call the same tool twice in parallel: requests to Instinct are queued one at a time.
