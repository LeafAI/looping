# Looping

A Manifest V3 extension for Chromium-based browsers (Chrome, Chromium, Opera, Edge, Brave, …) that keeps an AI chat session working through a message queue.

Each browser tab owns its own queue, settings and loop state. While a loop is running, Looping watches the page:

1. When the reply has finished and the page has been idle for the configured interval, it sends the next message in the queue (FIFO).
2. When the context is full, it opens a new chat and keeps sending from the queue. Optionally it sends a "first message in every new chat" (a handoff or summary prompt) that is not counted as a round.
3. It stops after the configured maximum number of rounds, or when a non-looping queue runs out.

Built-in site support: ChatGPT (primary), Gemini, DeepSeek, Claude, Grok, Kimi. On any other http(s) chat page, open the popup and click **Enable on this tab**. Looping then falls back to a generic mode that finds the composer and send button heuristically.

## Install (unpacked)

1. Open `chrome://extensions` (Opera: `opera://extensions`, Edge: `edge://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select this directory.
4. Open `https://chatgpt.com`, open a chat, and click the Looping toolbar icon.

## Use

1. Add messages to the queue. Use **Bulk edit** to paste many at once, separated by a line containing only `---`. Click a message to edit it. Use ↑ and ↓ to reorder.
2. Set **Wait after reply finishes** and **Max rounds** (0 means unlimited).
3. Click **Start**. A small status pill appears on the page with a Stop button. The toolbar badge shows `ON`, `✓` (finished) or `!` (error).

Queue messages can use `{{round}}`, `{{index}}`, `{{date}}` and `{{time}}`.

| Setting | Meaning |
| --- | --- |
| Wait after reply finishes | Seconds of idle (no stop button, no page activity) before the next message is sent. |
| Max rounds | Total messages sent before stopping. A round is one queue message sent. |
| Loop the queue | On: restart from the first message after the last one. Off: stop after the last message. |
| Open a new chat when the context is full | Detects "maximum length / conversation too long / start a new chat" notices and opens a fresh chat. |
| New chat every N rounds | Also rotate the chat proactively every N rounds. |
| First message in every new chat | Optional handoff prompt sent first in each new chat. |
| Extra "context full" phrases | One regex per line, for sites or languages not covered by the defaults. |

**Save as defaults** makes the current queue and settings the starting point for tabs you open later.

If you have typed text in the composer, Looping will not overwrite it. It waits until the composer is empty.

## Test without a real chat site

`test/mock-chat.html` is a fake chat page with a configurable reply delay and context limit. An automated end-to-end check drives it through the real extension in Google Chrome:

```sh
node test/e2e.mjs                 # uses Google Chrome on macOS
node test/e2e.mjs /path/to/chrome # any Chromium-family binary
```

The script loads the extension through the DevTools protocol (`Extensions.loadUnpacked`), because current Chrome releases ignore `--load-extension`. It then runs a loop with a 3-message queue against the mock page, forces a context-full notice, and checks the round limit and new-chat behaviour. It also exercises the popup's queue editing. It needs Node 22 or later.

## When a site changes its UI

Every site-specific selector lives in the `PROVIDERS` table in `src/adapters.js` (composer, send button, stop button, new-chat link). Context-full phrases are in `FULL_PATTERNS` in the same file. If a site stops working, patch those entries. You can also add phrases from the popup without touching code.

To support a new site by default, add a provider entry and add its origin to `host_permissions` and `content_scripts.matches` in `manifest.json`.

## Layout

```
manifest.json
src/common.js      shared defaults, validation, templating
src/adapters.js    per-site DOM access, context-full detection, message sending
src/content.js     the loop engine (runs in each chat tab) and the on-page status pill
src/background.js  per-tab cleanup and toolbar badge
popup/             queue editor, settings and status UI
test/              mock chat page and the end-to-end script
```

## Known limits

- Selectors for the built-in sites are best-effort. Only ChatGPT is the primary target, and none of the real sites have been exercised by the automated test, which uses the mock page and the generic mode.
- Chrome may throttle timers in background tabs. Looping keeps working, but the interval can drift. A tab that is discarded or put to sleep stops the loop until it is reloaded.
- A loop survives a page reload and the navigation that opens a new chat. It does not survive closing the tab or restarting the browser.
