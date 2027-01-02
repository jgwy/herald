[中文](../zh/development.md)

# Development

How the repository is laid out, the rules components follow, how to check and test changes, how prompts and skills are organised, and the coding style. Start with [concepts.md](concepts.md) for the terms, [getting-started.md](getting-started.md) for a first deployment, and [CONTRIBUTING.md](../CONTRIBUTING.md) for pull request workflow, commit style, Code of Conduct and contribution licensing.

## Product milestone

A developer new to Herald should be able to ship an agent product using only the public distribution and keep the same business code across compatible upgrades. We track three outcomes.

1. **Deploy independently.** Follow [Getting started](getting-started.md) on a clean Linux host, sign in and complete a dashboard task with your own provider. Record any step that needed help from a maintainer.
2. **Build a product in a separate repository.** Start with the [developer toolkit](devkit.md), implement a protected action and a page using public imports, and show that two accounts with different permissions see different data. The Herald checkout stays unmodified.
3. **Upgrade with zero changes to application source.** Keep the product revision fixed. On a staging installation, upgrade the host within the declared range, run the [upgrade checks](devkit.md#deploy-and-upgrade) and verify the same data, permissions and actions. Keep a working rollback available.

Today, `scripts/check packages` installs the three current archives offline and builds a fresh extension alongside the unchanged v0.2.2 team portal. It loads the older portal on the current host and checks its dashboard build, routes, service and account revocation. A separate upgrade exercise ran the v0.2.2 portal and skill review example on v0.2.2, then on a v0.2.3 development build using the same data directory. Drafts, submitted revisions and access decisions survived the upgrade and restart. The next step is to repeat the complete install and upgrade with a first-time developer. Treat a required source edit within the supported range as a compatibility regression.

## Repository layout

| Path | What it is | May depend on |
|---|---|---|
| `core/` | The kernel: storage, access rules, scheduler, conversation pipeline, knowledge, broker, dashboard API, shared MCP server (`core/mcp/server.mjs`). Entry `core/main.ts`. | Itself, `prompts/` |
| `core/access/` | Every permission rule ([permissions.md](permissions.md)). | |
| `core/broker/` | The broker (`:18761`) that task containers call: routes, owner desk, extension tools, secrets. | |
| `core/conversation/` | Inbound pipeline, outbox and delivery, chat records. | |
| `core/tasks/` | Scheduler, operations (once-only writes), continuity, maintenance and backups. | |
| `core/knowledge/`, `core/container/`, `core/api/`, `core/tools/` | Knowledge library and memory; container files and MCP config; dashboard API routes; kernel tools (Git, GitHub, GitLab). | |
| `core/mcp/server.mjs` | The Herald MCP server every harness uses (core and extension tools). | `prompts/tools.mjs`, `core/profile.mjs` |
| `core/sdk.ts`, `core/sdk-base.ts` | The SDK: the only kernel surface components may import. | |
| `channels/<id>/` | Chat channels ([channels.md](channels.md)). `channels/cli/` is the kernel's own CLI server, client (`herald.mjs`) and changelogs (`changelog*.md`), not a channel. | SDK only (`channels/cli` excepted) |
| `harnesses/<id>/` | Harnesses ([harnesses.md](harnesses.md)). | SDK only; container runners use container paths |
| `examples/<name>/` | Reference extensions ([extensions.md](extensions.md)): `example`, `example-team-portal`, `example-fleet`, `example-skill-review`. User extensions live in local `extensions/` (created by `npm run init`). | SDK only |
| `prompts/` | Every text a model sees, by when it sees it (below). | `core/profile.mjs` only |
| `web/` | The React dashboard; `web/sdk.ts` is the surface components' web parts import. | The dashboard API |
| `deploy/` | Worker image (`deploy/worker/`: `Dockerfile`, `herald-tool.mjs`, `prepare.mjs`), example templates (`profile.example.json`, `skills-manifest.example.json`), systemd unit, install script, safe restart, reverse proxy, egress proxy, backup decryption. | |
| `docs/` | Bilingual documentation (`docs/en/`, `docs/zh/`) and changelogs. | |
| `scripts/` | `init.mjs`, `check`, `fetch-skills`, `sdk.mjs`. | |
| `tests/` | Kernel regression tests (`*.test.mjs`). | |

### Rules

1. **One component, one folder.** A harness's definition, runner, notes and web part all live in `harnesses/<id>/`; everything of an extension in `extensions/<name>/`.
2. **The kernel names no component.** No specific harness, extension, deployment or company name in `core/`. Where a component takes part, it declares so (a harness's `connectors`, an extension's `prompt` hooks, a channel's capabilities).
3. **Components import the kernel only through the SDK.** `core/sdk.ts`, or `core/sdk-base.ts` in a process of their own. Anything the SDK does not export is internal and may change without notice. Need something missing? Propose adding it to the SDK.
4. **Web parts import the dashboard only through `web/sdk.ts`**, and server code never imports `web/`.
5. **Container paths are an interface.** Files that run in task containers (harness runners, `prompts/*.mjs`, `core/mcp/server.mjs`, `deploy/worker/*.mjs`) import by container path: `/opt/worker/prompts/index.mjs`, `/opt/worker/core/profile.mjs`, `/opt/herald-mcp/…`. The mounts are set in `core/tasks/scheduler.ts`.
6. **Deployment specifics stay out of the kernel.** Names of people, companies, internal platforms, logos, formats belong in `config/` (persona, library, skills), in the knowledge library, or in an extension.

## Data formats

The database layout, encrypted backup envelope and component manifest have independent version numbers. Each starts at `0.0.1`. Run `node scripts/sdk.mjs features` or read `formats` from `GET /health` or `client.session()`. In-process components can read `FORMAT_VERSIONS` from the SDK. Choose integrations by the host's feature list and declared requirements.

The manifest's optional `schemaVersion` describes its structure. The scaffold writes it automatically. An omitted field keeps the existing manifest rules. An unsupported value fails validation. The component's own `version`, its `herald` compatibility range, integer migrations, HTTP API version and backup magic retain their existing meanings.

## `scripts/check`

Install the dependencies with `pnpm install --frozen-lockfile` and run checks from the repository root.

| Command | Coverage |
|---|---|
| `scripts/check` | Offline baseline. Runs both TypeScript projects, import boundaries, syntax, egress and every test group once. |
| `scripts/check --list` | List groups and the files assigned to each. New test files default to the runtime group. |
| `scripts/check permissions` | Authentication, member isolation, approvals, MCP and Git access. |
| `scripts/check runtime` | Scheduling, storage, channels, CLI, languages and other runtime tests. |
| `scripts/check sdk packages` | Extension and API contracts, then offline installation, compilation and execution against three packaged archives. |
| `scripts/check build browser` | Production bundle, compressed size, desktop and mobile browser flows. Requires Chrome. |
| `scripts/check docs` | Check bilingual Markdown parity, relative links, headings and assets offline with Node.js alone. |
| `scripts/check --full` | Baseline plus packages, build, browser and docs. |
| `scripts/check bench` | Local queue selection and multi-process launch measurements. |

CI reports durations and exact reproduction commands in the run summary. Run an individual file with `node --test tests/quiet-hours.test.mjs`. A failing group leaves other independent groups running. Use the stable `verify` status for branch protection.

Run `scripts/check linux` to reproduce the platform-sensitive subset. On code changes the hosted workflow runs the full baseline once and builds the dashboard on Linux, installs the SDK archives in an isolated consumer and tests desktop and mobile flows in Chrome. Linux coverage includes /proc file access, cross-process SQLite contention, upgrades, backups, authorization and Git streams. Documentation changes trigger offline link checks, dependency changes trigger advisory checks and edits to Worker inputs trigger an isolated image build and non-root probe. Unknown diffs enable all relevant checks.

Use **CI → Run workflow** to retain verified SDK archives for seven days. Select the Worker image and performance measurements independently. Benchmarks exercise Linux x64 and ARM64 runners. Chrome runs on x64 only. No releases or images are published.

## Running the service locally

| Need | Version |
|---|---|
| Node.js | `>=26.15.1` (`package.json` `engines`); the server runs `.ts` directly (type stripping), no build step |
| pnpm | the repository has `pnpm-lock.yaml` and `pnpm-workspace.yaml` |
| Docker | not needed for development; needed to run real tasks ([operations.md](operations.md)) |

```sh
pnpm install
scripts/check
pnpm test                          # = node --test tests/*.test.mjs
pnpm build                         # the dashboard into dist/ (the service serves it)
VITE_MOCK=1 pnpm dev               # the dashboard on fake data, no service needed
```

A service on a temporary data directory:

```sh
T=$(mktemp -d)
head -c 32 /dev/urandom > $T/master.key
echo '{"agent":{"name":"Herald"},"owner":{"name":"Alex"},"timezone":{"id":"UTC","label":"UTC"}}' > $T/profile.json
HERALD_DATA=$T/data HERALD_KEY=$T/master.key HERALD_CONFIG=$T/profile.json HERALD_BROKER_HOST=127.0.0.1 node core/main.ts
```

| Variable | Meaning | Default |
|---|---|---|
| `HERALD_DATA` | Data directory (database, scene files) | `/srv/herald` |
| `HERALD_KEY` | Master key file, exactly 32 bytes | `/etc/herald/master.key` |
| `HERALD_CONFIG` | Path of `profile.json`; **its folder is `config/`** (`mcp.json`, `persona.md`, `library/`, `skills/` are read there) | `config/profile.json` |
| `HERALD_BROKER_HOST` | Broker listen address | the task network's gateway |
| `HERALD_EXTENSIONS`, `HERALD_HARNESSES` | Extra extension / harness folders | — |
| `HERALD_ALLOW_INCOMPATIBLE` | `1` loads components whose `herald` range excludes this kernel | — |

Run it from the repository root. Ports 18760 (dashboard) and 18761 (broker) must be free. `curl -s 127.0.0.1:18760/health` shows `ok`, the version, component counts and `degraded`; locally `harnesses` and `worker-image` are expected there (no harness configured, no worker image). The log starts with `[channels] …`, `[extensions] …`, `[harnesses] …`.

Without Docker:

| Works | Does not |
|---|---|
| Loading channels, extensions, harnesses; dashboard API; broker | Task containers: tasks never run |
| Channel connections (if the platform is reachable), the inbound pipeline, task creation | `bash` (`/shell` needs `docker exec`), MCP servers in containers |
| Outbox delivery, outbound check, single approvals, owner commands | Egress proxy |
| Extension tools (`POST /tool`), relay routes, what happens after `/result` and `/failure` | Guest network forwards |

With no harness `ready`, a new task is blocked at once; with a ready harness but no `control/worker-ready` file, it stays queued. The hand-made token below lets you test both.

### A dashboard session

The real login is a user name, a password and a one-time code. For local API calls, write a session straight into the **temporary** database (never on a real deployment):

```js
// dev-session.mjs — node dev-session.mjs $T/data/control/herald.sqlite
import {DatabaseSync} from 'node:sqlite';
import {createHash, randomBytes} from 'node:crypto';
const db = new DatabaseSync(process.argv[2]);
const token = randomBytes(32).toString('base64url');
db.prepare('INSERT INTO sessions VALUES(?,?)').run(createHash('sha256').update(token).digest('hex'), Date.now() + 3600e3);
console.log(token);
```

```sh
COOKIE=$(node dev-session.mjs $T/data/control/herald.sqlite)
O=(-H "Origin: http://127.0.0.1:18760" -H "Cookie: herald=$COOKIE" -H 'content-type: application/json')
curl -s "${O[@]}" http://127.0.0.1:18760/api/harnesses
curl -s "${O[@]}" -X POST http://127.0.0.1:18760/api/spaces -d '{"name":"Demo","platform":"webchat"}'
```

Writes need a same-origin `Origin`; everything under `/api/` except `/api/auth/`, `/api/cli/` and `/api/hooks/` needs the session.

### Calling the broker with a hand-made token

```js
// dev-token.mjs — node dev-token.mjs <herald.sqlite> <task id prefix> [executor]
// Sets the task running on that executor and prints a token valid for one hour. Temporary data only.
import {DatabaseSync} from 'node:sqlite';
import {createHash, randomBytes} from 'node:crypto';
const [file, prefix, executor = 'codex'] = process.argv.slice(2);
const db = new DatabaseSync(file);
const t = db.prepare('SELECT id, space_id FROM tasks WHERE id LIKE ?').get(prefix + '%');
if (!t) throw new Error('no such task');
db.prepare("UPDATE tasks SET status='running', executor=?, error='' WHERE id=?").run(executor, t.id);
const token = randomBytes(32).toString('base64url');
db.prepare('INSERT INTO worker_tokens VALUES(?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), t.id, t.space_id, Date.now() + 3600e3);
console.log(token);
```

```sh
TOKEN=$(node dev-token.mjs $T/data/control/herald.sqlite <task-id-prefix>)
B=(-H "authorization: Bearer $TOKEN" -H 'content-type: application/json')
curl -s "${B[@]}" http://127.0.0.1:18761/checkpoint -d '{"executor":"codex","kind":"assistant","text":"working"}'
curl -s "${B[@]}" http://127.0.0.1:18761/progress -d '{"message":"read the material"}'
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:18761/tools
curl -s "${B[@]}" http://127.0.0.1:18761/tool -d '{"tool":"example_clock","text":"hi"}'
curl -s "${B[@]}" http://127.0.0.1:18761/result -d '{"executor":"codex","text":"Draft ready."}'
```

The task's `origin` decides its permissions. To test test-mode behaviour, set `origin.test` to `true`: knowledge writes are refused and its outbox rows are `blocked`. To test fences, create tasks with different origins (owner, member, guest, `hookOrigin`) and call the same routes.

## Testing

### Kernel tests

```sh
pnpm test                                       # node --test tests/*.test.mjs
node --test tests/approval-retry.test.mjs       # one file
```

Each test file sets `HERALD_DATA` and `HERALD_KEY` to a fresh temporary directory **before** importing kernel modules (they open the database at import time), then imports with `await import('../core/…')`. Follow that pattern for new tests:

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'herald-my-'));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'test.key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
const {db} = await import('../core/store.ts');

test('what it guarantees', async t => {
 t.after(() => { db.close(); rmSync(dir, {recursive: true, force: true}); });
 // …
});
```

| Area | Files |
|---|---|
| Approvals and writes | `approval-lifecycle`, `approval-retry`, `member-work-writes`, `grant-subjects` |
| Fences and routes | `fences`, `route-auth`, `plugin-isolation` |
| Extensions | `extension-mcp` |
| CLI | `cli-admission`, `cli-deadline`, `cli-revocation`, `cli-test-mode` |
| Delivery | `outbox-retry`, `owner-inbox`, `timed-send`, `url-spacing`, `name-call` |
| Data | `backup`, `backup-consistency`, `knowledge-storage`, `memory-recall` |

A bug fix that touches a guarantee (permissions, once-only writes, delivery, backups) comes with a test that fails before the fix.

### What to test per component

| Component | Locally (no Docker) | After deployment |
|---|---|---|
| Channel | `scripts/check`; it loads; create a scene, save a connection; `GET /api/config/...` has no secrets; simulate pushes: owner greeting, owner request, someone else's request, an unaddressed group message, a duplicate; `/result` reaches the platform; an approval code round trip; a dropped connection shows on the card | Real messages, attachments, threads, DMs to the owner |
| Harness | `scripts/check`; it loads, `ready()` reason; the connection form (secrets not returned); the relay with a hand-made token: success `settled`, upstream 4xx `rejected`, a refused key takes it out of rotation; `POST /failure` with various texts | `herald ask --test --executor <id>`: tool calls, resumed sessions, rules updates, takeover on a usage limit |
| Extension tool | `GET /tools` per audience; `POST /tool`: 403 outside the audience, `mutating` refused in Q&A tasks, an identical write runs once; `requireApproval` approve, reject, time out | Calls from the owner's private chat, a company chat and the CLI |
| Webhook | Good signature 200, bad signature and old timestamp 401, replay 409, oversize 413, unconfigured 503 | A test event from the outside service to the deployment's domain |
| Skill | `SKILL.md` frontmatter; after a restart `POST /skills` lists it (`{}`) and reads it (`{"name": "<id>"}`) | `list_skills` / `read_skill` in a task |
| MCP server | `config/mcp.json` is valid JSON; no `[mcp.json] skipped` | Visible / invisible per audience; egress allows it |

### On a deployment: `herald ask --test`

```sh
herald ask --test "list the tools you can use"
herald ask --test --executor codex "print the number of files in /workspace with bash"
herald ask -c "try again"          # continuing a test request stays a test
```

`--test` works only for the owner's account. The task's origin gets `test: true` and its prompt a test-mode note. Enforced in code: knowledge writes refused, no task episode or daily brief entry, usage counted as test, the task's own messages kept in the terminal. **Not enforced**: writes through other tools (platform tools, extension tools, MCP servers) are only discouraged by the prompt; test those with test chats or accounts. See [cli.md](cli.md).

## Prompts

Everything a model sees, by **when** it sees it (`prompts/README.md`):

| Category | When | File | Assembled by |
|---|---|---|---|
| System prompt | once per session (kept for the prompt cache) | `system.mjs` (`systemFor`) | each harness runner or driver |
| Rules update | when rules changed since the session started | `session.mjs` (`sessionSystem`, `updateNote`) | runners and drivers |
| Turn notes | every message: who asks, source, chat context, platform rules, permissions, receipt | `turn.mjs` | `core/tasks/scheduler.ts`, `core/conversation/conversation.ts` |
| Tool descriptions | listed by the MCP server | `tools.mjs` | `core/mcp/server.mjs` (+ extension tools from the broker) |
| Guides | on demand (`read_guide`) | `guides/*.md` | `core/knowledge/library.ts` |
| Permission answers | when a capability is refused | `core/access/policy.ts` | `can()` / `must()` |

Not in `prompts/`, by design: harness notes (`harnesses/<id>/notes.mjs`), channel notes, the takeover note (`core/harness-failover.ts`), extension prompt hooks and guides, deployment text.

System prompt order: `system.mjs` base → extensions' `prompt.system` (or `prompt.guest`) → `config/persona.md` → the owner's standing rules → the harness's notes.

Rules for changing prompts:

1. What stays for a whole session goes in the system prompt; anything that depends on the message goes in turn notes. The system prompt must not change between turns.
2. `system.mjs`, `turn.mjs`, `session.mjs` and `tools.mjs` also run inside task containers: they import only `core/profile.mjs`.
3. Kernel prompts are neutral: general rules only, no names of a deployment's people, companies or platforms.
4. A rule that matters for safety is enforced in code (a capability, a broker check), not only stated in a prompt ([permissions.md](permissions.md#what-the-broker-enforces-and-what-prompts-only-explain)).

### How a deployment changes what its agent is told

Without editing `prompts/` (so kernel upgrades stay clean):

| Mechanism | Effect |
|---|---|
| `config/persona.md` | The deployment's own words (tone, identity, preferences), appended to every non-guest system prompt after the extensions' text. |
| `config/library/<id>.md` | Same `id` as a kernel or extension guide: replaces its body (title, index label and access stay). A new `id`: a new guide for every task, listed in the system prompt's guide index; first line `# Title`. File names: letters, digits, `-`, `_`. |
| Extension `prompt` hooks and `guides` | Text computed by code: `system`, `turn`, `guest`, `privacy`, `guestBase`, `cli` ([extensions.md](extensions.md#65-prompts-and-knowledge)). |
| The owner's standing rules | Set in conversation (`owner_config action=rule_add`), injected every turn; running tasks get new rules with their next tool result. |

Kernel guides: `identity`, `collab`, `tools`, `work`, `security`, `memory`, `owner`, `extensions`, and `extension-spec`, which is this documentation's [extensions.md](extensions.md) itself (`docs/en/extensions.md`). `owner`, `extensions` and `extension-spec` are for tasks the owner started (and, for the last two, requests he approved). Edit them through `config/library/` only when the deployment needs different text; send generic improvements upstream.

Changes to `config/persona.md` and `config/library/` take effect after a service restart; sessions in progress receive them as a rules update.

## Skills

### Format

The common Agent Skills format: a folder with a `SKILL.md` that starts with frontmatter.

```markdown
---
name: weekly-report
description: Write a weekly report in the team's template. Use when asked for a weekly report, a week summary or this week's progress.
---

# Weekly report

1. Use recall to find this week's finished tasks.
2. The template is template.md in this folder.
```

- The folder name is the skill id (letters, digits, `.`, `_`, `-`).
- `name:` and `description:` are read line by line (no multi-line YAML); only the first 550 characters of `description` are kept. Say clearly **when** to use the skill: the agent decides from it.
- Scripts and templates may sit next to it; in the container they are under `/opt/worker/skills/<id>/`, read-only.

### Sources and precedence

| Source | Where | Catalog label | In the repository |
|---|---|---|---|
| The deployment's own | `config/skills/<id>/SKILL.md` (`config/` = the folder of `profile.json`) | 自定义 (custom) | No |
| An extension's | `extensions/<name>/skills/<id>/SKILL.md` | `label` from the extension's `skills-manifest.json`, else the agent's name | With the extension |
| Third-party | `skills/<id>/`, fetched by `scripts/fetch-skills` per `skills/manifest.json` (template: `deploy/skills-manifest.example.json`) | the entry's `label` in `sources`, else the manifest's top-level `label`, else the `source` repository path (e.g. `anthropics/skills`); names in `own` get the agent's name | Only the template |

Same id: **the deployment's own > an extension's > fetched**.

### `skills/manifest.json` and `scripts/fetch-skills`

```json
{
 "source": "https://git.example.com/skills",
 "commit": "<40-hex commit>",
 "license": "Apache-2.0",
 "label": "Example Skills",
 "skills": ["doc-coauthoring", "skill-creator"],
 "own": ["house-style"],
 "sources": {
  "my-skill": {"repo": "https://git.example.com/team/skills", "commit": "<40-hex commit>", "path": "skills/my-skill", "license": "MIT", "label": "Example Team"},
  "big-format": {"repo": "https://git.example.com/skills", "commit": "<40-hex commit>", "path": "skills/big-format", "license": "source-available", "optional": true}
 }
}
```

- Names in `skills` come from `source` at `commit`, path `skills/<name>`; each entry in `sources` from its own `repo` and `path` at its `commit`. Everything is pinned to a full commit hash.
- `label`: the display name of the source in the skill catalog (top level for `skills`, per entry in `sources`); without it the catalog shows the `source` repository path (`https://github.com/` stripped).
- `own`: folders in `skills/` that are the deployment's own skills rather than fetched ones; the catalog labels them with the agent's name and shows no commit. `scripts/fetch-skills` leaves them alone like any folder the manifest does not fetch.
- By default the command writes to the shared checkout. Use `scripts/fetch-skills --instance` after `npm run init -- --instance`. Setting `HERALD_DATA`, `HERALD_INSTANCE` or `HERALD_ETC_DIR` also selects the instance catalog. An explicit `HERALD_SKILLS` takes precedence.
- `scripts/fetch-skills` fetches all non-optional skills; `scripts/fetch-skills <name>…` fetches the named ones, optional ones included. One shallow, sparse fetch per repository and commit. Listed skills are replaced; folders in `skills/` the manifest does not list are left alone.
- **Licenses**: third-party skills keep their own licenses and are never committed (`skills/` is ignored by `.gitignore`; `npm run init` copies `deploy/skills-manifest.example.json` to `skills/manifest.json`). Mark anything that is not open source `"optional": true` so it is fetched only when someone names it, and check a source's license before adding it. The shipped template's default set (`doc-coauthoring`, `frontend-design`, `internal-comms`, `skill-creator`, `web-artifacts-builder`) is Apache-2.0; `docx`, `pdf`, `pptx` and `xlsx` are optional because their license is source-available (fetch them with `scripts/fetch-skills docx pdf pptx xlsx` after reading it).
- The manifest's `installedFor` field is not read by any code.

### How skills reach the agent

1. **Files.** The control service mounts the selected skills read-only under `/opt/worker/skills/` for each task. When additional mount points are needed, the service creates them under the data directory.
2. **Catalog**: the runner input's `skills` (`{id, name, description, path, source, commit}` each).
3. **Tools**: every harness has `list_skills` and `read_skill {name}` (broker `POST /skills`); in the container shell `echo '{}' | herald-tool skills`. Guest tasks may use them too.

Restart the service after changing the skill catalog. Existing workers keep their current mounts.

## Coding style

- **Match the file you are in.** Kernel TypeScript uses one-space indentation, single quotes and semicolons; the dashboard's TSX uses two spaces. Do not reformat code you are not changing.
- **One statement per line in new code.** Older dense lines may stay until they are touched; new and rewritten code spells statements out.
- **Comments state rules, not stories**: why a line exists and what it guarantees, in plain English, without naming a particular deployment or incident.
- **Names say what things are**; constants for limits (`MAX_FILES`, `WINDOW_S`), not bare numbers.
- **Errors meant for the caller** carry a `statusCode` and a message the reader can act on; never secrets or upstream bodies.
- **No new dependencies** without need: Node built-ins first (`node:sqlite`, `node:crypto`, global `fetch`).
- **Before you send a change**: `scripts/check` prints `check: OK`, `pnpm test` passes, and guarantees you touched have a test.
