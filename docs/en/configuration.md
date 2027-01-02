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

A minimal file (`deploy/profile.example.json`, copied to `config/profile.json` by `npm run init`):

```json
{
  "agent": {"name": "Herald"},
  "owner": {"name": "Alex", "nickname": ""},
  "timezone": {"id": "UTC", "label": "UTC"},
  "defaultLocale": "en",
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
| `owner.name` | `Owner` | How prompts, private messages and approval requests call the owner. |
| `owner.nickname` | `""` | Another name for the owner, shown as `name（nickname）` in prompts. |
| `owner.aliases` | `[]` | More ways people refer to the owner (spellings, initials). With the agent name, `owner.name` and `owner.nickname` they are the words that make the agent listen in on a group message without an @. The value saved in the dashboard's collaboration settings wins. |
| `timezone.id` | the host's zone | IANA zone (e.g. `Europe/Berlin`). Scheduled wakes, the daily brief, the nightly snapshot and "what time is it" in prompts use it. |
| `timezone.label` | same as `id` | How messages name the zone (e.g. `Berlin time`). |
| `defaultLocale` | `en` | Default language for the dashboard and system messages. Choose `en`, `zh-CN`, `zh-HK` or `zh-TW`. |
| `language` | `English` | Default language for agent replies. Use a language name such as `English` or `简体中文`. |
| `publicUrl` | `http://127.0.0.1:18760` | The dashboard's public address, without trailing slash. Used for the Feishu sign-in callback (`<publicUrl>/api/auth/feishu/callback`), CLI download, install and sign-in links, and links in messages. A value saved in the dashboard settings wins. Must be HTTPS (or HTTP on localhost) for the CLI installer. |

### Dashboard and reply languages

Choose English, Simplified Chinese or Traditional Chinese (Hong Kong or Taiwan) at sign-in. The sign-in page uses your explicit choice first, then a supported browser language, then `defaultLocale`. After sign-in, your saved account preference takes priority. Two people can use the same browser with different dashboard languages.

Set **reply language** separately. For example, you can use a Chinese dashboard, request English replies in one shared thread and leave other conversations on automatic. Automatic replies follow the language of the current request. If the language is unclear, the agent uses `language` from the deployment profile. Switching the dashboard language leaves existing messages intact.

Open **Chat settings → Reply language** to change future replies in a web conversation. In a shared thread the change applies to everyone. Select **Use default settings** to clear the thread preference.

The agent checks the thread preference first, then the recipient’s account preference, then the workspace default. In a group chat on a messaging platform, the workspace language takes precedence over a participant’s personal settings. If no preference applies, the agent follows the current request. Set the initial workspace default in `team.spaces.<spaceId>.locale` in `config/profile.json`. A value saved through the dashboard takes priority over that setting.

The dashboard saves preferences through these authenticated endpoints. Use `en`, `zh-CN`, `zh-HK` or `zh-TW`, or send `null` to clear the corresponding override.

| Scope | Request | Who can change it |
|---|---|---|
| Account | `PUT /api/me/locale` with `{"locale":"zh-CN","replyLocale":"en"}` | The signed-in user. Omit `replyLocale` to keep the current reply setting. |
| Workspace default | `PATCH /api/spaces/:space/locale` with `{"locale":"zh-CN"}` | An owner or administrator with write access to that workspace. |
| Web conversation | `PATCH /api/chat/threads/:id` with `{"replyLocale":"en"}` | The owner of a private thread or a manager of a shared thread. The main thread has no separate setting. |

### GitHub and GitLab

| Key | Default | Meaning |
|---|---|---|
| `github.https` | `false` | Enable read-only GitHub Git transport when the GitHub SSH key is absent. Public reads start anonymously. Private reads require a permitted identity and a configured host token. Push still requires SSH. |
| `github.account` | `""` | The owner's GitHub login. The `github` tool uses the fine-grained token for his personal repositories and the organisation token for the rest. |
| `github.orgs` | `[]` | Organisations the organisation token may act in (named in the tool description). |
| `github.orgSpaces` | unset | `{"<org>": ["<space id>", …]}`: members of those company scenes may read the organisation's private repositories (where member work is on), also in Q&A. |
| `github.orgTokenFile` | unset | Older file name of the organisation token under `<data>/secrets/`; used only when `secrets/github-token-org` does not exist. |
| `gitlab.host` | `""` | Company GitLab host (`gitlab.example.com`) or URL. Default address of the dashboard GitLab connection and target of the SSH git forward (`git_remote`). |
| `gitlab.label` | `GitLab` | Display name of GitLab in messages and tool descriptions. |
| `gitlab.scene` | `""` | A company scene id whose connection page always shows the GitLab card. |
| `gitlab.note` | `""` | Passed to task processes with the profile; the current core prompts do not use it. |

`HERALD_GIT_HTTPS=1` enables the fallback and `0` disables it, overriding the profile. Restart after changes. Keep the internal gateway port (`HERALD_GIT_HTTPS_PORT`, default 2224) on the isolated helper network. Each job receives an expiring ticket for one repository. The host streams Git requests to GitHub over HTTPS.

GitHub tokens are files: `<data>/secrets/github-token` (fine-grained, personal) and `<data>/secrets/github-token-org` (classic, organisations). See [integrations.md](integrations.md).

### Network

| Key | Default | Meaning |
|---|---|---|
| `network.intranetHosts` | `[]` | Domains reachable only from the company network, e.g. `["corp.example.com"]`; each matches itself and its subdomains. Allowed even when they resolve to private addresses, and routed through `intranetProxy`. Read-only for tasks. |
| `network.intranetProxy` | `""` | HTTP proxy into the company network (e.g. a container running a VPN client), `http://192.0.2.10:8888`. Empty: no intranet routing. |
| `network.companyHosts` | `[]` | Company domains allowed even on private addresses and writable by server-side tools, but reached directly, not through the intranet proxy. |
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
| `scenes` | `[]` | Extra facts about company scenes you created in the dashboard: `[{"id": "co-1a2b3c4d", "name": "Acme", "short": "Acme", "main": true, "larkFrom": "co-…"}]`. `short` (else `name`) is how prompts name the company; `main: true` marks the primary workspace (its members may change setting values); `larkFrom` names the scene whose Feishu tools a scene without its own Feishu connection borrows (the dashboard's `larkBorrow` setting wins). The `id` must be the scene's id as shown in the dashboard. |
| `companyMarkers` | unset | `{"<space id>": ["name", …]}`: names that belong to one company only. When one of them appears in a message to another company's chat (other than the owner's global-entry groups) and not to the owner himself, the message goes to the owner instead. Case-sensitive substrings; make them specific. Keys starting with `_` are ignored. |
| `privacy.serverAddresses` | `[]` | The server's own addresses; held when they appear in a message to anyone but the owner. |
| `privacy.platformNames` | `[]` | Names of external services, held in phrases like "my `<platform>` token/quota". |
| `privacy.secretTerms` | `[]` | Credential names that are a leak on their own. |
| `privacy.selfNames` | `[]` | Names of this deployment's own executors or frameworks the agent must not reveal. Multi-word names are held anywhere; short ones only when the agent says it is or runs on one (with `hideSelf`). |
| `privacy.hideSelf` | unset (off) | When `true`, outgoing messages to anyone but the owner that say which model, framework or runtime the agent runs on are held. |

These words extend the outgoing check in `core/conversation/collab.ts`, which always holds credentials (including CLI keys), server paths and internal markers.

### Components and models

| Key | Default | Meaning |
|---|---|---|
| `extensions` | unset | Which folders in `extensions/` to load, e.g. `["my-extension", "example"]`. Unset: all of them except those marked `optIn` (like `example`). `[]`: none. Folders in `HERALD_EXTENSIONS` load regardless. See [extensions.md](extensions.md). |
| `harnesses` | unset | Which folders in `harnesses/` to load, e.g. `["claude-code", "codex"]`. Unset: all. Folders in `HERALD_HARNESSES` load regardless. |
| `models.defaults` | unset | Default model per harness and task role: `{"<harness id>": {"work": "…", "listen": "…", "light": "…", "cli": "…"}}`; a missing role uses `work`. A model the owner picks on the dashboard wins. |

### Operations

| Key | Default | Meaning |
|---|---|---|
| `ops.restartLog` | `""` | A log file whose last lines `herald_ops action=health` shows (e.g. your restart script's log). |
| `ops.diskPaths` | `[]` | Paths whose free space `herald_ops action=health` reports. Default: the data folder and `/`. |

### CLI

| Key | Default | Meaning |
|---|---|---|
| `cli.keyPrefix` | `hrd_` | Prefix of new CLI keys. The outgoing check and log redaction look for it. Existing keys keep working whatever prefix they had (they are looked up by hash). |
| `cli.changelog` | `cli-changelog.md` | Custom changelog file relative to the config folder (falls back to `channels/cli/changelog.md` / `channels/cli/changelog.zh-CN.md`): `## <version> · <date>` headings followed by `- ` lines, newest first. Served at `/cli/changelog` and on `/cli`. |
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
| `HERALD_SKILLS` | unset | Additional static skill directory. Use the same absolute path for initialization, fetching and runtime. |
| `HERALD_LOW_MEMORY` | `0` | Set to `1` for `deploy/install.sh`, then restart to enable control-process memory flags, an instance-local compile cache and bounded SQLite caching. |
| `HERALD_HOSTS` | `""` | Extra allowed `Host` headers, comma-separated (your domain). `127.0.0.1:18760` and `localhost:18760` are always allowed; anything else gets 403. |
| `HERALD_HTTPS` | `""` | `1`: session cookies get `Secure`. Set when served over HTTPS. |
| `HERALD_BROKER_HOST` | `172.30.77.1` | Broker listen address (the task network gateway), and the broker address the scheduler hands to owner and company tasks. `127.0.0.1` for local development without Docker networks. |
| `HERALD_EXTENSIONS` | `""` | Directories deployed by the administrator, separated by commas or colons. Use the same paths for the dashboard build and service. An explicit [module list](modules.md) also filters these directories. |
| `HERALD_HARNESSES` | `""` | Extra harness folders (comma- or colon-separated), loaded whatever `harnesses` says. |
| `HERALD_ALLOW_INCOMPATIBLE` | `""` | `1`: load extensions, channels and harnesses whose `herald` version range excludes this kernel, with a warning. |
| `HERALD_IMAGE` | `herald-worker:0.1.0` | Worker image used for new task containers. Set this to a tested image tag. |
| `TZ` | `UTC` (unit) | Zone of the service process; the agent's zone comes from `timezone.id`. |

Used by scripts:

| Variable | Used by | Meaning |
|---|---|---|
| `HERALD_APP_DIR` | `deploy/restart-safe.sh` | App folder when the script is not run from `<app>/deploy` (default `/opt/herald/app`). |
| `HERALD_SERVICE` | `deploy/restart-safe.sh` | The systemd unit to restart (default `herald`). Use `journalctl -u <unit>` for extension startup logs. |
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

- **`config/persona.md`**: your deployment's own words (tone, identity, lasting preferences), appended to every session's system prompt. The system prompt is assembled as: core prompt (`prompts/system.mjs`) → extensions' `prompt.system` (`prompt.guest` for CLI members) → `persona.md` → the owner's standing rules → the harness's notes. Not added to tasks in the `guest` space (CLI members and visitors). Read when a session starts; sessions already running pick up changed rules as a rule update. No secrets here.
- **`config/library/<id>.md`**: guides the agent reads with `read_guide <id>`. A file named like an existing guide (`identity`, `collab`, `tools`, `work`, `security`, `memory`, `owner`, `extensions`, `extension-spec`, or an extension's guide) replaces its text; title, index label and access stay (`owner`, `extensions`, `extension-spec` remain for the owner's own tasks). Any other name is a new guide, readable by every task, listed in the system prompt's guide index, titled by its first `# ` line. File names: letters, digits, `-`, `_`.
- **`config/skills/<id>/SKILL.md`**: your own skills (Anthropic skill format: `name:` and `description:` front matter). Mounted in every task container at `/opt/worker/skills/<id>/`, over a fetched or extension skill of the same name. Read once at start: restart after adding one. Third-party skills come from `skills/manifest.json` (initialised from `deploy/skills-manifest.example.json` by `npm run init`) via `scripts/fetch-skills`. Use `scripts/fetch-skills --instance` for an instance catalog. Tasks mount these skills read-only at startup.

The neutral default prompts are in `prompts/` (see `prompts/README.md`). Don't edit them for one deployment: use the files above or an extension's prompt hooks.

## Settings that live in the dashboard

The dashboard stores preferences in the `settings` table, which is included in backups. You can change harness order, model and effort by role, polling interval and daily briefing time (default `20:00` in the profile's time zone). Collaboration defaults to four parallel tasks, up to 20 replies to other agents per group per hour, 20 messages of context and a context limit of 150,000 tokens. Use `/reset` to start a fresh context before reaching the limit. Ask the agent to set up member work and standing grants.

### Dashboard completion messages

Only the owner can change **Message me when dashboard tasks finish**. It defaults to on. When the owner's dashboard, HTTP client or private web chat task finishes, a bot in that workspace sends a private message. If the workspace has no eligible bot, the configured supervisor handles delivery. Internal and background tasks skip these messages.

Turn the setting off in preferences or send `PUT /api/preferences` with `{"dashboardCompleteNotice":false}`. In an owner conversation, use `owner_config action=settings key=preferences.dashboardCompleteNotice value=false`. Changes take effect immediately. Approval requests, questions and alerts for blocked tasks still arrive. For one task, select the mute option when creating it or [pass `silent: true`](client.md).

## External sign-in and team invitations

Both features are off by default. Set each variable on the control service to a comma-separated list of `authProviders[].id` values and restart the service.

- `HERALD_OWNER_CLAIM_PROVIDERS` lets the first owner verify their identity with an approved provider and enter the one-time token from `<data>/control/setup-token`. Password and TOTP setup remains available until setup completes. A passwordless owner needs a working sign-in provider. Bind and test another identity before retiring the original provider.
- `HERALD_TEAM_INVITE_PROVIDERS` enables invitations in team mode. In the members page, an owner or global administrator chooses a provider, tenant, member or guest role, and space permissions. Optionally restrict redemption to one external subject. A blank tenant matches only an empty tenant. The invitation code appears once, expires after 24 hours, and can be revoked on the members page. The recipient verifies their identity with the chosen provider and enters the code.

The provider extension verifies the upstream response and ties it to the browser that began authentication. Use stable `{subject, tenant}` values and check `ctx.identityBound(identity)`. Call `ctx.startIdentitySession(reply, identity)` for an existing binding. For an unbound identity, call `ctx.prepareIdentityClaim(reply, identity)` and redirect to `/`. An HttpOnly cookie identifies the pending claim for five minutes. The dashboard asks the user to confirm by POST. A provider handling its own same-origin POST can call `ctx.claimInitialOwner(reply, setupToken, identity)` or `ctx.acceptInvitation(reply, token, identity)` directly. Keep tokens in request bodies.

Use `dashboardInitialized()` for administrator setup. The legacy `personalOnboarded()` retains that meaning. Read and finish per-account welcome flows with `personalOnboardingComplete(userId)` and `completePersonalOnboarding(userId)`.

## Resume a task after authorization

Declare `auth.task-resume` in the extension manifest's `requiresSdk` list. For example, a document tool may need consent before accessing a drive. Before any external write, use the broker's `ctx.worker(req)` or the tool's `Worker` to pause the current attempt. Only approved dashboard, web and chat tasks with an identifiable local requester are eligible.

```ts
import {taskAuthorization, type Worker, type Actor} from '@herald/sdk';

const provider = 'drive.files';

export function begin(worker: Worker) {
  return taskAuthorization.wait(worker, provider);
}

export function finish(actor: Actor, state: string, granted: boolean) {
  return granted
    ? taskAuthorization.resume(actor, provider, state)
    : taskAuthorization.decline(actor, provider, state);
}
```

1. Call `begin` on the server. The task becomes `blocked`, its worker token is revoked immediately and the executor stops. The returned `TaskAuthorizationWait` includes a single-use `state`, `expiresAt` in Unix milliseconds, `provider`, `userId`, `spaceId`, `taskId` and `attempt`. The optional third argument to `wait(worker, provider, ttlMs)` sets a lifetime of up to one hour, defaulting to ten minutes.
2. Deliver the consent link privately to the requester. Associate `state` with the extension's server-side flow. The host stores only its hash. Keep the raw value out of logs, prompts, tool responses and group chats. Set a fixed provider name in server code, preferably prefixed with the extension name.
3. Verify the provider response, scopes, initiating session and account ownership, then store credentials securely. Call `finish` with the authenticated local actor. Pass `true` only after a verified grant. Pass `false` for an explicit refusal to leave the task blocked. Both decisions consume the state.
4. The host checks current account, space, channel and shared thread access before queuing the same task with its original source, authority and session. Cancellation, manual resumption and changes to the request or attempt invalidate the callback. Expired, consumed or mismatched states return 409. Revoked permissions return 403. Unconfirmed external writes block automatic resumption.

Use these server-side calls outside a database transaction. Pending requests survive service restarts. Perform authorization as a preflight step before entering a recorded write operation.

## Group quiet hours

Set `groupQuietHours` to `{"start":"22:00","end":"07:00"}` in the profile to pause group delivery in the configured time zone. Omit it or set it to `false` to disable the rule. The start is inclusive and the end is exclusive. Pending messages are checked again before delivery. Overheard remarks and transient progress expire instead of being replayed. Direct messages continue normally. Restart after editing the profile.
