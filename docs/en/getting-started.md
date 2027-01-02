[中文](../zh/getting-started.md)

# Getting started

This page takes you from an empty Linux server to a running Herald that answers in a chat and runs its first task. The ideas behind it (spaces, tasks, harnesses, the broker) are in [concepts.md](concepts.md); every setting is in [configuration.md](configuration.md).

> **Language.** Choose English, Simplified Chinese or Traditional Chinese (Hong Kong or Taiwan) at sign-in or in your account settings. You can set a different language for agent replies. See [Dashboard and reply languages](configuration.md#dashboard-and-reply-languages).

## Requirements

- A Linux server (examples use Debian/Ubuntu). 4 cores and 8 GB of RAM is a sensible start; each running task is a container, so memory grows with parallel tasks.
- Docker CE, with the service able to use `/run/docker.sock`.
- Node.js 26.15.1 or newer, installed as `/usr/local/bin/node` (the systemd unit and the code start helpers from that path), plus `pnpm`, `git`, `curl`.
- `sqlite3` (used by `deploy/restart-safe.sh`), `tar` and `pigz` (nightly snapshots).
- At least one harness account: a Claude Code subscription, an API credential for Codex, or a Gemini API key for Antigravity. See [harnesses.md](harnesses.md).
- Optional: a domain pointing at the server (needed for HTTPS, Feishu sign-in and the CLI for other people), and a chat bot on Feishu/Lark, QQ or WeChat. See [channels.md](channels.md).

The examples use these default paths. For a named installation, set the same instance variables for all deployment scripts.

| Path | What |
|---|---|
| `/opt/herald/app` | this repository (the unit's `WorkingDirectory`) |
| `/opt/herald/claude-install` | Claude Code, installed with `HOME` pointing here (binary at `.local/bin/claude`) |
| `/opt/herald/worker` | the dependencies of `deploy/worker/package.json` on the host (`lark-cli`, used by the Feishu channel) |
| `/srv/herald` | data folder (`HERALD_DATA`) |
| `/etc/herald/master.key` | master key (`HERALD_KEY`), kept apart from the data |

## 1. Code and profile

```sh
git clone https://github.com/jgwy/herald.git /opt/herald/app && cd /opt/herald/app
pnpm install --frozen-lockfile
npm run init                                          # creates config/profile.json from deploy/profile.example.json (deploy/install.sh also does this when missing)
pnpm build                                            # dashboard → dist/
```

Edit at least `owner.name`, `timezone` (`id` is an IANA zone; without it the host's zone is used), `defaultLocale`, `language` and `publicUrl`. Fill `github`, `gitlab` and `network` only if you use them. All keys: [configuration.md](configuration.md#configprofilejson).

`config/profile.json`, `config/persona.md`, `config/library/`, `config/skills/` and `config/mcp.json` belong to your deployment and stay out of git: the repository's `.gitignore` already ignores them (and any `config/*.local.*` file). To keep them outside the checkout altogether, point `HERALD_CONFIG` at a `profile.json` elsewhere; the other files are then read from that file's folder.

Use `npm run init -- --dry-run` to preview file creation. Existing configuration and skill manifests are preserved. To initialize outside the checkout, set `HERALD_CONFIG` and `HERALD_DATA` explicitly and run `npm run init -- --instance`. Set `HERALD_SKILLS` to use a separate skill directory. Use the same instance settings for the dashboard build, service installation, proxy setup and restarts. See [deploy/.env.example](../../deploy/.env.example).

## 2. Host tools

```sh
# lark-cli: the Feishu channel uses it to read and write Feishu data on the owner's behalf
mkdir -p /opt/herald/worker && cp deploy/worker/package.json deploy/worker/package-lock.json /opt/herald/worker/
(cd /opt/herald/worker && npm ci --omit=dev)

# Claude Code, in its own HOME; the account login is done later from the dashboard
mkdir -p /opt/herald/claude-install
HOME=/opt/herald/claude-install bash -c 'curl -fsSL https://claude.ai/install.sh | bash'
```

Skip what you don't need: no Feishu, no `lark-cli`; no Claude Code harness, no Claude install. Antigravity needs its `agy` binary under `<data>/tools/antigravity/bin/agy` ([harnesses.md](harnesses.md)).

## 3. Worker image and helpers

Every task runs in a container from the image `herald-worker:0.1.0` (`HERALD_IMAGE` names another build; Debian 13, Node 26, Python 3.13 with `uv`, LibreOffice, Poppler, Tesseract, pandoc). Build it from the repository root:

```sh
scripts/fetch-skills                                              # shared checkout skills, see the per-instance option below
docker build -t herald-worker:0.1.0 -f deploy/worker/Dockerfile .  # pulls ghcr.io/astral-sh/uv for the uv binary
docker build -t herald-git:1 deploy/git                    # throwaway container for git over SSH (git_remote tool)
deploy/check-worker.sh herald-worker:0.1.0
install -d -m 700 /srv/herald /srv/herald/control
touch /srv/herald/control/worker-ready
```

The `worker-ready` marker tells the scheduler the image exists. Nothing creates it for you; until it is there no task starts and `/health` lists `worker-image` under `degraded`.

For a separate instance, use the following commands in place of the default initialization and fetch. Keep the same environment for both. The fetch reads and updates only the catalog under `$HERALD_DATA/skills`, or `$HERALD_SKILLS` if set. Skills in the checkout remain visible to all instances using it.

```sh
export HERALD_DATA=/srv/herald-team
export HERALD_CONFIG="$HERALD_DATA/config/profile.json"
npm run init -- --instance
scripts/fetch-skills --instance
```

Skills are mounted read-only at task startup. Restart the service after changing the catalog.

The harness folders (`harnesses/<id>/`), `prompts/*.mjs`, `core/profile.mjs` and `core/mcp/server.mjs` are mounted into containers at run time, so changing them needs no rebuild. `deploy/worker/herald-tool.mjs` is baked into the image: rebuild after changing it. To refresh only the packages of an existing image, see [operations.md](operations.md#upgrading-the-worker-image).

## 4. Service, networks and master key

```sh
deploy/install.sh
```

The script (run as root):

- creates `/etc/herald` and `/srv/herald` (mode 700);
- generates the 32-byte master key `/etc/herald/master.key` if there is none;
- copies `config/profile.json` from the example if it is missing;
- creates the two task networks, both `--internal` (no route out):
  - `herald-internal`: `172.30.77.0/24`, gateway `172.30.77.1`, for the owner's and companies' tasks;
  - `herald-guest`: `172.30.78.0/24`, gateway `172.30.78.1`, for CLI members' and visitors' tasks;
- installs `deploy/herald.service` and starts it.

The service runs `node core/main.ts` as root with `ProtectSystem=strict`; it can write only `/srv/herald`, the Docker socket and `/dev/shm`. Extra environment goes in `/etc/herald/env` (optional). The dashboard listens on `127.0.0.1:18760`; the broker listens on the task network gateway `172.30.77.1:18761`.

Keep the application directory read-only for the running service. For upgrades, follow the [operator instructions](operations.md).

The unit sets `KillMode=process`: a restart stops only the service process, so running tasks' executors (host drivers such as Claude Code, and containers) keep going and the new process re-attaches to them. `deploy/restart-safe.sh` relies on it and refuses to restart a unit without it.

Check it:

```sh
systemctl status herald
journalctl -u herald -n 50
curl -s http://127.0.0.1:18760/health
```

## 5. Egress proxy

Task containers have no internet route; they read the web through a proxy (mitmproxy) on the task networks:

```sh
deploy/egress/run.sh
```

It builds `herald-egress:1` and starts:

- `herald-egress` at `172.30.77.60:8080` (also `172.30.78.60` on `herald-guest`): read-only. GET/HEAD/OPTIONS to public hosts, plus the read-only POST of `git clone`; private ranges, cloud metadata and Herald's own network are refused.
- `herald-egress-rw` at `172.30.77.61`: password-protected, used only by server-side tools, and it may write only to intranet/company hosts.
- `herald-egress-owner` at `172.30.77.62`, only when `network.ownerWrite` is `true` (off by default): see [configuration.md](configuration.md#owner-write-egress).

Containers trust `<data>/egress/ca-bundle.pem` (system roots plus the proxy's CA). Re-run the script after changing `network.*` in the profile or the `url` servers in `config/mcp.json`.

## 6. HTTPS with Caddy (optional)

Without a domain, use an SSH tunnel and open `http://127.0.0.1:18760`:

```sh
ssh -N -L 127.0.0.1:18760:127.0.0.1:18760 <user>@<server>
```

With a domain (say `agent.example.com`):

1. Copy `deploy/Caddyfile` to `/etc/caddy/Caddyfile`, replace `agent.example.com` with your domain. Create the log file it writes before the first reload, or the reload fails:
   ```sh
   install -d -o caddy -g caddy /var/log/caddy
   install -o caddy -g caddy -m 640 /dev/null /var/log/caddy/herald-access.log
   systemctl reload caddy
   ```
2. Copy `deploy/https.conf` to `/etc/systemd/system/herald.service.d/https.conf` with the same domain. It sets `HERALD_HOSTS` (the Host headers the service accepts) and `HERALD_HTTPS=1` (the login cookie gets `Secure`). Then `systemctl daemon-reload && systemctl restart herald`.
3. Set `publicUrl` in `config/profile.json` to `https://agent.example.com` and restart.

The Caddyfile also writes a JSON request log and passes a request id; behind a CDN you must tell Caddy the CDN's ranges. Both are covered in [operations.md](operations.md#request-log).

### Running multiple instances

Give each instance a unique `HERALD_INSTANCE`, `HERALD_PORT` and two distinct, non-overlapping /24 subnets (`HERALD_SUBNET_INTERNAL` and `HERALD_SUBNET_GUEST`). Named instances default to `/opt/<name>/app`, `/srv/<name>` and `/etc/<name>`. Installation saves instance settings to `instance.env` in the configuration directory. Pass the same instance name and any custom configuration directory to the egress and restart scripts. Point the reverse proxy at the corresponding port.

### Upgrading worker images

Rebuild the worker image or refresh it with `deploy/worker/Dockerfile.update` when upgrading. OpenCode and Pi run inside the container and require a model name, endpoint and API key. OpenCode uses an OpenAI-compatible endpoint. Pi supports OpenAI and Anthropic. Install any additional ACP command in the worker image.

## 7. First run: the admin account

Whoever reaches the page first must not become the admin, so until an admin exists the service writes a one-time **setup token** to `/srv/herald/control/setup-token` (mode 600):

```sh
cat /srv/herald/control/setup-token
```

Open the dashboard and:

1. Enter the setup token, a username and a password of at least 14 characters.
2. Scan the QR code with an authenticator app (TOTP, 6 digits, 30 s) and enter a code.
3. Save the 10 recovery codes shown once. Each works once in place of a TOTP code.

The token file is deleted as soon as the admin exists. Later sign-ins need password plus a fresh TOTP code (a code is never accepted twice); sessions last 12 hours. Every `/api/` route except sign-in, the CLI API and extension webhooks requires this session. Optionally, configure a Feishu sign-in app in the private scene and bind your Feishu account to sign in with Feishu instead ([channels.md](channels.md)).

## 8. Connect a harness and a chat channel

1. **Harness.** In the dashboard, connect at least one harness: log Claude Code in with your subscription (the dashboard shows the login link and takes the code), or enter Codex/Antigravity credentials. Under **Agent and system → Harnesses and models**, put them in order: the first available one runs new tasks; the rest take over when it fails. Details: [harnesses.md](harnesses.md).
2. **Optional chat channel.** Create a company scene, choose its platform (Feishu or QQ; WeChat joins a Feishu scene as a second door) and fill in the bot's credentials. Saved secrets are never shown again. Per-platform setup (permissions, event subscriptions, the owner's IDs, "global entry" bot): [channels.md](channels.md).
3. **Optional:** GitLab for a company scene (host, personal access token, proxy), the CLI for yourself and invited members ([cli.md](cli.md)), extensions ([extensions.md](extensions.md)).

## 9. A first task

Start in the dashboard with a read-only task, such as “What is 17 + 25? Reply with the number.” A completed task should show `42`. If it stays queued, check `worker-ready` and harness availability in `/health`. Once this works, [build your own team portal](devkit.md) in a separate project.

- **From the dashboard:** New task → choose a scene, a title, a prompt and a mode (`work` may write; `qa` is read-only). The task appears with its status, progress and result.
- **From a chat:** message the bot privately or @-mention it in a group. A member can request work with `/task <goal>`. The workspace policy determines whether the task needs approval. If prompted, the owner can reply `approve <id>` or `reject <id>`, or decide in the dashboard.
- **From the CLI:** `herald ask "…"` ([cli.md](cli.md)).

The owner can use `/status` to check status and `/reset` to start a fresh session. The Chinese commands `/状态` and `/新会话` also work.

## Security defaults

- **Setup token** on first run, then password + TOTP; recovery codes are single-use.
- **No credentials in the repository.** Everything entered in the dashboard is sealed with AES-256-GCM under the master key; keep `/etc/herald/master.key` apart from the data and back it up separately.
- **Administrators deploy extensions.** Use the [developer toolkit](devkit.md#deploy-and-upgrade) to check, test and build them. Deploy to a separate directory to keep the application tree read-only.
- **Hiding the agent's own model/framework is opt-in** (`privacy.hideSelf`).
- **Owner-write egress is off** (`network.ownerWrite: false`): tasks can only read the web.
- **`X-Forwarded-For` is trusted only from `127.0.0.1`** (the local reverse proxy); the Host header must be `127.0.0.1:18760`, `localhost:18760` or one listed in `HERALD_HOSTS`; non-GET requests must carry a matching `Origin`.
- **The CLI installer and updates require HTTPS** (or HTTP on localhost).

## Local development

You can run the kernel on a workstation without the Docker networks (no tasks will run without Docker and the worker image, but the dashboard, API and extensions load):

```sh
pnpm install --frozen-lockfile
scripts/check                          # type check, .mjs syntax, "components only import the SDK"
pnpm build                             # dashboard served by the service from dist/
T=$(mktemp -d)
(umask 077; head -c 32 /dev/urandom > "$T/master.key")
HERALD_DATA="$T/data" HERALD_KEY="$T/master.key" HERALD_BROKER_HOST=127.0.0.1 node core/main.ts
```

`HERALD_BROKER_HOST=127.0.0.1` makes the broker listen on loopback instead of the task network gateway. Read the setup token from `$T/data/control/setup-token`. Open `http://127.0.0.1:18760`.

To work on the dashboard alone, run Vite with a fake backend:

```sh
VITE_MOCK=1 pnpm dev
```

The mock (`web/dev/mock.ts`) is used only in the dev server, never in a production build. Writing extensions, channels and harnesses, and the test setup: [development.md](development.md).
