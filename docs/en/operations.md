[中文](../zh/operations.md)

# Operations

Running Herald day to day: upgrades and restarts, backups, health, logs and events, long-term wakes, and what to check when something goes wrong. Paths assume the defaults (`/opt/herald/app`, data in `/srv/herald`); see [configuration.md](configuration.md#environment-variables).

## Upgrades and safe restart

```sh
cd /opt/herald/app
git pull
pnpm install --frozen-lockfile
pnpm build
deploy/restart-safe.sh
```

`deploy/restart-safe.sh` restarts the service without cutting work in progress:

1. It refuses (exit 2, `NOT restarting, syntax errors`) if any `.ts` file under `core/`, `channels/`, `harnesses/` fails to parse, or any `.mjs` under `core/`, `channels/`, `harnesses/`, `mcp/`, `prompts/`, `image/` fails `node --check`.
2. It refuses (exit 3, with a message to add `KillMode=process` to the unit) unless the unit has `KillMode=process`. With that setting, tasks whose driver runs on the host (Claude Code) survive the restart and the new process re-attaches to them. The shipped `deploy/herald.service` sets it (see [getting-started.md](getting-started.md#4-service-networks-and-master-key)); a unit of your own needs the same line.
3. It waits, checking every 10 seconds for up to 2 hours, until all of these are zero, then runs `systemctl restart`:
   - running tasks without a host driver (harnesses that run inside the container);
   - outside writes recorded as pending in `operations` in the last 10 minutes (the server is waiting for a remote answer that a restart would lose);
   - the sum of the view `busy_work`, if it exists;
   - running `herald-git:*` containers (a git push in flight).

It prints `restarted <time>` or, after 2 hours, `gave up <time>`. It needs the `sqlite3` command and exits 4 with a message (`apt install sqlite3`) when it is missing. Environment: `HERALD_DATA`, `HERALD_APP`, `HERALD_SERVICE`. The service uses the same script when it restarts itself (e.g. after installing an extension), unless `ops.restartCommand` names another.

### The `busy_work` view

An extension that starts work the core cannot see (say, submitting a job to Acme's API outside a tool call) can hold off restarts by creating a view `busy_work` with one column `n`, a count:

```sql
CREATE VIEW IF NOT EXISTS busy_work AS
  SELECT COUNT(*) AS n FROM acme_jobs WHERE status = 'submitting';
```

Combine several sources with `UNION ALL`; the script sums `n`.

### Upgrading the worker image

To bring only the packages in an existing image up to date (`image/package-lock.json` and Debian security updates), keep a rollback tag and build on top of it:

```sh
docker tag herald-worker:0.1.0 herald-worker:pre-2026-12-06
docker build -t herald-worker:0.1.0 --build-arg BASE=herald-worker:pre-2026-12-06 -f image/Dockerfile.update .
```

New containers use the new image; running ones are unaffected. For anything else (`image/Dockerfile`, `image/herald-tool.mjs`, `skills/`), rebuild with `image/Dockerfile` as in [getting-started.md](getting-started.md#3-worker-image-and-helpers). Upgrading a harness itself: [harnesses.md](harnesses.md).

## Backups and restore

There are two kinds. Both contain the control database and these folders of the data directory: `spaces/`, `library/` (pages, attachments and git history), `chambers/`, `control/claude-sessions/`, plus when present `ext/` and `extensions-installed.json` (self-installed extensions), `owntools/`, `control/guest-forwards.json`, `control/kb-edit/`, and the data folders declared by extensions. Symlinks are archived as links: their targets must exist at the same place on a new host.

### Local snapshots

- Made automatically once a day after 03:00 (in the profile's time zone) when no task is running, or on demand from the dashboard (系统 System → 备份与服务 Backup and service).
- Written to `<data>/snapshots/` as a pair `herald-<label>.sqlite` + `herald-<label>.tar.gz`. The last 7 database copies and the last 2 file archives are kept. Of each session folder only its memory goes into the archive (its top-level files up to 50 MB and its `trace`, `harness` and `codex` folders); scratch a task left there (home, work trees, clones, builds) does not. That scratch is deleted every day (after 04:00) in sessions idle for 14 days — no task of theirs changed for that long and none is queued, running, scheduled, awaiting approval or paused; their memory stays.
- The archive skips rebuildable clutter in `spaces/*/` (`.cache`, `node_modules`, `site-packages`, `__pycache__`, `.uvcache`, `uvcache`, `ms-playwright`). It is compressed with `pigz -p 2` at low priority.
- If free disk space is below the last archive's size × 1.3 plus max(10 GB, 5 % of the disk), the archive is skipped (the database copy is still made) and an `error` event says so.
- Snapshots do not contain the master key or `secrets/` (file-based Git credentials). Keep those separately.

### Encrypted export

Download from the dashboard (系统 → 备份与服务) with a passphrase of 16–256 characters. Every export is recorded as a `backup` event with the client address. The export additionally contains `master.key` and `secrets/`, and, for older installs, unregistered top-level folders in the data directory. Keep the file and the passphrase apart, and keep a copy off the host. Application code, the profile, host tools and images are not included: they come from your deployment process.

Format (`HERALD01`): 8-byte magic `HERALD01`, 16-byte salt, 12-byte IV, AES-256-GCM-encrypted `tar.gz`, 16-byte auth tag. The key is `scrypt(passphrase, salt, 32)`. Decrypt:

```sh
node deploy/decrypt-backup.mjs herald-2026-12-06.enc /restore/out    # asks for the passphrase
```

It streams to `backup.tar.gz.partial` and renames it to `backup.tar.gz` only after the tag verifies. The output volume needs room for the archive, and for its contents when you unpack it.

Both snapshots and exports run while the knowledge library is quiet; if a library write happens between the database copy and the end of the file archive, the archive is discarded rather than left inconsistent. Retry the export in that case.

### Restoring on a new host

1. Install the matching application version, profile, host tools, image and networks ([getting-started.md](getting-started.md)), and keep the service stopped. Restore into a fresh data folder; keep a copy of the old one.
2. Unpack `backup.tar.gz` into a private temporary folder, preserving owners and modes. Install `master.key` as `/etc/herald/master.key` (mode 600) and `herald.sqlite` as `/srv/herald/control/herald.sqlite`. Restore the remaining entries to `/srv/herald/` under their relative paths. From a local snapshot, use the `.sqlite`/`.tar.gz` pair of the same label plus the master key and `secrets/` you kept separately.
3. Check that `library/` has its pages and attachments. With self-installed extensions, check that the versions in `extensions-installed.json` exist under `ext/`, and that the `ext/core` symlink points at the deployed `core/` (update it if the app path changed).
4. Recreate `<data>/control/worker-ready`, start the service, open one knowledge page with an attachment, and check `/api/health` for failed extensions.

Start only once `library/` is complete: the periodic sync would otherwise drop index entries for missing pages. Older encrypted backups decrypt with the same tool; list their contents with `tar -tzf backup.tar.gz` and fill what is missing from the old host before starting.

## Health

| Endpoint | Login | Content |
|---|---|---|
| `GET /health` | none | For monitors and load balancers: status, counts only, no names or reasons. |
| `GET /api/health` | dashboard session | Same plus `detail`: failed plugins with their errors, connections that are down, harnesses not ready and why. |

Both answer **200** when the database answers and the broker is listening, **503** otherwise:

```json
{"ok": true, "version": "0.1.0", "uptimeSeconds": 5400,
 "checks": {"database": "ok", "broker": "ok"},
 "components": {"channels": 3, "extensions": 1, "harnesses": 3, "harnessesReady": 2, "failedPlugins": 0, "connectionsDown": 0},
 "degraded": []}
```

`degraded` lists what works only in part: `plugins` (an extension, channel or harness failed to load), `connections` (a chat or service connection is down), `harnesses` (none ready), `worker-image` (no `<data>/control/worker-ready`), `dashboard` (no `dist/index.html`: run `pnpm build`).

The request must use an allowed Host: `curl http://127.0.0.1:18760/health` on the server, or your domain through Caddy. The agent has its own view of this for the owner (`herald_ops action=health`), which adds disk space (`ops.diskPaths`) and the tail of `ops.restartLog`.

## Request log

Every HTTP request to the dashboard service and to the broker leaves one JSON line in `<data>/logs/access-<UTC date>.jsonl` (`core/observe.ts`). Files older than 30 days are deleted.

```json
{"t":"2026-12-06T02:10:11.123Z","id":"3f9c2a7d1e0b4c55","svc":"web","m":"GET","route":"/api/tasks/:id","url":"/api/tasks/9b1e…","st":200,"ms":12,"ip":"203.0.113.7","ua":"Mozilla/5.0 …","who":"owner"}
```

| Field | Meaning |
|---|---|
| `t`, `id` | time (UTC) and request id |
| `svc` | `web` (dashboard, CLI API, webhooks) or `broker` |
| `m`, `route`, `url`, `st`, `ms` | method, matched route pattern, raw URL, status, duration |
| `ip`, `ua` | client address, User-Agent (first 120 characters) |
| `who` | `owner`, `cli:<user id>`, `task:<id>` or `-` |
| `flags` | present when something looks off: `encoded-path` (a `%xx` for a plain ASCII character), `dot-path` (`.`/`..` segments or `//`), `refused` (a 401/403 on an API path) |

Nothing secret is logged: no headers except User-Agent, no bodies, and query values whose names look like credentials (`key`, `token`, `secret`, `password`, `code`, `sig`, `auth`…) are replaced with `…`.

**Request ids.** Every response carries `X-Request-Id`. If the caller (Caddy) sends an `X-Request-Id` of 8–64 characters from `[A-Za-z0-9._-]`, the service reuses it, so one id links the Caddy log, the Herald log and any error event: unexpected server errors answer `操作未完成，请查看运行事件（请求 <id>）` ("not completed, see the events (request <id>)") and record an `error` event with the same id.

```sh
jq -c 'select(.flags)' /srv/herald/logs/access-2026-12-06.jsonl | tail      # suspicious requests
grep 3f9c2a7d1e0b4c55 /srv/herald/logs/access-*.jsonl /var/log/caddy/herald-access.log
```

**Caddy log and client addresses.** `deploy/Caddyfile` writes its own JSON log to `/var/log/caddy/herald-access.log` (rolled at 50 MiB, 10 files, 30 days; Caddy redacts `Cookie` and `Authorization`), sets `X-Request-Id {http.request.uuid}`, and sends `X-Forwarded-For {client_ip}`: one value, the client address Caddy decided. Herald trusts `X-Forwarded-For` only from `127.0.0.1`, so the address in its log and rate limits is the one Caddy passed. Behind a CDN, Caddy would see the CDN's address: uncomment the global block at the top of the Caddyfile and list the CDN's published ranges under `trusted_proxies static …` with its client header in `client_ip_headers`, so `{client_ip}` is the visitor again. Never trust ranges you don't control.

## Events

The `events` table is the service's journal: task progress, approvals, configuration changes, sign-ins, backups, errors. Times are UTC ISO strings. The dashboard shows the latest 100 and refreshes from a server-sent event stream (`GET /api/events`, which pushes `update` notices, not the events themselves).

Common kinds: `error`, `config`, `auth`, `progress`, `task`, `blocked`, `question`, `approval`, `grant`, `collab`, `delivery`, `backup`, `recovery`, `connection`, `system`, `client` (an error in the dashboard page), `egress`.

`question` and `blocked` events of a task (and `complete` of dashboard tasks) are also sent to the owner: through the company's own bot when it can message him directly, else through his private chat with the global entry. CLI and test tasks are followed in the terminal instead.

```sh
sqlite3 /srv/herald/control/herald.sqlite \
  "SELECT created, kind, substr(message,1,120) FROM events ORDER BY id DESC LIMIT 20"
```

## Long-term wakes (Cryochamber)

Tasks can ask to be woken later (`schedule_wake`). Wakes within 30 minutes always run from the in-process scheduler. Wakes 30 minutes or more ahead can go through [Cryochamber](https://github.com/GiggleLiu/cryochamber), which sleeps until the next one is due:

- Optional. Install `cryo` and `cryo-agent` to `/usr/local/bin/` following its own instructions. Without it, all wakes run in-process (logged at start: `[longwake] /usr/local/bin/cryo not installed`).
- With it, the service creates one chamber, `<data>/chambers/longterm/`, and starts its daemon itself (`CRYO_NO_SERVICE=1`, no system service). The chamber's agent (`core/tasks/longwake-agent.mjs`) asks the service which long-term tasks are due and which are coming. Don't edit the chamber's TODOs by hand.
- Safety net: a long-term task the chamber has not woken 10 minutes after its time (or while the daemon is down) is started by the in-process scheduler, with an event saying so.
- The chamber is included in backups.

## Troubleshooting

| Symptom | Check |
|---|---|
| Dashboard answers `无效的访问地址` (invalid address, 403) | The Host header is not allowed: add your domain to `HERALD_HOSTS` (`deploy/https.conf`). |
| Writes fail with `请求来源不匹配` (origin mismatch, 403) | The browser's `Origin` differs from the Host: open the dashboard by the same name the proxy serves, and don't rewrite `Origin` in the proxy. |
| Setup page rejects the token | Use the current one: `cat /srv/herald/control/setup-token`. A missing file is recreated on the next setup attempt and printed at the next start. |
| Lost the TOTP device | Sign in with a recovery code. Without any: stop the service, `sqlite3 /srv/herald/control/herald.sqlite "DELETE FROM admin; DELETE FROM sessions;"`, start it and set up again with the new setup token. Data and credentials are kept. |
| No task starts | `/api/health`: `worker-image` in `degraded` (create `<data>/control/worker-ready` after building the image), no harness ready (`detail.harnessesNotReady`), or `broker: down`. |
| `/health` says `broker: down` | The broker address (`HERALD_BROKER_HOST`, default `172.30.77.1`) does not exist: the `herald-internal` network is missing (`deploy/install.sh` creates it). |
| Tasks cannot read the web | `docker ps` should show `herald-egress` (and `herald-egress-rw`); re-run `deploy/egress/run.sh`. Look for `<data>/egress/ca-bundle.pem`. |
| Intranet unreachable event after start | The probe of `gitlab.host` through `network.intranetProxy` failed: check the VPN container named in `network.vpnContainer`. |
| `restart-safe.sh` exits 3 | Add `KillMode=process` to the unit's `[Service]` section (the shipped `deploy/herald.service` has it), then `systemctl daemon-reload`. Exit 4: install `sqlite3`. Exit 2: fix the listed syntax errors. `gave up`: something stayed busy for 2 hours; see which of the conditions above holds. |
| An extension, channel or harness is missing | `/api/health` → `detail.failedPlugins`; the service log (`journalctl -u herald`). A component whose `herald` version range excludes this kernel is refused unless `HERALD_ALLOW_INCOMPATIBLE=1`. |
| A message was not delivered | Held messages stay in `outbox` with `status='held'` when the outgoing check found something (credentials, server paths, another company's name, see [configuration.md](configuration.md#scenes-and-privacy)); the task's timeline on the dashboard shows it. |
| A generic 500 with a request id | Search the events and the request log for that id (above). |
| Nightly snapshot has no archive | Disk space: see the `error` event; free space or move `snapshots/`. |
