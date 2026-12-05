[中文](../zh/README.md)

# Herald documentation

Herald is a self-hosted agent platform: chat channels (Feishu/Lark, QQ, WeChat), a CLI and a web dashboard feed a scheduler that runs every task in its own container with a pluggable harness (Claude Code, Codex, Antigravity); a server-side broker checks every outside action; extensions add tools, routes and channels.

## Run it

| Page | For |
|---|---|
| [Getting started](getting-started.md) | Requirements, installation, the first admin sign-in, the first channel and task, local development. |
| [Concepts](concepts.md) | Architecture, spaces, tasks, harnesses and failover, the broker, the egress proxy, knowledge and memory, approvals, glossary. |
| [Configuration](configuration.md) | Every `config/profile.json` key, environment variables, `config/mcp.json`, persona, guides and skills. |
| [Operations](operations.md) | Upgrades and safe restart, backups and restore, health, the request log, events, long-term wakes, troubleshooting. |
| [CLI](cli.md) | The `herald` command: install, sign-in, account tiers, commands, the public `/cli` page and changelog. |

## Connect and extend

| Page | For |
|---|---|
| [Channels](channels.md) | Connecting Feishu/Lark, QQ and WeChat; writing a channel. |
| [Harnesses](harnesses.md) | Claude Code, Codex and Antigravity; order and failover; writing a harness. |
| [Permissions](permissions.md) | Who may do what: audiences, capabilities, approvals, standing grants, the CLI fence. |
| [Extensions](extensions.md) | Tools, routes, dashboard cards, CLI commands, prompt hooks and background jobs through the SDK. |
| [Integrations](integrations.md) | GitHub, GitLab, MCP servers and outside services such as Acme, done as extensions. |
| [Development](development.md) | Repository layout, kernel rules, checks and tests, contributing changes. |

New here? Read [Concepts](concepts.md) first, then follow [Getting started](getting-started.md).
