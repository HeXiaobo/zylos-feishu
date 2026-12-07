# zylos-feishu Design Document

**Version**: v1.0
**Date**: 2026-02-14
**Author**: Zylos Team
**Repository**: https://github.com/HeXiaobo/zylos-feishu
**Status**: Implemented

---

## 1. Overview

### 1.1 Component Overview

zylos-feishu is a Zylos communication component that enables bidirectional messaging between users and the Claude Agent via the Feishu (飞书) WebSocket API.

| Property | Value |
|----------|-------|
| Type | Communication |
| Priority | P0 |
| Dependency | C4 Communication Bridge |
| Base Code | Forked from zylos-feishu, adapted for Feishu |

### 1.2 Core Features

| Feature | Description | Priority |
|---------|-------------|----------|
| Direct message receiving | Receive direct messages from authorized users | P0 |
| Message sending | Send messages to specified users/groups via C4 | P0 |
| Trusted local owner binding | An operator binds the verified Feishu open_id from the host CLI | P0 |
| User whitelist | Restrict usage to authorized users only | P0 |
| Group @mention | Receive @bot messages in group chats | P1 |
| Smart Groups | Receive all messages from designated groups | P1 |
| Image receiving | Download and pass image paths to Claude | P1 |
| File receiving | Download and pass file paths to Claude | P2 |
| Group context | Include recent group messages with @mentions | P1 |

### 1.3 Out of Scope

- Voice message handling
- Video processing
- Feishu approval/calendar creation (handled via CLI)
- General-purpose interactive forms beyond Commitment Core task review cards

---

## 2. Directory Structure

### 2.1 Skills Directory (Code)

```
~/zylos/.claude/skills/feishu/
├── SKILL.md              # Component metadata (v2 format with lifecycle)
├── package.json          # Dependency definitions
├── ecosystem.config.cjs  # PM2 configuration
├── scripts/
│   └── send.js           # C4 standard send interface
├── hooks/
│   ├── post-install.js   # Post-install hook (create dirs, configure PM2)
│   ├── pre-upgrade.js    # Pre-upgrade hook (backup config)
│   └── post-upgrade.js   # Post-upgrade hook (config migration)
└── src/
    ├── index.js          # Main entry point (Webhook server)
    ├── cli.js            # Feishu API CLI tool
    ├── admin.js          # Admin CLI
    └── lib/
        ├── config.js     # Configuration loader
        ├── client.js     # API auth client
        ├── message.js    # Message send/receive
        ├── document.js   # Document/spreadsheet operations
        ├── calendar.js   # Calendar queries
        ├── chat.js       # Group management
        └── contact.js    # Contact lookup
```

### 2.2 Data Directory (Runtime Data)

```
~/zylos/components/feishu/
├── config.json           # Runtime configuration
├── group-cursors.json    # Group message cursors (tracks processed messages)
├── user-cache.json       # User name cache
├── media/                # Media file storage (images, files, etc.)
└── logs/                 # Log directory (managed by PM2)
    ├── out.log
    ├── error.log
    └── <chat_id>.log     # Per-conversation message logs
```

---

## 3. Architecture

### 3.1 Component Architecture Diagram

```
┌─────────────────────────────────────────────────────────┐
│                     zylos-feishu                           │
├─────────────────────────────────────────────────────────┤
│                                                          │
│  ┌──────────────┐    ┌──────────────┐                   │
│  │  index.js    │───▶│  config.js   │                   │
│  │  (Express)   │    │  Whitelist+Owner                 │
│  └──────┬───────┘    └──────────────┘                   │
│         │                                                │
│         │ Webhook receive                                │
│         ▼                                                │
│  ┌──────────────┐                                       │
│  │  message.js  │  Download media locally                │
│  └──────┬───────┘                                       │
│         │                                                │
│         ▼                                                │
│  ┌──────────────────────────────────┐                   │
│  │ c4-receive (comm-bridge)         │ → C4 Bridge       │
│  └──────────────────────────────────┘                   │
│                                                          │
│  ┌──────────────┐                                       │
│  │  send.js     │  ← Called by C4 to send messages      │
│  └──────────────┘                                       │
│                                                          │
└─────────────────────────────────────────────────────────┘
```

### 3.2 Module Responsibilities

| Module | File | Responsibility |
|--------|------|----------------|
| Main | index.js | Express Webhook server, event handling, message formatting, calling c4-receive |
| Config | lib/config.js | Load .env + config.json, hot-reload configuration |
| Client | lib/client.js | Feishu API authentication (app_id + app_secret -> tenant_access_token) |
| Message | lib/message.js | Send/receive messages, file upload/download |
| Document | lib/document.js | Document reading, spreadsheet read/write |
| Calendar | lib/calendar.js | Calendar event queries |
| Chat | lib/chat.js | Group listing, search, member queries |
| Contact | lib/contact.js | User information lookup |
| Send | scripts/send.js | C4 standard interface for sending text and media |
| Admin | src/admin.js | CLI for managing config (groups, whitelist, owner) |
| CLI | src/cli.js | Feishu API command-line tool |

### 3.3 Commitment Core Adapter Seam

`src/lib/commitment-mapper.js` is a pure Adapter between normalized Feishu
events and Commitment Core. It accepts only events that have already passed
permission checks and intent classification; it performs no LLM inference,
configuration lookup, or network I/O.

- Task intents become Core `SourceEnvelope` values with a stable idempotency
  key derived from the Feishu message ID.
- Task interactions become `{ command, expectedVersion }`, ready for
  `core.command(command, expectedVersion)`. The task ID and version must come
  from card context signed by us. The actor ID must come from the verified
  Feishu event, never from actor data embedded in a button payload.
- `submit` means `SubmitForReview`. `accept` means `AcceptTask` only after an
  explicit, authorized acceptance action. An ordinary Feishu "complete"
  signal is only an external projection signal and must never directly make a
  Core task done or map to `AcceptTask`.

`src/lib/task-action-context.js` owns the signed card-context seam. Its
`createTaskActionContextSigner({ secret, clock })` Interface issues and verifies
versioned `v1` HMAC-SHA256 tokens. The dedicated secret must contain at least
32 bytes, `expiresAt` is an exclusive Unix epoch millisecond, and encoded
tokens are capped at 4096 characters. Verified claims contain exactly `taskId`,
`expectedVersion`, and `expiresAt`, so they can be spread into
`mapFeishuTaskAction`. They never contain `actorId`: the caller must add the
actor from the verified Feishu event. Any malformed, forged, expired, or
unsupported-version token fails closed before reaching Core.

### 3.4 Explicit Task Production Entry

`src/lib/task-entry.js` owns the transport-neutral production seam used by
`src/index.js`. Task routing happens only after the existing DM owner/allowlist
gate or all group policy, sender, and mention/smart-group gates have passed.
The only recognized inputs are text messages using one of these exact forms:

```text
/zylos-task create {"title":"...","description":"...","acceptorId":"...","assigneeId":"..."}
/zylos-task action {"action":"...","context":"<signed v1 token>"}
```

A create input is normalized to a Core `SourceEnvelope` and passed to C4 with
the original channel, endpoint, and content plus `--task-envelope-json`.
Ordinary chat remains on the existing C4 path. A recognized but malformed
task input fails closed and is never treated as ordinary chat.

A signed action is verified locally and dispatched through the narrow
`zylos task` CLI Interface with its task ID, optimistic version, actor, and
stable Feishu-message idempotency key. The actor is always bound from the
authorized Feishu event; neither the JSON payload nor the signed token may
supply it. `complete` maps to `SubmitForReview`, never `AcceptTask`. Explicit
`accept` remains a separate Core command whose authorization is enforced by
Commitment Core. Set `FEISHU_TASK_CONTEXT_SECRET` to a dedicated secret of at
least 32 bytes to enable signed actions; missing or invalid configuration
disables actions without affecting task creation or ordinary chat. The CLI
resolver first honors an absolute, executable `ZYLOS_CLI_PATH`, then checks
`~/zylos/bin/zylos`, `~/.npm-global/bin/zylos`, and absolute directories in
`PATH`. Missing, relative, or non-executable candidates fail the card action
closed; the resolved path is passed directly to `execFile` without a shell.

### 3.5 Task Review Card Runtime

`src/lib/task-card-runtime.js` connects the strict task-card renderer/parser to
the existing Feishu runtime seams without creating another SDK client:

- `createTaskCardSender(...)` accepts a Feishu `receiveId`, `receiveIdType`, and
  an exact Commitment Core task snapshot. It renders signed controls and calls
  the injected existing `sendMessage(..., 'interactive')` Interface.
- Projection cards are delivered to the task `acceptorId` DM, so execution
  controls are filtered for that recipient. `StartTask` and `SubmitForReview`
  are shown only when the acceptor is the assigned executor, or when no
  assignee exists and the acceptor is also the owner selected by Core's
  assignee fallback. `CancelTask` remains available to the acceptor on active
  work, and review-state accept or request-changes controls retain the acceptor
  role. These controls are hints; Commitment Core remains the authorization
  authority.
- `scripts/send-task-card.js <receive_id> <receive_id_type> <task_json>` is the
  callable local production seam. It loads the dedicated context secret,
  constructs the sender with the existing Feishu client, and returns a JSON
  result. External Adapters must invoke it with `execFile`-style arguments, not
  a shell-interpolated command.
- `createTaskCardActionRuntime(...)` accepts only an authenticated
  `card.action.trigger` body. The actor comes from Feishu's trusted
  `operator.open_id` (or the SDK's verified legacy `open_id`), while task ID and
  expected version come from the signed context. Button values cannot supply
  an actor.
- Re-delivered clicks derive the same Core idempotency key from the message,
  trusted actor, and canonical action value. Webhook mode waits for the local
  idempotent Core command before acknowledging a card callback; failures return
  a non-success response so Feishu can retry. Ordinary message callbacks keep
  their existing immediate-ack behavior.

WebSocket mode registers `card.action.trigger` on the existing
`EventDispatcher`. Webhook mode recognizes the same event only after the
existing token check and optional decrypt step. If
`FEISHU_TASK_CONTEXT_SECRET` is absent or invalid, task-card actions fail closed
without affecting ordinary messages.

`src/lib/feishu-projection-runtime.js` is the component-owned production
assembly imported by Commitment Core's projection worker through an explicit
local module path. It returns only the narrow `{ publisher }` Interface:
`createTask(...)` sends one idempotent, content-stable streaming placeholder,
resolves the actual Card Entity from the returned message ID, streams a short
native CardKit creation progress, then replaces and closes that same card with
the canonical task card. Explicit CardKit conversion failure patches the same
message to an ordinary interactive card. Terminal failures remain retryable by
the durable projection worker without creating another message.
`updateTask(...)` converts the linked message ID to a CardKit card ID and
updates it in place. CardKit sequences reserve `taskVersion * 10 + 1..4` for
creation and `taskVersion * 10 + 9` for ordinary state updates, remaining
strictly monotonic even when create and update observe the same current task
version. Credentials, the Feishu SDK, card rendering, and the dedicated HMAC
secret remain in this component. Core owns durable Outbox delivery and
`ExternalLink` state.
`ecosystem.task-projection.config.cjs` is a separate, explicit opt-in supervisor
for this seam. It is deliberately absent from the ordinary
`ecosystem.config.cjs`, so an install or normal Feishu service start cannot
activate projection. The operator must first choose `from_now` or
`from_beginning`, run one `--once` canary, and then start this separate PM2
ecosystem. Only that dedicated app sets
`COMMITMENT_FEISHU_PROJECTION_AUTOSTART=1`; the ordinary Feishu ecosystem never
receives this worker-start capability.

### 3.8 Native Task v2 projection

`src/lib/task-v2-projection.js` is a second, Card-independent projection. Core
is its only source of truth. It stores exactly one `feishu-task-v2` ExternalLink
per Core task while leaving the existing `feishu` Card message link untouched.
The SDK Adapter always uses the deployment's configured Feishu App tenant
identity; there is no user OAuth path and therefore no user refresh-token
lifecycle.

The member mapping is deliberately narrow: Core Owner is a follower, a distinct
Acceptor is another follower, and an explicit human or mapped Agent is the
assignee. `ZYLOS_AGENT_ID` maps the current deployment Agent to
`FEISHU_APP_ID`; additional logical Agents are configured as a JSON object in
`FEISHU_TASK_V2_AGENT_APP_IDS`. The universal module has no built-in Agent ID.
Colleague-facing names come from `ZYLOS_AGENT_LABEL` or
`ZYLOS_AGENT_LABELS`; an unknown label uses a generic readable fallback while
an unmapped Task assignee fails closed.

Native completion means "submitted by the executor": `ready` is first started
and then moved to `review`, while `in_progress` moves directly to `review`.
The Feishu handler delegates the completion-to-command mapping to Core's
`external-task-adapter.js` and accepts only an identity/version-preserving
`SubmitForReview` result. It validates that result before an optional
`StartTask`, so a bad mapper cannot leave a ready Task half-transitioned. The
reverse Adapter never emits `AcceptTask`. Core `review`, `done`, and `cancelled`
project as completed; `RequestChanges` returns Core to `ready` and the next
projection reopens the native Task. Updates are field-difference patches: an
already-completed native Task is not completed again when Core advances from
`review` to `done`.

An optional Core `reminderMinutesBeforeDue` is projected only when the Task has
a canonical deadline. Because Task v2 create/patch payloads do not own reminder
mutation, the SDK Adapter creates or patches the base Task, then calls the
dedicated add/remove reminder endpoints. It reads the Task back and accepts the
projection only when the native `relative_fire_minute` exactly matches Core;
the receipt includes that confirmed value. Existing reminder IDs are removed
by their exact native ID before replacement, so retry/reconciliation cannot
silently accumulate reminder drift.

Remote create uses a stable `client_token` only for Feishu's short deduplication
window. Durable identity is the Core ExternalLink plus its receipt. If create
succeeds but link persistence is interrupted, a retry exhausts all Task search
pages for the exact Core marker and adopts the GUID. Multiple matching GUIDs
are a permanent error. Core's projection worker owns retry, max-attempt
dead-lettering, redrive, and delivery receipts; Task v2 uses its per-delivery
Adapter seam so one poison delivery does not hold back unrelated Tasks. A
Feishu failure never rolls back the Core Task.

Both projection directions share one explicit opt-in and remain off unless
`COMMITMENT_FEISHU_TASK_V2_ENABLED=1` is set in `~/zylos/.env`. The separate
PM2 worker is still not part of the ordinary Feishu PM2 app. Registering the
Core projection is safe while disabled; canary, continuous projection, reverse
event registration, URL resolution, and reconciliation require opt-in:

```bash
node src/lib/task-v2-projection-worker.js register --bootstrap-policy from_now
echo 'COMMITMENT_FEISHU_TASK_V2_ENABLED=1' >> ~/zylos/.env
node src/lib/task-v2-projection-worker.js run --once
node src/lib/task-v2-projection-worker.js reconcile
pm2 start ecosystem.task-v2-projection.config.cjs
```

Each `run --once` result and supervisor cycle includes projection receipts with
the native `url`, GUID, and create/recovery flags. Core's generic worker stays
platform-neutral and does not know the Task v2 response shape.
Resolve the same user-consumable native URL later from a Core task ID with
`node src/lib/task-v2-projection-worker.js url <core-task-id>`.

Choose `from_beginning` instead of `from_now` only for an intentional rebuild.
`reconcile` cursor-pages through all Core tasks and combines the platform
snapshot with Core's generic reconciliation; it never silently truncates at
the Core query limit. It reports missing, duplicate, state-drift, missing-link,
link-mismatch, and reminder-drift records without changing either system.
Reminder drift compares the canonical offset with the authoritative native
Task readback; the next projection update replaces it and confirms the new
value. Explicit
`reconcile --repair-status` replays native-completed/Core-open status drift
through the same Core status handler; it can start and submit for review but
never accepts a Task. Its report is the detection snapshot plus applied repair
receipts, so run reconciliation again to verify the resulting clean state.
The continuous supervisor runs that status repair once at startup and every
60 seconds, so a completely missed completion callback still converges Core to
`review`. Override the cadence with
`COMMITMENT_FEISHU_TASK_V2_RECONCILIATION_INTERVAL_MS`. Each scan lists managed
native Tasks once and indexes them by Core task ID before walking Core tasks;
it explicitly pages both open and completed partitions and does not repeat the
full Feishu pagination for every Core task. Shutdown aborts are checked before
starting a scheduled scan and between bounded list/repair steps.

Native status callbacks acknowledge only after a `synchronous=FULL` transaction
to the Feishu-owned SQLite/WAL Task v2 inbox. Its indexed current-state rows
replace the former append-only journals, so polling and retry do not rescan or
grow settlement history. On first open, any existing NDJSON events and
settlements are validated and atomically migrated while the original files
remain unchanged as evidence. Concurrent first opens serialize schema and
migration ownership, then verify the same evidence signature instead of
duplicating rows. A concurrent or later legacy writer still fails the new store
closed. Status and reconciliation workers claim rows with an atomic
`worker_id`/`lease_until`/`version` fence. Expired leases can be taken over, but
an earlier worker's acknowledgement or failure cannot settle the newer lease.
The projection worker drains both queues with independent retry and dead-letter
settlement. Callback processing therefore does not mutate Core or depend on
Core availability.

The Feishu App needs `task:task:read` and `task:task:write`, plus the
`task.task.update_user_access_v2` event subscription. Before starting either
the WebSocket or webhook event transport, their common startup gate opens and
closes the production `status-inbox.db`. That preflight loads the native SQLite
binding and executes schema creation, legacy migration, dual-writer evidence,
and permission checks. Only after it succeeds does the gate call the Task v2
subscription API with the same bot identity; either failure prevents both the
subscription and transport startup. Successful subscription is memoized within
the process so concurrent or repeated startup attempts do not duplicate it.
Bot identity covers only Tasks for which the current App is responsible; a
user's personally followed Tasks are not part of this managed real-time SLA.
The current native envelope's `event_types` are retained in the durable inbox:
only `task_completed_update` can enter the `SubmitForReview` path. Other commit
types are atomically transferred into a durable reconciliation queue before
their status event is acknowledged. The same worker consumes that queue by
restoring the canonical Core projection to the linked native Task; failures
retry or dead-letter the reconciliation without replaying the acknowledged
status event. The legacy
`task.task.updated_v1` handler remains registered during migration. F3 does
not call comment APIs;
`task:comment:read` and `task:comment:write` belong to the later comment slice.

The first SQLite-inbox deployment is deliberately single-writer during
migration: keep the Task v2 projection worker stopped, start one Feishu process
with the feature enabled, wait for startup preflight to complete, and only then
start the projection worker. Rollback to an older artifact requires disabling
`COMMITMENT_FEISHU_TASK_V2_ENABLED` and stopping reverse-status/projection
processing first. This explicitly drops the managed status SLA during rollback;
an older artifact must never remain active as a legacy inbox writer.

---

## 4. C4 Integration

### 4.1 Receive Flow (Feishu -> Claude)

```
User sends message
     │
     ▼
┌─────────────┐
│  index.js   │  Listens for Feishu WebSockets
└─────┬───────┘
      │ 1. Decrypt (if encrypt_key is set)
      │ 2. Owner / whitelist validation
      │ 3. Group permission check
      ▼
┌─────────────┐
│ Format msg  │
└─────┬───────┘
      │ Format: "[Feishu DM] username said: message content"
      │         "[Feishu GROUP] username said: [context] message content"
      ▼
┌─────────────┐
│ c4-receive  │  C4 Bridge interface
└─────┬───────┘
      │ --channel feishu
      │ --endpoint <chat_id>
      │ --content "..."
      ▼
┌─────────────┐
│   Claude    │  Processes message
└─────────────┘
```

### 4.2 Send Flow (Claude -> Feishu)

```
Claude needs to reply
      │
      ▼
┌─────────────┐
│  c4-send    │  C4 Bridge
└─────┬───────┘
      │ c4-send feishu <chat_id> "message content"
      ▼
┌──────────────────────────────────────┐
│ ~/zylos/.claude/skills/feishu/scripts/send.js │
└─────┬────────────────────────────────┘
      │ 1. Parse arguments
      │ 2. Check for media prefix [MEDIA:type]
      │ 3. Call Feishu API
      ▼
┌─────────────┐
│ Feishu      │  User receives message
└─────────────┘
```

### 4.3 send.js Interface Specification

```bash
# Location: ~/zylos/.claude/skills/feishu/scripts/send.js
# Usage: node send.js <chat_id> <message>
# Returns: 0 on success, non-zero on failure

# Plain text
node send.js "oc_xxx" "Hello!"

# Send image
node send.js "oc_xxx" "[MEDIA:image]/path/to/photo.jpg"

# Send file
node send.js "oc_xxx" "[MEDIA:file]/path/to/document.pdf"
```

### 4.4 Message Format Specification

**Incoming message format:**

```
# Direct message
[Feishu DM] Howard said: Hello

# Group @mention (with context)
[Feishu GROUP] Howard said: [Group context - recent messages before this @mention:]
[Alice]: Do we need to deploy today?
[Bob]: Let me confirm first

[Current message:] @Zylos Can you take a look

# With image
[Feishu DM] Howard said: [image] What is this ---- file: ~/zylos/components/feishu/media/feishu-xxx.png
```

### 4.5 Task v2 Comment and Reliable Notification Seam

The official Node SDK `EventDispatcher` registers
`task.task.comment.updated_v1`. Its handler performs only strict event
normalization and a synchronous SQLite inbox write, then returns. It never
calls Task v2, Commitment Core, C4, or an Agent before acknowledging.

`createTaskCommentWorker(...)` consumes the inbox behind three narrow injected
Interfaces:

```text
taskMapping.resolve({ appId, taskGuid }) -> { taskId, wakeTarget }
conversation.record(command) -> { event, comment }
wakeAgent({ taskId, target, commentEventId, commentId, replyContext, idempotencyKey })
```

`taskMapping` is the only F3 integration seam. Tests use an in-memory fake;
integration must resolve the F3 Task GUID `ExternalLink` and return the linked
Core Task plus its Agent/session wake target. No Task v2 or SDK type crosses
into Core.

`wakeAgent` must durably honor its `idempotencyKey`: Core comment persistence
can succeed before inbox acknowledgement, so a crash retry deliberately calls
the wake seam again with the same key. Its opaque `replyContext` carries the
original App, Task GUID, and comment ID so an Agent answer can set the exact
`reply_to_comment_id`; Core does not inspect this platform context.

The Worker reads content, author, timestamps, resource identity, and
`reply_to_comment_id` through `client.task.v2.comment.get`. It maps creates and
revisions to Core append-only comment commands. A confirmed missing/deleted
comment maps to a Core deletion tombstone. Inbox delivery uses app/event and
business-key deduplication, fenced leases, retry, and dead-letter state.

`createTaskCommentReplyAdapter(...)` writes Agent answers with
`client.task.v2.comment.create` and `reply_to_comment_id`. Its durable outbound
ledger records the exact returned Feishu comment ID for echo suppression.
Ambiguous transport failures are dead-lettered and not automatically resent,
because Task v2 comment creation has no reusable idempotency token and a blind
retry could duplicate an Agent reply.

The caller records the Agent response in Core `TaskConversation` first, then
uses that immutable Core event identity as the reply Adapter idempotency key.
The Adapter is a platform projection; suppressing its returned Feishu comment
echo therefore does not remove the Agent response from Core history.
An unregistered top-level comment whose creator is this exact App is still
recorded in Core for audit and human follower notification, but it is not an
Agent wake input. This prevents an operator-authored App comment from waking
the same Agent, replying to itself, and creating an undeliverable notification
addressed to the App ID. Exact registered/adopted outbound echo handling and
human same-content handling remain unchanged.

`createTaskCommentReconciler(...)` lists comments every 5–10 minutes for active
Task mappings, including mappings whose Task was not created by this App. Done
and cancelled Tasks remain eligible for a configurable 24–72 hour grace
window. Reconciliation enqueues the same durable work path and detects deleted
comments previously observed locally.

Core `NotificationPolicy` output is consumed by
`createFeishuNotificationAdapter(...)`. Each `event + recipient + feishu-im`
delivery has a durable receipt; ordinary deliveries use a 30–60 second merge
window and per-recipient rate limit. Review and explicit action-required
notices are immediate. The SDK sender uses a stable Feishu message UUID so a
crash before the local acknowledgement does not create another IM.

Production enables event intake explicitly with
`FEISHU_TASK_COMMENTS_ENABLED=1`. Disabled ordinary chat startup lazy-loads
neither the SQLite store nor its native dependency. The main process only
writes the durable inbox; `ecosystem.task-comments.config.cjs` owns the
separate worker, reconciliation, notification and C4 wake loops.

The production worker dynamically loads the installed Core coordinator and
comm-bridge idempotent inbound queue. A human comment is recorded in Core,
notifies the non-acting human audience, and wakes an `agent:*` assignee through
one durable C4 receipt. The reply endpoint is opaque and platform-owned;
`scripts/send.js` recognizes it and writes the Agent response back with the
exact Task v2 `reply_to_comment_id`. Agent notification identities are routed
to C4 and are never passed to Feishu as fake `open_id` values.

Core progress reports project through the same worker loop.
`createTaskProgressProjector(...)` claims the registered
`feishu-task-progress` outbox projection via `core.outbox.claim/ack/fail`,
ignores every non-progress event, and posts each `TaskProgressReported`
payload as a top-level App comment on the linked Task v2 task through
`createSdkTaskV2CommentApi(...).createComment`. The body is the full progress
message under a `【Zylos 任务进度】` header; when the message already fills the
comment body limit the header is dropped instead of truncating the report.
Deduplication reuses the outbound comment ledger keyed by the immutable Core
event ID, so redeliveries acknowledge as already sent instead of posting a
second comment. Comment-create ambiguity dead-letters the ledger row exactly
like Agent replies and never blindly retries; reconciler adoption or operator
redrive resolves it, and a Core task whose Task v2 link does not exist yet
fails retryably. The projection is registered out of band with
`task-comment-worker.js register --bootstrap-policy <from_now|from_beginning>`.
It issues no Core commands: a progress event is same-state, so projecting it
never moves task state, and the top-level App-authored comment stays outside
the Agent wake path.

### 4.6 Native Task closure acceptance gate

`evaluateNativeTaskClosure(...)` is the read-only acceptance Interface for a
managed Task comment closure. It opens the Core and Task comment SQLite files
in read-only mode and accepts a remote Reader Adapter. The production CLI uses
only the SDK Reader and marks reports as live/attestable; injected test Readers
are machine-distinguishable and cannot attest a pass.

Every case provides the exact Task GUID and inbound comment ID. A case may
also reference one sender receipt produced by the canary command below. The
gate derives the canonical Core comment event, immutable NotificationPolicy
decision, full recipient set, and delivery dedupe keys from the read-only Core
database rather than trusting caller assertions. It proves all of the following
before it passes:

- the GUID and linked Core Task have a one-to-one `feishu-task-v2`
  `ExternalLink`;
- the exact comment arrived through the realtime event source within the
  configured latency SLO and reached `processed`; the normal latency value is
  `received_at - occurred_at` and its raw cross-clock value remains in the
  report;
- exactly one sent outbound comment targets that inbound comment;
- the exact canonical comment has an action-required notification decision;
  its non-empty recipient/dedupe-key set normally matches sent Feishu receipts
  exactly, with no missing or unexpected recipient;
- when the commenter is the only human owner/acceptor/subscriber, the empty
  inbound decision cannot attest delivery by itself: the exact outbound ledger
  key must identify a matching Core Agent reply event, and that reply's
  immutable decision and sent receipt must target exactly the original human;
- the remote Task still exists, its GUID/title/Core marker match, no same-title
  lookalike is visible, and both remote comments belong to the same Task;
- the remote Agent comment has the exact `reply_to_comment_id`.

Failures are returned as stable codes in
`zylos.native-task-closure-gate/v2`; one poisoned case does not stop the
remaining cases. The CLI emits one JSON report and exits `0` for pass, `1` for
a gate failure, or `2` for invalid input/runtime assembly:

Successful case reports identify whether notification evidence came from the
`inbound-comment` decision or, for a sole-human canary, the exact
`agent-reply` decision. An empty inbound decision never counts as a receipt,
cannot have an inbound delivery row, and a second human role/subscription
disables the sole-human fallback.

```bash
npm run task-comments:gate -- --input /absolute/path/gate-input.json
```

When the Feishu event clock is ahead of the local receipt clock, an operator
may first create a same-host sender receipt for the exact canary comment:

```bash
canary_nonce="$(date -u +%Y%m%dT%H%M%SZ)-$$"
npm run task-comments:canary -- \
  --task-id <task-guid> \
  --content "Zylos native Task canary echo nonce=${canary_nonce}; reply with this exact nonce." \
  --output /absolute/path/sender-receipt.json
```

The sender first reserves the output path with exclusive create when
`--output` is supplied. It then runs `lark-cli task +comment --dry-run --as
user` and checks the real success envelope (`ok: true`, `identity: "user"`),
the Task v2 comment request body, and `data.context.app_id` before issuing the
live command. It checks the live response's `ok`, `identity`, and returned
`data.id`. The receipt contains the observed App context, returned comment ID,
local request bounds, and the generating hostname. A failed live attempt
leaves its response/error evidence in the reserved output and is not retried
by the sender.

Add the receipt path to its exact gate case:

```json
{
  "taskGuid": "<task-guid>",
  "commentId": "<comment-id>",
  "senderReceiptPath": "/absolute/path/sender-receipt.json"
}
```

The gate accepts sender timing only when the receipt's hostname matches the
current gate host and its App, Task, comment, dry-run request, and live
response binding all agree. It measures the conservative end-to-end bound as
`received_at - requestStartedAt`, while retaining the raw event-timestamp
delta as `eventTimestampLatencyMs`; the five-second SLO stays unchanged.
Sender receipts are operator evidence with strict shape and identity checks,
not a cryptographic attestation. Cases without a receipt keep the original
non-negative event-timestamp check and fail closed on clock skew.

The production CLI deliberately rejects remote fixtures. Deterministic tests
inject Readers directly into the library Interface; those reports are marked
non-live unless the SDK Reader is used. The gate never writes either SQLite
database and its SDK Adapter exposes only Task/comment read operations.

### 4.7 Native Task completion acceptance gate

`evaluateNativeTaskCompletionClosure(...)` separately attests the status side
of a native Task canary. Comment/reply evidence cannot substitute for this
gate. Each case contains only the exact Task GUID and Task v2 event ID. The
read-only gate derives every other assertion from the Feishu status inbox,
Commitment Core database, and the live SDK Reader. It proves:

- the GUID has one and only one `feishu-task-v2` link to the Core Task;
- the exact App/event row is durably acknowledged and contains
  `task_completed_update`;
- its immutable settlement is `submitted_for_review`, contains
  `SubmitForReview`, never contains `AcceptTask`, and records the exact
  idempotency key returned by the production Core mapper;
- the Core command at that mapper-returned key is `TaskSubmittedForReview`;
- the Core Task is in `review` with exactly one submission and zero acceptance
  events; and
- the same remote Task still has the linked Core marker, title, and a non-empty
  completion timestamp.

The production command is:

```bash
npm run task-status:gate -- --input /absolute/path/completion-gate.json
```

Only the SDK-assembled Reader can produce an attestable pass. Injected Readers
may validate deterministic tests but report `evidenceMode: injected` and fail
attestation. The gate writes neither database and never transitions Core from
review to accepted.

### 4.8 Native Task conservation gate

`auditNativeTaskConservation({ coreInventory, remote, deployment, signal })`
is the release-time read-only conservation Interface. Core supplies
`zylos.native-task-core-inventory/v1`, captured by its dedicated public
Task/external-link inventory command with full pagination and a stable snapshot.
The Feishu SDK Adapter independently scans both `todo` and `done` partitions
twice with the current App identity. It never prefilters by projection marker,
so an open App orphan cannot disappear before evaluation.

The gate requires `ready` and `in_progress` Agent tasks to have exactly one
linked `todo` card, and `review` tasks exactly one linked `done` card. Every
current card must agree across its description marker,
`extra.coreTaskId`, and persistent `feishu-task-v2` link. Active tasks without
an assignee, unmapped/cross-App Agent scopes, missing or duplicate links/cards,
malformed SDK rows, pagination faults, identity mismatch, snapshot movement,
abort, and timeout all fail closed. Human-assigned tasks do not force an App
card. Terminal Core tasks and unknown historical `done` cards are outside the
current cardinality denominator; a terminal task retaining a `todo` App card
is still an orphan failure.

The independent CLI accepts exactly one Core inventory source:

```bash
npm run task-conservation:gate -- \
  --core-inventory-file /absolute/path/native-task-core-inventory.json \
  --timeout-ms 60000
```

It can instead read `--core-inventory-stdin`, or execute a shell-free command
with `--core-inventory-command <executable>` and repeatable
`--core-inventory-arg <arg>`. Deployment identity is taken from
`ZYLOS_AGENT_ID`, `FEISHU_APP_ID`, and `FEISHU_TASK_V2_AGENT_APP_IDS`;
an explicitly configured `C4_WORK_INTAKE_DEFAULT_ASSIGNEE_ID` must match the
deployment Agent. Output schema is `zylos.native-task-conservation-gate/v1`:
exit `0` means pass, `1` means a deterministic conservation gap, and `2`
means invalid input, malformed inventory, API failure, abort, or timeout.

---

## 5. Configuration

### 5.1 config.json Structure

```json
{
  "enabled": true,
  "webhook_port": 3457,

  "bot": {
    "encrypt_key": ""
  },

  "owner": {
    "bound": false,
    "user_id": "",
    "open_id": "",
    "name": ""
  },

  "whitelist": {
    "enabled": false,
    "private_users": [],
    "group_users": []
  },

  "allowed_groups": [],
  "smart_groups": [],

  "proxy": {
    "enabled": false,
    "host": "",
    "port": 0
  },

  "message": {
    "context_messages": 10
  }
}
```

### 5.2 Configuration Reference

| Field | Type | Description |
|-------|------|-------------|
| enabled | boolean | Component enable/disable toggle |
| webhook_port | number | Webhook listening port |
| bot.encrypt_key | string | Feishu event encryption key (optional) |
| owner.bound | boolean | Whether an owner has been bound |
| owner.user_id | string | Owner's user_id |
| owner.open_id | string | Owner's open_id |
| owner.name | string | Owner's display name |
| whitelist.enabled | boolean | Whitelist enable/disable toggle |
| whitelist.private_users | string[] | Whitelisted users for direct messages |
| whitelist.group_users | string[] | Whitelisted users for group chats |
| allowed_groups | object[] | Groups where @mention is allowed |
| smart_groups | object[] | Groups where all messages are monitored |
| proxy.enabled | boolean | Proxy enable/disable toggle |
| message.context_messages | number | Number of group context messages to include |

### 5.3 Environment Variables (~/zylos/.env)

```bash
# Feishu App credentials (required)
FEISHU_APP_ID=cli_xxx
FEISHU_APP_SECRET=xxx
```

---

## 6. Security

### 6.1 Trusted Owner Initialization

**Design principle**: Only a trusted operator with local access to the component host can configure the owner. Inbound messages never claim or replace owner identity.

After install or upgrade, verify the intended operator's Feishu `open_id` from a trusted account directory and run:

```bash
node ~/zylos/.claude/skills/feishu/src/admin.js bind-owner ou_xxx "Owner Name"
```

The command stores the `open_id` and optional display name, refuses to replace an existing owner, and sends no Feishu message.

### 6.2 User Validation Flow

```
User sends message
      │
      ▼
┌─────────────────┐
│ Is owner?       │ → Yes → Allow
└────────┬────────┘
         │ No
         ▼
┌─────────────────┐
│ Whitelist off?  │ → Yes → Allow
└────────┬────────┘
         │ No (whitelist enabled)
         ▼
┌─────────────────┐
│ On whitelist?   │ → Yes → Allow
└────────┬────────┘
         │ No
         ▼
       Ignore message
```

### 6.3 Group Permissions

| Group Type | @mention response | Receive all messages | Permission required |
|------------|:-----------------:|:--------------------:|---------------------|
| smart_groups | Y | Y | None |
| allowed_groups | Y | N | Whitelist or Owner |
| Other groups | Owner only | N | Owner only |

---

## 7. Differences from Telegram Component

| Aspect | zylos-telegram | zylos-feishu |
|--------|---------------|------------|
| Protocol | Telegram Bot API (long polling) | Feishu WebSocket (HTTP POST) |
| Entry point | bot.js (Telegraf) | index.js (Express) |
| Authentication | Bot Token | App ID + Secret -> tenant_access_token |
| Message encryption | None | AES-256-CBC (optional) |
| Owner identifier | chat_id + username | user_id + open_id |
| Whitelist structure | chat_ids[] + usernames[] | private_users[] + group_users[] |
| CLI tool | None | cli.js (documents/spreadsheets/calendar/groups) |
| Additional features | None | Spreadsheet read/write, document access, calendar queries |

---

## 8. Service Management

### 8.1 PM2 Configuration

```javascript
// ecosystem.config.cjs
const path = require('path');
const os = require('os');

module.exports = {
  apps: [{
    name: 'zylos-feishu',
    script: 'src/index.js',
    cwd: path.join(os.homedir(), 'zylos/.claude/skills/feishu'),
    env: { NODE_ENV: 'production' }
  }]
};
```

### 8.2 Service Commands

```bash
pm2 start ~/zylos/.claude/skills/feishu/ecosystem.config.cjs
pm2 stop zylos-feishu
pm2 restart zylos-feishu
pm2 logs zylos-feishu
```

---

## 9. Lifecycle Management (v2 Hooks)

### 9.1 Install/Uninstall Flow

```bash
# Install
zylos install feishu
# 1. git clone to ~/zylos/.claude/skills/feishu
# 2. npm install
# 3. Create data_dir
# 4. Register PM2 service
# 5. Execute post-install hook

# Upgrade
zylos upgrade feishu
# 1. pre-upgrade hook (backup config)
# 2. git pull
# 3. npm install
# 4. post-upgrade hook (config migration)
# 5. PM2 restart service

# Uninstall
zylos uninstall feishu [--purge]
# 1. Remove PM2 service
# 2. Delete skill directory
# 3. --purge: delete data directory
```

---

## 10. Acceptance Criteria

- [ ] `zylos install feishu` completes installation on a fresh environment
- [ ] `node send.js <chat_id> <message>` sends messages correctly
- [ ] Direct messages are correctly forwarded to c4-receive
- [ ] Group @mentions include context and are forwarded to c4-receive
- [ ] Images are downloaded and their paths are passed through
- [ ] Auto owner binding flow works correctly
- [ ] Owner can @bot in any group to trigger a response
- [ ] admin.js correctly manages configuration
- [ ] `zylos upgrade feishu` preserves user config and performs migration
- [ ] `zylos uninstall feishu` cleans up correctly

---

## Appendix

### A. Dependencies

```json
{
  "dependencies": {
    "@larksuiteoapi/node-sdk": "^1.0.0",
    "axios": "^1.6.0",
    "dotenv": "^16.4.5",
    "express": "^4.18.2",
    "form-data": "^4.0.0"
  }
}
```

### B. References

- [Feishu Open Platform Documentation](https://open.feishu.cn/document/)
- [Feishu/Lark Node SDK](https://github.com/larksuite/node-sdk)
- [zylos-telegram DESIGN.md](../zylos-telegram/DESIGN.md)

---

*End of document*

## Group context cursor behavior (v0.4.2 line)

**Group context window** (`src/lib/group-context.js`): the context of a handled
group message is the in-memory history of that chat in chronological order,
without the message itself, starting after the group cursor and capped at
`historyLimit` / `context_messages`. The cursor (`group-cursors.json`) is the id
of the last group message Core confirmed: it is moved by `markCursorDelivered`,
which is passed to `sendToC4` as `onSuccess` and to the reject callback as
`onStored`, and runs at most once per message. TRY_LATER / MAYBE_LOST, a throw
before sending, or a crash before Core answers leave the cursor where it was, so
the next handled message still carries the undelivered one as context. A
confirmation for a message that is older than the current cursor (two
@mentions in one chat finishing out of order) does not move the cursor back. A
cursor that is no longer in memory means no lower bound (last N messages).


---

## 5. Configuration

### 5.1 config.json Structure

```json
{
  "enabled": true,
  "webhook_port": 3457,

  "bot": {
    "encrypt_key": ""
  },

  "owner": {
    "bound": false,
    "user_id": "",
    "open_id": "",
    "name": ""
  },

  "whitelist": {
    "enabled": false,
    "private_users": [],
    "group_users": []
  },

  "allowed_groups": [],
  "smart_groups": [],

  "proxy": {
    "enabled": false,
    "host": "",
    "port": 0
  },

  "message": {
    "context_messages": 10
  }
}
```

### 5.2 Configuration Reference

| Field | Type | Description |
|-------|------|-------------|
| enabled | boolean | Component enable/disable toggle |
| webhook_port | number | Webhook listening port |
| bot.encrypt_key | string | Feishu event encryption key (optional) |
| owner.bound | boolean | Whether an owner has been bound |
| owner.user_id | string | Owner's user_id |
| owner.open_id | string | Owner's open_id |
| owner.name | string | Owner's display name |
| whitelist.enabled | boolean | Whitelist enable/disable toggle |
| whitelist.private_users | string[] | Whitelisted users for direct messages |
| whitelist.group_users | string[] | Whitelisted users for group chats |
| allowed_groups | object[] | Groups where @mention is allowed |
| smart_groups | object[] | Groups where all messages are monitored |
| proxy.enabled | boolean | Proxy enable/disable toggle |
| message.context_messages | number | Number of group context messages to include |

### 5.3 Environment Variables (~/zylos/.env)

```bash
# Feishu App credentials (required)
FEISHU_APP_ID=cli_xxx
FEISHU_APP_SECRET=xxx
```

---

## 6. Security

### 6.1 Trusted Owner Initialization

**Design principle**: Only a trusted operator with local access to the component host can configure the owner. Inbound messages never claim or replace owner identity.

After install or upgrade, verify the intended operator's Feishu `open_id` from a trusted account directory and run:

```bash
node ~/zylos/.claude/skills/feishu/src/admin.js bind-owner ou_xxx "Owner Name"
```

The command stores the `open_id` and optional display name, refuses to replace an existing owner, and sends no Feishu message.

### 6.2 User Validation Flow

```
User sends message
      │
      ▼
┌─────────────────┐
│ Is owner?       │ → Yes → Allow
└────────┬────────┘
         │ No
         ▼
┌─────────────────┐
│ Whitelist off?  │ → Yes → Allow
└────────┬────────┘
         │ No (whitelist enabled)
         ▼
┌─────────────────┐
│ On whitelist?   │ → Yes → Allow
└────────┬────────┘
         │ No
         ▼
       Ignore message
```

### 6.3 Group Permissions

| Group Type | @mention response | Receive all messages | Permission required |
|------------|:-----------------:|:--------------------:|---------------------|
| smart_groups | Y | Y | None |
| allowed_groups | Y | N | Whitelist or Owner |
| Other groups | Owner only | N | Owner only |

---

## 7. Differences from Telegram Component

| Aspect | zylos-telegram | zylos-feishu |
|--------|---------------|------------|
| Protocol | Telegram Bot API (long polling) | Feishu WebSocket (HTTP POST) |
| Entry point | bot.js (Telegraf) | index.js (Express) |
| Authentication | Bot Token | App ID + Secret -> tenant_access_token |
| Message encryption | None | AES-256-CBC (optional) |
| Owner identifier | chat_id + username | user_id + open_id |
| Whitelist structure | chat_ids[] + usernames[] | private_users[] + group_users[] |
| CLI tool | None | cli.js (documents/spreadsheets/calendar/groups) |
| Additional features | None | Spreadsheet read/write, document access, calendar queries |

---

## 8. Service Management

### 8.1 PM2 Configuration

```javascript
// ecosystem.config.cjs
const path = require('path');
const os = require('os');

module.exports = {
  apps: [{
    name: 'zylos-feishu',
    script: 'src/index.js',
    cwd: path.join(os.homedir(), 'zylos/.claude/skills/feishu'),
    env: { NODE_ENV: 'production' }
  }]
};
```

### 8.2 Service Commands

```bash
pm2 start ~/zylos/.claude/skills/feishu/ecosystem.config.cjs
pm2 stop zylos-feishu
pm2 restart zylos-feishu
pm2 logs zylos-feishu
```

---

## 9. Lifecycle Management (v2 Hooks)

### 9.1 Install/Uninstall Flow

```bash
# Install
zylos install feishu
# 1. git clone to ~/zylos/.claude/skills/feishu
# 2. npm install
# 3. Create data_dir
# 4. Register PM2 service
# 5. Execute post-install hook

# Upgrade
zylos upgrade feishu
# 1. pre-upgrade hook (backup config)
# 2. git pull
# 3. npm install
# 4. post-upgrade hook (config migration)
# 5. PM2 restart service

# Uninstall
zylos uninstall feishu [--purge]
# 1. Remove PM2 service
# 2. Delete skill directory
# 3. --purge: delete data directory
```

---

## 10. Acceptance Criteria

- [ ] `zylos install feishu` completes installation on a fresh environment
- [ ] `node send.js <chat_id> <message>` sends messages correctly
- [ ] Direct messages are correctly forwarded to c4-receive
- [ ] Group @mentions include context and are forwarded to c4-receive
- [ ] Images are downloaded and their paths are passed through
- [ ] Auto owner binding flow works correctly
- [ ] Owner can @bot in any group to trigger a response
- [ ] admin.js correctly manages configuration
- [ ] `zylos upgrade feishu` preserves user config and performs migration
- [ ] `zylos uninstall feishu` cleans up correctly

---

## Appendix

### A. Dependencies

```json
{
  "dependencies": {
    "@larksuiteoapi/node-sdk": "^1.0.0",
    "axios": "^1.6.0",
    "dotenv": "^16.4.5",
    "express": "^4.18.2",
    "form-data": "^4.0.0"
  }
}
```

### B. References

- [Feishu Open Platform Documentation](https://open.feishu.cn/document/)
- [Feishu/Lark Node SDK](https://github.com/larksuite/node-sdk)
- [zylos-telegram DESIGN.md](../zylos-telegram/DESIGN.md)

---

*End of document*
