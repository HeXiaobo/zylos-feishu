# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.3] - 2026-12-17

### Fixed
- **Feishu API and media requests work behind the sandbox proxy** (#69,
  fixes #68). `axios` is upgraded to 1.22.0 and an `overrides` entry makes
  the Feishu SDK share the same copy, so HTTPS requests through a proxy use
  CONNECT instead of being rejected by the sandbox gateway. When no
  component proxy is configured, `getProxyConfig()` now returns `undefined`
  instead of `false`, so axios uses the environment proxy; a configured
  component proxy still takes precedence.
- **The WebSocket connection works behind the sandbox proxy** (#70, fixes
  #68). When `NODE_USE_ENV_PROXY=1` (the sandbox switch), `WSClient` gets an
  `https.Agent` built with `proxyEnv`, so the WebSocket handshake and
  reconnects go through the proxy. Outside the sandbox, and in webhook
  mode, nothing changes.

### Upgrade notes
- **Hosts that set `HTTPS_PROXY`:** media requests (image and file upload
  and download) now go through that proxy, unless `NO_PROXY` excludes the
  Feishu hosts or a component proxy is configured. Before 0.4.3 they ignored
  the environment proxy and connected directly.

## [0.4.2] - 2026-12-15

### Changed
- **Shorter SKILL.md description** (#66). The description now carries only
  when to use the skill and what it covers (953 → 404 bytes) and names every
  bundled lark-cli module; the operating details stay in the skill body. Less
  of every session's context goes to this skill before it is loaded.

### Fixed
- **Data paths follow `ZYLOS_DIR`** (#61). The data directory resolves to
  `ZYLOS_DIR/components/feishu`, falling back to `~/zylos/components/feishu`
  as before; reads, saves, the config watcher, the install/upgrade hooks and
  the standalone PM2 working directory and logs all use it. The setup hint
  looks up the domain under the same root. Tests set their own `ZYLOS_DIR`
  so they no longer touch a real installation (#62).
- **App credentials load from the Zylos environment** (#65). The service,
  hooks and scripts read `FEISHU_APP_ID` / `FEISHU_APP_SECRET` from
  `ZYLOS_DIR/.env`, falling back to `~/zylos/.env`; variables already set in
  the process environment take precedence. SKILL.md declares both variables
  so a sandboxed install can have them projected once the owner approves
  them in `sandbox.env`.

### Fixed
- **Replies to a DM sent inside a topic thread now land in that thread.**
  Previously every p2p reply was a base send, so when a user opened a topic
  thread in the DM and asked there, the answer showed up in the main DM view
  instead of the thread. When the endpoint carries `thread:`, text, card,
  image and file replies now go to `parent || root` with
  `reply_in_thread: true`. DMs without `thread:` are unchanged (base send).
  Group replies whose endpoint carries `thread:` now also send
  `reply_in_thread: true` (they already target a message in that thread).
  Reject and media-download error notices for a message sent inside a DM
  topic also go into that topic (DMs without a topic still base-send).
  Same fix as zylos-lark#118.

## [0.4.1] - 2026-11-17

### Added
- Add a WebSocket `card.action.trigger` handler with an authenticated loopback bridge, explicit app/message/chat/operator allowlists, and validated toast responses; disabled by default (#112).
- Add independent `c4.replyReceipts` and `c4.smartNoMentionSilent` configuration switches for native reply receipts and silent unmentioned smart-group messages; both disabled by default (#113).

### Added
- **`[MEDIA:card]` sends a prepared Feishu card 2.0 file through C4.**
  `scripts/send.js` now accepts `[MEDIA:card]<absolute path>`, the third media
  type beside image and file, so an agent that generated a card JSON document
  can send it without turning it into a file attachment. The reader
  (`src/lib/card-send.js`) requires an absolute path to a regular file, valid
  JSON whose top level is an object, `"schema": "2.0"`, and a `body` object;
  templates and old 1.0 cards are rejected.
  - The 30 KB Feishu request-body limit is enforced on the exact payload being
    sent (`{receive_id, msg_type, content}` for a new message,
    `{msg_type, content}` for a reply), counted in UTF-8 bytes, so CJK text is
    measured at 3 bytes per character. Oversize is
    `ERR_CARD_TOO_LARGE: <bytes>/<limit>`.
  - Routing reuses `chooseReplyTarget` and the image/file fallback chain
    (reply target → thread root when parent ≠ root → direct chat send). Every
    attempt is still an `interactive` card; failures report
    `ERR_CARD_SEND: <code> <msg>` and exit 1. The card path never degrades to
    text, never truncates, and is not affected by `useMarkdownCard`.
  - Success prints `[feishu] card sent message_id=<om_…> via=<reply|reply-root|send>`
    and records `[sent card] <summary>` (summary from `config.summary.content`,
    else the header title, else `card`).
  - The `[MEDIA:card]` prefix is recognized before the generic media regex and
    before the text branch, so a missing or empty path fails with
    `ERR_CARD_PATH` and a path containing a newline is read as a path; neither
    can fall back to sending the directive as literal text.
  - Send wrappers keep Feishu's `code`/`msg` from an HTTP error response, so a
    rejected card reports `ERR_CARD_SEND: 230099 <msg>` instead of only
    `Request failed with status code 400`.

### Changed
- **Feishu business tools install independently of the messaging component.**
  `hooks/post-install-tools.js` now owns `installLarkCliBinary()`,
  `installLarkCliSkills()` and `syncCredentialsToLarkCli()`, and adds
  `installLarkCliTools()` plus `toolsEnabled()`.
  `post-install.js` and `post-upgrade.js` call `installLarkCliTools()`, which
  runs nothing when `ZYLOS_FEISHU_TOOLS` is `off` / `0` / `false` / `no` /
  `none` / `disabled`. Unset keeps the previous behaviour, so an old entry
  point (direct `zylos add`, `zylos upgrade feishu`, an older deployment)
  installs exactly what it installed before. `post-install-shared.js`
  re-exports the five functions, so old imports keep working.
  A messaging-only deployment no longer installs `@larksuite/cli` or the
  `lark-*` skills; the channel component itself is unchanged.
  (zylos-core issue #132)
- **Message dedupe is now shared across processes.** `isDuplicate()` also asks a
  claim store loaded from `~/zylos/lib/3ai/feishu-claim.mjs` (the 3ai image's
  `docker/3ai/lib/feishu-claim.mjs`). The WebSocket path and the
  `feishu-recovery` poller each create `<message_id>.claim` with
  `O_CREAT|O_EXCL` under `~/zylos/components/feishu/dedup` before handling a
  message; the first creator wins and the other skips it. Claims are kept for
  24 h and swept hourly.
  Without the module the component keeps the in-memory Map and logs why, so a
  plain `zylos add` install behaves exactly as before.

### Fixed
- **Image / file / audio / media markers inside a 合并转发 now cite the outer
  forward message id, so an agent can actually download them.** Markers for a
  forward's children used each child's own `message_id`; with that id Feishu
  rejects the download (HTTP 400「图片与消息不匹配」), while the same
  `image_key` downloads successfully with the id of the forward message the bot
  received (~42 KB, verified on a live tenant). The same rule is applied to
  file / audio / media markers — 〔未验证〕 for those three, only an image was
  measured. `parseMessageItemText` now lives
  in `src/lib/message-item-text.js` and takes the id that resource markers must
  cite; `renderMergeForward` threads the OUTERMOST id down through every
  nesting level (nested levels extrapolated from the measured single-level
  case). Images embedded in a forwarded `post` carry it too. Standalone
  messages and quoted messages are unchanged — they still cite their own id.
  This supersedes the 0.3.5 note that forward resources were not downloadable
  at all: that conclusion came from a measurement that used the wrong id.

### Changed
- **Merged upstream `zylos-ai/zylos-feishu` `3018e4b4` (13 commits, v0.4.0).**
  Upstream features are taken as-is: session groups for multi-session Core
  (`src/lib/session-group.js`, `src/lib/c4.js`, `src/lib/endpoint.js`), the
  delivery-gated group context cursor (`src/lib/group-context.js`), the bot
  identity retry with cached `config.bot.open_id` (`src/lib/bot-identity.js`,
  `src/lib/client.js`) and log redaction (`src/lib/redact.js`). The fork's own
  patches are kept: one dedupe claim shared with the `feishu-recovery` poller,
  `@_all` is not a mention of this bot, the forward resource-id rule, and the
  independent install of the Feishu business tools.
  Two conflicts needed a hand decision inside upstream's own change:
  - **`isBotMentioned`.** Upstream 0.4.0 moved the function into
    `src/lib/bot-identity.js`, and that copy counts `@_all` as a mention of the
    bot. `src/index.js` keeps the lab's `src/lib/feishu-group-policy.js` as its
    single call site, so a group message that only @-alls still never reaches
    Core. `bot-identity.js` is otherwise used whole (cached identity, startup
    fetch, one-shot refetch), and `index.js` now reads the identity from
    `botIdentity` instead of the removed `botOpenId`/`botAppId`/`botAppName`
    globals.
  - **SDK logger.** `src/index.js` and `src/lib/client.js` now pass upstream's
    `createRedactingLogger()` instead of `safeLogger`. `redact.js` masks the
    same values plus Feishu token shapes and `Authorization` headers, and
    `installConsoleRedaction()` covers the service's own output. The canonical
    `src/lib/safe-logger.js` is still shipped byte-identical to zylos-core's
    `cli/lib/runtime/feishu-safe-logger.js`.
  `src/lib/safe-logger.js` therefore has no importer left; see the deployment
  risk in the 3018e4b4 merge report before upgrading the image.

## [0.4.0] - 2026-11-16

### Added
- **Session groups for multi-session zylos-core.** Each inbound message is
  passed to `c4-receive` with `--session-group`, derived only from its
  endpoint: `dm-<chat_id>` for private chats (threads not split),
  `group-<chat_id>` for groups (quote/reply chains included), and
  `group-<chat_id>:topic-<thread_id>` for group messages with a `thread_id`
  (ordinary groups and topic groups alike). Core adds the `feishu:` namespace.
  The rules are fixed: group names are Core's memory keys. Ids are used
  verbatim; on a multi-session Core an endpoint that cannot be mapped is not
  sent and the user is asked to try again later (never the overall group).
  The option is passed only when the installed Core lists it in
  `c4-receive-options.json` (re-read on every message); on older Cores no
  session group is derived at all, so they receive exactly the same arguments
  as before and no endpoint is rejected for lacking a group. WebSocket and
  webhook mode share the same path (`src/lib/session-group.js`,
  `src/lib/c4.js`, `src/lib/endpoint.js`). Same rules as zylos-lark 0.4.0.
- `scripts/session-group.js <endpoint>` prints the session group for an
  endpoint (exit 0), or exits 1 with empty stdout for bad input. A bare
  `<chat_id>` without `|type:` (as used for proactive sends) maps to
  `dm-<chat_id>` or `group-<chat_id>` (never a topic). The type comes from a
  local cache (`~/zylos/components/feishu/chat-type-cache.json`, written for
  every inbound message and after each successful lookup; a missing or
  corrupt file counts as empty), or on a cache miss from Feishu `im.chat.get`
  (`chat_mode` `p2p` -> DM, `group`/`topic` -> group) with a 4s timeout, under
  Core's 6.5s limit for this query. If the lookup fails the script logs to
  stderr and exits 1 with empty stdout; DM vs group is never guessed
  (`src/lib/session-group.js`, `src/index.js`, `src/lib/chat.js`).
- SKILL.md proactive-send examples use `<chat_id>|type:p2p` /
  `<chat_id>|type:group`. Older Cores accept them, and `scripts/send.js` sends
  them as plain messages to the chat, exactly as a bare `<chat_id>`.

### Changed
These also apply on older Cores:
- A `c4-receive` that exceeds the 35s timeout is killed and treated as an
  unknown outcome: the user is told the message may not have arrived and it
  is not resent (previously it was retried, which could duplicate a message
  Core had already stored).
- Only a `c4-receive` that could not be started is retried (once, after 2s).
  Any other failure without a structured result is not resent; the user is
  told the message may not have arrived.
- Rejection notices are two fixed English sentences: "Sorry, I couldn't take
  this message right now. Please try again later." (not stored) and "Sorry,
  this message may not have reached me. If you don't get a reply in a few
  minutes, please send it again." (outcome unknown). They are still delivered
  with the chat-type-aware sender (plain message in a DM, reply in a group).
- `c4-receive` is resolved from `$ZYLOS_DIR` (default `$HOME/zylos`) and run
  with the current Node binary (`process.execPath`) instead of `node` from
  `PATH`. It still receives `FEISHU_INTERNAL_SECRET` in its environment.

### Fixed
- Core's raw error text is no longer sent to Feishu users; it only goes to the
  component log.
- A rejection that Core reports as already stored (`error.persisted`
  non-empty) no longer shows an error to the user; the typing indicator is
  cleared, and the group context cursor moves past the message.
- **The group context cursor now moves only after Core confirms delivery**
  (`markCursorDelivered`, as in zylos-lark). It used to move before the
  message was handed to Core, so after a try-later / may-not-have-reached-me
  notice, or a crash between the webhook ack and Core's answer, the message
  had already been passed. The cursor is now also read again: group context is
  the messages after the cursor (capped at `context_messages`), so an
  undelivered message is included as context with the next handled message in
  that group, and delivered ones are not repeated. A confirmation for an older
  message never moves the cursor back. Context entries are sorted
  chronologically, also when they mix Feishu's epoch-millisecond and ISO
  timestamps (`src/lib/group-context.js`, `src/index.js`).
- When the retry also failed without a structured result, the user got no
  reply and the typing indicator stayed; the user now gets the "may not have
  reached me" notice.
- **Secrets no longer reach the service logs** (port of zylos-lark #115).
  When the tenant-access-token request failed (e.g. `ECONNREFUSED`), the
  SDK's default logger printed the whole AxiosError to `out.log`, including
  `config.data` with the plaintext `app_secret`. Every SDK client (the API
  `Client` in `src/lib/client.js`, and the `WSClient` and `EventDispatcher` of
  WebSocket mode) now gets a redacting logger with the same `[error]:` /
  `[info]:` format, and the service and `scripts/send.js` wrap `console` with
  the same redaction (`src/lib/redact.js`). Log arguments are formatted into
  one line first and then redacted, so `console.log('token=%s', v)` and
  `('[x] token:', v)` are masked too. Axios errors are logged as name,
  message, code, method, url, status, cause and redacted response data (no
  raw config/request/headers); AggregateError `errors` and URL objects are
  kept (redacted). Values of secret keys (`app_secret`, access/refresh
  tokens, `Authorization` with any scheme, `encrypt_key`,
  `verification_token`, `ticket`, `secret_key`, `api_key`, `private_key`,
  `x-internal-token`, ...) are masked in nested objects, JSON strings, query
  strings (also percent-encoded) and `Bearer` headers, as are standalone
  tokens in either Feishu shape (legacy `t-`/`u-`/`a-`/`ur-` plus at least 30
  characters including a digit, not inside paths; and JWS-shaped `eyJ…`
  header.payload.signature values such as OAuth v2 user and refresh tokens)
  and the configured secret values themselves (`FEISHU_APP_SECRET`,
  `bot.encrypt_key`, `bot.verification_token`, also after a config reload,
  and the internal record-outgoing secret). The bare `token` key stays masked
  (it carries the verification token in webhook v1 event callbacks). Webhook
  mode never logs raw request bodies, headers or tokens. Log copies are
  bounded (first 100 items per array/object with a "… N more" marker, depth
  6, 5000 values in all) and shared references are copied once, so large
  payloads no longer slow logging down. Copies keep class names, symbol keys
  and the `[cause]` / `[errors]` presentation; DESIGN.md lists the remaining
  differences from plain `util.format` output. `admin.js show` masks the
  same secret fields (`bot.encrypt_key`, `bot.verification_token`) and prints
  the rest of the config unchanged.

## [0.3.7] - 2026-11-16

### Fixed
- **Group @mentions no longer stay silently ignored when the startup bot
  identity fetch fails (#49).** Previously the bot info (`/bot/v3/info`) was
  fetched once at startup; if it failed (e.g. the service started before the
  network), the bot's `open_id` stayed empty and every group @mention was
  treated as "not mentioned" until a manual restart. Now:
  - the bot identity cached in `config.json` (`bot.open_id`) is used
    immediately at startup when `bot.app_id` matches `FEISHU_APP_ID` (a cache
    without `bot.app_id` is also used); a successful fetch writes back
    `bot.open_id` + `bot.app_id`, and a fetched value replaces a different
    cached one;
  - if the startup fetch fails and there is no usable cached identity, the
    first received message triggers exactly one more `getBotInfo` call,
    awaited (up to 5s) before the mention check, so that message is not
    missed. Concurrent messages share the request; it is never repeated,
    whatever the result (at most 2 `getBotInfo` calls per process, no timed
    retries);
  - the transport only starts after the startup fetch has finished, so in
    feishu no message can arrive while it is in flight. A message therefore
    waits at most one 5s window (the one-shot refetch). `getBotInfo` itself
    is now bounded (10s timeout);
  - all identity readers share one object, so a recovery applies without a
    restart (`src/lib/bot-identity.js`). The startup fetch now uses
    `getBotInfo` from `src/lib/client.js` instead of an inline client.
  - Same defect and same fix as zylos-lark 0.4.2 (lark #102).

### Added
- While the bot identity is unknown, an error is logged every 10 minutes
  (log only, no requests). In webhook mode `/health` reports
  `botIdentity: { status: cached | fetched | unknown, since, attempts, refetchUsed }`
  (websocket mode has no HTTP server; use the logs).
- The SDK's `Cannot destructure property 'tenant_access_token'` error now
  carries a hint (tenant token fetch failed: network unreachable or bad app
  credentials).

## [0.3.6] - 2026-08-10

### Fixed
- **@-mentions in markdown messages now actually notify their target.** Feishu
  accepts two different @-mention syntaxes and which one is valid depends on the
  message type: text messages take `<at user_id="ou_xxx">Display Name</at>`,
  while interactive cards take `<at id=ou_xxx></at>` (bare id, no display name).
  `sendText` routes any message containing markdown through the card path, but
  `sendCardChunk` handed the chunk to the card builder verbatim, so a
  text-format mention reached a builder that does not understand `user_id` and
  rendered as literal text while notifying nobody. Messages without markdown
  were unaffected, which is why this looked intermittent — the same mention
  worked or silently failed depending on whether the body happened to contain
  any formatting. `sendCardChunk` now converts text-format mentions to card
  format first (new `src/lib/at-mention.js`).
  - Same defect and same fix as zylos-lark 0.3.11; the two senders share this
    code path. Found by auditing this repo after the bug was reported against
    zylos-lark, then verified here independently rather than assumed by analogy.
  - The conversion is deliberately broader than the double-quoted form: a
    single-quoted or bare id, and additional attributes beside `user_id`, are
    all handled, since matching only the narrow form leaves those mentions
    silently broken in exactly the same way.
  - Fenced and inline code spans are skipped, so a message documenting the
    mention syntax does not get its own code sample rewritten.
  - Already-card-format tags carry no `user_id` and are left untouched, making
    the conversion idempotent; an empty `user_id` is left as-is rather than
    emitting a broken `<at id=></at>`.
  - Verified live against a real Feishu client on both paths (no-markdown
    control and markdown/card).

## [0.3.5] - 2026-08-06

### Added
- **Merge-forward (合并转发 /「聊天记录」) content reading**: forwarded chat
  records were delivered as a bare `[merge_forward message]` placeholder.
  Feishu fixes such an event's content to the literal string
  `Merged and Forwarded Message` (「接收消息内容」§合并转发), so the child
  messages are now read back with `im.message.get` and rendered as a
  `[Forwarded conversation]` transcript.
  - `im.message.get` is called with `user_id_type: 'open_id'` — **not**
    `user_id` as the equivalent zylos-lark change uses. This app holds no
    user_id-class scope (`contact:user.employee_id:readonly`, which Feishu
    documents as the gate on that response field), inbound events carry
    `sender_id.user_id = null`, and `preloadGroupMembers` seeds the name cache
    with open_ids. Asking for `user_id` would resolve no sender names at all.
  - Nested forwards are handled adaptively: Feishu documents neither whether a
    forward-of-a-forward's children arrive flattened in the same `items[]` nor
    an example response. An inner forward whose children are already present is
    rendered inline; one whose children are absent gets its own fetch. Both API
    behaviours yield the same output, with no duplicated or dropped level, and
    both are bounded (depth 3, 12 nested fetches).
    Live testing on a real tenant established the actual behaviour, which the
    docs do not state: Feishu **does** create nested `merge_forward` levels
    (multi-selecting a forward together with another message produces one), but
    it returns **every descendant flattened into a single `items[]`**, using
    `upper_message_id` to encode the hierarchy. The inline branch is therefore
    the one that fires; the separate-fetch branch is retained as insurance,
    since nothing in the API contract guarantees this.
  - Resource files inside a forward are surfaced as inert text markers only.
    Feishu returns error `234043` for the wrapper's id, a child's id, or a card
    message id (「获取消息中的资源文件」§使用限制), so these keys must never
    enter the normal download path.
  - The remote fetch is deferred until after the DM/group access gate, so a
    message from a rejected sender or chat never triggers an API call.
- **Message types the parser previously dropped**: `audio`, `media`, `sticker`
  and `interactive` (cards) were all rendering as `[<type> message]`. Cards now
  read through a new `lib/card-text.js`, which walks Schema 2.0 `body.elements`,
  the original `user_dsl`, and legacy top-level `elements[]` including the `div`
  component's `fields[]`. Verified against real forwarded cards from the live
  API: all extracted real text, none fell back to a placeholder.

### Fixed
- A failed `im.message.get` read-back of a merge-forward no longer degrades
  into `[merge_forward message, no child messages]`. `itemsFromResponse`
  rejects a resolved response carrying a non-zero `code` so the caller emits
  `[merge_forward message, failed to fetch content]` instead — a fetch failure
  must not be reported as a genuinely empty forward, which would silently drop
  the transcript. (Feishu returns HTTP 400 for the error classes observed in
  practice — malformed id, nonexistent id, and `230002` bot-not-in-chat — which
  the SDK already surfaces as a throw; this guards the remaining shape.)

### Changed
- `fetchQuotedMessage` now shares the message-item parser instead of inlining
  its own text/post-only branches, so quoted cards, stickers, audio and media
  read correctly too, and it requests the original card JSON
  (`card_msg_content_type: 'user_card_content'`).

## [0.3.4] - 2026-08-03

### Changed
- **Bundled lark-cli install target**: `larkCli.version` bumped 1.0.69 → 1.0.81.
  Minimum-version semantics unchanged: machines already at or above the pin
  are untouched; machines below it (or without lark-cli) are brought to
  1.0.81. Checked upstream's v1.0.70–v1.0.81 changelog for new sub-skill
  categories — none added, so `EXPECTED_SUB_SKILLS` stays at the same 27
  entries (identical list to zylos-lark) and sub-skill docs are re-fetched
  to the matching v1.0.81 tag via the version marker.

## [0.3.3] - 2026-07-23

### Fixed
- **p2p DM silent message drop**: outbound replies in a 1:1 DM were reported
  as sent but never appeared for the recipient. The send routing in
  `scripts/send.js` called the reply APIs (`replyToMessage` /
  `replyMarkdownCard`, backed by Feishu `im.message.reply`) whenever the
  reply-via endpoint carried a `root:`/`parent:` — which also happens in p2p
  DMs when the incoming message is itself a quote/reply. Feishu returned
  `code:0` (success), but a threaded/quoted reply is not surfaced in the 1:1
  main DM view, so the message was invisible. Because the API reported
  success, the existing `sendMessage` fallback (which only fires on failure)
  never triggered → a silent drop. Reply-to (threaded/quoted) sends are only
  meaningful in **groups**; p2p DMs now ALWAYS use the base `sendMessage` /
  `sendImage` / `sendFile` to the chat id. Applied consistently across all
  four send paths (text, card, image, file). Group reply-to behavior
  (@mention / thread continuation) is unchanged. The reply-target decision is
  now a pure helper (`src/lib/reply-target.js`) with unit tests. Ports the
  zylos-lark PR #95 fix to the Feishu channel.
- **p2p reject/error reply silent drop** (follow-up): the message handler's
  reject/error reply helper `sendThreadAwareMessage` had its own reply routing
  that ignored chat type, so a p2p DM that was itself a quote/reply still had
  its access-denied / download-failed / C4-error replies sent via
  `im.message.reply` and silently dropped. It now derives its reply target from
  the same `chooseReplyTarget` helper (extracted to `src/lib/reply-send.js`,
  unit-tested), forcing p2p (and unknown chat types) down the base `sendMessage`
  path while groups keep thread/@mention reply-to.

## [0.3.2] - 2026-07-14

### Changed
- Bundled lark-cli install target bumped from 1.0.63 to 1.0.69. Minimum-version
  semantics unchanged: installs at or above the target are left untouched,
  below-target or missing installs are brought to 1.0.69, and sub-skill docs are
  re-fetched to the matching v1.0.69 tag via the version marker.
- SKILL.md: added a prominent note to prefer `--as user` identity for lark-cli
  content operations (docs, wiki/knowledge bases, drive, sheets, Base) — user-owned
  content generally requires user identity, while bot identity only sees resources
  accessible to the bot or its app. The target sub-skill's identity rules take
  precedence (Wiki/Drive/Base define legitimate bot paths); bot identity remains
  appropriate for IM messaging operations.

## [0.3.1] - 2026-07-04

### Fixed
- File upload: use `createReadStream` + `inferFileType()` instead of `readFileSync` with
  hardcoded type — fixes "undefined" error for .pptx and other file types
- User name resolution: fall back to open_id when user_id is absent (cross-tenant users)
- SDK response parsing: handle both `{file_key}` and `{data: {file_key}}` shapes

### Changed
- SKILL.md description trimmed under 1024 chars
- Added `[MEDIA:...]` must-be-only-content constraint to SKILL.md

## [0.3.0] - 2026-07-02

### Added
- Integrate lark-cli binary with 27 sub-skill modules (documents, sheets, slides,
  calendar, tasks, mail, wiki, approval, attendance, OKR, and more)
- Shared post-install hook (`post-install-shared.js`) for lark-cli download,
  profile initialization, and credential configuration
- Post-upgrade hook to re-run lark-cli setup on component upgrade
- `lark-cli-bridge.js` — helper to invoke lark-cli with auto-injected `--profile feishu`
- Unit tests for lark-cli-bridge

### Changed
- SKILL.md expanded with lark-cli capability modules and usage guidance
- Named profile support: lark-cli configured with `--name feishu` profile

## [0.2.7] - 2026-05-18

### Fixed
- Post-upgrade hook now backs up `config.json` to
  `config.json.backup.<ISO-timestamp>` before mutation and uses atomic
  write (temp + rename) for the new config (#29)

### Removed
- Reverted in-config `_legacy_*` field injection
  (`_legacy_whitelist`, `_legacy_group_whitelist`,
  `_legacy_message_max_length`) in favor of whole-file backups; the
  original config schema is preserved (#29)

## [0.2.6] - 2026-03-02

### Security
- Bump axios 1.13.4 → 1.13.6 (high: DoS via `__proto__` in mergeConfig) (#21)
- Bump qs 6.14.1 → 6.14.2 (low: arrayLimit bypass in comma parsing) (#21)

### Changed
- Add release process guidelines to CLAUDE.md (#22)

### Fixed
- Fix package.json version mismatch (was 0.2.4, should have been 0.2.5)

## [0.2.5] - 2026-03-02

### Changed
- Use stdin form for c4-send examples in SKILL.md (#19)

## [0.2.4] - 2026-02-26

### Added
- DM policy model: `dmPolicy` (open/allowlist/owner) with `dmAllowFrom` list, replacing legacy whitelist
- On-demand media download script (`scripts/download.js`) for image/file retrieval by resource key
- Markdown card rendering for outgoing messages (`message.useMarkdownCard` in config.json, default: true)
- DM rejection message for non-allowed users
- Group rejection messages for unauthorized @mentions and disabled group policy

### Fixed
- bindOwner rollback on saveConfig failure (align with Lark)

### Changed
- Legacy whitelist config auto-migrated to dmPolicy on upgrade (post-upgrade hook)
- Legacy admin commands (`list-whitelist`, `add-whitelist`, etc.) aliased to new dmPolicy commands
- `useMarkdownCard` defaults to true on install and upgrade

## [0.2.3] - 2026-02-21

### Fixed
- Post-upgrade hook was deleting `bot.verification_token` from config, breaking webhook mode on upgrade

## [0.2.2] - 2026-02-20

### Added
- Split log files by thread for audit trail isolation

### Fixed
- Bind webhook server to 127.0.0.1 (security: prevent direct port exposure)
- Path traversal protection in log paths and media downloads
- Config watcher: null filename handling, strict parseInt validation, reload timer cleanup
- Admin CLI: complete validation and policy enum alignment
- Guard against malformed webhook event payloads
- Sanitize image key in download path and guard JSON.parse
- Sanitize typing marker paths and wrap log writes in try/catch
- Ensure DATA_DIR exists before token write
- Persist internal token to file for cross-process-tree access
- Webhook server must bind to 0.0.0.0 reverted to 127.0.0.1 for Caddy proxy setup
- readSheetData delegates to values API with proper URL encoding
- Chat pagination and URL encoding fixes

### Security
- Standards audit: 19 fixes covering input validation, bot self-loop prevention, internal auth

## [0.2.1] - 2026-02-17

### Added
- Unified message dedup across WebSocket and webhook modes (#6)
- Structured endpoint routing with metadata (type, root, parent, msg, thread) (#6)
- Reply quoting: fetch quoted message content for context (#6)
- Multiple image support with lazy download (#6)
- Markdown Card auto-detection: code blocks and tables rendered as interactive cards (#6)
- Markdown-aware message chunking (preserves code blocks) (#6)
- In-memory group chat history with configurable limits per group (#6)
- User name cache with TTL (10 min in-memory, file for cold start) (#6)
- Group policy system with per-group config and auto-migration from legacy format (#6)
- Permission error detection with grant URL notification (#6)
- Typing indicator with emoji reaction and 120s auto-timeout (#6)
- Thread context isolation: thread messages stored separately (#6)
- Lazy load fallback: fetch message history from API on first access after restart (#6)
- Bot reply recording via `/internal/record-outgoing` endpoint with auth (#6)

### Security
- parseEndpoint key whitelist to prevent prototype pollution (#6)
- FEISHU_APP_ID missing warning in send.js (#6)

### Changed
- Message dedup map now cleaned periodically via timer (#6)
- Typing indicator retry with deferred cleanup on failure (#6)
- Admin CLI: new group management commands (list-groups, add-group, set-group-policy, etc.) (#6)

## [0.2.0] - 2026-02-15

### Added
- Dual connection mode: WebSocket (default) and Webhook, configurable via `connection_mode` in config.json
- Interactive mode selection in post-install hook
- SKILL.md `http_routes` declaration for Caddy integration (webhook mode)
- Startup gate: service refuses to start without `verification_token` in webhook mode
- Runtime guard: webhook rejects requests when `verification_token` is missing

### Changed
- `verification_token` is now **required** for webhook mode (previously optional)
- post-install hook prompts for verification token directly (no optional gate)

## [0.1.0] - 2026-02-14

Initial release. Forked from zylos-lark and adapted for Feishu (飞书) Chinese platform.

### Added
- Feishu webhook integration with event subscription (WebSocket mode)
- Owner auto-binding (first private chat user becomes owner)
- Group support: allowed groups, smart groups, @mention detection
- Group context — include recent messages when responding to @mentions
- Mention resolution (@_user_N placeholders to real names)
- Media support: images, files with lazy download and on-demand retrieval
- C4 protocol integration with rejection response and retry
- Hooks-based lifecycle (post-install, post-upgrade, pre-upgrade)
- Admin CLI for managing groups, whitelist, and owner
- PM2 service management via ecosystem.config.cjs

### Changed (vs zylos-lark)
- API domain: open.feishu.cn (Domain.Feishu) instead of open.larksuite.com
- Env vars: FEISHU_APP_ID / FEISHU_APP_SECRET
- Config path: ~/zylos/components/feishu/
- Default webhook port: 3458
