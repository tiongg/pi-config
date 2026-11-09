# telegram-remote

Drive the current pi session from a Telegram forum group: one topic per
session. Messages typed into the topic are injected into the session,
results and intermediary pings are posted back, and (optionally) tool-call
approvals can be answered from the phone.

Two layers:

- `telegram.ts` - grammY transport (Bot instance, long polling, forum
  topics, HTML delivery, inline-keyboard questions). Zero pi imports.
- `index.ts` - bridge: maps this session onto one topicId, wires pi events
  outbound, injects inbound text via `pi.sendUserMessage()`.

## Setup

1. **Create a bot.** Talk to [@BotFather](https://t.me/BotFather), send
   `/newbot`, and copy the bot token (looks like
   `123456789:AAE...`).

2. **Create a forum group.** In Telegram, create a new group, then in its
   settings enable _Topics_ (this makes it a forum group with one topic
   per discussion thread).

3. **Add the bot to the group as admin.** The bot needs at least the
   _Manage Topics_ permission to create, delete, and check topics.

4. **Discover your ids.** Fill the token into the config file (below),
   restart pi, and run `/remote setup`. This starts a probe that prints
   every group message to the TUI as
   `chat_id: <id>, user_id: <id>, text: ...`. Send any message in the
   group; the printed `chat_id` is the forum group and `user_id` is you.
   Run `/remote setup` again to stop the probe.

5. **Fill in the config.** Copy `remote.config.example.json` to
   `config/remote.config.json` at the agent-dir root (the directory that
   contains `extensions/`; it is gitignored and live-mounted into
   containers by `pid`) and fill in:

   | Field                  | Meaning                                                                                                                                                                          |
   | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `botToken`             | Bot token from BotFather                                                                                                                                                         |
   | `chatId`               | The forum group's chat id (number or string; negative for groups)                                                                                                                |
   | `allowedUserIds`       | Telegram user ids allowed to talk to the session; **everyone else is ignored**                                                                                                   |
   | `notifyTools`          | Tool names that get an intermediary ping while running (default `["subagent"]`)                                                                                                  |
   | `relayPermissions`     | When `true`, approval prompts from gate extensions (e.g. auto-approve) are asked in the topic with Allow/Deny buttons **and** in the TUI at the same time; the first answer wins |
   | `permissionTimeoutMin` | Minutes before an unanswered approval prompt times out (and is denied)                                                                                                           |

6. **Connect.** Run `/remote on [label]` in pi. A topic named `label`
   (default: the session name) is created in the group and an activation
   note is posted. Done - messages in that topic drive the session.

## TUI commands

- `/remote on [label]` - connect this session to a Telegram topic
  (reconnects to the session's stored topic when it still exists)
- `/remote off` - stop and optionally delete the topic (asks first)
- `/remote status` - inactive / active (label, topic, uptime) /
  paused-with-topic-exists, plus poller ownership
- `/remote setup` - toggle the id-discovery probe (see setup step 4)

## Topic commands

- `/steer <text>` - steer the running agent (queued normally when idle)
- `/stop` - abort the current run
- `/status` - same info as `/remote status`
- `/help` - list these commands

Plain text is injected as a user message (prefixed `[tg] `); while the
agent is busy it is queued and acknowledged, and quoted with a `sent`
note when the agent picks it up. Media (photos, documents, voice,
stickers) is not supported yet.

## What gets sent to the topic

- Digest on every settled run: the last assistant message rendered as
  Telegram HTML (code, bold, links), with an italic `Done in 2m 14s - 12
tool calls` subtext at the bottom.
- One-liner pings for tools listed in `notifyTools`.
- Every TUI-typed user message, as a bold `TUI` header plus blockquote.
- `waiting for input in the TUI (...)` / `resumed` when a TUI dialog
  blocks the session.
- Approval prompts that a gate extension (auto-approve) escalates, as
  Allow/Deny button questions alongside the TUI confirm, when
  `relayPermissions` is on. Whichever side answers first decides; the
  loser is dismissed (buttons stripped with an "answered in the TUI"
  note, or the dialog closed). Tool calls the gate auto-accepts are never
  forwarded.

## Concurrency

Only **one poller per bot token** is allowed: Telegram rejects a second
`getUpdates` loop with a 409 Conflict. The extension guards this with a
lock file (`config/.telegram-remote.lock`, pid + timestamp, checked for
liveness and refreshed while polling) plus runtime conflict detection, so
`/remote on` fails loudly instead of competing. Run one remote session
per bot token; use a second bot (and config) for another machine.

## Delivery reliability

The bot never idles: it long-polls Telegram continuously, and the send
path distinguishes two failure kinds. Network-level failures (DNS,
connection resets, stale sockets after a host wake - grammY's
`HttpError`) get six attempts with exponential backoff up to 8s, since
Telegram was never reached and a retry at worst duplicates a
notification. API-level failures (`GrammyError`, e.g. the bot was kicked
from the group) keep the original three attempts with short linear
backoff. API calls time out after 90s so a black-holed connection fails
over into the retry loop instead of hanging.

## Security

- The allowlist (`allowedUserIds`) is enforced on messages, topic
  commands, and button taps. Non-allowlisted users get **no reply at
  all**; only a TUI audit line notes the attempt.
- Approvals relayed to Telegram are powerful - whoever taps Allow grants
  the tool call. Keep `allowedUserIds` tight, and set `relayPermissions`
  to `false` to keep approvals in the TUI only.
- The bot token lives in gitignored `config/remote.config.json`, never in
  `extensions/`.

## Behavior on shutdown

Quitting, reloading, or switching the session posts a pause note to the
topic and stops polling; the stored topic is kept. Resume the session and
run `/remote on` to reconnect - activation is never automatic.
