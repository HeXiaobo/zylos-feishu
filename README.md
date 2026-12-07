For this fork, use the [verified installation/upgrade entry](UPGRADE.md).
The default channel selects qualified stable releases; preview versions require
an explicit request. A Git tag alone is not a published installation target.

<p align="center">
  <img src="./assets/logo.png" alt="Zylos" height="120">
</p>

<h1 align="center">zylos-feishu</h1>

> **Zylos** (/ˈzaɪ.lɒs/ 赛洛丝) — Give your AI a life

<p align="center">
  飞书 (Feishu) messaging component for <a href="https://github.com/zylos-ai/zylos-core">Zylos</a> agents.
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20.20.0-brightgreen.svg" alt="Node.js"></a>
  <a href="https://discord.gg/GS2J39EGff"><img src="https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white" alt="Discord"></a>
  <a href="https://x.com/ZylosAI"><img src="https://img.shields.io/badge/X-follow-000000?logo=x&logoColor=white" alt="X"></a>
  <a href="https://zylos.ai"><img src="https://img.shields.io/badge/website-zylos.ai-blue" alt="Website"></a>
  <a href="https://coco.xyz"><img src="https://img.shields.io/badge/Built%20by-Coco-orange" alt="Built by Coco"></a>
</p>

<p align="center">
  <a href="./README.zh-CN.md">中文</a>
</p>

---

- **Talk through Feishu** — your AI agent speaks Feishu, both private chats and group conversations
- **Explicit group activation** — group messages require @mention by default; trusted groups can opt into legacy smart mode
- **Trusted owner setup** — bind the operator from the local admin CLI; inbound messages cannot claim admin
- **Rich Feishu integration** — documents, spreadsheets, calendar — not just messaging

## Getting Started

Tell your Zylos agent:

> "Install this Feishu fork: https://github.com/HeXiaobo/zylos-feishu"

Or use the CLI:

```bash
zylos add HeXiaobo/zylos-feishu
```

Zylos will guide you through the setup, including configuring your Feishu app credentials. Before using owner-only access, bind the trusted operator from the host's local shell:

```bash
node ~/zylos/.claude/skills/feishu/src/admin.js bind-owner ou_xxx "Owner Name"
```

Replace `ou_xxx` with the intended operator's Feishu `open_id`, verified from a trusted account directory. The first person to message the bot never becomes owner automatically.

## Managing the Bot

Just tell your Zylos agent what you need:

| Task | Example |
|------|---------|
| Add user to whitelist | "Add user xxx to feishu whitelist" |
| Check status | "Show feishu bot status" |
| Restart bot | "Restart feishu bot" |
| Upgrade | "Upgrade feishu component" |
| Uninstall | "Uninstall feishu component" |

Or manage via CLI:

```bash
zylos upgrade feishu
zylos uninstall feishu
```

## Group Chat Behavior

| Scenario | Bot Response |
|----------|--------------|
| Private chat (owner/whitelisted) | Responds via Claude |
| @mention in allowed group | Responds with recent context |
| Message in an explicitly configured smart group | Evaluated without @mention; irrelevant or unauthorized passive traffic stays silent, and structured task intake remains disabled |
| Owner @mention in any group | Responds unless group chat is globally disabled |
| Unknown user | Ignored |

## Card Output

Outbound text is sent as an interactive card when it contains markdown, provided
`message.useMarkdownCard` is enabled. Set `message.alwaysCard: true` to send
**every** message as a card, including plain text (default: `false`, i.e. only
markdown-bearing messages become cards).

## WebSocket Card Submissions

WebSocket card actions can be forwarded to an authenticated local receiver. This
is disabled by default. Subscribe the application to `card.action.trigger` and
set `card_actions` in the runtime config:

```json
{
  "card_actions": {
    "enabled": true,
    "endpoint": "http://127.0.0.1:3379/callback",
    "bearer_key_file": "/absolute/path/to/receiver.key",
    "message_ids": ["om_example"],
    "chat_ids": ["oc_example"],
    "operator_ids": ["ou_example"],
    "timeout_ms": 2000
  }
}
```

All three ID lists are required. Events must match the current application and
one entry in each list. Other card actions are ignored. The endpoint must use
HTTP with the numeric loopback address `127.0.0.1` or `[::1]`; redirects are
rejected. Store the bearer key in a private file, outside the repository.

The receiver gets a v2 envelope with `header.app_id`, `header.event_type`, and
`event.action`, `event.operator.open_id`, `event.context`. Only action values,
form values and the matched identifiers are forwarded; SDK tokens are omitted.
It must return a JSON `toast` with `type` and `content` within two seconds.
Only the toast is sent back to Feishu. Receiver errors return an unknown-result
notice; the bridge does not retry submissions. The receiver owns business
validation and duplicate handling. This setting does not enable HTTP webhook
card actions.

## Natural-language WorkIntake

WorkIntake is opt-in. Set `workIntake.enabled` in
`~/zylos/components/feishu/config.json`, configure a member policy, and provide
`FEISHU_WORK_INTAKE_CONTEXT_SECRET` (at least 32 bytes) in `~/zylos/.env`:

```json
{
  "workIntake": {
    "enabled": true,
    "timeZone": "Asia/Shanghai",
    "confirmationTtlMs": 900000
  },
  "memberAccessPolicy": {
    "mode": "tenant_members",
    "tenantKey": "your-tenant-key",
    "memberIds": [],
    "departmentIds": []
  }
}
```

`mode` can be `owner`, `tenant_members`, `departments`, or `allowlist`.
Non-owner policies require an exact tenant match and every decision is appended
to `logs/member-access-audit.jsonl`. Group task and WorkIntake entry always
require an exact bot @mention. Smart mode affects ordinary conversation only;
no-mention messages are not mapped into the structured task protocol. An
explicitly configured group uses its own `allowFrom` sender policy, including
for external members; the global member policy still protects direct messages
and unconfigured groups admitted by `groupPolicy: "open"`. WorkIntake remains
exact-mention gated and requires its dedicated capability configuration.
Stable confirmation data is persisted to a local `0600` outbox before delivery.
Each attempt signs a fresh card, and transient failures or process restarts retry
with the same Feishu UUID.

## Documentation

- [SKILL.md](./SKILL.md) — Component specification
- [DESIGN.md](./DESIGN.md) — Architecture and design
- [CHANGELOG.md](./CHANGELOG.md) — Version history

## Contributing

See [Contributing Guide](https://github.com/zylos-ai/.github/blob/main/CONTRIBUTING.md).

## Built by Coco

Zylos is the open-source core of [Coco](https://coco.xyz/) — the AI employee platform.

We built Zylos because we needed it ourselves: reliable infrastructure to keep AI agents running 24/7 on real work. Every component is battle-tested in production at Coco, serving teams that depend on their AI employees every day.

Want a managed experience? [Coco](https://coco.xyz/) gives you a ready-to-work AI employee — persistent memory, multi-channel communication, and skill packages — deployed in 5 minutes.

## License

[MIT](./LICENSE)

## Upgrading this fork

Give your resident Agent this repository link and request latest or a named version.
The [upgrade entrypoint](UPGRADE.md) selects **only feishu**, preserves the installed
companions, and reuses the shared operator tools without installing Core.
