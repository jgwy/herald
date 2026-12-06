# Herald

**English** | [简体中文](README.zh-CN.md)

Herald is a self-hosted agent platform. One kernel connects chat channels (Feishu/Lark, QQ, WeChat), a command-line client and a web dashboard to a scheduler that runs every task in its own container with a pluggable harness (Claude Code, Codex, Antigravity). A server-side broker checks every action a task takes outside its container, and extensions add tools, HTTP routes and channels without touching the kernel.

Everything that makes a deployment yours lives outside the kernel: `config/profile.json`, your own persona and guides, skills, MCP servers and extensions. The agent's name is configurable (`agent.name`, default "Herald").

## Features

- **Many front doors, one agent**: Feishu/Lark, QQ and WeChat channels, a single-file CLI client (`channels/cli/herald.mjs`) and a React dashboard all feed the same scheduler.
- **One container per task**: tasks run in an isolated worker container with no direct internet access; web reads go through a read-only egress proxy, and the container never holds credentials.
- **Pluggable harnesses**: Claude Code, Codex and Antigravity are peers. They are ordered in the dashboard; when one runs out of quota, is wrongly refused or its model service fails, the task is handed to the next one together with the conversation and its outputs.
- **A broker for every outside action**: sending messages, knowledge-base access, Git and extension tools all go over HTTP to the control service, which allows or refuses them by identity, space and grant.
- **Spaces**: a company, a private space or a guest area, each with its own credentials, knowledge base, sessions and working folder. Material a task has read marks it with its source, and the server blocks leaks across spaces.
- **Approvals**: risky or irreversible operations wait for the owner's approval; tasks themselves can start in `awaiting_approval`.
- **Extensions**: tools, HTTP routes, dashboard cards, CLI commands, prompt hooks and background jobs, all through one SDK (`core/sdk.ts`).
- **Memory and knowledge**: per-space knowledge library, recall of past conversations, and skills the agent reads on demand.
- **Encrypted at rest**: credentials entered in the dashboard are encrypted with a master key kept apart from the data; the repository contains no credentials.

## Architecture

```
 channels/  Feishu · QQ · WeChat ─┐                                  ┌─ task container (one per task)
 channels/cli  CLI               ─┼─→ core/ kernel ──→ scheduler ─────┤   harnesses/<id>: Claude Code / Codex / Antigravity
 web/  dashboard                 ─┘   store · access · sessions       └─ mcp/server.mjs: tools shared by every harness
                                      knowledge · extensions/<id>                │
                                         ↑                                       │  HTTP (task token)
                                         └──────── broker (core/broker) ←────────┘
                                                        │
                                   outside world: chat platforms, Git, extension services
                                   (task containers reach the web only via deploy/egress)
```

- **Task lifecycle**: `awaiting_approval → queued / scheduled → running → complete | blocked | paused | cancelled`. Running harnesses are picked up again when the service restarts.
- **Repository layout**: `core/` kernel, `channels/<id>/` chat channels and CLI, `harnesses/<id>/` executors, `extensions/<id>/` extensions (`extensions/example` is a minimal one), `prompts/` neutral default prompts, `mcp/` the shared MCP tool server, `image/` the worker image, `web/` the dashboard, `config/` deployment configuration examples, `deploy/` systemd, Caddy, egress proxy and install script, `skills/` the manifest of third-party skills.

## Quick start

You need a Linux server with Docker, Node.js 26 (`>= 26.13.0`), pnpm and git. The full walkthrough, including the worker image, networks, HTTPS and the first login, is in **[docs/en/getting-started.md](docs/en/getting-started.md)**.

```sh
git clone https://github.com/jgwy/herald.git && cd herald
pnpm install --frozen-lockfile
cp config/profile.example.json config/profile.json   # owner, time zone, language, public URL…
scripts/fetch-skills                                  # third-party skills into skills/ (each keeps its own license)
pnpm build                                            # dashboard into dist/
docker build -t herald-worker:0.1.0 -f image/Dockerfile .
docker build -t herald-git:1 deploy/git
pnpm start                                            # = node core/main.ts; dashboard on http://127.0.0.1:18760
```

On first start the service writes a one-time setup token to `<HERALD_DATA>/control/setup-token` and prints it to its log. Open the dashboard, enter the token, create the admin account, bind a TOTP authenticator and keep the recovery codes; then connect harnesses and channels.

To try the dashboard without a server: `VITE_MOCK=1 pnpm exec vite`.

## Documentation

| Topic | English | 中文 |
|---|---|---|
| Overview | [docs/en/README.md](docs/en/README.md) | [docs/zh/README.md](docs/zh/README.md) |
| Getting started | [docs/en/getting-started.md](docs/en/getting-started.md) | [docs/zh/getting-started.md](docs/zh/getting-started.md) |
| Concepts | [docs/en/concepts.md](docs/en/concepts.md) | [docs/zh/concepts.md](docs/zh/concepts.md) |
| Configuration | [docs/en/configuration.md](docs/en/configuration.md) | [docs/zh/configuration.md](docs/zh/configuration.md) |
| Operations | [docs/en/operations.md](docs/en/operations.md) | [docs/zh/operations.md](docs/zh/operations.md) |
| CLI | [docs/en/cli.md](docs/en/cli.md) | [docs/zh/cli.md](docs/zh/cli.md) |
| Extensions | [docs/en/extensions.md](docs/en/extensions.md) | [docs/zh/extensions.md](docs/zh/extensions.md) |
| Channels | [docs/en/channels.md](docs/en/channels.md) | [docs/zh/channels.md](docs/zh/channels.md) |
| Harnesses | [docs/en/harnesses.md](docs/en/harnesses.md) | [docs/zh/harnesses.md](docs/zh/harnesses.md) |
| Permissions | [docs/en/permissions.md](docs/en/permissions.md) | [docs/zh/permissions.md](docs/zh/permissions.md) |
| Integrations | [docs/en/integrations.md](docs/en/integrations.md) | [docs/zh/integrations.md](docs/zh/integrations.md) |
| Development | [docs/en/development.md](docs/en/development.md) | [docs/zh/development.md](docs/zh/development.md) |

Contributing: [CONTRIBUTING.md](CONTRIBUTING.md). Changes: [CHANGELOG.md](CHANGELOG.md).

## Status

Herald **0.1.0** is the first public release and is still early: interfaces, the SDK and the database schema may change between minor versions. The dashboard and the server's own messages are in Chinese for now; strings have not been extracted for translation yet. The default prompts are in English, and the agent replies in the language set by `language` in `config/profile.json`.

## Security

Please do not report vulnerabilities in public issues. See [SECURITY.md](SECURITY.md) for how to report privately.

## Author

Herald was created by **Zhengming Zhang** ([montyzhang.com](https://montyzhang.com)), Southeast University, who maintains it. Contact: [zmzhang@astrollect.com](mailto:zmzhang@astrollect.com). Security reports go through [SECURITY.md](SECURITY.md), not email first.

## Citation

If Herald helps your research or product, please cite it. GitHub's **Cite this repository** button (from [CITATION.cff](CITATION.cff)) gives the same entry in APA and BibTeX.

```bibtex
@software{zhang2026herald,
  author  = {Zhang, Zhengming},
  title   = {Herald: A Self-Hosted AI Agent Platform},
  year    = {2026},
  version = {0.1.0},
  url     = {https://github.com/jgwy/herald},
  license = {AGPL-3.0-only}
}
```

> Zhang, Z. (2026). *Herald: A self-hosted AI agent platform* (Version 0.1.0) [Computer software]. https://github.com/jgwy/herald

## License

Copyright (C) 2026 Zhengming Zhang and the Herald contributors

Herald is free software released under the [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`). If you run a modified version and let others use it over a network, the AGPL requires you to offer them the corresponding source code.

Third-party skills fetched by `scripts/fetch-skills` are not part of this repository; each follows the license of its source.
