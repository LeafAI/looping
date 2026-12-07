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

Queue messages, and the "first message in every new chat", can use these variables:

| Variable | Value |
| --- | --- |
| `{{round}}` | Number of the message being sent (1-based). |
| `{{index}}` | Position of the message in the queue (1-based). |
| `{{date}}` / `{{time}}` | Current date (`YYYY-MM-DD`) and time (`HH:MM:SS`). |
| `{{session}}` | ID of the current chat, read from the page URL (for example the UUID in `chatgpt.com/c/<id>`). |
| `{{lastSession}}` | ID of the chat before this one. In the first session it is the same as `{{session}}`. |

A brand-new chat has no ID until its first message is sent, because the site only assigns the `/c/<id>` URL then. So in the first message of a new chat `{{session}}` is empty and `{{lastSession}}` is the chat you just left, which is what a handoff prompt such as `Continue from chat {{lastSession}}` needs. From the next message on, `{{session}}` is the new chat's ID. The popup shows both IDs while a loop is running. Unknown IDs are replaced with an empty string, never left as `{{...}}`.

IDs are found automatically for ChatGPT, Claude, Grok, DeepSeek, Gemini and Kimi URLs, and for generic pages that have a UUID in the path or a `conversationId`-style query parameter. For any other URL shape, set **Session ID pattern** under Advanced to a regex; it runs on the URL path plus query and its first capture group is the ID (for example `/room-(\w+)`).

| Setting | Meaning |
| --- | --- |
| Wait after reply finishes | Seconds of idle (no stop button, no page activity) before the next message is sent. |
| Max rounds | Total messages sent before stopping. A round is one queue message sent. |
| Loop the queue | On: restart from the first message after the last one. Off: stop after the last message. |
| Open a new chat when the context is full | Detects "maximum length / conversation too long / start a new chat" notices and opens a fresh chat. |
| New chat every N rounds | Also rotate the chat proactively every N rounds. |
| Turn on thinking mode before sending | Off by default. Before a send, switches the site's thinking / reasoning mode on: the model picker on ChatGPT, the DeepThink button on DeepSeek, or Expert in Grok's model menu (Fast, Build and Auto do not count). Done once per chat session (a new chat starts with it off again). If the control cannot be found the loop keeps going without it, and the result is in the activity log. |
| Use the highest thinking level | Off by default, and only used while thinking mode is on. Picks the highest level the site offers (Heavy, or Extended on plans without it, on ChatGPT; Heavy on Grok, or Expert when Heavy says Requires SuperGrok). DeepSeek has no levels, so this has no effect there. |
| First message in every new chat | Optional handoff prompt sent first in each new chat. |
| Session ID pattern | Optional regex to extract the chat ID from the URL when auto-detection does not fit the site. |
| Extra "context full" phrases | One regex per line, for sites or languages not covered by the defaults. |

**Save as defaults** makes the current queue and settings the starting point for tabs you open later.

If you have typed text in the composer, Looping will not overwrite it. It waits until the composer is empty.

## Tests

```sh
bun install
bun run check      # syntax check of every source file
bun run test       # unit tests (jsdom), no browser needed
bun run coverage   # same, and fails below 80% line coverage
```

The unit tests load the real `src/*.js` files into a jsdom page with a faked `chrome` API and a ChatGPT-shaped page. They cover the config validation, site adapters, context-full detection, message sending and the whole loop engine (queue order, round limit, new chat on full context, stop and resume). CI runs the same commands.

## Zulip bot (optional)

Looping can listen to a **private Zulip channel + topic** for commands, answer them in the same place, and post notifications to a **separate channel + topic**. Nothing is contacted until you enable it.

### Set up

1. In Zulip, create a **generic bot** (Personal settings → Bots) and note its email and API key.
2. Create a private channel for it (for example `looping-private`) and **subscribe the bot to it**. A bot only receives messages from channels it is subscribed to.
3. Open the Looping popup and click **Zulip bot…** (or the extension's Options page). Fill in the server URL, bot email, API key, and the command channel and topic. Optionally set a notification channel and topic, and a list of allowed senders.
4. Click **Test connection**. It checks the sign-in and that the bot is subscribed to both channels, then **Save**. The browser asks for permission to contact your Zulip server the first time.

The server URL must be `https`; plain `http` is accepted only for `localhost`. The API key is stored in this browser profile only.

The bot posts "Looping bot is online" in the command topic once connected. It only reads the command topic, never other topics or channels, and ignores its own messages.

### Commands

Send these in the command topic. With one chat tab open no prefix is needed; with several, address one as `@label command` (labels are the site name, `chatgpt`, `chatgpt-2`, … or a name you set in the popup), or pick a default with `use <label>`.

| Command | What it does |
| --- | --- |
| `help` | List the commands. |
| `tabs` | List chat tabs with their state, round and last-seen time. |
| `status` | Detailed state of a tab: round, session, queue, next send, chat ID, recent log. |
| `queue` / `show <n>` | Show the queue, or one full message. |
| `add <text>` | Append a message. |
| `insert <n> <text>` | Insert a message at position n. |
| `edit <n> <text>` | Replace message n. |
| `remove <n>` · `move <from> <to>` · `clear` | Remove, reorder or empty the queue. |
| `replace` + lines | Replace the whole queue. Put the messages on the following lines, separated by a line containing only `---`. |
| `start` · `stop` | Start or stop the loop. |
| `send` | Send the next queued message now. |
| `newchat` | Open a new chat in the tab. |
| `reset` | Zero the round and session counters. |
| `refresh` | Reload the tab and keep looping. If the page is stuck (not answering at all), it is replaced by a fresh tab at the same URL and the queue, settings and label move across. |
| `snap` · `snap <selector>` | Bring the tab to the front and post a screenshot of what is visible, or of one element (see Snapshots below). Off until you tick **Allow snapshots**. |
| `newsession [clean]` | Fresh chat in the same tab with fresh counters. Plain `newsession` keeps the queue. With `clean` the queue is replaced by the messages that follow (same `---` format); `newsession clean` alone empties it. |
| `set <key> <value>` | Change `interval`, `rounds`, `persession`, `cycle`, `newchat`, `think`, `thinkmax` or `label`. |
| `use <label>` | Default tab for commands without `@label`. |

Examples:

```
@work add Summarise the failing tests
@work set interval 30
@work newsession clean
Review the open PRs
---
Draft release notes
```

Queue edits keep the loop on the right message: removing or inserting a message before the one that is next does not skip or repeat anything. If a tab's page is hung, queue edits are still applied directly to its stored queue and take effect when the page recovers.

### Snapshots

`snap` posts a screenshot of a chat tab to the command topic, so you can look at the page remotely.

```
snap                                  the whole visible area of the only tab
@work snap                            the visible area of the tab called "work"
snap #prompt-textarea                 just that element
snap last [data-message-author-role="assistant"]    the last matching element
```

- **The tab comes to the front and stays there.** The browser can only capture the tab that is on screen, so `snap` activates the tab and its window and leaves them that way; it does not switch back.
- **Only what is visible.** An element that is scrolled out of view is reported, not scrolled to, so your page is left exactly as it was. An element that is only partly visible is captured as far as it shows, and the reply says what percentage that was.
- **A selector matching several elements** uses the first, or the last with `snap last <selector>`; the reply says how many matched.
- The reply names the tab and image size and links the PNG, which is uploaded to your Zulip.
- The popup has a **Snapshot** button that saves a PNG of the current tab to your downloads, with no Zulip involved.

Snapshots are **opt-in**, because an image shows everything on screen, including your conversation, and it is uploaded to your Zulip. Tick **Allow snapshots** in the bot settings. The browser only lets an extension capture a tab when it holds the all-sites permission, so saving asks for that permission, and only if you tick the box. Without the permission or the tick, `snap` answers with an explanation and captures nothing.

Limits: the browser allows about two captures per second; very large images may exceed your Zulip's upload limit (the reply says so); and a minimised window cannot be captured.

### Notifications

Posted to the notification channel and topic (or the command topic if none is set), batched into one message per check:

- a loop **started**, **finished**, **stopped**, or **stopped with an error**
- a **new chat session** was opened (with the previous chat ID)
- a tab looks **hung** (its engine has not responded for the configured time, 180 s by default), and when it **recovers**
- a tab was **closed while running**
- optionally a **progress note** every N rounds

Turning the bot on does not announce tabs that were already running; only changes after that are reported.

### Security notes

- Anyone who can post in the command topic can control your tabs and see their queue. Use a private channel, and set **Allowed senders** to your own email for a second layer.
- Message text is only ever shown inside code fences or with backticks neutralised, so a queued message cannot ping people or inject Zulip markup into the bot's replies.
- The extension asks for access only to the Zulip server you enter (an optional permission, requested when you save).

### Limits

- The browser must be running. Chrome suspends extension background workers when idle; Looping keeps a 30-second alarm and a long-poll connection open to stay awake, but a sleeping laptop or a closed browser means the bot is offline until it wakes.
- A command takes effect within a few seconds. Replies longer than Zulip's limit are split into several messages.

## Test without a real chat site

`test/mock-chat.html` is a fake chat page with a configurable reply delay and context limit. An automated end-to-end check drives it through the real extension in Google Chrome:

```sh
node test/e2e.mjs                 # uses Google Chrome on macOS
node test/e2e.mjs /path/to/chrome # any Chromium-family binary
node test/e2e-zulip.mjs           # the Zulip bot, against a mock Zulip server
node test/e2e-snap.mjs            # the snap command: real capture, PNG size and pixel checks
```

The script loads the extension through the DevTools protocol (`Extensions.loadUnpacked`), because current Chrome releases ignore `--load-extension`. It then runs a loop with a 3-message queue against the mock page, forces a context-full notice, and checks the round limit and new-chat behaviour. It also exercises the popup's queue editing. `test/e2e-zulip.mjs` runs the same browser against `test/support/mock-zulip.mjs`, a small in-memory Zulip server, and drives the bot end to end: queue edits, start and finish notifications on a separate channel, `newsession clean`, replacing a genuinely hung tab, sender restrictions and event-queue expiry. It needs Node 22 or later.

## When a site changes its UI

Every site-specific selector lives in the `PROVIDERS` table in `src/adapters.js` (composer, send button, stop button, new-chat link). Context-full phrases are in `FULL_PATTERNS` in the same file. If a site stops working, patch those entries. You can also add phrases from the popup without touching code.

Thinking mode has its own `think` entry on a provider: `control` (the label of the composer button), `menus` (selectors of the buttons that open the picker), `enableItem` and `levelItem` (labels of the menu rows), and `levels`. It matches visible labels and ARIA state rather than class names, and ChatGPT's menus are opened with a full pointer sequence because they ignore a plain click. Grok has no separate thinking switch, so its entry is an `order` of model tiers (Fast, Build, Auto, Expert, Heavy) plus `thinkAt`, the first tier that thinks (Expert). Each pattern matches the start of the row's label, so a subtitle such as "Thinks hard" can sit on the same line. A row whose text matches `locked` (on Grok, "Requires SuperGrok") is never clicked; if every thinking tier is locked the loop says so once and sends anyway. A provider without a `think` entry is reported as unsupported in the log and the loop carries on. Turning thinking mode off later does not switch the site's thinking off; it only stops Looping from touching it.

To support a new site by default, add a provider entry and add its origin to `host_permissions` and `content_scripts.matches` in `manifest.json`.

## Layout

```
manifest.json
src/common.js      shared defaults, validation, templating
src/adapters.js    per-site DOM access, context-full detection, message sending
src/content.js     the loop engine (runs in each chat tab) and the on-page status pill
src/queue.js       pure queue/settings edits shared by the popup, the engine and the bot
src/sites.js       the supported chat sites
src/snapshot.js    selector checks, visible-area clipping and bitmap cropping for snapshots
src/bot/           Zulip bot: API client, command parser, handlers, notifier, polling loop
src/background.js  per-tab cleanup, toolbar badge, and the bot's lifecycle (alarms + long poll)
popup/             queue editor, settings and status UI
options/           Zulip bot settings page
test/              mock chat page and the end-to-end script
```

## Known limits

- The thinking-mode selectors are the most fragile part: the unit tests drive a faithful fake of the ChatGPT picker, the DeepSeek toggle and the Grok model menu, but the real pages can only be checked by hand, and they change their UI often. Try it on a throwaway chat first and read the activity log.
- Selectors for the built-in sites are best-effort. Only ChatGPT is the primary target, and none of the real sites have been exercised by the automated test, which uses the mock page and the generic mode.
- Chrome may throttle timers in background tabs. Looping keeps working, but the interval can drift. A tab that is discarded or put to sleep stops the loop until it is reloaded.
- A loop survives a page reload and the navigation that opens a new chat. It does not survive closing the tab or restarting the browser.
