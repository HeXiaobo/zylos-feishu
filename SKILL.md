---
name: feishu
version: 0.5.6
description: >-
  Feishu (飞书, China) channel, WebSocket or webhook mode. Use to reply to or
  send messages and media to Feishu users or groups, manage DM or group access,
  configure the bot, troubleshoot WebSocket or webhook issues, or operate Feishu
  via the bundled lark-cli: docs, sheets, slides, Base, calendar, tasks, mail,
  drive, wiki, OKR, approval, attendance, video meetings, minutes, Miaoda/Spark
  apps, OpenAPI.
type: communication
engines: {
  # zylos: ">=X.Y.Z"  # Set the verified Core minimum before release.
}

c4:
  delivery: stdin

c4_capabilities:
  attachments: true

lifecycle:
  npm: true
  service:
    type: pm2
    name: zylos-feishu
    entry: src/index.js
  data_dir: ~/zylos/components/feishu
  hooks:
    post-install: hooks/post-install.js
    pre-upgrade: hooks/pre-upgrade.js
    post-upgrade: hooks/post-upgrade.js
  preserve:
    - config.json
    - .env
    - data/

upgrade:
  repo: HeXiaobo/zylos-feishu
  branch: main

config:
  required:
    - name: FEISHU_APP_ID
      description: "App ID (open.feishu.cn/app -> Credentials)"
    - name: FEISHU_APP_SECRET
      description: "App Secret (same page as App ID)"
      sensitive: true

next-steps: "BEFORE starting the service: 1) Ask user which connection mode to use: 'websocket' (Feishu SDK long connection, simpler setup) or 'webhook' (HTTP webhook, requires public URL). Write choice to connection_mode in ~/zylos/components/feishu/config.json. 2) If WEBHOOK mode: a) verification_token is REQUIRED — ask user to get it from open.feishu.cn/app Event Subscriptions page, write to config.bot.verification_token. b) encrypt_key is optional — if user provides it, write to config.bot.encrypt_key. c) Read domain from ~/zylos/.zylos/config.json and tell user to set Request URL: https://{domain}/feishu/webhook in Event Subscriptions. 3) If WEBSOCKET mode: tell user to go to open.feishu.cn/app Event Subscriptions and select long connection (长连接) mode. No webhook URL or verification token needed. 4) Both modes: user must enable Bot capability and subscribe to im.message.receive_v1 event. 5) Start the service (pm2 restart zylos-feishu)."

bin:
  lark-cli: node_modules/@larksuite/cli/scripts/run.js

sandbox:
  persistent_home: true  # lark-cli keeps its user login in HOME
  env:
    - FEISHU_APP_ID
    - FEISHU_APP_SECRET
    - FEISHU_LANG
  domains:
    - open.feishu.cn
    - "*.feishu.cn"
    - github.com
    - objects.githubusercontent.com
    - release-assets.githubusercontent.com
    - registry.npmmirror.com
    - cdn.npmmirror.com
  public_web:
    routes: [/feishu/webhook]

http_routes:
  - path: /feishu/webhook
    type: reverse_proxy
    target: localhost:3458
    strip_prefix: /feishu

dependencies:
  - comm-bridge
---

# Feishu

Feishu communication channel for zylos.

Depends on: comm-bridge (C4 message routing).

## Running lark-cli

- If `zylos component --help` lists `exec`, use `zylos component exec feishu -- lark-cli --profile feishu …` in both Host and Sandbox mode. For each `lark-cli` example below, prepend `zylos component exec feishu --` and keep the original arguments.
- On older Core without `component exec` (Host only), run `lark-cli --profile feishu …` directly.

Use the same rule for command examples returned by `skills list` and `skills read`. Include `--profile feishu` in every invocation.

## Bundled Capability Modules (lark-cli)

The component includes lark-cli with its capability modules. Use `lark-cli --profile feishu skills list` to discover modules and `lark-cli --profile feishu skills read <module>` to read their instructions before invoking commands.

- Install and upgrade hooks verify the component-owned CLI and synchronize App credentials when available.

A fresh sandbox install skips lark-cli credential sync until the owner approves the App ID and Secret in `sandbox.env`. After approval, the service and lifecycle hooks can read the projected values. A later upgrade or a credential sync rerun in the sandbox can use them.

Sandbox hooks configure lark-cli in the component's sandbox HOME. Login state survives between sandbox runs only if that HOME is persistent. [Credential migration follow-up](https://github.com/zylos-ai/zylos-feishu/issues/63)

After switching between Host and Sandbox, the service adds this component's lark-cli app profile at startup if it is missing. If lark-cli still reports that it is unconfigured, restart the service with `pm2 restart zylos-feishu`. Sign in again in the new mode with `lark-cli --profile feishu auth login` if you need user access there.

**Identity (`--as bot` vs `--as user`)**:

> ⚠️ **Prefer user identity for content operations.** When querying or editing documents, wiki / knowledge bases, drive files, sheets, or Base via lark-cli, default to `--as user` (OAuth-authorized; the refresh token rotates automatically, with expiry defined by the auth response). Rationale: user-owned content generally requires user identity — the bot identity only sees resources accessible to the bot or its app (bot scopes are granted in the developer console), so bot-identity queries against a user's content typically return empty results. This is a default, not a blanket rule: sub-skills define legitimate bot paths (e.g. Wiki app-owned spaces and bot node creation, Drive version operations, Base bot create/copy and single bot retry), and the target sub-skill's identity guidance takes precedence over this note. Bot identity remains appropriate for IM messaging operations.

- `--as bot` works out of the box for app/tenant-level operations (IM messaging, contacts, events). No extra login needed.
- `--as user` is the default for content operations (docs, wiki, drive, sheets, Base — see note above) and is required for surfaces tied to a real user's data (calendar, mail-write, tasks, attendance, OKR, minutes, VC-agent). If lark-cli reports `<domain>_user_login_required`, start device authorization.

**Device authorization**

1. Run `lark-cli --profile feishu auth login --domain <name> --no-wait --json` to authorize a domain. For specific missing permissions, use `lark-cli --profile feishu auth login --scope "<scope1> <scope2>" --no-wait --json`.
2. Generate a QR code with `lark-cli --profile feishu auth qrcode "<verification_url>" --output <qr.png>`. Send the authorization URL and QR code to the user.
3. After the user confirms authorization, run `lark-cli --profile feishu auth login --device-code <device_code>` using the code returned in step 1.

**Permission fallback strategy**:
When an operation fails due to missing scope (`missing_scope` / `unauthorized` error):
1. **Retry with `--as user`** — bot identity has limited scopes; user identity often has broader access. If the bot call fails, retry the same command with `--as user` before giving up.
2. **If user auth also lacks the scope**, initiate a re-authorization flow. Present the user with two options:
   - **Minimum permissions** — only the scope(s) required for the current operation: `lark-cli --profile feishu auth login --scope "<missing_scope_1> <missing_scope_2>" --no-wait --json`
   - **Full permissions** — authorize all available scopes at once: `lark-cli --profile feishu auth login --domain all --no-wait --json`
3. Use `--no-wait --json` to get the device flow URL, generate a QR code (`lark-cli --profile feishu auth qrcode`), and send both to the user. After the user confirms, complete with `lark-cli --profile feishu auth login --device-code <code>`.
4. Do NOT silently fail or tell the user "permission not available" — always offer the re-authorization path.
5. **All `auth login` invocations MUST include `--profile feishu`** to ensure credentials land in the correct named profile, especially when zylos-lark is also installed on the same machine.

### Module Index

Use the module names below with `lark-cli --profile feishu skills read <module>`.

#### Messaging & people
| Module | Use when… |
|---|---|
| `lark-im` | Send/search messages, manage groups and members, upload/download media (chunked for large files) |
| `lark-contact` | Resolve names/emails ↔ open_ids; look up department / contact info |

#### Docs & drive
| Module | Use when… |
|---|---|
| `lark-doc` | Lark Docs v2: create / fetch / update (DocxXML or Markdown); search Drive |
| `lark-sheets` | Spreadsheets: create, read/write cells, append rows, find |
| `lark-slides` | Presentations: create, read, page/element ops (XML protocol) |
| `lark-markdown` | Markdown file create / read / upload / edit |
| `lark-drive` | Drive files & folders: upload, download, copy, move, metadata |
| `lark-wiki` | Wiki: spaces, members, node hierarchy |
| `lark-whiteboard` | Whiteboards: query, export preview image, DSL edits |

#### Productivity
| Module | Use when… |
|---|---|
| `lark-base` | Base (multi-dim tables): search base, tables, fields, records, views, dashboards, forms, roles |
| `lark-calendar` | Calendar events: agenda, create, update, delete, attendees, reminders |
| `lark-task` | Task lists, subtasks, collaborators, status |
| `lark-mail` | Mail: draft / send / reply / forward / search; drafts, folders, labels, contacts, attachments, rules |

#### HR / workflow
| Module | Use when… |
|---|---|
| `lark-approval` | Approval instances and tasks |
| `lark-attendance` | Personal attendance / clock-in records |
| `lark-okr` | OKR cycles, objectives, key results, alignment, metrics |

#### Meetings & A/V
| Module | Use when… |
|---|---|
| `lark-vc` | Video conferencing history, meeting summaries (notes/todos/chapters/transcripts), participant snapshots |
| `lark-vc-agent` | Have the bot join/leave a live meeting on the user's behalf; consume real-time events |
| `lark-minutes` | Minutes: list, basic info, transcripts, AI summaries |
| `lark-note` | Meeting notes (纪要): query note detail by note_id, get note_doc_token / verbatim_doc_token, read unified transcripts |

#### Apps & low-code
| Module | Use when… |
|---|---|
| `lark-apps` | Miaoda/Spark apps: create, publish HTML sites, local full-stack dev, cloud-based generation, DB ops, release management |

#### Workflows & platform
| Module | Use when… |
|---|---|
| `lark-workflow-meeting-summary` | Roll up meeting minutes over a time range |
| `lark-workflow-standup-report` | Orchestrate calendar + task into a standup summary |
| `lark-event` | Subscribe / consume real-time events as NDJSON streams |
| `lark-openapi-explorer` | Discover native OpenAPI endpoints not yet wrapped by CLI shortcuts |
| `lark-skill-maker` | Author new sub-skills wrapping lark-cli (atomic APIs or multi-step flows) |
| `lark-shared` | Shared utilities / types referenced by other modules (rarely invoked directly) |

### Loading Convention

Before running `lark-cli --profile feishu <module> <subcmd>`:

1. Run `lark-cli --profile feishu skills list` and `lark-cli --profile feishu skills read <module>` to confirm exact subcommands, flags, and required vs. optional args.
2. If the module instructions reference additional documents under `references/`, read each relevant document with `lark-cli --profile feishu skills read <module> references/<file>`.
3. Run the command with `--profile feishu`: `lark-cli --profile feishu <module> <subcmd> ...`.

The `--profile feishu` flag selects this component's credentials. Always include it — without it, lark-cli uses whichever profile is active, which may belong to zylos-lark if both are installed.

Skipping step 1 risks calling wrong subcommand names or missing required flags — `lark-cli` is feature-rich and each module covers dozens of subcommands.

## Sending Messages

For a proactive send (not a reply), use `<chat_id>|type:p2p` for a private chat
and `<chat_id>|type:group` for a group. The type tells a multi-session Core which
conversation the message belongs to. The message is still sent as a plain
message to the chat (no reply/quote), as with a bare `<chat_id>`, which also
still works (see [Session Groups](#session-groups-multi-session-core)).
To reply, use the `reply via` path exactly as given.
Send attachments per the comm-bridge rules.

```bash
# Via C4 bridge (standard path — always use stdin form)
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "feishu" "<chat_id>|type:p2p"
Hello!
EOF

# Send image to a group
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "feishu" "<chat_id>|type:group"
[MEDIA:image]/path/to/image.png
EOF

# Send file
cat <<'EOF' | node ~/zylos/.claude/skills/comm-bridge/scripts/c4-send.js "feishu" "<chat_id>|type:p2p"
[MEDIA:file]/path/to/file.pdf
EOF
```

> ⚠️ `[MEDIA:...]` must be the only content in the message. Send text and media as separate calls.

Direct send (bypasses C4 logging, for testing only):
```bash
node ~/zylos/.claude/skills/feishu/scripts/send.js <chat_id> "Hello!"
```

### CLI Commands

```bash
# Test authentication
npm run cli test

# Send messages
npm run cli send-group oc_xxx "Hello"

# Documents
npm run cli doc <doc_id>
npm run cli sheet-read <token> <range>

# Calendar
npm run cli calendar --days 7

# Groups
npm run cli chats
```

## Admin CLI

Manage bot configuration via `admin.js`:

```bash
ADM="node ~/zylos/.claude/skills/feishu/src/admin.js"

# General
$ADM show                                    # Show full config (encrypt_key / verification_token masked)
$ADM show-owner                              # Show current owner
$ADM help                                    # Show all commands

# DM Access Control
$ADM set-dm-policy <open|allowlist|owner>     # Set DM policy
$ADM list-dm-allow                            # Show DM policy + allowFrom list
$ADM add-dm-allow <user_id_or_open_id>        # Add user to dmAllowFrom
$ADM remove-dm-allow <user_id_or_open_id>     # Remove user from dmAllowFrom

# Group Management
$ADM list-groups                              # List all configured groups
$ADM add-group <chat_id> <name> [mode]        # Add group (mode: mention|smart)
$ADM remove-group <chat_id>                   # Remove a group
$ADM set-group-policy <disabled|allowlist|open>  # Set group policy
$ADM set-group-allowfrom <chat_id> <id1,id2>  # Set per-group allowed senders
$ADM set-group-history-limit <chat_id> <n>    # Set per-group context message limit
$ADM migrate-groups                           # Migrate legacy group config to new format

# Legacy aliases (backward-compatible, map to commands above)
# list-allowed-groups, add-allowed-group, remove-allowed-group → list-groups, add-group, remove-group
# list-smart-groups, add-smart-group, remove-smart-group → list-groups, add-group, remove-group
# enable-group-whitelist, disable-group-whitelist → set-group-policy allowlist|open
# list-whitelist, add-whitelist, remove-whitelist → list-dm-allow, add-dm-allow, remove-dm-allow
# enable-whitelist, disable-whitelist → set-dm-policy allowlist|open
```

After changes, restart: `pm2 restart zylos-feishu`

## Receiving Messages

Older clients may send incoming files and their accompanying text as two separate messages.

## Downloading Media by Resource Key

In smart group mode, images and files sent without @mention are logged with
metadata only (image_key/file_key). Use `download.js` to fetch them on demand:

```bash
# Download image
node ~/zylos/.claude/skills/feishu/scripts/download.js image <message_id> <image_key>

# Download file
node ~/zylos/.claude/skills/feishu/scripts/download.js file <message_id> <file_key> [filename]

# Examples:
node ~/zylos/.claude/skills/feishu/scripts/download.js image om_xxx img_v3_xxx
node ~/zylos/.claude/skills/feishu/scripts/download.js file om_xxx file_v3_xxx report.pdf
```

The keys come from context messages like `[image, image_key: xxx, msg_id: xxx]`
or `[file: name.pdf, file_key: xxx, msg_id: xxx]`.

Output: local file path on success, error message on failure.

## Config Location

- Config: `~/zylos/components/feishu/config.json`
- Logs: `~/zylos/components/feishu/logs/`
- Media: `~/zylos/components/feishu/media/`

## Feishu Setup

### 1. Credentials

On the host, set these variables in `ZYLOS_DIR/.env` (default `~/zylos/.env`). For sandbox operation, the owner must approve both names in `sandbox.env` so Core can project them into the service environment.

```bash
FEISHU_APP_ID=your_app_id
FEISHU_APP_SECRET=your_app_secret
```

Get App ID and App Secret from your app's Credentials page:
- Feishu: [open.feishu.cn/app](https://open.feishu.cn/app)

### 2. Connection Mode

Choose a connection mode in `~/zylos/components/feishu/config.json`:

```json
{
  "connection_mode": "websocket"
}
```

| Mode | How it works | Pros | Cons |
|------|-------------|------|------|
| `websocket` | SDK WSClient long connection to Feishu servers | No public URL needed, simpler setup | Requires SDK support |
| `webhook` | HTTP server receives POST events from Feishu | Standard HTTP, works everywhere | Requires public URL + Caddy route |

### 3. Console Configuration

In the Feishu developer console ([open.feishu.cn/app](https://open.feishu.cn/app)):

**Both modes:**
1. Enable **Bot** capability (添加应用能力 -> 机器人)
2. Subscribe to event: `im.message.receive_v1`
3. To enable owner-invited group auto-allowlisting, also subscribe to `im.chat.member.bot.added_v1`. This feature is off by default and is controlled by `message.autoAllowOwnerInvitedGroups`.

**WebSocket mode:**
3. In Event Subscriptions, select **长连接** (long connection) mode
4. No Request URL or verification token needed

**Webhook mode:**
3. In Event Subscriptions, select **webhook** mode
4. Set Request URL: `https://<your-domain>/feishu/webhook`
5. Copy the **Verification Token** (required) and save to config:
   ```json
   {
     "bot": {
       "verification_token": "your_token_from_console"
     }
   }
   ```
6. Optionally copy the **Encrypt Key** for payload encryption:
   ```json
   {
     "bot": {
       "verification_token": "your_token",
       "encrypt_key": "your_encrypt_key"
     }
   }
   ```

### Cloudflare Users (Webhook mode)

If your domain is behind Cloudflare proxy with Flexible SSL mode, Caddy's automatic HTTPS will cause a redirect loop. Options:

1. **Change Cloudflare SSL to Full**: In Cloudflare dashboard -> SSL/TLS -> set mode to "Full" (recommended)
2. **Use HTTP mode**: Run `zylos config set protocol http` (automatically updates Caddyfile and reloads Caddy)

## Owner

First user to send a private message becomes the owner (primary partner).
Owner always bypasses all access checks (DM and group) regardless of policy settings.

Owner info stored in config.json:
```json
{
  "owner": {
    "bound": true,
    "user_id": "xxx",
    "open_id": "ou_xxx",
    "name": "Howard"
  }
}
```

## Access Control

### Permission Flow

DM and group access are controlled by **independent** top-level policies:

```json
{
  "dmPolicy": "owner",        // "open" | "allowlist" | "owner"
  "dmAllowFrom": ["ou_xxx"],  // used when dmPolicy = "allowlist"
  "groupPolicy": "allowlist", // "open" | "allowlist" | "disabled"
  "groups": { ... }           // per-group config (used when groupPolicy = "allowlist")
}
```

**Private DM (dmPolicy):**
1. Owner? → always allowed
2. `dmPolicy` = `open`? → anyone can DM
3. `dmPolicy` = `owner`? → only owner can DM
4. `dmPolicy` = `allowlist`? → check `dmAllowFrom` list; not in list → dropped

**Group message (groupPolicy):**
1. `groupPolicy` = `disabled`? → all group messages dropped
2. `groupPolicy` = `open`? → respond to @mentions from any group
3. `groupPolicy` = `allowlist`? → only configured groups; unlisted groups → only owner passes, others dropped silently
4. Per-group `allowFrom` set? → only listed senders pass (owner always bypasses)
5. Smart group (mode: `smart`)? → receive all messages, no @mention needed
6. Not smart? → only @mentions are processed, other messages are logged only

**Key points:**
- Owner always bypasses all access checks
- `dmPolicy` and `groupPolicy` are fully independent — changing one never affects the other
- Group access is controlled by `groupPolicy` + `groups` config + per-group `allowFrom`
- No user-level whitelist for groups; use per-group `allowFrom` if you need to restrict specific senders

### Groups Config Format

Groups are stored in a map keyed by `chat_id`:

```json
{
  "groupPolicy": "allowlist",
  "groups": {
    "oc_xxx": {
      "name": "研发群",
      "mode": "mention",
      "requireMention": true,
      "allowFrom": [],
      "historyLimit": 10,
      "added_at": "2026-01-01T00:00:00Z"
    },
    "oc_zzz": {
      "name": "核心群",
      "mode": "smart",
      "requireMention": false
    }
  }
}
```

- `mode`: `"mention"` (respond to @mentions only) or `"smart"` (receive all messages)
- `allowFrom`: Optional list of user_id/open_id. Empty = all group members allowed. `"*"` = wildcard.
- `historyLimit`: Optional per-group context message limit (overrides `message.context_messages`)

### Markdown Card

Outgoing messages can be rendered as interactive cards with proper markdown formatting (code blocks, tables, headers, etc.):

```json
{
  "message": {
    "useMarkdownCard": true,
    "cardMode": "always",
    "autoAllowOwnerInvitedGroups": false
  }
}
```

`useMarkdownCard` defaults to `true`. `cardMode` defaults to markdown detection: missing or any value other than `always` sends markdown text as a card and plain text normally. Set `cardMode` to `always` to send all text as cards. When `useMarkdownCard` is `false`, text always uses plain messages regardless of `cardMode`. Card send failures fall back to plain text.

`autoAllowOwnerInvitedGroups` defaults to `false`. Set it to `true` to automatically add a group in mention mode when the bound owner invites this bot. The app ID must match, and an existing group entry is left unchanged. Subscribe to `im.chat.member.bot.added_v1` in the Feishu developer console for either connection mode. The feature does not change config while disabled.

## Session Groups (multi-session Core)

With a zylos-core that supports multi-session, each inbound message carries a
session group, so every DM, group and group topic gets its own conversation
thread. Replies still go through the same `reply via` path; nothing changes on
the sending side (`scripts/send.js` and the endpoint format are unchanged).
WebSocket and webhook mode use the same rules.

| Conversation | Endpoint | Session group | Example |
|---|---|---|---|
| Private chat | `<chat_id>\|type:p2p...` | `dm-<chat_id>` | `dm-oc_0123456789abcdef0123456789abcdef` |
| Group (incl. quote/reply chains) | `<chat_id>\|type:group...` without `thread:` | `group-<chat_id>` | `group-oc_fedcba9876543210fedcba9876543210` |
| Group topic | `<chat_id>\|type:group...\|thread:<thread_id>` | `group-<chat_id>:topic-<thread_id>` | `group-oc_fedcba9876543210fedcba9876543210:topic-omt_0a1b2c3d4e5f6a7b` |

Core adds the `feishu:` namespace (e.g. `feishu:dm-oc_...`).

- These rules are fixed. Group names are Core's memory keys, so changing them
  would need a migration together with Core.
- Every group message with a `thread_id` gets its own topic group, in ordinary
  groups and topic groups alike. Quote/reply chains without a `thread_id` stay in
  the group. Threads inside a private chat are not split: one group per DM.
- Per-message endpoint parts (`msg`, `root`, `parent`) never affect the group.
- Ids are used verbatim, never truncated or hashed. On a multi-session Core, an
  endpoint that cannot be mapped (no or unknown `type:`, unexpected characters,
  name over 95 characters) is not sent to Core; the user is asked to try again
  later. It never falls back to the overall group. On an older Core no group is
  derived at all, so such an endpoint is sent exactly as before.
- The group is passed only if the installed Core lists `--session-group` in
  `c4-receive-options.json` (re-read on every message, so no restart is needed
  after a Core upgrade). Older Cores receive exactly the same arguments as before.
- If Core rejects a message, Core's raw text goes only to the component log. The
  user gets "Sorry, I couldn't take this message right now. Please try again
  later." when Core says nothing was stored, and "Sorry, this message may not
  have reached me. If you don't get a reply in a few minutes, please send it
  again." when Core cannot say or the outcome is unknown. In a private chat the
  notice is a plain message (not a quoted reply), so it shows in the chat view.
  If Core reports the message as already stored, nothing is sent and the typing
  indicator is cleared. A rejected message is never resent without its group.
  c4-receive is killed after 35s; a timeout counts as an unknown outcome (the
  "may not have reached me" notice, never resent). It is retried (once, after
  2s) only when the process could not be started at all. Smart-mode messages
  without an @mention are handled the same way.
- The group context cursor moves only after Core confirms the message (accepted,
  or rejected after storing it). If Core answers with either notice above, or
  the service stops before Core answers, the cursor stays put and the next
  handled message in that group still includes the one that did not get through
  as context.

Look up the session group for an endpoint:

```bash
node ~/zylos/.claude/skills/feishu/scripts/session-group.js "<endpoint>"
# prints e.g. group-oc_xxx:topic-omt_yyy (without "feishu:"), exit 0
```

An endpoint with `|type:` (the `reply via` value, or `<chat_id>|type:p2p` /
`<chat_id>|type:group` for proactive sends) is mapped directly. A bare
`<chat_id>` is resolved to `dm-<chat_id>` or `group-<chat_id>` (never a topic):

- First from a local cache, `~/zylos/components/feishu/chat-type-cache.json`
  (chat id -> `p2p`/`group`). The service records every inbound message's chat
  type there, and the script records each successful lookup. A missing or
  corrupt file counts as empty.
- On a cache miss, from Feishu `im.chat.get` (`chat_mode`: `p2p` -> DM,
  `group`/`topic` -> group), with a 4s timeout so it fails cleanly before Core's
  6.5s limit for this query.
- If the lookup fails (API error, timeout, unknown `chat_mode`), it prints an
  error to stderr and exits 1 with empty stdout; nothing is guessed. Wrong
  argument count or an unmappable endpoint also exits 1 with empty stdout.

`mention.auto_at_names` is an optional string array of names eligible for automatic real @ in group messages. It defaults to `[]` (disabled). The sender checks each line's start, allowing leading whitespace: it adds @ when a configured name is followed immediately by `，`, `,`, `：` or `:`, or when the line starts with `请`, `麻烦` or `辛苦` followed by the name. It ignores names elsewhere in the line, quoted lines and code blocks. A single-character alias is ignored when a Han character follows it. Each configured person gets at most one added @ per message, across aliases; an existing real @ prevents another one.

## Group Context

When responding to @mentions in groups, the bot includes recent message context
so Claude understands the conversation. Context is retrieved from logged messages
since the last group message the agent received (the group cursor in
`group-cursors.json`), capped at `context_messages`. The cursor only moves after
Core confirms delivery, so a message that was not delivered (try-later or
may-not-have-reached-me notice, or a restart before Core answered) is still
included as context with the next handled message in that group.

Configuration in `config.json`:
```json
{
  "message": {
    "context_messages": 10
  }
}
```

Message logs are stored in `~/zylos/components/feishu/logs/<chat_id>.log`.

### Group @mentions ignored (bot identity unknown)

Group @mention detection needs the bot's own `open_id`. It is fetched once at startup (`getBotInfo`) and cached in `config.json` as `bot.open_id` + `bot.app_id`; later starts use the cache immediately (ignored if `bot.app_id` differs from `FEISHU_APP_ID`). If the startup fetch fails and there is no usable cache, the first received message triggers exactly one more fetch; there are no further retries. While the identity is unknown, `[feishu] ERROR bot identity unknown ...` is logged every 10 minutes (`pm2 logs zylos-feishu`); in webhook mode `curl -s localhost:3458/health` also shows `botIdentity.status: "unknown"` (otherwise `cached` / `fetched`). Fix the network or credentials, then `pm2 restart zylos-feishu`.

## Service Management

```bash
pm2 status zylos-feishu
pm2 logs zylos-feishu
pm2 restart zylos-feishu
```
