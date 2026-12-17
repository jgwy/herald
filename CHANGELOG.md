# Changelog

**English** | [简体中文](CHANGELOG.zh-CN.md)

All notable changes to Herald are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0, minor versions may contain breaking changes.

## [Unreleased]

## [0.1.1] - 2026-12-17

### Added

- **Agent notes per audience**: each audience (the owner, each group, each other person, each CLI user) has its own notes folder under `<data>/spaces/<space>/agent-memory/`; Claude Code uses it as its native auto-memory, other harnesses get `MEMORY.md` at the start of a conversation. Overheard rounds and tainted turns don't write to it, and a turn that ends tainted has its changes put back. Distillation now runs only for harnesses without native memory.
- **`transfer` tool**: a message can be handed to another still-warm session of the same chat instead of opening a new one.
- **Cards**: `send_message card` with a headline, large key figures, link buttons and up to six reply buttons (never a label that would decide an approval or run a command); channels can redraw a sent message in place (`Channel.redraw`, implemented for Feishu/Lark).
- **CLI ↔ chat identity link**: `owner_config friend op=link` ties a person's chat identity to their CLI account, and `op=rename` renames a friend.
- **`write:web` grant**: opens the egress write proxy for the work it covers; each start counts as one use of the grant.
- **Rule merges**: `owner_config rule_add replaces=[ids]` merges rules and keeps their scope; a full rule list is refused instead of dropping the oldest rule.
- **Watchdog**: running tasks are patrolled for stalls and run-time limits and requeued a bounded number of times.

### Changed

- **Restarts no longer wait for running tasks**: container harnesses run detached and are re-adopted by the next server process.
- **Sessions** rotate only when the prompt cache has gone cold and the context is large; topic threads rotate to `<key>-rN`.
- **Group discipline before sending**: per-round caps on messages to a group, near-repeats returned to the model (override with `repeat=true`), and final answers that only echo a sibling's message, only report what the task already sent, are raw API JSON in a main group, or claim a grant that was never made are kept out of chats.
- **Approvals and waiting requests** expire quietly after two days; a refusal posts nothing in groups.
- **Bursts**: consecutive messages from one person within 5 s are merged (waiting at most 30 s). `unsend` has no age or count limit; `send_message at` reaches 14 days ahead.
- **Defaults**: replies to other agents capped at 20 per hour, output up to 16,000 tokens, owner rules capped at 120 and tidied daily.
- **Code layout**: large modules split (`core/conversation/{outbound,sent-checks,chats,owner-commands,chat-state}.ts`, the scheduler, harness registry, extension loader and CLI server); the old files re-export.
- **Worker image** on Node 26.15.

### Fixed

- Task input files are replaced rather than written through, so a symlink left in a workspace cannot redirect them.
- Claude Code's weekly-limit message is recognised, so failover happens.
- A QQ message made only of face tags counts as a greeting (an emoji reaction, no reply).

## [0.1.0] - 2026-12-06

First public release.

### Added

- **Kernel** (`core/`): a control service with an encrypted SQLite store, a scheduler that runs every task in its own container, task lifecycle (`awaiting_approval`, `queued`, `scheduled`, `running`, `complete`, `blocked`, `paused`, `cancelled`) and pick-up of running tasks after a restart.
- **Spaces**: per-space credentials, knowledge base, sessions and working folders, with source marking that blocks leaks across spaces.
- **Broker**: every outside action from a task container (messages, knowledge base, Git, extension tools) goes through the control service and is checked by identity, space and grant; containers hold no credentials and reach the web only through a read-only egress proxy.
- **Approvals and access**: owner approvals for risky or irreversible operations, roles for owner, members and guests, and grants managed from the dashboard and chat.
- **Harnesses**: Claude Code, Codex and Antigravity as ordered, interchangeable executors, with hand-over (conversation and outputs) when one runs out of quota or fails.
- **Channels**: Feishu/Lark, QQ and WeChat connectors, plus the `herald` CLI (single-file client with self-update and a public help page).
- **Dashboard** (`web/`): React dashboard with first-admin setup token, password + TOTP login and recovery codes; connections for harnesses and channels; tasks, approvals, usage and settings.
- **Extensions**: SDK (`core/sdk.ts`, `web/sdk.ts`) for tools, HTTP routes, dashboard cards, CLI commands, prompt hooks and background jobs; version ranges checked on load; `extensions/example` as a starting point.
- **Knowledge and memory**: per-space library, conversation recall, skills read on demand, MCP servers from `config/mcp.json`, and a shared MCP tool server (`mcp/server.mjs`) for all harnesses.
- **Configuration**: deployment settings in `config/profile.json` (agent name, owner, time zone, language, public URL, enabled extensions), persona and guides in `config/`, neutral English default prompts.
- **Operations**: worker image (`image/`), systemd unit, Caddy and HTTPS settings, egress proxy, Git helper container, install script, encrypted backups and safe restart (`deploy/`).
- **Tooling**: `scripts/check` (type checks, SDK-only import rule, `.mjs` syntax), `scripts/fetch-skills` for third-party skills, and a `node --test` suite.

### Known limitations

- The dashboard and server messages are in Chinese; strings are not yet extracted for translation.

[Unreleased]: https://github.com/jgwy/herald/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/jgwy/herald/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/jgwy/herald/releases/tag/v0.1.0
