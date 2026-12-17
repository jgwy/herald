[中文](../zh/configuration.md)

# Configuration

A deployment is configured in four places:

| Where | What | Changes take effect |
|---|---|---|
| `config/profile.json` | Who the agent is and whom it serves, time zone, public address, optional GitHub/GitLab/intranet, which components load. No secrets. | restart the service |
| Environment (`HERALD_*`) | Paths, listening addresses, HTTPS. Set in `deploy/herald.service`, its drop-ins or `/etc/herald/env`. | restart the service |
| `config/mcp.json`, `config/persona.md`, `config/library/`, `config/skills/` | Your MCP servers, persona text, guides and skills. | see each section |
| The dashboard | Credentials (sealed in the database), channels, harness order and models, collaboration settings, preferences. | immediately |

Credentials never go into files in `config/`: bots, GitLab, harness logins and API keys are entered on the dashboard (or with `herald secret` for extensions) and stored encrypted with the master key.

## config/profile.json

The control service reads `config/profile.json`, or the file named by `HERALD_CONFIG`. A missing file means all defaults. The file is merged over the built-in defaults in `core/profile.mjs`: objects merge key by key, arrays and plain values replace the default. Processes the service starts (task containers, the Claude driver, the MCP server) get a reduced copy through `HERALD_PROFILE` (only `agent`, `timezone`, `language`, `owner.name/nickname/aliases`, `github.account/orgs`, `gitlab.host/label/note`); server-only parts such as `network`, `privacy`, `scenes` and `companyMarkers` never enter a container.

A minimal file (`config/profile.example.json`):

```json
{
  "agent": {"name": "Herald"},
  "owner": {"name": "Alex", "nickname": ""},
  "timezone": {"id": "UTC", "label": "UTC"},
  "language": "English",
  "publicUrl": "https://agent.example.com",
  "github": {"account": "your-github-login", "orgs": ["your-org"]},
  "gitlab": {"host": "gitlab.example.com", "label": "GitLab"},
  "network": {"intranetHosts": [], "intranetProxy": "", "ownerWrite": false}
}
```

### Identity, time and language

| Key | Default | Meaning |
|---|---|---|
| `agent.name` | `Herald` | The agent's name: how it introduces itself, signs messages, is recognised when mentioned in groups; also the TOTP issuer. |
| `owner.name` | `主人` | How prompts, private messages and approval requests call the owner. |
| `owner.nickname` | `""` | Another name for the owner, shown as `name（nickname）` in prompts. |
| `owner.aliases` | `[]` | More ways people refer to the owner (spellings, initials). With the agent name, `owner.name` and `owner.nickname` they are the words that make the agent listen in on a group message without an @. The value saved in the dashboard's collaboration settings wins. |
| `timezone.id` | the host's zone | IANA zone (e.g. `Europe/Berlin`). Scheduled wakes, the daily brief, the nightly snapshot and "what time is it" in prompts use it. |
| `timezone.label` | same as `id` | How messages name the zone (e.g. `Berlin time`). |
| `language` | `English` | The agent's default reply language (it still answers in the language it is addressed in). The dashboard is in Chinese regardless. |
| `publicUrl` | `http://127.0.0.1:18760` | The dashboard's public address, without trailing slash. Used for the Feishu sign-in callback (`<publicUrl>/api/auth/feishu/callback`), CLI download, install and sign-in links, and links in messages. A value saved in the dashboard settings wins. Must be HTTPS (or HTTP on localhost) for the CLI installer. |

### GitHub and GitLab

| Key | Default | Meaning |
|---|---|---|
| `github.account` | `""` | The owner's GitHub login. The `github` tool uses the fine-grained token for his personal repositories and the organisation token for the rest. |
| `github.orgs` | `[]` | Organisations the organisation token may act in (named in the tool description). |
| `github.orgSpaces` | unset | `{"<org>": ["<space id>", …]}`: members of those company scenes may read the organisation's private repositories (where member work is on), also in Q&A. |
| `github.orgTokenFile` | unset | Older file name of the organisation token under `<data>/secrets/`; used only when `secrets/github-token-org` does not exist. |
| `gitlab.host` | `""` | Company GitLab host (`gitlab.example.com`) or URL. Default address of the dashboard GitLab connection, target of the SSH git forward (`git_remote`), and the host probed through `network.intranetProxy` (see `network.intranetCheckMinutes`). |
| `gitlab.label` | `GitLab` | Display name of GitLab in messages and tool descriptions. |
| `gitlab.scene` | `""` | A company scene id whose connection page always shows the GitLab card. |
| `gitlab.note` | `""` | Passed to task processes with the profile; the current core prompts do not use it. |

GitHub tokens are files: `<data>/secrets/github-token` (fine-grained, personal) and `<data>/secrets/github-token-org` (classic, organisations). See [integrations.md](integrations.md).

### Network

| Key | Default | Meaning |
|---|---|---|
| `network.intranetHosts` | `[]` | Domains reachable only from the company network, e.g. `["corp.example.com"]`; each matches itself and its subdomains. Allowed even when they resolve to private addresses, and routed through `intranetProxy`. Read-only for tasks. |
| `network.intranetProxy` | `""` | HTTP proxy into the company network (e.g. a container running a VPN client), `http://192.0.2.10:8888`. Empty: no intranet routing. |
| `network.companyHosts` | `[]` | Company domains allowed even on private addresses and writable by server-side tools, but reached directly, not through the intranet proxy. |
| `network.vpnName`, `network.vpnContainer` | `""` | Names used in the warning raised when the intranet probe fails ("check whether the VPN in `<vpnContainer>` is connected"). |
| `network.intranetCheckMinutes` | `15` | How often `gitlab.host` is fetched through `intranetProxy` (first check three minutes after start). The owner is told once when it stops answering and once when it is back. |
| `network.intranetRepair` | `[]` | Optional command (argv array, run on the host) tried once when the check fails, e.g. a script that switches a VPN client back on; its last output line goes into the event. Empty: only warn. |
| `network.ownerWrite` | `false` | Opt-in owner-write egress; see below. |

`deploy/egress/run.sh` reads `intranetHosts`, `intranetProxy`, `companyHosts` and `ownerWrite` from the profile and passes them to the proxy containers as `INTRANET_HOSTS`, `INTRANET_PROXY`, `COMPANY_HOSTS`, `OWNER_WRITE` (environment variables of the same names override them). Re-run it after a change.

#### Owner-write egress

By default task containers can only read the web. With `"ownerWrite": true` and `deploy/egress/run.sh` re-run, a third proxy, `herald-egress-owner` (`172.30.77.62:8080`, on `herald-internal` only), lets qualifying tasks use any HTTP method and websockets on public hosts: e.g. calling a webhook or testing an API key.

- Qualifying: the owner's own authorised work, a request he approved himself, and members' work where he turned it on. Guests, Q&A, overheard rounds, webhook tasks and other agents keep the read-only proxy.
- The task's container gets `HTTP(S)_PROXY=http://task:<token>@172.30.77.62:8080` with a fresh random token per start. The server writes the token's hash and the container name to `<data>/egress-owner/grants.json` (mounted read-only into the proxy) and removes it within 30 s after the task ends. A request is allowed to write only with a valid token *and* from that task's own container.
- Private addresses and cloud metadata stay refused, intranet hosts stay read-only, and every write is logged: `docker logs herald-egress-owner | grep owner-write`.
- If the proxy is not running, tasks fall back to the read-only proxy, with a note in the task's events.

To turn it off: set it back to `false`, re-run `run.sh` (which removes the container) and restart the service.

### Scenes and privacy

| Key | Default | Meaning |
|---|---|---|
| `scenes` | `[]` | Extra facts about company scenes you created in the dashboard: `[{"id": "co-1a2b3c4d", "name": "Acme", "short": "Acme", "main": true, "larkFrom": "co-…"}]`. `short` (else `name`) is how prompts name the company; `main: true` marks the main company (its members may change setting values, and knowledge passes file main-company knowledge there); `larkFrom` names the scene whose Feishu tools a scene without its own Feishu connection borrows (the dashboard's `larkBorrow` setting wins). The `id` must be the scene's id as shown in the dashboard. |
| `companyMarkers` | unset | `{"<space id>": ["name", …]}`: names that belong to one company only. When one of them appears in a message to another company's chat (other than the owner's global-entry groups) and not to the owner himself, the message goes to the owner instead. Case-sensitive substrings; make them specific. Keys starting with `_` are ignored. |
| `privacy.serverAddresses` | `[]` | The server's own addresses; held when they appear in a message to anyone but the owner. |
| `privacy.platformNames` | `[]` | Names of compute platforms, held in phrases like "my `<platform>` token/quota". |
| `privacy.secretTerms` | `[]` | Credential names that are a leak on their own. |
| `privacy.selfNames` | `[]` | Names of this deployment's own executors or frameworks the agent must not reveal. Multi-word names are held anywhere; short ones only when the agent says it is or runs on one (with `hideSelf`). |
| `privacy.hideSelf` | unset (off) | When `true`, outgoing messages to anyone but the owner that say which model, framework or runtime the agent runs on are held. |

These words extend the outgoing check in `core/conversation/collab.ts`, which always holds credentials (including CLI keys), server paths and internal markers.

### Components and models

| Key | Default | Meaning |
|---|---|---|
| `extensions` | unset | Which folders in `extensions/` to load, e.g. `["my-extension", "example"]`. Unset: all of them except those marked `optIn` (like `example`). `[]`: none. Folders in `HERALD_EXTENSIONS` load regardless. See [extensions.md](extensions.md). |
| `harnesses` | unset | Which folders in `harnesses/` to load, e.g. `["claude-code", "codex"]`. Unset: all. Folders in `HERALD_HARNESSES` load regardless. |
| `models.defaults` | unset | Default model per harness and task role: `{"<harness id>": {"work": "…", "qa": "…", "light": "…", "cli": "…", "quiet": "…"}}`; a missing role uses `work`. A model the owner picks on the dashboard wins. |
| `selfInstall` | unset (off) | `true` lets the agent install extensions it wrote into the running service (`owner_config action=extension op=install`), each one only after the owner approves its exact files in his own chat. Otherwise the install is refused; small tools that run in the task's container (`op=tool_save`) stay available. |

### Operations

| Key | Default | Meaning |
|---|---|---|
| `ops.restartCommand` | `""` | Command the service uses to restart itself (e.g. after installing an extension). Default: `bash deploy/restart-safe.sh` in the app folder. |
| `ops.restartLog` | `""` | A log file whose last lines `herald_ops action=health` shows (e.g. your restart script's log). |
| `ops.diskPaths` | `[]` | Paths whose free space `herald_ops action=health` reports. Default: the data folder and `/`. |

### CLI

| Key | Default | Meaning |
|---|---|---|
| `cli.keyPrefix` | `hrd_` | Prefix of new CLI keys. The outgoing check and log redaction look for it. Existing keys keep working whatever prefix they had (they are looked up by hash). |
| `cli.changelog` | `cli-changelog.md` | Changelog file, relative to the config folder: `## <version> · <date>` headings followed by `- ` lines, newest first. Served at `/cli/changelog` and on `/cli`. |
| `cli.releaseChat` | unset | `{"space": "<space id>", "chatId": "<chat id>"}`: a CLI release not yet announced is posted there (with its changelog lines) one minute after start. |
| `cli.page` | built-in text | The public `/cli` page's pitch: `{"summary": "…", "lede": "…", "steps": [{"title": "…", "text": "…"}]}`; `` `code` `` in backticks renders as code. |

See [cli.md](cli.md).

## Environment variables

Set by `deploy/herald.service` or added in `/etc/herald/env` (read if present) or a drop-in under `/etc/systemd/system/herald.service.d/`.

| Variable | Default | Meaning |
|---|---|---|
| `HERALD_DATA` | `/srv/herald` | Data folder: `control/herald.sqlite`, `spaces/`, `library/`, `snapshots/`, `chambers/`, `logs/`, `secrets/`, `egress/`. |
| `HERALD_KEY` | `/etc/herald/master.key` | Master key (exactly 32 bytes) that seals credentials. The service refuses to start without it. Keep and back it up apart from the data. |
| `HERALD_CONFIG` | `config/profile.json` | Profile file. `persona.md`, `library/`, `skills/`, `mcp.json` and the CLI changelog are read from the same folder. |
| `HERALD_HOSTS` | `""` | Extra allowed `Host` headers, comma-separated (your domain). `127.0.0.1:18760` and `localhost:18760` are always allowed; anything else gets 403. |
| `HERALD_HTTPS` | `""` | `1`: session cookies get `Secure`. Set when served over HTTPS. |
| `HERALD_BROKER_HOST` | `172.30.77.1` | Broker listen address (the task network gateway), and the broker address the scheduler hands to owner and company tasks. `127.0.0.1` for local development without Docker networks. |
| `HERALD_EXTENSIONS` | `""` | Extra extension folders (comma- or colon-separated), loaded whatever `extensions` says, `optIn` ones included. |
| `HERALD_HARNESSES` | `""` | Extra harness folders (comma- or colon-separated), loaded whatever `harnesses` says. |
| `HERALD_ALLOW_INCOMPATIBLE` | `""` | `1`: load extensions, channels and harnesses whose `herald` version range excludes this kernel, with a warning. |
| `HERALD_IMAGE` | `herald-worker:0.1.0` | Task image: every task container and the trial runs of self-installed extensions use it. Set it to try another build (e.g. a new tag). |
| `TZ` | `UTC` (unit) | Zone of the service process; the agent's zone comes from `timezone.id`. |

Used by scripts:

| Variable | Used by | Meaning |
|---|---|---|
| `HERALD_APP` | `deploy/restart-safe.sh` | App folder when the script is not run from `<app>/deploy` (default `/opt/herald/app`). |
| `HERALD_SERVICE` | `deploy/restart-safe.sh`, the service | systemd unit name (default `herald`): the unit the script restarts, and the journal the service reads for an extension's log lines (`owner_config` `extension` `op=logs`). |
| `INTRANET_HOSTS`, `INTRANET_PROXY`, `COMPANY_HOSTS`, `OWNER_WRITE`, `MCP_ENDPOINTS` | `deploy/egress/run.sh` | Override the values read from the profile and `config/mcp.json`. |
| `HERALD_SERVER` | CLI client | API server to talk to instead of the configured one. |

Set by Herald for its own children (don't set them yourself): `HERALD_PROFILE` (the reduced profile), `HERALD_MCP_CONFIG` (broker address and task token for the MCP server), `HERALD_TOKEN` (Codex relay), `HERALD_HELP_DUMP` (rendering the `/cli` page).

## config/mcp.json

Your own MCP servers, offered to every harness next to Herald's built-in `herald` server:

```json
{"servers": {
  "acme-docs": {"url": "https://mcp.example.com/mcp", "headers": {"Authorization": "Bearer …"}, "audience": ["owner", "member"]},
  "acme-cli":  {"command": "npx", "args": ["-y", "@acme/mcp-server"], "env": {"ACME_TOKEN": "…"}, "audience": ["owner"]}
}}
```

- Names: `[a-z0-9_-]`, up to 32 characters, not `herald`. Entries without `command` or `url` are skipped (logged).
- `command` servers run inside the task's container, behind the egress proxy.
- `url` servers: `deploy/egress/run.sh` passes each `host/path` to the proxy as a writable endpoint, so tasks may POST to exactly that path. Re-run it after changing a `url`.
- `audience`: who the task works for, `owner`, `member`, `guest`. **Default: owner only.**
- The file is re-read at most once a minute; no restart needed (except the egress step above).
- It holds secrets: keep it only on the server, never in git.

Extensions can contribute MCP servers too ([extensions.md](extensions.md)); a name already used in `mcp.json` wins.

## Persona, guides and skills

No code needed; all files live in the config folder (`config/`, or the folder of `HERALD_CONFIG`).

- **`config/persona.md`**: your deployment's own words (tone, identity, lasting preferences), appended to every session's system prompt. The system prompt is assembled as: core prompt (`prompts/system.mjs`) → extensions' `prompt.system` (`prompt.guest` for CLI friends) → `persona.md` → the owner's standing rules → the harness's notes. Not added to tasks in the `guest` space (CLI friends and visitors). Read when a session starts; sessions already running pick up changed rules as a rule update. No secrets here.
- **`config/library/<id>.md`**: guides the agent reads with `read_guide <id>`. A file named like an existing guide (`identity`, `collab`, `tools`, `work`, `security`, `memory`, `owner`, `extensions`, `extension-spec`, or an extension's guide) replaces its text; title, index label and access stay (`owner`, `extensions`, `extension-spec` remain for the owner's own tasks). Any other name is a new guide, readable by every task, listed in the system prompt's guide index, titled by its first `# ` line. File names: letters, digits, `-`, `_`.
- **`config/skills/<id>/SKILL.md`**: your own skills (Anthropic skill format: `name:` and `description:` front matter). Mounted in every task container at `/opt/worker/skills/<id>/`, over a fetched or extension skill of the same name. Read once at start: restart after adding one. Third-party skills come from `skills/manifest.json` via `scripts/fetch-skills` and are baked into the image.

The neutral default prompts are in `prompts/` (see `prompts/README.md`). Don't edit them for one deployment: use the files above or an extension's prompt hooks.

## Settings that live in the dashboard

Some behaviour is set on the dashboard, not in files: the harness order and per-role models and effort; collaboration (群协作): parallel tasks (default 4), replies to other agents per group per hour (default 8), chat context messages (default 20), session rotation threshold (default 60 000 tokens), polling interval; the daily brief time (偏好, default `20:00` in the profile's zone); member work and standing grants (set by talking to the agent). They are stored in the `settings` table and included in backups.
