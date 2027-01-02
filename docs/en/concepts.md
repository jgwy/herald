[中文](../zh/concepts.md)

# Concepts

How Herald is put together, and the words the rest of the documentation uses. Installation is in [getting-started.md](getting-started.md).

## Architecture

```
  Feishu/Lark · QQ · WeChat ──┐
  (channels/<id>)             │                                   ┌──────────── task container (one per task) ─────────┐
  CLI  (channels/cli)  ───────┼──▶ control service (core/) ──────▶│ harness runner (harnesses/<id>)                     │
  Dashboard (web/)  ──────────┘    127.0.0.1:18760                 │ Herald MCP server (core/mcp/server.mjs) + your MCP  │
                                   · store (SQLite, sealed creds)  │ shell, files, /workspace, /library (read-only)      │
                                   · access rules (core/access)    └───────┬──────────────────────────┬──────────────────┘
                                   · scheduler (core/tasks)                │ HTTP, task token          │ web reads only
                                   · conversation, knowledge               ▼                           ▼
                                   · extensions (extensions/<id>)   broker (core/broker)        egress proxy (deploy/egress)
                                          ▲                         172.30.77.1:18761           172.30.77.60:8080
                                          └──── allow / refuse ◀────┘                                  │
                                                                                                       ▼
                                                                                                public web
```

- **Channels** bring messages in and deliver replies. Every inbound message goes through one pipeline (`core/conversation/inbound.ts`), whatever the platform. The CLI has its own routes (`/api/cli/*`) instead of the channel contract. See [channels.md](channels.md).
- **The control service** (`core/main.ts`) owns the data, decides who may do what, schedules tasks and serves the dashboard API.
- **Task containers** run the harness. They hold no credentials and have no route to the internet; everything they do outside goes through the broker, and web reads go through the egress proxy.
- **Extensions** add tools, HTTP routes, dashboard cards, CLI commands, prompt hooks and background jobs through `core/sdk.ts`, without changing the kernel. See [extensions.md](extensions.md).

## Spaces (scenes)

A space is an isolation unit with its own credentials, knowledge, sessions and working folder (`<data>/spaces/<id>/`). The database and code call it a *space*; the profile and dashboard call it a *scene* (场景). Kinds:

| id / kind | What |
|---|---|
| `private` | The owner's private, cross-company space ("personal global memory"). Created on first start. |
| `shared` | Shared knowledge every company may read. Created on first start; tasks don't run in it. |
| company (`co-xxxxxxxx`, kind `company`) | One organisation with its chat platform (`feishu`, `qq`). Created in the dashboard. |
| `guest` | Where CLI members' and visitors' requests run, on the separate `herald-guest` network. Created on first start. |

Data a task reads marks it (*taint*) with the scopes it came from. A reply goes to a chat only if that chat's audience may see all of them; otherwise it goes to the owner privately and the chat gets a short notice. One bot can be marked as the owner's **global entry**: in its chats the owner can work across companies, while sensitive results still go only to his private chat.

Who a task works for is its **audience**: `owner` (the owner himself), `member` (anyone else in a company scene, other agents, overheard rounds, background passes) or `guest` (tasks in the `guest` space). Tools, MCP servers and guides are offered by audience.

## Tasks

Everything Herald does is a task (table `tasks`): a request from a chat, the dashboard, the CLI, an extension webhook, or a background pass.

**Modes**

| Mode | Meaning |
|---|---|
| `work` | Authorised work; may write (send messages, commit, call write tools) within its permissions. |
| `qa` | Read-only question and answer; the working folder is mounted read-only. |
| `distill` | Legacy background task type retained for history and access checks. It cannot send messages or edit the knowledge library. Community installations do not schedule new knowledge passes. |

**Lifecycle**

```
awaiting_approval ──approve──▶ queued ──▶ running ──▶ complete
                                 ▲  │         │
            scheduled ───wake────┘  │         ├──▶ blocked     (needs the owner, or an outside write is unconfirmed)
  (follow-up or retry at next_wake) │         ├──▶ paused      (owner paused it)
                                    └─────────┴──▶ cancelled
```

- The owner's own requests start `queued`; other people's work requests start `awaiting_approval`.
- Scheduled follow-ups and retries use `next_wake`. The control service wakes them when due. See [operations](operations.md).
- From the dashboard the owner can pause, cancel, approve or resume a task.
- By default 4 tasks run at once, plus 1 slot kept for interactive messages; tasks of the same conversation run one after another. These and other collaboration settings are on the dashboard (群协作).
- When the service restarts, running harnesses are re-attached. A task whose outside write had no confirmed result is set to `blocked` rather than repeated.

**Sessions.** The owner can start a fresh context with `/reset`. The host rotates an eligible conversation when its reported context exceeds the configured limit (150,000 tokens by default) or its contents cannot be disclosed to the current chat. Idle time alone does not trigger rotation or compression. A new native session can receive at most the latest eligible exchange from the same conversation within the past day. History and knowledge pages retain their access rules.

## Harnesses and failover

A harness is the agent program that runs a task: `claude-code`, `codex`, `antigravity` (folders under `harnesses/`). They are peers: the kernel names none of them. All get the same system prompt, the same tools (through Herald's MCP server `herald`), the same container and the same permissions.

Choose a harness explicitly or configure standing routes and a preferred order. For each task Herald filters eligible harnesses and profiles by workspace, role and availability. A routing extension can select among eligible candidates. When no explicit selection applies, the host follows the configured order. These events can trigger failover:

- the account cannot run at all (expired login, unpaid subscription): out of rotation for a while, the owner is told once;
- it hits its usage limit: the next one takes over (and new tasks until the reset); if none is available, the task retries after the reset;
- the model service behind a relayed harness fails;
- the model's own safeguards refuse a turn.

Each harness keeps its own native session; on a switch the new one reads the hand-over record. Model defaults per role (`work`, `listen`, `light`, `cli`) can come from the profile (`models.defaults`) or the dashboard. See [harnesses.md](harnesses.md).

## The broker

Every outside action of a task (sending a message, reading the inbox, knowledge search and writes, Git, shell in the space, extension tools, model relays) is an HTTP call to the broker on the task network gateway (`172.30.77.1:18761`; guests reach it through a relay on `172.30.78.1`). Each call carries the task's token. The broker checks who the task works for, which space it is in, what it has read and what the owner granted, then runs the action on the server side (where the credentials are) or refuses with a reason the agent can act on.

Permission rules are all in `core/access/` (`can()` / `must()`); routes and tools ask, they don't decide. See [permissions.md](permissions.md).

## The egress proxy

Task containers sit on `--internal` Docker networks. Their only way to the web is the egress proxy (`deploy/egress`), which by default allows reading public sites (GET/HEAD/OPTIONS and `git clone`) and refuses private ranges, cloud metadata and Herald's own network. Configurable intranet hosts go through an optional intranet proxy, and `url`-type MCP servers get exactly their endpoint opened for POST. The owner's own authorised work can be given full write access to public hosts with `network.ownerWrite` (off by default). See [configuration.md](configuration.md#network).

## Knowledge library and memory

- **Knowledge library**: Markdown pages and attachments under `<data>/library/<scope>/` (scopes: each company id, `shared`, `private`). The folder is a git repository; every write is a commit, and `<scope>/INDEX.md` is generated. SQLite (`documents`, `kb_fts`, trigram so Chinese search works) is only the index. Files edited directly on the server are re-indexed every 10 minutes and on start. Containers mount `/library` read-only: a company task sees its company and `shared`; `private` is mounted only for the owner's private and dashboard tasks. Tools: `knowledge` (search/read) and `remember` (write, limited by what the task has read).
- **Task history.** Eligible tasks leave an *episode* containing the request, outcome and any extension traces. Use `recall` to find prior work by keyword, date or chat. The host filters records by access before ranking results. Tests, restricted connections and shared threads are excluded.
- **Automatic context.** For eligible requests, Herald matches keywords against records visible to the current audience. It includes up to five task summaries and three page references with titles and short summaries. A fresh session gets the same access checks. Use `recall` or `knowledge` for details.
- **What persists.** Save verified decisions with `remember` and lasting instructions in owner rules. Schedule any background maintenance your product needs separately.
- **Guides and skills**: guides are how-tos the agent reads on demand (`read_guide`); skills are `SKILL.md` folders mounted at `/opt/worker/skills/`. Both can be added without code ([configuration.md](configuration.md#persona-guides-and-skills)).

## Approvals at a glance

| Situation | What happens |
|---|---|
| The owner asks for work | Runs at once as authorised work. |
| Someone else asks (`/任务 …`, or a task's `request_work`) | Waits in `awaiting_approval`; the owner approves on the dashboard or replies `批准 <id>` / `拒绝 <id>` (or `approve <id>` / `reject <id>`). |
| A tool is about to do something risky (merge, push to a default branch, change repository settings…) | A single-operation approval: the owner gets a short code in his private chat and answers `批准 ab12cd` (or `approve ab12cd`). Covers exactly that one operation. |
| The owner has pre-authorized this class of operations | A *standing grant*: limited by what, where, for whom, how often per day and until when. Deletions, force pushes, making things public, adding people, operations beginning with `extension` and credentials are never covered. |
| Members of a company should get ordinary work done directly | The owner turns on member work for that company or chat. |

Details: [permissions.md](permissions.md).

## Glossary

| Term | Meaning | Where |
|---|---|---|
| owner (本人 / 主人) | The person the deployment belongs to; the only one with every permission. | `profile.owner` |
| agent name | What the agent calls itself; default "Herald". | `profile.agent.name` |
| space / scene (场景) | An isolation unit: `private`, `shared`, a company, `guest`. | table `spaces`, `profile.scenes` |
| harness / executor (执行器) | The agent program running a task. "executor" in the database. | `harnesses/<id>/`, `tasks.executor` |
| channel | A chat platform connector. Its dashboard card is a *connector*. | `channels/<id>/` |
| connector | A card on a scene's connection page; channels, harnesses and extensions can add one. | `core/extensions.ts` |
| task mode | `work`, `qa`, `distill`. | `tasks.mode` |
| role | What a task is, for picking a model: `work`, `listen`, `light`, `cli`. | `core/harness.ts` |
| audience | Who a task works for: `owner`, `member`, `guest`. | `core/access/who.ts` |
| CLI tier | `owner`, `friend`, `visitor`. | [cli.md](cli.md) |
| taint | The scopes a task has read; decides where its output may go. | `core/access/disclosure.ts` |
| global entry | The bot through which the owner works across companies. | channel config |
| overheard round (旁听) | A task from a group message that mentions the agent or owner without @. | `origin.implicit` |
| distill (整理知识) | Historical background task type. | `tasks.mode='distill'` |
| hand-over / takeover | What a new harness or fresh session gets of the previous work. | `core/tasks/continuity.ts` |
| broker | The server-side HTTP API through which tasks act. | `core/broker/` |
| egress proxy | The only web route out of task containers. | `deploy/egress/` |
| worker | The task image `herald-worker`, the `/opt/worker/` path in it, or the broker's object for one task. | `deploy/worker/` |
| episode | A searchable record of an eligible task. | `core/knowledge/memory.ts` |
| guide | A document the agent reads on demand with `read_guide`. | `prompts/guides/`, `config/library/` |
| skill | A `SKILL.md` folder mounted in containers. | `skills/`, `config/skills/` |
| standing grant (预先授权) | The owner's permission for a kind of operation without asking each time. | `core/access/grants.ts` |
| setup token | One-time token that authorises creating the admin on first run. | `<data>/control/setup-token` |
| worker-ready | Marker file telling the scheduler the worker image exists. | `<data>/control/worker-ready` |
