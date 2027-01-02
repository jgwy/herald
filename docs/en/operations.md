[中文](../zh/operations.md)

# Operations

Running Herald day to day: upgrades and restarts, backups, health, logs and events, long-term wakes, and what to check when something goes wrong. Paths assume the defaults (`/opt/herald/app`, data in `/srv/herald`); see [configuration.md](configuration.md#environment-variables).

## Hosting several instances on one machine

All settings below are optional. Keep a distinct service, data directory, master key, Docker networks, ports and proxy containers for every instance.

- To reduce the control process heap, run `HERALD_LOW_MEMORY=1 deploy/install.sh` with the same instance settings you used for installation. Restart the service to apply the generated unit. This enables `--optimize-for-size --max-semi-space-size=2` only on the control process. Check CPU and latency under load. To revert, reinstall with `HERALD_LOW_MEMORY=0` and restart.
- Merge the following options into the instance profile. Provision the proxies again with `deploy/egress/run.sh` before enabling idle shutdown, then restart the service. Do this in a maintenance window with no active workers. Existing proxies without the new instance labels cannot be managed.

```json
{
  "network": {"egressIdleSeconds": 180, "serverWriteProxy": false},
  "scheduler": {"minFreeMiB": 2048, "maxStarting": 1}
}
```

`egressIdleSeconds` enables periodic idle checks (30–86400 seconds, default 0). A check skips running or starting tasks and detached workers. When idle, the host stops the instance's read and owner proxies. On the next launch it starts the selected proxy and waits for readiness. Owner grants and guest isolation still apply. Allow for cold-start latency. Use this only when these proxies serve task containers exclusively. Disable `serverWriteProxy` only when no server-side integration uses the authenticated intranet write proxy. It is provisioned by default and is never managed by the idle timer. Keep `ownerWrite` unchanged.

`minFreeMiB` pauses admission when available memory reported by Node falls below the threshold. Health reports `memory-pressure`; queued work is retried after roughly five seconds without claiming it. `maxStarting` limits concurrent launches in this process. Both default to 0 (off). `maxParallel` still controls running work. These checks do not reserve RAM across processes.

For a repeatable baseline run `node tests/idle-memory.bench.mjs` on an isolated Linux host, then repeat with `--low-memory`. Add `--load-sdk` to preload the Feishu SDK without opening a connection. The benchmark starts three temporary services by default. Use `--headless --instances=10` to measure a smaller configuration with ten instances. Use `--low-memory --restart` to measure startup and restart without a compile cache. Replace `--restart` with `--compile-cache` to compare the installer’s low-memory settings. Each phase reports median PSS and time to a healthy response. Increase the count only if there is enough free memory. The benchmark reserves consecutive loopback ports starting at 27100 and measures only the control processes via `smaps_rollup`. Budget separately for proxies, shims, active channels, warm sessions, storage caches, the OS and simultaneous sandbox peaks.

Run `node tests/dispatch.bench.mjs` to time 15 selections from 1,500 queued tasks with 24 KiB prompts. It reports the median selection time and peak process RSS, including database setup. No tasks are executed.

Low-memory mode also sets the SQLite connection's target page cache to 8 MiB and disables memory mapping. Normal mode retains the 64 MiB target and a mapping limit of 256 MiB. These are database settings. Compare disk I/O and latency on the same workload. Session expiry and membership revocation always read current records.

Run each team benchmark independently on comparable hardware. All use synthetic accounts and temporary databases.

- `node tests/team-auth.bench.mjs` — Session and writable workspace lookups
- `node tests/task-events.bench.mjs` — Idle subscribers, snapshots and replay
- `HERALD_LOW_MEMORY=1 node --optimize-for-size --max-semi-space-size=2 tests/dashboard.bench.mjs` — Dashboard latency and event fan-out

### Sharing a start limit across instances

Use `scheduler.startPool` to spread launch bursts across trusted control processes running as the same OS user on one machine. Merge this setting into each profile. Omitting it keeps the scheduler local, without a shared database or polling.

```json
{"scheduler":{"startPool":{"file":"/var/lib/herald-pool/starts.sqlite","slots":4}}}
```

Create the parent directory on a local filesystem, owned by the service user with mode `0700`. With the shipped systemd sandbox, add `ReadWritePaths=/var/lib/herald-pool` in a `[Service]` drop-in for each participating unit. Reload systemd and restart the services. Use the same absolute path and positive integer limit in every profile. Avoid network filesystems, per-unit temporary directories and paths exposed to workers. Drain launches and stop participants before changing the limit or moving the file.

Each process may hold one FIFO waiting position. A task stays queued until a slot is granted. Release happens when startup succeeds or fails. Running workers continue to count against the instance's own parallel limit. A waiting ticket expires after five seconds without a retry. An active lease lasts 30 seconds and renews every 7.5 seconds. After an abrupt shutdown a peer reclaims expired tickets on its next attempt. The database contains only temporary scheduling identifiers, limits and deadlines. A conflicting live limit or inaccessible database pauses starts and retries automatically. The authenticated health report exposes `detail.startPool` (`disabled`, `ready`, `waiting`, `capacity` or `unavailable`). Only `unavailable` marks `start-pool` as degraded.

To cap task containers across the host, set a positive integer `maxWorkers` on every participant. The example allows up to four simultaneous launches and eight task containers in total, including those starting. Omit `maxWorkers` to limit only launches. Size the pool for peak worker usage and leave room for control processes, proxies and the OS.

```json
{"scheduler":{"startPool":{"file":"/var/lib/herald-pool/workers.sqlite","slots":4,"maxWorkers":8}}}
```

All participants must use the same scheduler implementation, Docker daemon and pool file. Before enabling or changing the worker limit, drain all task containers, stop the services and switch them together to a fresh pool file. Keep the existing file for normal restarts. Previously unlabelled containers, standalone helpers and other pools are outside this limit.

When the pool is full, `detail.startPool` reports `capacity`. Only the first waiter queries Docker on demand to reconcile random reservation labels. Detached workers keep their places after a service exit. A failed inventory keeps reservations intact and triggers a retry. To exercise exit and replacement, run `node tests/worker-capacity.integration.mjs <local-image>` with a local image containing Node. Test containers run without networking or host mounts.

To time a burst independently of Docker and external services, run `node tests/start-pool.bench.mjs 100 4`. It uses 100 independent connections across up to ten processes, four slots and 50 ms of simulated preparation per client. Compare peak occupancy, p95 wait and completion time against other slot counts.

To simulate multiple launches per instance, pass the total launch count as a third argument. For example, `node tests/start-pool.bench.mjs 12 4 48` starts 12 clients competing for four slots. Each client submits four launches in sequence on the same connection. Up to 16 processes participate in this mode. All work is ready at the start. The p95 wait includes the time behind the client's own earlier launches. Size the pool from measured startup times under load, including cold proxy wakes. A task can keep running long after it gives up its startup slot.

A fourth argument sets a simulated worker limit. `node tests/start-pool.bench.mjs 11 4 38 8` adds 150 ms of work after each launch and reports both launch concurrency (`peak`) and total occupancy including startup (`workerPeak`).

For a useful memory baseline, measure the control process, each proxy, container shims and workers separately. Compare PSS with the same enabled channels, loaded extensions and task history before and after tuning. A headless benchmark with empty databases estimates only the control plane's baseline. Check simultaneous launches and peak live workers separately.

### Worker placement

The default scheduler runs on one host. For overflow, install and enable a trusted extension implementing `workerPlacement`, then select its name in the operator profile. The following example assumes an extension named `fleet` is installed.

```json
{
  "scheduler": {
    "startPool": {"file": "/var/lib/herald-pool/starts.sqlite", "slots": 2, "maxWorkers": 4},
    "placementProvider": "fleet"
  }
}
```

The prefix `hw-<node-id>--` is reserved for routing. Avoid instance names that start with this prefix or end immediately after its first trailing hyphen. If one space and harness combination runs out of capacity, the scheduler checks other eligible routes in the same pass.

The local engine starts up to two workers concurrently and holds four workers in total. Only when the local worker limit is full may the selected provider place eligible tasks elsewhere. Authorization, sessions, approvals and results stay on the control host. Private spaces, owner requests and answers, legacy background tasks, host drivers, write proxies and external MCP sessions stay local. Unmapped mounts or extra extension environment variables also keep a task local.

- The extension owns node discovery, capacity and connection settings. A list of nodes alone cannot activate placement. A missing selected extension or a missing local worker limit causes a startup error before dispatch.
- Provision the pinned image, matching application and dependencies, isolated networks, protected relays to this instance’s broker and an always-on read-only egress proxy. Share only authorized subtrees with coherent writes and matching UID/GID. Keep the control database, host credentials and Docker socket outside task containers.
- Inspect `detail.startPool` and provider-reported `detail.remoteNodes` on authenticated `/api/health`. Test file access, cancellation, loss of connectivity and restart recovery in a non-sensitive space first. Each node ID must always resolve to its original engine.
- Drain workers before switching provider or removing nodes. On lost contact, restore the original routing and confirm the old container state before resuming work. See [the extension contract](extensions.md).

## Upgrades and safe restart

Before upgrading, preserve a backup and test the candidate in staging. For an external product, follow [Deploy and upgrade](devkit.md#deploy-and-upgrade). Run `pnpm build` with the same `HERALD_EXTENSIONS` and `HERALD_MODULES` as the service. The example below assumes a branch tracking the intended release.

```sh
cd /opt/herald/app
git pull --ff-only
pnpm install --frozen-lockfile
pnpm build
deploy/restart-safe.sh
```

`deploy/restart-safe.sh` restarts the service without cutting work in progress:

1. It refuses (exit 2, `NOT restarting, syntax errors`) if any `.ts` file under `core/`, `channels/`, `harnesses/` fails to parse, or any `.mjs` under `core/`, `channels/`, `harnesses/`, `prompts/`, `deploy/worker/` fails `node --check`.
2. It refuses (exit 3, with a message to add `KillMode=process` to the unit) unless the unit has `KillMode=process`. With that setting, tasks whose driver runs on the host (Claude Code) survive the restart and the new process re-attaches to them. The shipped `deploy/herald.service` sets it (see [getting-started.md](getting-started.md#4-service-networks-and-master-key)); a unit of your own needs the same line.
3. It waits, checking every 10 seconds for up to 2 hours, until all of these are zero, then runs `systemctl restart`:
   - outside writes recorded as pending in `operations` in the last 10 minutes (the server is waiting for a remote answer that a restart would lose);
   - the sum of the view `busy_work`, if it exists;
   - running `herald-git:*` containers (a git push in flight).

It prints `restarted <time>` or, after 2 hours, `gave up <time>`. It needs the `sqlite3` command and exits 4 with a message (`apt install sqlite3`) when it is missing. Environment: `HERALD_DATA`, `HERALD_APP_DIR`, `HERALD_SERVICE`. Administrators run this script after updating an extension.

### The `busy_work` view

An extension that starts work the core cannot see (say, submitting a job to Acme's API outside a tool call) can hold off restarts by creating a view `busy_work` with one column `n`, a count:

```sql
CREATE VIEW IF NOT EXISTS busy_work AS
  SELECT COUNT(*) AS n FROM acme_jobs WHERE status = 'submitting';
```

Combine several sources with `UNION ALL`; the script sums `n`.

### Upgrading the worker image

To bring only the packages in an existing image up to date (`deploy/worker/package-lock.json` and Debian security updates), keep a rollback tag and build on top of it:

```sh
docker tag herald-worker:0.1.0 herald-worker:pre-2026-12-06
docker build -t herald-worker:0.1.0 --build-arg BASE=herald-worker:pre-2026-12-06 -f deploy/worker/Dockerfile.update .
```

New containers use the new image; running ones are unaffected. For anything else (`deploy/worker/Dockerfile`, `deploy/worker/herald-tool.mjs`), rebuild with `deploy/worker/Dockerfile` as in [getting-started.md](getting-started.md#3-worker-image-and-helpers). Upgrading a harness itself: [harnesses.md](harnesses.md).

## Backups and restore

There are two kinds. Both contain the control database and these folders of the data directory: `spaces/`, `library/` (pages, attachments and git history), `chambers/`, `control/claude-sessions/`, plus when present `ext/`, `extensions-installed.json` and `owntools/` (legacy extensions and scripts), `control/guest-forwards.json`, `control/kb-edit/`, and the data folders declared by extensions. Symlinks are archived as links: their targets must exist at the same place on a new host.

### Local snapshots

- Made automatically once a day after 03:00 (in the profile's time zone) when no task is running, or on demand from the dashboard (系统 System → 备份与服务 Backup and service).
- Written to `<data>/snapshots/` as a pair `herald-<label>.sqlite` + `herald-<label>.tar.gz`. The last 7 database copies and the last 2 file archives are kept. Of each session folder only its session state goes into the archive (its top-level files up to 50 MB and its `trace`, `harness` and `codex` folders); scratch a task left there (home, work trees, clones, builds) does not. That scratch is deleted every day (after 04:00) in sessions idle for 14 days — no task of theirs changed for that long and none is queued, running, scheduled, awaiting approval or paused; their memory stays.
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
3. Check that `library/` has its pages and attachments. For [previously approved extensions](extensions.md#14-self-installed-extensions), check that the versions in `extensions-installed.json` exist under `ext/`, and that the `ext/core` symlink points at the deployed `core/` (update it if the app path changed).
4. Recreate `<data>/control/worker-ready`, start the service, open one knowledge page with an attachment, and check `/api/health` for failed extensions.

Start only once `library/` is complete: the periodic sync would otherwise drop index entries for missing pages. Older encrypted backups decrypt with the same tool; list their contents with `tar -tzf backup.tar.gz` and fill what is missing from the old host before starting.

## Health

Use `GET /ready` for traffic routing. It reports 200 only after startup and task recovery finish, dependencies are healthy and the host is accepting work. Business endpoints return 503 during startup. The separate `/health` endpoint reports database and broker liveness.

Set `HERALD_DRAIN_FILE` to an absolute, operator-controlled path outside application data. Before upgrading, remove the instance from the gateway, pause external inputs and create the marker. Readiness returns 503 with `draining: true`. Active workers can still report results. Dispatch stops while queued work stays durable. Direct clients can still enqueue tasks, so check active workers, pending writes and outstanding deliveries before switching. Remove the marker to resume dispatch and wait for a 200 readiness response before restoring traffic.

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

## Scheduled wakes

`schedule_wake` persists the deadline as `next_wake` in SQLite. A single in-process timer follows the earliest deadline, rearming for longer waits. Startup restores the schedule. Due tasks still obey session, memory and capacity limits. Check task status, the next wake time and admission details in `/api/health` when diagnosing delays. No extra daemon is required.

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
