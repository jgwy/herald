# Herald

**English** | [简体中文](docs/README.zh-CN.md)

Herald is a self-hosted agent platform. One kernel connects chat channels (Feishu/Lark, QQ, WeChat), a command-line client and a web dashboard to a scheduler that runs every task in its own container with a pluggable harness (Claude Code, Codex, Antigravity, OpenCode, Pi or ACP). A server-side broker checks every action a task takes outside its container, and extensions add tools, HTTP routes and channels without touching the kernel.

Everything that makes a deployment yours lives outside the kernel: `config/profile.json`, your own persona and guides, skills, MCP servers and extensions. The agent's name is configurable (`agent.name`, default "Herald").

## Features

- **Many front doors, one agent**: Feishu/Lark, QQ and WeChat channels, a single-file CLI client (`channels/cli/herald.mjs`) and a React dashboard all feed the same scheduler.
- **English, Simplified Chinese and Traditional Chinese (Hong Kong and Taiwan).** Each account can choose its dashboard language. Set the agent’s [reply language](docs/en/configuration.md#dashboard-and-reply-languages) separately for a workspace or conversation.
- **One container per task**: tasks run in an isolated worker container with no direct internet access; web reads go through a read-only egress proxy, and the container never holds credentials.
- **Shared conversations.** Invite members to workspaces. Each participant has a separate execution session and can read published turns in a shared thread.
- **Model routing.** Configure the order of harnesses in the dashboard. Use execution profiles to assign providers and models to roles and workspaces. An extension can select among eligible profiles and observe usage and cache hits.
- **A broker for every outside action**: sending messages, knowledge-base access, Git and extension tools all go over HTTP to the control service, which allows or refuses them by identity, space and grant.
- **Spaces**: a company, a private space or a guest area, each with its own credentials, knowledge base, sessions and working folder. Material a task has read marks it with its source, and the server blocks leaks across spaces.
- **Approvals**: risky or irreversible operations wait for the owner's approval; tasks themselves can start in `awaiting_approval`.
- **Extensions**: tools, HTTP routes, dashboard cards, CLI commands, prompt hooks and background jobs, through the public SDK (`@herald/sdk`).
- **Memory and knowledge**: use `recall` to look up earlier tasks, `knowledge` to search pages and `remember` to save approved information. The host checks workspace and audience permissions.
- **Encrypted at rest**: credentials entered in the dashboard are encrypted with a master key kept apart from the data; the repository contains no credentials.

## Architecture

```
 channels/  Feishu · QQ · WeChat ─┐                                  ┌─ task container (one per task)
 channels/cli  CLI               ─┼─→ core/ kernel ──→ scheduler ─────┤   harnesses/<id>: Claude Code / Codex / Antigravity
 web/  dashboard                 ─┘   store · access · sessions       └─ core/mcp/server.mjs: tools shared by every harness
                                      knowledge · extensions/<id>                │
                                         ↑                                       │  HTTP (task token)
                                         └──────── broker (core/broker) ←────────┘
                                                        │
                                   outside world: chat platforms, Git, extension services
                                   (task containers reach the web only via deploy/egress)
```

- **Task lifecycle**: `awaiting_approval → queued / scheduled → running → complete | blocked | paused | cancelled`. Running harnesses are picked up again when the service restarts.
- **Repository layout**: `core/` kernel (including `core/mcp/`), `channels/<id>/` chat channels and CLI, `harnesses/<id>/` executors, `examples/` reference extensions (`examples/example` is a minimal one), `prompts/` neutral default prompts, `web/` the dashboard, `deploy/` worker image (`deploy/worker/`), example templates (`profile.example.json`, `skills-manifest.example.json`, `.env.example`), systemd, Caddy, egress proxy and install script, `docs/` bilingual guides and release notes, `scripts/` tooling, `tests/` tests. Runtime directories (`config/`, `extensions/`, `skills/`) are generated locally by `npm run init` and `scripts/fetch-skills`.

## Quick start

Run as root on a Linux server with systemd, Docker, sqlite3, Node.js 26 (`>= 26.15.1`), pnpm and git. The full walkthrough, including the worker image, networks, HTTPS and the first login, is in **[docs/en/getting-started.md](docs/en/getting-started.md)**.

```sh
git clone https://github.com/jgwy/herald.git /opt/herald/app && cd /opt/herald/app
pnpm install --frozen-lockfile
npm run init                                          # creates config/profile.json, skills/manifest.json, extensions/
# Edit config/profile.json
scripts/fetch-skills                                  # third-party skills into skills/ (each keeps its own license)
pnpm build                                            # dashboard into dist/
docker build -t herald-worker:0.1.0 -f deploy/worker/Dockerfile .
docker build -t herald-git:1 deploy/git
deploy/install.sh
deploy/egress/run.sh
touch /srv/herald/control/worker-ready
```

On first start the service writes a one-time setup token to `<HERALD_DATA>/control/setup-token`. Open the dashboard, enter the token, create the admin account, bind a TOTP authenticator and keep the recovery codes; then connect harnesses and channels.

To try the dashboard without a server: `VITE_MOCK=1 pnpm dev`.

## Standalone extension development

Our [product milestone](docs/en/development.md#product-milestone) is to let a new developer deploy independently, build an agent product through the public SDK and [upgrade Herald without editing business code](docs/en/devkit.md#deploy-and-upgrade).

From the Herald checkout, create and build a product in a separate directory.

```sh
node scripts/sdk.mjs init ../team-portal
node scripts/sdk.mjs check ../team-portal
node scripts/sdk.mjs test ../team-portal
node scripts/sdk.mjs build ../team-portal
```

An administrator deploys the reviewed `../team-portal/dist/team-portal` directory and sets `HERALD_EXTENSIONS` for the service and dashboard build. Follow [Deploy and upgrade](docs/en/devkit.md#deploy-and-upgrade) to activate it and verify access. For older deployments, see [migrating previously approved extensions](docs/en/extensions.md#14-self-installed-extensions).

Run `node scripts/sdk.mjs features` to see the interfaces available on this host. Declare the ones your extension needs in `extension.json` under `requiresSdk`. Use `node scripts/sdk.mjs check-channel <directory>` to check a channel before loading it with `HERALD_CHANNELS`. The [skill review](examples/example-skill-review/README.md) and [peer collaboration](examples/example-fleet/README.md) examples are opt-in extensions.

## Documentation

Full documentation index: **[English](docs/en/README.md)** · **[中文](docs/zh/README.md)**.

Start with [Concepts](docs/en/concepts.md) and [Getting started](docs/en/getting-started.md), then see [Configuration](docs/en/configuration.md) and [Extensions](docs/en/extensions.md).

Project guides: [Contributors](CONTRIBUTORS.md) · [Contributing](docs/CONTRIBUTING.md) · [Changelog](docs/CHANGELOG.md) · [Security](docs/SECURITY.md) · [Code of Conduct](docs/CODE_OF_CONDUCT.md).

## Status

Herald **0.2.4** is an early release. Interfaces, the SDK and the database schema may change between minor versions.

## Security

Please do not report vulnerabilities in public issues. See [docs/SECURITY.md](docs/SECURITY.md) for how to report privately.

## Author

Herald is maintained by **Zhengming Zhang** and the community. Follow the [security policy](docs/SECURITY.md) for private reports.

## Citation

If Herald helps your research or product, please cite it. GitHub's **Cite this repository** button (from [CITATION.cff](CITATION.cff)) gives the same entry in APA and BibTeX.

```bibtex
@software{zhang2026herald,
  author  = {Zhang, Zhengming},
  title   = {Herald: A Self-Hosted AI Agent Platform},
  year    = {2026},
  version = {0.2.4},
  url     = {https://github.com/jgwy/herald},
  license = {AGPL-3.0-only}
}
```

> Zhang, Z. (2026). *Herald: A self-hosted AI agent platform* (Version 0.2.4) [Computer software]. https://github.com/jgwy/herald

## License

Copyright (C) 2026 Zhengming Zhang and the Herald contributors

Herald is free software released under the [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`). If you run a modified version and let others use it over a network, the AGPL requires you to offer them the corresponding source code.

Third-party skills fetched by `scripts/fetch-skills` are not part of this repository; each follows the license of its source.
