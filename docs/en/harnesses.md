[中文](../zh/harnesses.md)

# Writing a harness

A harness is the agent program that actually runs the model, calls tools and does a task: Claude Code, Codex, Antigravity, or one you add. In code and in the database it is also called an *executor*: `tasks.executor` holds the harness id. All harnesses are equal in Herald: the same rules, the same Herald tools (over MCP), the same isolated container per task. The owner orders them on the dashboard; the first available one takes new tasks and the next takes over when one fails.

The interface is `interface Harness` in `core/harness.ts`. Terms are in [concepts.md](concepts.md).

## Two launch modes

| | Container runner (`launch: {where: 'container', runner}`) | Host driver (`launch: {where: 'host', driver}`) |
|---|---|---|
| Where the agent process runs | In the task container | On the host, next to the control service |
| How the kernel starts it | `docker run -d … node /opt/worker/harnesses/<id>/<runner>` with input via `HERALD_INPUT` | Starts the container as a shell (`sleep infinity`), runs `/opt/worker/prepare.mjs` in it to prepare `/session`, then spawns `node <driver>` on the host with the input on stdin |
| Where commands run | In the container | The driver runs them with `docker exec <task.container> …` |
| What it may import | Container paths: `/opt/worker/prompts/index.mjs`, `/opt/worker/core/profile.mjs`, the image's `node_modules` | `core/sdk-base.ts` (the light SDK; it does not load the control service) |
| When the control service restarts | The container is stopped and the task requeued (blocked instead when an outside write is unconfirmed) | The driver keeps running; the new service finds it by `driverMarker` and takes it back |
| Examples | `codex`, `antigravity` | `claude-code` |

**Prefer a container runner.** The model key never enters the container, and the agent can touch only this task's files. Use a host driver only when the agent program must use login state on the host (a subscription account).

## Folder layout

```
harnesses/<id>/
  harness.json   name (= folder), version (x.y.z), description, herald, license
  harness.ts     export default defineHarness({...}); runs in the control service
  run.mjs        container runner (launch.where = 'container')
  driver.mjs     host driver (launch.where = 'host')
  notes.mjs      export const notes = (task, {AGENT}) => '…'   text appended after the rules
  web/index.tsx  optional dashboard part: export default {connectors: {<id>: Component}}
```

- The whole folder is mounted read-only at `/opt/worker/harnesses/<id>/` in the container, next to the image's `node_modules`, so a runner can import packages installed in the image.
- `notes.mjs` runs both in the container and on the host: do not import the profile there; `AGENT` is passed in.
- `harness.ts` imports only `../../core/sdk.ts`; a host driver only `../../core/sdk-base.ts`. `scripts/check` rejects other kernel imports under `harnesses/`. Container runners use container paths (`/opt/worker/...`), which the check does not touch.

### Loading (`loadHarnesses`)

- Folders under `harnesses/` not starting with `.` or `_` and containing `harness.ts`. When `profile.harnesses` is a list, only those ids. Directories in `HERALD_HARNESSES` (comma- or colon-separated) always load.
- `harness.json`: `name` equals the folder name, `version` starts with `x.y.z`; the `herald` range is checked like an extension's ([extensions.md](extensions.md#4-extensionjson)). `id` in `harness.ts` equals the folder name; duplicates are refused. A broken harness is logged and skipped.
- `connectors` cards register like extension cards (default `order: 'first'`); ids may not reuse a channel id, a kernel card or an existing card.
- Routes (`routes`, `brokerRoutes`) are isolated per harness: a clash or a throw fails only that harness's routes (503).

## The `Harness` interface

### Required

| Field | Type | Meaning |
|---|---|---|
| `id` | `string` | = folder name; stored in `tasks.executor`. |
| `label` | `string` | Name on the dashboard, in events and notices. |
| `launch` | `{where: 'container', runner: string} \| {where: 'host', driver: string}` | `runner` is a file name relative to the folder; `driver` is an **absolute path** (for example `join(import.meta.dirname, 'driver.mjs')`). |
| `ready()` | `() => {ok: boolean, reason?: string}` | Configured and usable now (key present, logged in). Refused keys and usage limits are tracked by the kernel; do not check them here. |
| `hasSession(home, key)` | `(home, key) => boolean` | This conversation already has a native session of this harness (resumed without hand-over text). `home` is the host path of the session folder (`/session` in the container). |

### Optional

| Field | Meaning |
|---|---|
| `description` | Shown on the dashboard. |
| `connection` | `{kind, fields: HarnessField[]}`: the model connection. The dashboard (System → Executors) builds a form from `fields` and stores it sealed as `credential('private', kind)`. `HarnessField = {key, label, secret?, type?: 'text' \| 'number', required?, placeholder?, help?}`. Use a `kind` no channel uses (the kernel does not check this; a clash would share the credential). Harnesses that log in instead leave it out. |
| `models` | `{perRole?, defaults?, suggestions?, pattern?}`. `perRole: true`: a model per task role (owner setting `harnessModels`); otherwise every role uses the connection's `model` field. `defaults`: per role, or `work` for all. `suggestions`: offered in the picker; `pattern`: accepted model names. |
| `model(space, role)` | A special rule for the model (for example a scene with its own connection); `undefined` falls back to the default rule. |
| `input(task, space)` | Extra fields merged into the runner's input. |
| `handoff` | When enabled (default), a fresh native session can receive the latest eligible exchange from the same conversation. |
| `limitReset(error, lastSaid)` | The run hit a usage limit: when it resets (ISO), else `null`. |
| `refused(error)` | The model's own safeguards refused the turn: `true` hands it to the next harness. |
| `authFailed(error)` | The account cannot run now (login expired, unpaid): a short reason, else `null`. |
| `relayed` | Its model calls go through its broker relay and are recorded in `usage` (so a failed run can be traced to the model service). |
| `relayRoutes` | Its relay paths (exact, or a prefix ending in `/`). CLI (guest) tasks may reach them; webhook tasks too. |
| `brokerRoutes(app, {worker})` | Broker routes, normally the model relay. |
| `routes(app)` | Dashboard API routes (login flows), behind the dashboard login. |
| `connectors` | Dashboard cards `{<id>: {label, scenes?, order?, status(space)}}` (private-scene account cards appear in Harnesses and models); the body is in `web/index.tsx`. |
| `settings` | Keys for `owner_config action=settings`: `{desc, check, get, set}`. |
| `status()` | Extra fields in the dashboard's executor list and `owner_config action=executor`. |
| `statusLines()` | Lines for the `/状态` (status) chat command. |
| `compact(job)` | Optional compatibility hook. The community scheduler does not request idle compaction. |
| `driverMarker` | A string in the host driver's command line; after a restart, the service finds running drivers by it. |

## Who runs a task

| Function (`core/harness.ts`) | Rule |
|---|---|
| `harnessOrder()` | The owner's order (setting `harnesses.order`); loaded harnesses missing from it come last. |
| `ready(id)` | `ready().ok` and not taken out of rotation for a refused key. |
| `available(id)` | `ready(id)` and not paused for a usage limit (`limitedUntil`). |
| `mainHarness()` | The first `ready` harness in the order (or the first one when none is). |
| `routeFor(task, origin, role)` | The owner's standing assignments (setting `harnesses.routes`): by source (`origin.extension` or `origin.platform`), chat, topic, words in the title or the end of the prompt, and task role. |
| `pickHarness(task, role)` | A harness pinned on the task (`origin.executor`: the owner's choice, CLI `--executor`, a failover) → the owner's route → `mainHarness()`. A wake or resume does not stick to the harness it ran on last. If the choice is not `available`, the next available one in the order; if none, the task is blocked with the reason. |

So **with no harness configured, a new task is blocked at once** ("…, and no executor can take it").

**Models per role.** Built-in roles are `work` for interactive tasks, `listen` for passive listening, `light` for background work and `cli` for non-owner CLI requests. `harnessModel(id, role, space)` takes the first non-empty of: `model(space, role)` → the owner's per-role setting (`perRole`) or the connection's `model` → the deployment default `profile.models.defaults[<id>][role]` (else its `work`) → the harness's `models.defaults[role]` → `models.defaults.work`. Reasoning effort comes from the collaboration settings for `work`. Other roles use per-role effort settings. The listening role supports the legacy QA effort setting and defaults to low. Background and CLI tasks default to medium.

## What the runner receives

The kernel assembles one JSON object in `core/tasks/start.ts`. Host drivers read it from stdin. Detached container runners read the file named by `HERALD_INPUT` and remove it immediately.

| Field | Meaning |
|---|---|
| `id`, `space`, `mode`, `executor`, `sessionKey` | Task id, scene, mode (`work`, `qa`, `distill`), this harness's id, session key. |
| `home`, `forkFrom`, `container` | Host path of the session folder, the session it forks from, the container name (host drivers `docker exec` into it). |
| `prompt` | The complete user message of this turn: hand-over text (when needed) + turn notes + the request + an image note. |
| `rules`, `guides`, `skills`, `knowledge`, `continuity`, `images` | The owner's standing rules, the guide index, the skill catalog, the knowledge overview, the continuity record, downloaded images. |
| `audience`, `ownerControl`, `chat` | `'owner'` or `'others'`, whether the owner started it, chat context. |
| `model`, `effort`, `role`, `maxOutputTokens` | Model choice, reasoning effort, task role, output cap. |
| `mcpServers` | The deployment's MCP servers this task may use, already filtered by audience: `{name, command?, args?, env?, url?, headers?}[]`. |
| `broker`, `token` | The broker address and this task's token. **Use this address; never hard-code one** (guest tasks get a different gateway). |
| `persona`, `extensionSystem`, `extensionPrivacy`, `guestBase`, `webSearch`, `idleMinutes` | Deployment and extension text and switches that `systemFor(task)` reads. |
| fields from `input()` | Your own. |

Inside the container:

| Path | Content |
|---|---|
| `/workspace` | The scene's work folder (writable for `work` tasks, read-only otherwise). |
| `/session` | This conversation's folder (writable, kept across turns): native sessions, `notes.md`, `continuity.json`. |
| `/opt/worker/prompts/*.mjs`, `/opt/worker/core/profile.mjs` | Rules and deployment data, current version. |
| `/opt/worker/harnesses/<id>/` | Your folder (read-only). |
| `/opt/herald-mcp/core/mcp/server.mjs` | Herald's MCP server (container runners). |
| `/opt/worker/skills/` | Skills. |
| `/tmp` | 512 MB tmpfs. |

The container has a read-only root file system, runs as user 10001 with every capability dropped, `no-new-privileges`, 4 GB memory, 2 CPUs and a process limit. It reaches the internet only through the read-only egress proxy (GET/HEAD/OPTIONS; see [integrations.md](integrations.md#network)), and the broker directly.

Container dependency caches are scoped to the workspace, requester, conversation audience, request source and authorization level. Restricted connections run without a shared cache. Host drivers can import `depCacheHostEnv` from `@herald/sdk/driver` and call `depCacheHostEnv(task.space, task.driverCacheKey)` for host-only paths additionally scoped to a session. A restricted connection receives a null key and the helper returns an empty object. Keep persistent state in the session directory. Old pools remain in place until disk usage triggers eviction of idle caches.

## What the runner must do

1. **Write `/tmp/herald-task.json`**: `{"broker": task.broker, "token": task.token}`, mode 600. `herald-tool` in the container shell reads it. (A host driver does not: `prepare.mjs` already did.)
2. **System prompt**: `systemFor(task)` + `notes(task, {AGENT})`, passed through `sessionSystem(current, recordPath, fresh)`:
   - a fresh session (`fresh = true`) records the system prompt and returns it unchanged;
   - a resumed session returns the one recorded at its start (so the prompt cache holds), and `update` is a rules-update note when the rules changed since; append it to this turn's message.
3. **Tools**: connect Herald's MCP server, then every server in `task.mcpServers`:

   ```js
   const herald = {
    command: 'node',
    args: ['/opt/herald-mcp/core/mcp/server.mjs'],   // host driver: the repository's core/mcp/server.mjs
    env: {HERALD_MCP_CONFIG: JSON.stringify({broker: task.broker, token: task.token}), HERALD_PROFILE: process.env.HERALD_PROFILE || ''},
   };
   ```

   `HERALD_MCP_CONFIG` may also carry `webSearch: true` (adds the `web_search` tool when the program has no search of its own and an extension provides a backend) and `exclude: [names]` (drops Herald tools the program already has). The MCP server name `herald` is reserved.
4. **Model**: through the broker relay, use `task.broker + <your relay path>` as the model endpoint and `task.token` as the API key. No real credential in the container.
5. **Progress**: `POST /checkpoint` records a step for review and recovery; `POST /progress` reports progress.
6. **End**: success → `POST /result`; failure → `POST /failure`. Interrupted by a control-service restart (SIGTERM): **report nothing** and exit; the task is requeued.
7. **Redact the token** from errors and process output: `String(err).split(task.token).join('[redacted]')`. The kernel redacts checkpoint text and process output once more; do not rely on it.

### Translating `mcpServers`

| Harness | `command` servers | `url` servers |
|---|---|---|
| `claude-code` (host) | Written to `--mcp-config` as `docker exec -i -e K=V <container> <command> <args>`, so they run in the task container; tools `mcp__<name>__*` are allowed | `{type: 'http', url, headers}`, connected from the host |
| `codex` (container) | `config.toml` `[mcp_servers.<name>]` with `command`, `args`, `env`; startup timeout 60 s, tool timeout 600 s | `[mcp_servers.<name>]` with `url` and `http_headers` |
| `antigravity` (container) | `mcp_config.json` `{command, args, env}` | `{serverUrl, headers}` |

A new harness translates each `task.mcpServers` entry into its own configuration, next to the `herald` server.

## Broker endpoints for runners

The broker listens on port 18761 (on the task network's gateway in production; `HERALD_BROKER_HOST=127.0.0.1` for local development). Every request carries `Authorization: Bearer <token>` (or `x-api-key: <token>`).

Tokens are random per task start, stored only as SHA-256 in `worker_tokens`, valid 7 days, and removed when the process exits. `worker(req)` (`core/broker/context.ts`) maps a token to the task and refuses cancelled, paused and blocked tasks (except `/checkpoint`); guest and webhook tasks also pass their path fences.

Lifecycle routes (`core/broker/routes/lifecycle.ts`):

| Route | Body | Effect |
|---|---|---|
| `POST /checkpoint` | `{executor, kind, text}` | Record a step. Use `kind` `assistant` for model output and `tool/call` for tool calls. The next harness can review task history when needed. |
| `POST /progress` | `{message}` | A progress event (visible on the dashboard). |
| `POST /result` | `{executor, text, sessionId?, schedule?, usage?}` | The turn is done. `text` is the final answer; the kernel delivers it (through the outbound check). `sessionId` is stored on the task; `schedule: {at, reason}` plans the next wake (work tasks only); `usage.contextTokens` above the threshold rotates the session. |
| `POST /failure` | `{error}` | The turn failed; `handleFailure` decides what happens. |
| `GET /idle` | — | Whether this scene still has queued tasks. |
| `POST /question`, `GET /question/:id` | `{question}` | Ask the owner and poll for the answer. |
| `POST /request` | `{title, prompt}` | Register work that waits for the owner's approval. |

Tool routes (`/shell`, `/tool`, `/tools`, `/send`, `/skills`, …) are called by the MCP server; a runner rarely touches them.

A `/result` whose text is empty, only a silence marker, or ends with one, sends nothing; legacy `distill` results are never sent.

## Failover (`handleFailure`)

After `POST /failure {error}`, in order:

| # | Condition | Action |
|---|---|---|
| 1 | `authFailed(error)` returns a reason | This harness pauses for 30 minutes (the owner is told once); the next available harness takes the task now (pinned for that run); if none, the task is scheduled 30 minutes later. |
| 2 | `limitReset(error, lastSaid)` returns a time | This harness pauses until then; the next one takes over; if none, the task reruns at that time. |
| 3 | `relayed`, and this task's `usage` rows in the last hour include `rejected` or `outcome_unknown` | Treated as a model-service outage: the next harness takes over once (pinned). |
| 4 | `refused(error)` is true | The next harness takes over. |
| 5 | Condition 3 held but nobody could take over | The task waits for the harness whose limit resets first and reruns on it. |
| — | None of these | The task is blocked; the asker hears it could not be completed; the owner sees it on the dashboard. |

On takeover the host requeues the original request with the new `executor`. If checkpoints or extension notes exist, the prompt directs the new harness to inspect the workspace and `/session/continuity.json`. Use the extension’s `takeover` hook to identify external actions that must not be repeated.

Two cases bypass `/failure`:

- **The process exits without reporting**: the task is blocked with "executor exited (code)" and the last output (token redacted).
- **A relay sees the key refused** (401, 402 or 403, or a body containing `plan_expired` or `invalid api key`): the relay calls `keyRefused(id, status, text, space, task)`; the harness leaves the rotation until its connection credential is saved again or a call settles (`clearHarnessDown(id)`), and the owner is told once.

Match only definite error texts in `limitReset`, `authFailed` and `refused`: a false match moves tasks around for nothing.

## Model relays and metering

Use the SDK’s `createModelRelay` to register a model endpoint. The timeout includes time waiting for a concurrency slot. Disconnects and timeouts in the queue release their reservations. The relay checks the worker grant again after waiting, before switching keys and before retrying a rewritten request. `executionRelay` also checks the current profile and provider binding.

To enforce a budget, supply `getBudgets` with the global `monthly` limit, per-space `spaceMonthly` limit and request `estimate`. Use the same currency for prices and limits. For capped requests, the host checks spent and reserved amounts and reserves the estimate in one transaction. Estimates govern admission. The provider’s original usage determines the final charge, independently of stream transformations. Check `usage_unknown` for missing or invalid billing data and `outcome_unknown` for an interrupted request with an uncertain outcome.

## Notes and tool names

The kernel's rules (`prompts/system.mjs`) name tools by Claude Code's built-in names (WebSearch, WebFetch, Agent, Grep, …) and Herald's tools by short names (`bash`, `send_message`, `recall`, …). Each harness's `notes.mjs` maps them onto what that program actually has, and adds its own style notes. Keep notes to tool mapping and harness-specific behaviour; never put a deployment's names in them.

| Harness | Herald's tools | WebSearch / WebFetch in the rules | Other |
|---|---|---|---|
| `claude-code` | Full names `mcp__herald__<short name>`, prefix once (never `mcp__herald__mcp__herald__bash`, never the bare short name) | Native WebSearch / WebFetch | Native Agent |
| `codex` | Tools of the MCP server `herald` | `web_search` / `curl` in the container | `apply_patch` for edits; a style section |
| `antigravity` | Tools of the MCP server `herald` | Its own search and page reading / `curl` | Agent → its own sub-agents |

The container shell can call the same tools with `echo '{…}' | herald-tool <name>` (`deploy/worker/herald-tool.mjs`).

## Existing harnesses

| id | Runs | Model access |
|---|---|---|
| `claude-code` | Host driver; the container is its shell | The owner's subscription login; sessions sealed and forkable |
| `codex` | Container runner | An OpenAI-Responses-compatible endpoint through the `/v1/responses` relay |
| `antigravity` | Container runner | A Gemini API key through the `/gemini/` relay; needs the `agy` binary on the server |

## Dashboard

- The `connection` form is under System → Executors; it saves with `PUT /api/harnesses/:id/connection`: an empty secret field keeps the stored value, a missing `required` field is a 400, a `number` field must be numeric; saving calls `clearHarnessDown(id)`.
- Reads return only `saved: true/false` for secret fields.

## Skeleton: a minimal container harness

`harnesses/mini/harness.json`:

```json
{"name": "mini", "version": "0.1.0", "description": "Minimal harness: a container runner calling an OpenAI-compatible Chat Completions endpoint through a broker relay.", "herald": ">=0.1 <1", "license": "AGPL-3.0-only"}
```

`harnesses/mini/notes.mjs`:

```js
export const notes = (task = {}, {AGENT} = {}) => `Harness notes (mini)
- This harness has no tools of its own; answer in one message. ${AGENT || 'The agent'}'s tools are not available here.`;
```

`harnesses/mini/harness.ts`:

```ts
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {clearHarnessDown, createModelRelay, credential, db, defineHarness, event, keyRefused, monthKey, now} from '../../core/sdk.ts';

const KIND = 'mini';

export default defineHarness({
 id: 'mini',
 label: 'Mini',
 description: 'Minimal example harness (OpenAI-compatible Chat Completions).',
 connection: {kind: KIND, fields: [
  {key: 'endpoint', label: 'Endpoint', required: true, placeholder: 'https://api.example.com/v1'},
  {key: 'apiKey', label: 'API key', secret: true, required: true},
  {key: 'model', label: 'Model', placeholder: 'example-model'},
 ]},
 launch: {where: 'container', runner: 'run.mjs'},
 ready: () => credential('private', KIND)?.apiKey ? {ok: true} : {ok: false, reason: 'No Mini connection configured'},
 hasSession: home => existsSync(join(home, 'mini', 'history.json')),
 limitReset: err => /rate limit.*reset at (\S+)/i.exec(err)?.[1] || null,
 authFailed: err => /account suspended/i.test(err) ? 'account suspended' : null,
 relayed: true,
 relayRoutes: ['/mini/v1/chat/completions'],
 brokerRoutes(broker, ctx) {
  const relay = createModelRelay({
   id: KIND, db, monthKey, now, clearHarnessDown, keyRefused, event,
   getConfig: () => credential('private', KIND),
   adjustRequest(body) { body.stream = false; },
  });
  relay.registerRoute(broker, '/mini/v1/chat/completions', ctx, '/v1/chat/completions');
 },
});
```

`harnesses/mini/run.mjs`:

```js
import {systemFor, sessionSystem} from '/opt/worker/prompts/index.mjs';
import {AGENT} from '/opt/worker/core/profile.mjs';
import {notes} from './notes.mjs';
import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';

let raw = '';
if (process.env.HERALD_INPUT) {
 raw = readFileSync(process.env.HERALD_INPUT, 'utf8');
 rmSync(process.env.HERALD_INPUT, {force: true});
} else {
 for await (const chunk of process.stdin) raw += chunk;
}
const task = JSON.parse(raw);
const call = async (path, body) => {
 const r = await fetch(task.broker + path, {
  method: body ? 'POST' : 'GET',
  headers: {authorization: `Bearer ${task.token}`, ...(body ? {'content-type': 'application/json'} : {})},
  body: body ? JSON.stringify(body) : undefined,
 });
 const d = await r.json();
 if (!r.ok) throw new Error(d.error?.message || d.error || `broker ${r.status}`);
 return d;
};
writeFileSync('/tmp/herald-task.json', JSON.stringify({broker: task.broker, token: task.token}), {mode: 0o600});

const home = '/session/mini';
mkdirSync(home, {recursive: true});
const historyFile = `${home}/history.json`;
const resume = existsSync(historyFile);
const {system, update} = sessionSystem(`${systemFor(task)}\n\n${notes(task, {AGENT})}\n`, `${home}/system.json`, !resume);
const history = resume ? JSON.parse(readFileSync(historyFile, 'utf8')) : [];
const user = {role: 'user', content: update ? `${task.prompt}\n\n${update}` : task.prompt};

let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
try {
 const d = await call('/mini/v1/chat/completions', {model: task.model, messages: [{role: 'system', content: system}, ...history, user]});
 const text = String(d.choices?.[0]?.message?.content || '').trim();
 if (stopping) process.exit(1);   // control service restarting: not a failure
 if (!text) throw new Error('the model returned no text');
 await call('/checkpoint', {executor: 'mini', kind: 'assistant', text: text.slice(0, 24000)});
 writeFileSync(historyFile, JSON.stringify([...history, user, {role: 'assistant', content: text}].slice(-40)));
 await call('/result', {executor: 'mini', text, sessionId: null, usage: {contextTokens: d.usage?.prompt_tokens, total: d.usage || {}}});
} catch (e) {
 await call('/failure', {error: String(e.message).split(task.token).join('[redacted]').slice(0, 1500)}).catch(() => {});
 process.exitCode = 1;
}
```

The skeleton shows the contract only: it has no tool loop, so it cannot use Herald's MCP tools. A real harness starts an agent program (a CLI or an SDK), gives it the MCP configuration from step 3, and turns its event stream into `/checkpoint` calls. See `harnesses/codex/run.mjs` (container) and `harnesses/claude-code/driver.mjs` (host).

## What you can test where

Without Docker: loading, `ready()`, the dashboard form, the relay route with a hand-made token ([development.md](development.md#calling-the-broker-with-a-hand-made-token)), and what the kernel does after `/result` and `/failure`.

With task containers: the runner itself (it imports `/opt/worker/...`), MCP tools, commands. After deployment, `herald ask --test --executor <id> "…"` sends a test request to one harness ([cli.md](cli.md)).

## Checklist

- [ ] `harness.json` correct; `id` equals the folder name; `harness.ts` imports only `core/sdk.ts`, a host driver only `core/sdk-base.ts`.
- [ ] Model keys live only in `connection` (`secret: true`), used through a broker relay; never in the container, the runner input or logs.
- [ ] The relay records a `usage` row with an accurate status; calls `keyRefused` on refusals and `clearHarnessDown` on success.
- [ ] `limitReset`, `authFailed` and `refused` match only definite error texts.
- [ ] The runner writes `/tmp/herald-task.json`, keeps the system prompt with `sessionSystem`, records `/checkpoint`, reports nothing on SIGTERM, and translates `task.mcpServers`.
- [ ] Errors are free of the token; `scripts/check` prints `check: OK`.

## Multiple model connections on one harness

A provider declares a base URL and protocol. An execution profile binds a provider to a harness, model, reasoning effort, rates and scope. OpenCode supports OpenAI-compatible APIs. Pi also supports Anthropic Messages. In the following example, private work starts on `daily` and can fail over to `standby` on the same harness. Replace the example URLs and models with your own.

```json
{
  "execution": {
    "providers": [
      {"id": "primary", "protocol": "openai", "endpoint": "https://a.example.org/v1"},
      {"id": "backup", "protocol": "openai", "endpoint": "https://b.example.org/v1"}
    ],
    "profiles": [
      {"id": "daily", "harness": "opencode", "provider": "primary", "model": "model-a",
       "roles": ["work"], "spaces": ["private"], "effort": "high", "cacheTtlMs": 1800000,
       "currency": "USD", "inputPrice": 2, "outputPrice": 8, "cachePrice": 0.2},
      {"id": "standby", "harness": "opencode", "provider": "backup", "model": "model-b",
       "roles": ["work"], "spaces": ["private"], "effort": "medium"}
    ]
  }
}
```

Manage the catalog in the dashboard's model settings or declare `execution` in `config/profile.json`. A deployment declaration takes precedence. The dashboard can still rotate keys and temporarily disable entries. Only an owner with access to every space may manage `/api/execution`. Enter each provider's primary and fallback keys in the dashboard. The host stores them encrypted. Use HTTPS, or loopback HTTP for local testing. Omit credentials and query parameters from the base URL.

- A profile matches when both `roles` and `spaces` apply. Omitting a dimension allows any value for it. Tasks with no matching profiles use native connections. When a policy matches, only its pool is eligible, even if disabled. If every profile is unavailable the task waits for the earliest cooldown or blocks when no recovery time is known.
- Pins and standing routes take priority within the pool, followed by `selectHarness` and harness order. Profiles on the same harness default to declaration order. A failover can select another eligible profile without changing task permissions.
- The runner receives the role effort by default. For OpenAI and Anthropic, an explicit `effort` also sets the protocol-specific request field. Choose a value supported by the upstream model. `cacheTtlMs` sets the cache window in milliseconds for extension routing metadata. Zero reports a cold cache. The host uses the configured model unless a routing hook selects another eligible profile.
- Rates are per million tokens. Currency defaults to USD. Missing input, output and cache read rates count as zero. Cache writes use `cacheWritePrice`, defaulting to the input rate. Each usage row records `profile:<id>` in `provider`. A rejected key pauses that profile until the credential is replaced.

### Supporting profiles in a custom harness

Declare `executionProfiles: ['openai']` in `defineHarness`. Include `'anthropic'` when you support Messages. Register the broker route with `executionRelay(options).register(broker, '/v1/my-agent', ctx)` from the SDK. Pass the same options as `createModelRelay`, with `getConfig` supplying the native connection. The relay looks up the authenticated worker's task and enforces its selected model. Supported relative paths are `/chat/completions`, `/responses` and `/messages`, optionally prefixed with `/v1`.

When the third argument to `input(task, space, protocol)` is present, return only runner options needed for that protocol. Preserve the host's model and effort. Use `task.sessionScope` to separate native session directories and have `hasSession(home, key, sessionScope)` inspect the same directory. Keep the original path for native runs. This controls automatic history reuse. Existing space and session policies still govern workspace access. See `harnesses/pi` and `tests/execution-profiles.test.mjs`.

### Choosing a profile and observing usage

Declare `execution.select-profile` and `execution.usage` in `requiresSdk`. This extension prefers a standby profile on the same harness for batch tasks and reports the fraction of input read from cache.

```ts
import {defineExtension} from '@herald/sdk';

export default defineExtension({
 selectExecutionProfile(task, {role, candidates}) {
  if (role !== 'work' || !task.title?.startsWith('[batch]')) return null;
  return candidates.find(p => p.id === 'standby')?.id ?? null;
 },
 onExecutionUsage(event) {
  if (event.status !== 'settled' || !event.inputTokens) return;
  const share = event.cacheReadTokens / event.inputTokens;
  console.info(event.profileId, share, event.cost, event.currency);
 },
});
```

- The host selects a harness and filters by space, role, availability, credentials and previous attempts. It calls the selector only when multiple candidates remain and no eligible resume target has been chosen. The task is a copy. The team context and candidates are read-only. The first synchronous selection of an eligible ID wins. If all selectors defer, throw or return invalid values, the first candidate wins.
- `executionRelay` delivers a single `ExecutionUsage` event when a usage row finishes. Key retries and stream chunks share one event ID. Native connections may have a null profile ID. Group by `sessionTag`, profile and model to compare the gap between requests with cache hits. The tag is null outside a session. Only `settled` carries token counts and cost. Input includes cache reads and writes. Other outcomes are `usage_unknown`, `outcome_unknown` and `rejected`. Events omit request and response bodies, URLs, credentials and user identities. The host does not await asynchronous observers or replay events on restart.
- A Gemini harness declares `executionProfiles: ['gemini']` and requires `execution.gemini`. Configure a bare model ID. Use `/models/<id>:generateContent` or `/models/<id>:streamGenerateContent?alt=sse`, optionally prefixed by `/v1` or `/v1beta`. A version in the provider base URL takes precedence over the request path. The default is `v1beta`. The host substitutes the configured model ID and adds the provider key. The harness handles any reasoning effort settings.

### External development

Point `HERALD_HARNESSES` at one directory or a parent of multiple harnesses. Run `node scripts/sdk.mjs check-harness "$HERALD_HARNESSES"`. Use the same directories for the web build and host service. Each contains `harness.json`, `harness.ts` and an optional `web/index.tsx`. Prefer unique IDs. To replace a built-in harness, include its ID in the comma-separated `HERALD_REPLACE_HARNESSES` at build and runtime. The checker validates JavaScript syntax in driver.mjs, run.mjs and login.mjs when present.

Import the server SDK from `@herald/sdk`. External host drivers started by the service may use `@herald/sdk/driver`. For a separately launched login helper use `node --import /absolute/path/to/core/sdk/register.ts /path/to/login.mjs`. Container runners use the broker. Install trusted host code only.
