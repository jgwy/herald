# Changelog

**English** | [简体中文](CHANGELOG.zh-CN.md)

All notable changes to Herald are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0, minor versions may contain breaking changes.

## [Unreleased]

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

[Unreleased]: https://github.com/jgwy/herald/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/jgwy/herald/releases/tag/v0.1.0
