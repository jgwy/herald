[中文](../zh/extensions.md)

# Extensions

For incoming requests from verified devices and peers, see [Scoped external connections](connections.md).

An extension is a folder of TypeScript that adds deployment-specific capabilities to Herald without touching the kernel: tools for the agent, MCP servers, HTTP routes (dashboard, CLI, broker, signed webhooks), dashboard cards, CLI commands, prompt text and guides, skills, settings, and background work. A deployment is the kernel files as published, plus its `extensions/`, plus its `config/`; the manifest declares the host versions and capabilities the extension supports.

This page is both the developer guide and the exact specification. It is also served to the agent itself as its `extension-spec` guide, so it is written to stand on its own. When this page and the code disagree, the code wins: the interface is `HeraldExtension` in `core/extensions.ts`, the SDK is `core/sdk.ts`.

Related pages: [permissions.md](permissions.md) (capabilities, approvals, fences), [integrations.md](integrations.md) (MCP servers, webhooks, a full example), [channels.md](channels.md), [harnesses.md](harnesses.md), [development.md](development.md) (repository layout, checks, tests), [configuration.md](configuration.md) (`config/profile.json`), [concepts.md](concepts.md) (terms).

## 1. What runs where

```
                 control service (host: node core/main.ts)
 chat platforms ──▶ channels/<id>
 herald CLI     ──▶ /api/cli/*          ◀── extension.cliRoutes
 outside service──▶ /api/hooks/<name>/* ◀── extension.hooks (route verifies a signature)
 browser        ──▶ /api/*              ◀── extension.routes (dashboard login)
                    core/ (storage, access, scheduler, conversation, knowledge)
                      ▲ extensions use the kernel only through core/sdk.ts
                    broker :18761       ◀── extension.tools, extension.brokerRoutes
                      ▲ task token (HTTP)
 task container (one per task): harness, core/mcp/server.mjs (Herald's tools, extension tools included),
                                servers from config/mcp.json and extension.mcpServers, /opt/worker/skills
```

- An extension's server code (`index.ts` and what it imports) runs **inside the control service process on the host**, with the service's privileges. It is not sandboxed from the kernel.
- What reaches the task container is only: the extension's `skills/`, and what its `container` hook adds (mounts, environment variables, PATH entries).
- The container holds no credentials. Anything that needs a secret is written as an extension tool and runs on the server; the agent calls it through the broker.

## 2. Quickstart with `examples/example`

`examples/example/` is a complete, minimal extension shipped with the kernel. It has one tool (`example_clock`), one setting, one guide, one skill, one dashboard card, one CLI route and a CLI command. It is marked `optIn: true`, so it loads only when named.

### 2.1 Run it locally (no Docker, no chat platform)

```sh
git clone <kernel repository> herald && cd herald
pnpm install --frozen-lockfile
export HERALD_EXTENSIONS="$PWD/examples/example"
pnpm build

T=$(mktemp -d)
head -c 32 /dev/urandom > $T/master.key
cat > $T/profile.json <<'EOF'
{"agent":{"name":"Herald"},"owner":{"name":"Alex"},"timezone":{"id":"UTC","label":"UTC"},"extensions":[]}
EOF
HERALD_DATA=$T/data HERALD_KEY=$T/master.key HERALD_CONFIG=$T/profile.json HERALD_BROKER_HOST=127.0.0.1 node core/main.ts
```

- Start it from the kernel directory: loaders and the dashboard's static files are found relative to the working directory.
- `HERALD_BROKER_HOST=127.0.0.1`: by default the broker listens on the gateway of the Docker task network, which a laptop does not have.
- `HERALD_EXTENSIONS` loads the example from its shipped directory at build time and on the server. Here `"extensions": []` disables automatic loading from workspace folders.

The log shows `[channels] …`, `[extensions] example` and `[harnesses] …`. A broken extension prints `[extension <name>] <reason>` and is skipped; the service still starts.

### 2.2 Call the tool as a task would

In production the agent calls tools through `core/mcp/server.mjs`, which sends `POST /tool` to the broker with the task's token. Locally there is no container, so create a running test task and a token directly in the **temporary** database (never do this against a real deployment):

```js
// fake-task.mjs — node --no-warnings fake-task.mjs <HERALD_DATA>   prints a broker token
import {DatabaseSync} from 'node:sqlite';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
const db = new DatabaseSync(`${process.argv[2]}/control/herald.sqlite`);
const id = randomUUID(), token = randomBytes(24).toString('base64url'), t = new Date().toISOString();
// A task the owner started from the dashboard (audience owner); test: true keeps it out of the knowledge library.
db.prepare(`INSERT INTO tasks(id,space_id,title,prompt,status,mode,origin,created,updated,approved)
 VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, 'private', 'local test', 'local test', 'running', 'work',
 JSON.stringify({platform: 'dashboard', test: true}), t, t, t);
db.prepare('INSERT INTO worker_tokens VALUES(?,?,?,?)')
 .run(createHash('sha256').update(token).digest('hex'), id, 'private', Date.now() + 3600e3);
console.log(token);
```

```sh
TOKEN=$(node --no-warnings fake-task.mjs $T/data)
curl -s 127.0.0.1:18761/tools -H "Authorization: Bearer $TOKEN"          # what this task may call
curl -s -X POST 127.0.0.1:18761/tool -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"tool":"example_clock","text":"hi"}'
# {"greeting":"你好","text":"hi","now":"UTC 2026-12-06 09:30","space":"private"}
curl -s -X POST 127.0.0.1:18761/tool -H "Authorization: Bearer wrong" -H 'content-type: application/json' -d '{}'
# {"error":"无效执行授权"}   (401: invalid task token)
```

The broker stores only the SHA-256 of a token (`worker_tokens`), finds the task, and derives its audience from the task's scene and `origin`. A task in the `private` scene whose `origin.platform` is neither `dashboard`, `hook` nor a configured chat connection is refused (403).

### 2.3 Make your own

1. Copy `examples/example/` to `extensions/<name>/` (lowercase letters, digits, hyphens). Change `name` in `extension.json` and in `index.ts`, and the tool, setting, connector and guide ids.
2. Remove `optIn: true` if the extension should load by default, or add `<name>` to `profile.extensions`.
3. Run `scripts/check` (must print `check: OK`), then restart the service. If the extension has a `web/` part, run `pnpm build`.

### 2.4 Writing the extension outside the kernel tree

Build a full-stack extension outside the kernel checkout. Run these commands from the installed Herald checkout with Node 26.

```sh
node scripts/sdk.mjs init ../team-portal
node scripts/sdk.mjs check ../team-portal
export HERALD_EXTENSIONS="$(cd ../team-portal && pwd)"
pnpm build
pnpm start
```

Open `/#/team-portal` in a development instance after signing in. The template adds a page, a protected `GET /api/team-portal/summary` endpoint and a versioned summary service. It counts only the spaces visible to the signed-in user. Import `@herald/sdk` on the server and `@herald/sdk/web` in the dashboard. The host resolves the modules to its own registry, database and React instance. Existing `#herald/sdk`, `@herald/web-sdk` and in-tree relative imports still work.

The check command validates the manifest, compatibility, syntax and types without starting the plugin. For editor support, run `pnpm install` in the generated project. For an existing project, run `node scripts/sdk.mjs pack ../team-portal/vendor`, then install with `pnpm add -D ./vendor/herald-sdk-0.2.4.tgz`. The archive contains declarations and package metadata. The running host supplies the implementation. Rebuild the package when upgrading the host. Keep SDK imports and React external in your bundler.

Use the same `HERALD_EXTENSIONS` when building and starting. It accepts a single plugin or a parent directory containing trusted plugins. The server loads `index.ts`, `index.mjs` or `index.js` in that order. The web entry may be `web/index.tsx`, `.jsx`, `.mjs` or `.js`. Rebuild after changing dashboard code. Only install trusted code, since extensions run in the control process.

**Extension responsibilities and permissions**

- Move branding, navigation, pages, settings and sign-in components into `defineWebExtension`. Read actor-specific data via `useExtensionState<T>(name)`. Filter it in the server hook `stateForActor(actor)`. Global `state()` is for unrestricted administrators.
- Protect endpoints with `requireRole`, `requireSpaceAccess` and `requireTaskAccess`. Use `taskVisibility(actor, alias)` for lists. Execution choices go through `routeTask` and `selectHarness`. Check authority with `taskAuthority`, `can` and `must`. Use `delegatedTask(task)` to identify delegated work.
- Observe transitions in `onTaskEvent` and release resources via `start({signal})`. Migrations run synchronously, one transaction per version. Verify the upstream login before calling `startIdentitySession`. Owners link an existing local account via an authenticated POST. Provider and tenant scope each binding.
- Keep organization-specific review systems and catalogs in a separate provider extension. Publish a versioned `services` contract. Look up the API when needed, pass the verified actor and share the interface between both plugins. If the provider is missing or incompatible, `getService` returns undefined and `requireService` throws a 503 error.

```ts
import {requireService, type Actor} from '@herald/sdk';

interface Summary { summary(actor: Actor): {spaces: number} }
export function visibleCount(actor: Actor) {
  return requireService<Summary>('team-portal', 'summary', '^1.0.0').summary(actor).spaces;
}
```

See `tests/external-sdk.test.mjs` for the complete external-project build and route checks and `tests/sdk-backend.test.mjs` for events, lifecycle, identity and rollback.

### 2.5 Localizing an extension

Add `"requiresSdk": ["i18n"]` to `extension.json`. Both `@herald/sdk` and `@herald/sdk/web` export the `Locale` type (`'en' | 'zh-CN'`), `getLocale()`, `t`, `translate` and `createTranslator`. Put English first and Simplified Chinese second. Keep the same named placeholders in both strings. Translate at the point of use so each request or render gets the current language.

```ts
import {createTranslator, localeForTask, withLocale} from '@herald/sdk';

const tr = createTranslator({
  ready: ['Report ready for {name}', '{name} 的报告已就绪'],
} as const);

export function reportNotice(task: Parameters<typeof localeForTask>[0], name: string) {
  return withLocale(localeForTask(task), () => tr('ready', {name}));
}
```

For a single message, call `t('Hello, {name}', '你好，{name}', {name})`. To choose a language explicitly, call `translate('en', 'Saved', '已保存')`. On the server, `withLocale(locale, fn)` scopes the language to a callback, including asynchronous work. Use `localeForUser(userId)`, `localeForSpace(spaceId)`, `localeForOrigin(origin, spaceId)` or `localeForTask(task)` according to the destination. To set a web thread’s reply preference after checking the caller, use `webChat.updateThread(actor, id, {replyLocale: 'en'})`. Pass `null` to restore inheritance.

Both `defineExtension` and `defineWebExtension` accept a `locales` object. Register the messages in each entry point that needs them. Use `extensionText('team-portal', 'pending', {count: 3})` to look up a message by extension name. In React, `useLocale()` returns the current language and `useExtensionText(name)` updates translated text when the user changes it.

```tsx
import {defineWebExtension, useExtensionText} from '@herald/sdk/web';

function Status() {
  const text = useExtensionText('team-portal');
  return <p>{text('pending', {count: 3})}</p>;
}

export default defineWebExtension({
  locales: {
    en: {pending: 'Pending reviews: {count}'},
    'zh-CN': {pending: '待审核 {count} 项'},
  },
  sidebarWidgets: [Status],
});
```

Use the extension’s manifest name for lookups. A missing Chinese translation falls back to English. A key absent from the English catalog displays as the key. Keep user content, identifiers and API values unchanged.

## 3. Folder layout

```
extensions/<name>/
  extension.json            manifest (required)
  index.ts                  server entry (required): export default defineExtension({...})
  library/*.md              guide texts, registered in index.ts `guides`
  skills/<skill>/SKILL.md   skills, mounted read-only at /opt/worker/skills/<skill>/ in every task container
  skills-manifest.json      optional: {"sources": {"<skill>": {"label", "version"|"commit"}}} shown in the skill catalog
  web/index.tsx             optional dashboard part (set HERALD_EXTENSIONS at build time for external folders)
  cli.mjs                   optional CLI commands (owner; members too when cliTier is "friend")
  cli.owner.mjs             optional CLI commands for the owner only
  package.json, node_modules/   optional own dependencies (section 15.3)
  deploy/                   anything else (deployment scripts); the kernel does not read it
```

The folder name is the extension's name everywhere: in tool listings, in `state.extensions[<name>]`, in the webhook prefix `/api/hooks/<name>/`, and for matching its web part.

## 4. `extension.json`

```json
{
 "name": "acme",
 "version": "0.1.0",
 "description": "Reads Acme reports and receives Acme's signed webhooks.",
 "herald": ">=0.1 <1",
 "license": "AGPL-3.0-only",
 "cliTier": "friend"
}
```

| Field | Required | What the loader does |
|---|---|---|
| `name` | yes | Must equal the folder name, else the extension is not loaded. |
| `version` | yes | Must start with `x.y.z` (regex `^\d+\.\d+\.\d+`), else not loaded. |
| `description` | yes | Must be non-empty, else not loaded. |
| `herald` | recommended | The range of kernel versions this extension was written for, compared with the kernel version (`package.json` `version`, exported as `HERALD_VERSION`). Outside the range, or unreadable: not loaded. Missing: loaded, with a warning in the log. |
| `license` | no | Stored, not checked. |
| `cliTier` | no | `"friend"`: `cli.mjs` is also served to CLI member accounts. Absent (or `"owner"`): `cli.mjs` is served to the owner only. |

Other fields are ignored.

**Range syntax** (`core/version.ts`, a subset of npm semver): comparators `>=0.7`, `>0.6`, `<1`, `<=0.9`, `=0.7.2`; caret `^0.7` (`>=0.7.0 <0.8.0`), `^1.2` (`>=1.2.0 <2.0.0`); tilde `~0.7.1` (`>=0.7.1 <0.8.0`); x-ranges `0.7.x`, `0.7`, `*`; a bare version `0.7.2` (exactly). Space-separated comparators must all hold (`>=0.7 <1`); `||` separates alternatives (`^0.7 || ^1`). Missing parts count as 0; pre-release tags are ignored. Write the lowest version you verified up to the next major version. Before 1.0, minor kernel versions may break compatibility: read the changelog.

`HERALD_ALLOW_INCOMPATIBLE=1` in the service environment loads out-of-range components anyway, with a warning. Use it to try an extension on a newer kernel, not in production.

The same `herald` check applies to `channel.json` and `harness.json`.

## 5. Loading

`core/main.ts` loads, in this order and before any route is registered: channels (`loadChannels`), extensions (`loadExtensions`), harnesses (`loadHarnesses`). Channel ids are taken first, so no extension card may reuse one.

### 5.1 Which folders

1. Every directory in `HERALD_EXTENSIONS` (comma- or colon-separated). These count as *named*.
2. Next, the application’s `extensions/*` and the data directory’s `extensions/*`, in that order.
   - folders starting with `.` or `_` are skipped;
   - symlinks are skipped (`readdirSync(..., {withFileTypes: true})` reports them as non-directories);
   - when `profile.extensions` is a list, only the listed names load, and they count as named; when it is unset, all load (not named). `[]` loads none from this directory.
3. Finally, enabled extensions approved on earlier installations (section 14). Their fingerprints must match. An explicit `extensions` list in [the module file](modules.md) skips this legacy source.
4. Each directory is loaded once. It must contain `index.ts`, `index.mjs` or `index.js`.

An extension with `optIn: true` that is not named is skipped silently.

### 5.2 Each extension

1. `extension.json` is read and checked (section 4), including the `herald` range.
2. The server entry is imported. Its default export must be an object. Capability rows defined during this import (`defineCapabilities`) are recorded as the extension's own.
3. `name` in the object, when present, must equal the folder name.
4. Name checks. Any failure and **the whole extension is not loaded**:
   - Tool names and aliases: match `^[A-Za-z0-9_-]{1,64}$`; do not start with `my_` (reserved for compatibility); are not reserved by the kernel; are not used by another extension's tool, alias or MCP entry; are not repeated within the extension. Reserved names: `lark`, `git`, `gitlab`, `github`, `ops`, `guide`, `knowledge-search`, `knowledge-read`, `history`, `company`, `inbox`, `skills`, `knowledge`, `request`, `send`, `schedule`, `question`, `help`, `bash`, `view_image`, `company_context`, `read_guide`, `recall`, `task_history`, `list_skills`, `send_message`, `schedule_wake`, `remember`, `request_work`, `herald_ops`, `git_remote`, `owner_config`, `usage`, `read_skill`, `web_search`, `web_fetch`.
   - A tool's `inputSchema.properties` has no `tool` key (it carries the tool name to the broker).
   - `mcpTools` names follow the tool name rules, may not equal the extension's own tool names, and each entry has `forward` or `dispatch`.
   - `ownerActions` names are not kernel actions: `member_work`, `rule_add`, `rule_remove`, `list`, `approve`, `pending`, `task`, `answer`, `friend`, `executor`, `extension`, `secret`, `op`, `grant`, `settings`, `wakes`, and not another extension's.
   - `connectors` ids are not `gitlab`, `feishu_login`, a channel id, or another extension's or harness's card.
   - `cliUserOps` are not `list`, `approve`, `revoke`, `role`, `daily`, `rename`, `link`, `issue`, nor another extension's.
   - `sections`: `context` not `spaces`, `documents`, `tasks`, `messages`; `history` not `checkpoints`, `operations`; `ops` not `help`, `health`, `tasks`, `task`, `events`, `logs`, `sql`; none taken by another extension.
   - `uploadTargets` names match `^[a-z][a-z0-9-]{0,30}$`, are not `path`, `offset`, `total`, nor another extension's.
   - `dataDirs` entries are relative paths inside the data root (no empty, `.` or `..` segment, no leading `-`).
   - The extension's name is not already loaded.
5. It is registered: tools, MCP entries, connector cards, data directories.

When everything is loaded the log prints `[extensions] a, b, c`. Each failure prints `[extension <name>] <reason>`.

## 6. `HeraldExtension` reference

```ts
import {defineExtension} from '../../core/sdk.ts';
export default defineExtension({ /* every field is optional */ });
```

`defineExtension(e)` returns its argument unchanged; it exists for type checking. Types come from the SDK: `import type {HeraldExtension, ExtensionTool, McpTool, Worker, PromptTask, Setting, BrokerContext, CliContext, OwnerAction, CliUserOp, UploadTarget} from '../../core/sdk.ts'`.

`Worker` is the broker's view of a caller: `{task_id, space_id, task, ...}` where `w.task` is the full `tasks` row (`id`, `space_id`, `mode`, `approved`, `origin` as a JSON string, `executor`, `session_key`, `taint`, …).

### Task routing, events and team permissions

Register a role and its default effort in the extension entry point. The scheduler uses the same classification for harness selection and model choice. Explicit pins and existing owner routes take precedence. Listening tasks, legacy knowledge rounds and guest CLI tasks keep their built-in roles.

```ts
import {defineExtension, registerTaskRole} from '../../core/sdk.ts';

registerTaskRole('triage', {label: 'Triage', defaultEffort: 'low'});
export default defineExtension({
  routeTask: task => task.title?.startsWith('[triage]') ? {role: 'triage'} : null,
  selectHarness: (_task, role, candidates) =>
    role === 'triage' && candidates.includes('local') ? 'local' : null,
  authorize: (actor, action) =>
    actor.role === 'guest' && action === 'usage.read' ? false : null,
  onEvent(ev) {
    if (ev.type === 'task.completed') console.info(ev.type, ev.taskId);
  },
});
```

- `selectHarness` receives only available harnesses allowed for the role, both at launch and on failover. Return `null` to keep the configured order.
- `onEvent` receives notifications such as `task.queued`, `task.running`, `task.completed`, `task.scheduled` and `task.blocked`. Each includes `taskId`, `spaceId`, `ts` and a status summary. Delivery is in-process without replay after a restart. Extensions can publish custom events with `emitCoreEvent`.
- Use `onTaskEvent` for host-only lifecycle callbacks. [Task events](task-events.md) provide an authorized feed with cursors, replay, recorded operations, skill reads and explicit feedback.
- `authorize(actor, action, resource)` runs synchronously. Built-in checks always apply. A veto (`false`) or exception from any plugin denies the request. Return `null` to defer. Dashboard checks include `role.check`, `space.read` and `space.write`. Task checks use the capability name passed to `can` or `must`. Use `requireTaskAccess(req, task, 'read')` or `'write'` on your own task endpoints.
- Only owners and admins with access to all spaces receive global `state()` data. Implement `stateForActor(actor)` to opt in other users, including admins whose scope is narrowed by a plugin. Filter your queries by `actor.spaces` and enforce task ownership where applicable. Without this method, restricted clients receive no entry for the extension in `state.extensions`.
- The login page uses extensions enabled on the server. An extension with `authProviders` displays login components only while at least one provider returns true from `enabled()`. A UI-only login extension can set `loginUi: true` on the server.

### 6.1 Identity

| Field | Type | Meaning |
|---|---|---|
| `name` | `string` | Equals the folder name; may be omitted. |
| `optIn` | `boolean` | Load only when named (listed in `profile.extensions`, or in `HERALD_EXTENSIONS`). For examples and optional add-ons. |

### 6.2 Agent-facing

| Field | Signature | When it is used |
|---|---|---|
| `tools` | `Record<string, ExtensionTool>` | Listed by every harness's Herald MCP server (`GET /tools` at task start), called through `POST /tool`. Section 7. |
| `mcpTools` | `Record<string, McpTool>` | MCP-only entries in front of extension tools. Section 7.6. |
| `webSearch` | `(w: Worker, args: {query: string, num: number}) => Promise<any>` | Backend of the `web_search` MCP tool for harnesses without a hosted search (the runner sets `webSearch` in the MCP config). The first loaded extension that has one serves `POST /web-search`. `num` is 1–10, `query` at most 400 characters. |
| `mcpServers` | `(task: any) => ExtensionMcpServer[] \| undefined` | Called at each task start. Returns servers shaped like `config/mcp.json` entries plus a name: `{name, url?, headers?, command?, args?, env?, audience?}` (default audience: owner only). A name that is invalid, `herald`, already in `config/mcp.json` or already returned by an earlier extension is skipped. A throw is logged and treated as none. See [integrations.md](integrations.md). |
| `ownerActions` | `Record<string, OwnerAction>` | New `owner_config action=<name>`. `OwnerAction = {description, params?, memberValues?, run(w, body)}`. `params` are JSON Schema properties merged into `owner_config`'s schema. Before `run`, the broker checks `config.change`: the owner's own task, or a primary workspace member when `memberValues.allowed(body)` is true (`memberValues = {label, allowed}`; `label` names the part in prompts). Errors with `statusCode` are returned as `{error}` with that code, others as 400. |
| `cliUserOps` | `Record<string, CliUserOp>` | Add a CLI account operation via `owner_config action=friend op=<name>`. `CliUserOp = {description, params?, memberValue?, run(w, body, user)}`; `user` is the `cli_users` row; `memberValue: true` lets a primary workspace member use it. |
| `cliUserFields` | `string[]` | Columns your extension added to `cli_users`, shown in `friend op=list` only. Use `cliUserInfo` for the CLI admin list. |
| `sections` | `{context?, history?, ops?, taskDetail?}` | Extra parts of the kernel's read tools: `company_context section=<name>` (`{description, run(w, args)}`), `task_history section=<name>` (`{description, run(taskId, limit)}`), `herald_ops action=<name>` (`{description, run(args)}`); `taskDetail(taskId)` adds fields to `herald_ops action=task`. |
| `settings` | `Record<string, Setting>` | Keys `owner_config action=settings` can read and write. `Setting = {desc, check(v), get(), set(v)}`: `check` returns the normalised value or throws (use `statusCode: 400`). A key the kernel already has is ignored. Name keys `<extension>.<what>`. |

### 6.3 HTTP

| Field | Signature | Mounted at |
|---|---|---|
| `routes` | `(app: FastifyInstance) => void` | Dashboard service `127.0.0.1:18760`, behind the dashboard login. Section 8. |
| `cliRoutes` | `(app, ctx: CliContext) => void` | Same server, paths under `/api/cli/`; `ctx = {cliUser(req), ownerOnly(user)}`. |
| `hooks` | `(app) => void` | Same server, prefix `/api/hooks/<name>/`; raw bodies; no login, no Origin check. |
| `hookLimits` | `{bodyLimit?: number, perMinute?: number}` | Limits for `hooks`: body bytes (default 64 KB, default deployment range 1 KiB–1 MiB), requests per minute for this extension (default 60, default deployment range 1–600). |
| `brokerRoutes` | `(app, ctx: BrokerContext) => void` | Broker `:18761`, reachable only from task containers; `ctx = {worker(req, allowCheckpoint?)}`. |
| `guestRoutes` | `string[]` | Exact broker paths from `brokerRoutes` that guest CLI tasks may call. |

### 6.4 CLI accounts

| Field | Signature | Meaning |
|---|---|---|
| `uploadTargets` | `Record<string, UploadTarget>` | Other destinations for `herald put --<name> <id>` (query `?<name>=<id>`). `UploadTarget = {find(user, id), push(user, target, rel, dest), hint?}`: `find` returns that target among the user's own or throws (404); `push` moves the file staged at `rel` (relative to the user's workspace) to `dest` and resolves to the path the CLI shows; `hint` is one line added to the "file too big" answer. |
| `cliUserInfo` | `(user) => Record<string, any>` | Extra fields in `/api/cli/me` and the owner's account list. Throws are ignored. |
| `cliUserPatch` | `(body, {role, roleChanged, isNew}) => {columns?, note?} \| undefined` | When the owner creates or changes a CLI account: which `cli_users` columns this extension writes from the request body, and a few words for the event. |
| `cliRedact` | `(user, text) => string` | Rewrites a task's result, error or event text before it goes back to a CLI user. Throws are ignored. |

### 6.5 Prompts and knowledge

`PromptTask = {space, mode, executor, audience: 'owner' | 'member' | 'guest', ownerControl: boolean, memberConfig?: boolean, memberValues?: string, chat}`.

| Field | Signature | Where the text goes |
|---|---|---|
| `prompt.system` | `(task: PromptTask) => string \| undefined` | Appended to the system prompt of non-guest sessions. The system prompt is kept for a whole session (prompt cache), so return text that depends only on scene, audience, executor and similar constants. |
| `prompt.turn` | same | Appended to every message's prompt. |
| `prompt.guest` | same | Appended to the system prompt of guest (CLI member) sessions. |
| `prompt.privacy` | same | Lines (`- …`) added at the end of the system prompt's confidentiality section; not for guests. |
| `prompt.guestBase` | same | Replaces the kernel's whole guest system prompt. The first extension that returns text wins. |
| `prompt.cli` | `(user) => string \| undefined` | Added to the head of a CLI member's request (`user` is the `cli_users` row). |
| `prompt.cliBusy` | `(taskId) => string \| undefined` | What one of that user's requests still in progress holds (for example "report 123 (processing)"), shown in the same head. |
| `guides` | `{id, title, file, ownerOnly?, label?, after?}[]` | Guides the agent reads with `read_guide`. `file` is relative to the extension folder; the first line `# Title` is its heading. Same `id` as a kernel guide: replaces it. `label`: short name in the system prompt's guide index; `after`: list it right after that guide. `ownerOnly`: only tasks the owner started. |

A prompt hook that throws is logged and treated as returning nothing. System prompt order: kernel base → extensions' `prompt.system` (or `prompt.guest`) → `config/persona.md` → the owner's standing rules → the harness's notes.

Skills need no registration: every `skills/<skill>/SKILL.md` is mounted and listed. A deployment's `config/skills/<same id>` overrides it; it overrides a fetched skill of the same id. See [development.md](development.md#skills).

### 6.6 Task container

| Field | Signature | When |
|---|---|---|
| `container` | `(task, provider: string) => {mounts?, env?, path?} \| undefined` | At every task container start (and for each `bash` call, for PATH). `mounts: [hostPath, containerPath, 'ro' \| 'rw'][]` (default `ro`); `env: Record<string, string>`; `path: string[]` prepended to PATH. Not wrapped in a try: a throw here fails the container start of every task, so keep it total. |
| `taskFolders` | `(task) => {target, host}[]` | Folders, besides `/workspace` and `/session`, that a task may read and attach files from: the container path (no trailing `/`) and the host folder mounted there. The mount itself comes from `container`. |
| `dataDirs` | `string[]` | Folders under the data root that the nightly archive and the encrypted export also carry. Section 12. |

Environment variables of a task container are visible to whoever talks to that task. Never put secrets in `env`.

### 6.7 Dashboard and status

| Field | Signature | Meaning |
|---|---|---|
| `connectors` | `Record<string, ConnectorDef>` | Cards on a scene's Connections page. `ConnectorDef = {label, scenes?, order?, status(space)}`. `scenes`: scene kinds (`private`, `company`, `guest`, `shared`), scene ids, or `'all'`; default `['private']`. `order`: `'first'` (before the kernel's cards) or `'last'`. `status(space)` returns `{configured, enabled, status: 'ok' \| 'needs_action' \| 'off', detail, required?, …}`. The card's body is the web part with the same id (section 9). |
| `state` | `() => any` | Global data for unrestricted owners and admins. |
| `stateForActor` | `(actor: Actor) => unknown` | Return user-scoped data for restricted clients, or for all clients if there is no `state()`. |
| `status` | `() => string[]` | Extra lines for the `/状态` (status) chat command. Throws are ignored. |

`state()` and `status()` results reach the browser; never include secrets.

### 6.8 Task lifecycle and background work

| Field | Signature | When |
|---|---|---|
| `continuity` | `(task) => Record<string, any> \| undefined` | When the kernel writes a task's hand-over record (`/session/continuity.json`), merged in. Use it so a resumed task knows its external operations. |
| `traces` | `(task) => string[]` | Add searchable traces to eligible task records for `recall`, for example “report 123 (processing)”. The host still enforces recording and access rules. |
| `takeover` | `(task) => string[]` | When another harness takes a task over: everything the task left outside that must not be redone (each external action, failed ones included). Without it, `traces` is used. |
| `taskEnd` | `(taskId) => void \| Promise<void>` | The task's executor ended (result, failure or crash). Release per-task resources. Errors are ignored. |
| `start` | `() => void \| Promise<void>` | Once, after the service is fully up (broker, task recovery and chat connections started). Start timers and loops here, not at import time. On failure the host runs cleanup and unregisters the extension. |
| `stop` | `() => void \| Promise<void>` | Undo everything `start` did (timers, processes, connections). The host aborts the start signal and calls `stop` on graceful shutdown and after a failed start. |

### 6.9 Message rewriting

| Field | Signature | When |
|---|---|---|
| `outbound` | `(text, to) => string` | Every chat message to anyone but the owner, before the outbound check (`to` is the destination origin). Also applied to the structured card form. It runs over code in messages too, so replace whole tokens only. A throw is logged and skipped. |

### 6.10 Capabilities

Permission rows are not a field. Call `defineCapabilities({...})` at the top level of `index.ts`; ask with `can()` / `must()`. See [permissions.md](permissions.md#defining-your-own-capabilities).

## 7. Tools

### 7.1 `ExtensionTool`

| Field | Required | Meaning |
|---|---|---|
| `description` | yes | What the model reads. Say what it does and when to use it. |
| `inputSchema` | yes | JSON Schema of the arguments. No `tool` property. |
| `run` | yes | `(w: Worker, args) => Promise<any>`. The result is serialised to JSON for the model. |
| `audience` | no | `('owner' \| 'member' \| 'guest')[]`, default `['owner', 'member']`. Tasks outside it neither see nor may call the tool. |
| `mutating` | no | `(args) => boolean`. True: this call is a write (7.3). |
| `operationArgs` | no | `(args, task) => object`. Normalize equivalent write arguments for idempotency. Retain the acting identity, resource scope and every option that changes the effect. The broker binds the task and tool name and passes the original arguments to `run`. |
| `mcpResult` | no | `run` already returns an MCP `CallToolResult` (`{content: [...]}`, for example images); passed through unchanged. |
| `mcp` | no | `false`: not listed as an MCP tool of its own, but callable through `herald-tool` and through `mcpTools` that forward to it. |
| `aliases` | no | Other names for `herald-tool` and the broker; never listed as MCP tools. |
| `after` | no | MCP list position: right after this tool (kernel or extension). Default: before `web_search`, in load order. |
| `help` | no | Lines for `herald-tool help` in the container shell; `''` keeps the tool out of that list. |

Audiences: `owner` = tasks the owner started himself (his message, his dashboard, his own CLI); `member` = everything else in company and private scenes (other people, overheard rounds, delegated work, knowledge rounds, webhook tasks); `guest` = CLI members and visitors (the isolated `guest` scene). Details: [permissions.md](permissions.md#audiences).

### 7.2 How a call flows

1. The model calls the MCP tool. `core/mcp/server.mjs` sends `POST /tool` with body `{tool: '<name>', ...args}` and the task token. In the container shell, `echo '{"id":"r-1"}' | herald-tool <name>` does the same.
2. `worker(req)` (`core/broker/context.ts`) turns the token into the task: 401 for an unknown or expired token; 403 when the task is cancelled, paused or blocked; 403 when the guest or webhook fence refuses the path or tool ([permissions.md](permissions.md#fences)).
3. The tool's audience is checked: 403 `当前任务不能使用 <name> 工具` ("this task may not use the tool").
4. `args` is the body without the `tool` key.
5. Not mutating: `run(w, args)`. Mutating: section 7.3.

**The broker does not validate `args` against `inputSchema`.** The model can send anything. Validate in `run`.

**Errors.** `throw Object.assign(new Error('reason for the model'), {statusCode: 400})`. With a `statusCode`, the model sees `{error: message}` with that status. Without one, the model sees a generic internal failure (`内部操作失败`) and the message is recorded as an `error` event. Do not put upstream response bodies, headers or secrets in messages.

### 7.3 Writes: `mutating`

When `mutating(args)` returns true:

1. `must(task, 'tool.write')`: the task must be approved work (`mode = 'work'` and approved). That includes the owner's own work, requests he approved, and members' work under his member-work grant. Otherwise 403 with the reason (the agent is told to submit the work with `request_work`).
2. The call is **recorded once per task and arguments** (`recorded()`, `core/tasks/operations.ts`, table `operations`). The key is the SHA-256 of the task id and the JSON of the request body (`{tool, ...args}`) with object keys sorted at every level, so the same arguments in another key order are the same operation.
   - A previous identical call that succeeded (`done`): its stored result is returned; `run` is not called again.
   - A previous identical call still waiting for the owner's approval: 409 `同一操作正在等待批准` (waiting for approval).
   - A previous identical call whose outcome is unknown (`pending` or `unknown`): 409 (outcome unconfirmed, repeat blocked; check the remote side first).
   - A previous identical call recorded as `failed`: forgotten, and this call runs.
3. When the task is delegated work (a member under the owner's grant) and a standing grant covers `write:<tool>`, the use is recorded against that grant ([permissions.md](permissions.md#standing-grants)).
4. `run(w, args)` runs. How its outcome is stored:

| Outcome of `run` | Stored as | A later identical call |
|---|---|---|
| Returns a value whose `ok` is not `false` | `done` | Gets the stored result. |
| Returns `{ok: false, operationRejected: true}` or `{ok: false, operationRejected: false}` | `failed` or `unknown`, respectively, overriding the validation text check | Retry only a confirmed rejection. |
| Returns `{ok: false, …}` containing `"type": "validation"` | `failed` | Runs again. |
| Returns any other `{ok: false, …}` | `unknown` | 409. |
| Throws with `operationRejected: true` | `failed` | Runs again. |
| Throws with `operationRejected: false` | `unknown` | 409. |
| Throws with `retrySafe: true`, or status 400, 401, 403 or 404 (and no `operationRejected`) | `failed` | Runs again. |
| Throws anything else (timeouts, 5xx, crashes) | `unknown` | 409. |

Rules for your `run`:

- Throw `retrySafe: true` (or a 400/401/403/404) only when you are **certain nothing happened remotely**. A 4xx from the remote service *after* the write began must carry `operationRejected: false`.
- Do not mark timeouts or upstream 5xx as safe: the repeat block is what prevents double writes.
- Writes made outside tool calls (in your own `brokerRoutes`) can use the same record: `recorded(w, body, run)` from the SDK.
- `deploy/restart-safe.sh` waits before a restart while recorded writes started in the last 10 minutes are still `pending`. Work the extension tracks itself (a job submitted outside a tool call) can hold restarts too: create a SQL view named `busy_work` with one count column `n`; the script waits while `SUM(n)` is not 0.

Without `mutating`, you can still require approved work in `run`: `must(w.task, 'tool.write')`.

### 7.4 Single approvals inside a tool

For an irreversible or high-impact operation (publish, merge, delete, pay), ask the owner inside `run`:

```ts
const code = await requireApproval(w.task, 'acme_publish', fingerprint({site: args.site}), `Publish site ${args.site}`);
```

The owner gets a message with a six-character code and answers `批准 <code>` (approve) or `拒绝 <code>` (reject) in his own chat. `requireApproval` resolves with the approval id, or throws 403 (rejected) or 409 (still waiting, or another request of this task and tool is open). All its errors carry `retrySafe: true`, so in a `mutating` tool the identical call runs normally once the owner has approved, and a call that already succeeded is not run twice. Full rules: [permissions.md](permissions.md#single-approvals).

Call `requireApproval` **before the first `await` in `run`**. Only the synchronous start of `run` can mark the recorded write as "waiting for approval": then a restart while waiting clears it and a duplicate call is told to wait, instead of the write being left as "outcome unknown".

### 7.5 Other duties of a tool

- Read another scene's private data (another company's documents, the owner's private material)? Call `taint(w.task_id, [sceneId])`, or the kernel does not know the task touched it and may deliver its answer somewhere that must not see it.
- Guest tasks may call only tools whose `audience` includes `'guest'`. Narrow further in `run` (only that user's jobs, only some commands): `w.task.space_id === 'guest'` and `cliUserOf(w.task)` tell you who it is.
- Webhook tasks may use only the receiving extension’s explicit `hookOnly` tools.
- "Who may" decisions go through `can()` / `must()`, never through your own parsing of `origin`.


### Tools for authenticated inbound events

Require `hooks.tools` in the extension manifest. Set `hookOnly: true` on an extension tool to restrict it to running tasks from that extension's verified webhook. Pass a stable connection ID as the fourth argument to `hookOrigin` for multiple receivers. Verify the upstream signature, recipient, sender and event before creating a task.

While a receiver is starting or stopped, webhook requests return HTTP 503 with a Retry-After header. The task tool list contains the permitted core tools and the receiver’s own event tools. Authorization is checked again at invocation.

In the handler, look up the event using the task ID. Recheck its active binding and derive the reply destination on the server. Do not accept a caller-selected connection or recipient for a reply. The ordinary audience and write checks still apply. No other extension tools or routes are granted. See [MCP sources](mcp.md) for native servers and [pending decisions](decisions.md) for owner approvals.

### 7.6 `McpTool`

`{description, inputSchema, audience?, forward?, dispatch?, mcpResult?, after?}`. An MCP-only entry that calls extension tools: `forward: '<tool>'` sends the same arguments to that tool; `dispatch: true` sends the call to the tool named by its own `tool` argument (its schema may then declare `tool`, for example as an enum). Use it to put one MCP entry in front of several shell-side tools. The target tool's own audience and `mutating` still apply.

### 7.7 Tool output

Keep results small and textual: they go back into the model's context. Return identifiers and summaries, not whole documents; write large outputs to a file in the task's workspace (`writeFileIn(workspaceOf(w.task), rel, data)`) and return its path (`/workspace/<rel>`).

## 8. HTTP surfaces

| | `routes` | `cliRoutes` | `hooks` | `brokerRoutes` |
|---|---|---|---|---|
| Listens on | `127.0.0.1:18760` | same; paths must start with `/api/cli/` | same; mounted under `/api/hooks/<name>/` | broker `:18761` on the task network gateway |
| Called by | the dashboard (browser) | the `herald` CLI | outside services | task containers |
| Authentication | dashboard login (by the kernel) | the route calls `cliUser(req)` (CLI key `<prefix>_…`) | the route verifies a signature | the route calls `ctx.worker(req)` (task token) |
| Body | JSON, 2 MB max | JSON, 2 MB max | raw `Buffer`, `hookLimits.bodyLimit` | JSON, 8 MB max |

What the dashboard server does for every request (`core/main.ts`):

- `Host` must be `127.0.0.1:18760`, `localhost:18760` or a name in `HERALD_HOSTS`; else 403.
- Paths under `/api/cli/` and `/api/hooks/`: no Origin check and no dashboard login; the route authenticates.
- Other non-GET/HEAD/OPTIONS requests: the `Origin` host must equal `Host` (CSRF); else 403.
- Other `/api/*` paths (except `/api/auth/*`): a dashboard session is required; else 401.
- A rate limit of 300 requests per minute per client applies everywhere except `/api/hooks/*` (a route may set its own with `config: {rateLimit: {...}}`).
- Errors: a thrown error with `statusCode` below 500, or 502/503/504, reaches the caller as `{error: message}`; anything else becomes a generic 500 and the message is recorded as an event.

So:

- **Dashboard API**: register with `routes` under `/api/<name>/…`. Login and CSRF are handled. From your web part call it with `request('/<name>/…')` (the dashboard SDK prefixes `/api`).
- **CLI API**: register with `cliRoutes` under `/api/cli/<name>/…`, and call `const user = cliUser(req)` first. It throws 401 for a missing or invalid key and refuses visitor accounts outside `/api/cli/me|client|ask|upload|tasks…`. Add `ownerOnly(user)` for owner-only routes (403 otherwise). A route registered by `cliRoutes` outside `/api/cli/` falls under the dashboard login rule instead.
- **Webhooks**: register with `hooks`; paths are relative (`app.post('/', …)` is `POST /api/hooks/<name>`). Every content type arrives raw in `req.body` as a `Buffer` (an empty `Buffer` when there is no body), so the signature can be checked over the exact bytes. Over `bodyLimit`: 413. Over `perMinute` (one fixed one-minute window for the extension): 429 with `Retry-After`. Full pattern: [integrations.md](integrations.md#signed-webhooks).
- **Broker routes**: `const w = ctx.worker(req)` returns the `Worker`; it throws 401 for an invalid token and 403 for a stopped task (pass `allowCheckpoint = true` to let a paused or blocked task through), and it applies the guest and webhook fences: guest tasks reach only paths listed in `guestRoutes`; webhook tasks reach none.

### Route isolation

Every plug-in's routes (extensions, channels, harnesses) are registered in a Fastify scope of their own (`core/isolate.ts`):

- A path that clashes with one already registered (the kernel's, another plug-in's, or one of its own), or a route function (`routes`, `cliRoutes`, `hooks`, `brokerRoutes`) that throws, marks **only that plug-in** failed: the log prints `[extension <name>] 路由冲突：…` (route clash) or the error, an `error` event is recorded, every route it registered on either server answers 503, `GET /health` lists `plugins` under `degraded`, and the extension is unloaded (tools, MCP entries, connector cards and capability rows removed; `start` is not called). The kernel and other extensions keep running.
- Hooks, content-type parsers and decorations you add in a route function apply only to your own routes.
- Register routes synchronously in the route function. Clashes inside a nested `app.register(async s => …)` are caught too, but other errors inside nested plug-ins are not and can stop the service from starting.

Extension routes are mounted after the kernel's, so a clash names the extension, not the kernel.

## 9. Dashboard parts: `web/index.tsx`

```tsx
import { ConnectorCard, useApp, request, type ExtensionWeb } from '../../../web/sdk';

function AcmeCard({ space }: { space: string }) {
  const { state } = useApp();
  return (
    <ConnectorCard space={space} connector="acme" description="Acme reports and webhooks">
      <p className="muted small">Events received: {state.extensions?.acme?.events ?? '—'}</p>
    </ConnectorCard>
  );
}

export default { connectors: { acme: AcmeCard } } satisfies ExtensionWeb;
```

`ExtensionWeb` (`web/extensions.ts`, exported by `web/sdk.ts`):

| Field | Rendered |
|---|---|
| `connectors: Record<id, ComponentType<{space: string}>>` | On a scene's Connections page; `id` matches the server-side `connectors` entry. |
| `usage: ComponentType` | At the end of the Usage page. |
| `system: ComponentType` | On the System page, next to the service facts. |
| `task: ComponentType<{taskId: string}>` | In a task's detail, after its timeline (for example files the extension keeps for that task). |
| `navFilter: ExtensionNavFilter` | Filters, reorders, or relabels native sidebar entries (`page`, `section`, `space`) with fail-closed error isolation. |
| `shell: ComponentType<ShellRenderProps>` | Wraps resolved page content in a custom layout shell protected by a host ErrorBoundary that falls back to `defaultShell()`. |

- `pnpm build` bundles local extensions and external web parts named by `HERALD_EXTENSIONS` or `HERALD_PLUGIN_DIRS` in the build environment. Rebuild after adding a web part.
- Shown only for extensions the server reports as loaded (present in `state.extensions`).
- Server data: `useApp().state.extensions?.<name>` (`state()` or `stateForActor(actor)`). Your own routes: `request(path, method?, body?)`, where `path` is relative to `/api`.
- Import only from `web/sdk.ts`: `api`, `request`, `useApp`, `useAsync`, `useHeraldState`, `useHeraldApi`, `useHeraldRoute`, `useHeraldLocale`, `Button`, `useBusy`, `Field`, `Checkbox`, `SecretField`, `secretSaved`, `Badge`, `Card`, `Empty`, `Loading`, `ErrorNote`, `Note`, `Stat`, `Dialog`, `Tabs`, `Facts`, `Section`, `ConnectorCard`, `lines`, `RevokeButton`, `brand`, `formatTime`, the types `ExtensionWeb`, `ExtensionNavFilter`, `NavEntry`, `ShellRenderProps`, and the dashboard's data types. `scripts/check` rejects imports of other `web/` modules and of server code from web parts, and server code importing `web/`.

### Navigation filtering and custom shell

Declare `web.shell-primitives` in `extension.json` under `requiresSdk` to use `navFilter`, `shell`, and the host hooks (`useHeraldState`, `useHeraldApi`, `useHeraldRoute`, `useHeraldLocale`). Use `navFilter` to filter, reorder, or relabel native sidebar entries, or provide a custom `shell` when you need a tailored navigation layout; see [Wide Orthogonal SDK Primitives](#wide-orthogonal-sdk-primitives) below for full examples.

### Chat panel

Declare `web.chat-aside` in `extension.json` under `requiresSdk` to require the `slots.chatAside` slot. The dashboard mounts components after successfully loading messages for the active web chat. Switching threads or closing the panel unmounts the components. Multiple extensions share the panel. The browser remembers the desktop preference per account. On small screens the drawer starts closed.

`threadId` and `spaceId` identify the chat and its workspace. Use `canWrite` to hide editing controls for read-only chats. Extension routes must check thread access for the authenticated caller. Calling `onClose()` more than once is safe. Closing the panel returns focus to the toggle.

```tsx
import {defineWebExtension, t} from '@herald/sdk/web';

export default defineWebExtension({
  slots: {
    chatAside: ({threadId, spaceId, canWrite, onClose}) => (
      <section>
        <p>{spaceId} / {threadId}</p>
        {!canWrite && <p>{t('Read only', '只读')}</p>}
        <button type="button" onClick={onClose}>{t('Done', '完成')}</button>
      </section>
    ),
  },
});
```

### Conditional slots and lazy loading

Declare `web.conditional-slots` in the manifest’s `requiresSdk` to use a component or a `{component, visible}` descriptor in any named slot. The host calls `visible(state, context)` synchronously with the current account’s `AppState` and the slot context. Omitting the predicate shows the slot. Returning false or throwing hides it. Keep predicates pure and use existing state. Put requests and React hooks inside the component. Server routes must authorize each request.

| Slot | Context fields |
|---|---|
| `overview`, `topbarRight`, `sidebarFooter` | Empty object |
| `sceneHeader`, `sceneBody` | `spaceId` |
| `channelSetup` | `spaceId`, `channel` |
| `chatAside` | `threadId`, `spaceId`, `shared`, `canWrite` |

Put heavy views in separate modules and use React’s `lazy` to load them on demand. Each slot has its own loading and render-error boundary so the rest of the dashboard stays interactive. This example shows pending items in writable, non-shared chats for the owner.

```tsx
import {lazy} from 'react';
import {defineWebExtension} from '@herald/sdk/web';

export default defineWebExtension({
  slots: {
    chatAside: {
      visible: (state, chat) => state.actor?.role === 'owner' && !chat.shared && chat.canWrite,
      badge: (state, chat) => state.tasks.filter(task =>
        task.space_id === chat.spaceId && task.status === 'awaiting_approval'
      ).length,
      component: lazy(() => import('./Pending')),
    },
  },
});
```

The default export of `Pending.tsx` receives `ChatAsideProps`. While the panel is closed, the host sums positive integer counts from `badge(state, context)` for visible slots and displays `99+` above 99. Invalid counts and thrown errors are ignored. Both callbacks receive a `ChatAsideContext`. When all slots are hidden the panel and toggle disappear. Use `visible` for conditional display. A component returning null still occupies a slot.

## 10. CLI parts: `cli.mjs` and `cli.owner.mjs`

The public `herald` CLI contains only generic commands. A signed-in CLI fetches `GET /api/cli/client` on every run and registers the extension scripts it is given, in memory for that one run:

| Account tier | Receives |
|---|---|
| owner | every extension's `cli.mjs` and `cli.owner.mjs` |
| friend | `cli.mjs` of extensions whose manifest has `"cliTier": "friend"` |
| visitor | nothing |

Scripts are only loaded by a CLI installed from the deployment's own server; extensions loaded through `HERALD_EXTENSIONS` serve their scripts too.

When deploying the output of [herald-dev build](devkit.md), declare each script in `extension.json`. For example, `"assets": ["cli.mjs"]` keeps any local `cli.owner.mjs` out of the build. Add `"cli.owner.mjs"` to that list only when the recipients of the build may read the owner's commands.

A script is the body of a function that receives the CLI's context: `commands`, `helpTopics`, `cliExtras`, `whoamiParts`, `api`, `die`, `parse`, `human`, `upload`, `follow`, `server`, `cfg`, `sleep`, `save`, `readStdin`, `short`, `when`, `at`, `only`, plus `join`, `basename`, `readFileSync`, `writeFileSync`, `existsSync`, `statSync`, `mkdirSync`, `createHash`, `spawn`, `unlinkSync`, `createWriteStream`, `renameSync`, `Readable`, `pipeline` (see `loadClient` in `channels/cli/herald.mjs`). It cannot `import`.

```js
// extensions/acme/cli.mjs
commands.acme = {
 group: 'more', summary: 'Show Acme status', tier: 'friend',
 detail: () => ['Usage: herald acme', '', 'Prints how many Acme events arrived.'],
 run: async args => { const r = await api('/api/cli/acme/status'); console.log(`${r.events} events`); },
};
```

- `commands.<name> = {run(args), tier?, owner?, group?, summary?, help?, detail?(tier), hidden?, order?, see?}`. `tier` is the lowest tier that may run it: `'visitor'`, `'friend'` (default) or `'owner'`; `owner: true` means `'owner'`. `group` is a help group (`ask`, `files`, `account`, `more`, or one you add in `cliExtras.groups` as `{id, title, after}`). Without `summary`, the first line of `help` is used.
- `helpTopics.<name> = {summary, tier?, detail(tier)}` adds a `herald help <name>` page.
- `whoamiParts.push(async (me, tier) => [[label, value], …])` adds lines to `herald whoami`.
- `cliExtras` also takes `friendCan`, `examples`, `taglines`, `askHelp`, `cancelHelp`, `filesHelp`, `putTargets` (`{key, names, usage, help, defaultDir}`) and `adminOptions` (`{key, names, usage, help, column(user)}`).
- The server still enforces every permission: a command's `tier` only decides what help shows. Call your `cliRoutes`, which call `cliUser`/`ownerOnly`.
- `scripts/check` syntax-checks both `extensions/*/cli.mjs` and `extensions/*/cli.owner.mjs`.

## 11. Secrets and credentials

Never put a key in code, the repository, prompts, skills, events, logs, `state()`, connector `status()`, container `env`, or error messages.

| Need | Use |
|---|---|
| Your extension's own configuration with secrets (API key, webhook secret) | `saveCredential(space, kind, value)` and `credential(space, kind)`. Values are sealed with the master key (AES-256-GCM) in the `credentials` table. Use your extension name as `kind` (for example `credential('private', 'acme')`). Write them from an owner-only route (`cliRoutes` + `ownerOnly`, or a dashboard route) so the value never passes through a model. |
| A named credential the owner fills in on the dashboard | `secret(name, field = 'value')` returns the field or `null`. The form is declared with `owner_config action=secret op=define` (`{name, title?, note?, fields: [{key, label, secret?, required?, placeholder?, help?}]}`), shown under System → Credentials, filled by the owner there or with `herald secret set <name> [field]` from stdin. Values are stored as `credential('private', 'secret:<name>')` and are never returned to a model; secret fields are write-only on the dashboard too. Read them only in server code. |
| Encrypt something you store yourself | `seal(value)` → base64 string; `unseal(string)` → value. |
| Store a token you only need to compare | `hash(token)` (SHA-256 hex); compare with `safeEqual(a, b)` (constant time; false when lengths differ). |
| Mask secrets in text you show | `redact(text)` replaces things that look like tokens, keys and private keys. |

`mcpServers` can pass a credential to an MCP server (`headers` or `env`), but note that those values then live in the harness configuration, which for container harnesses is inside the task container. Keep anything the container must not hold behind an extension tool.

## 12. Data, tables and backups

- **Tables**: the control database is `db` (`node:sqlite` `DatabaseSync`, file `<data>/control/herald.sqlite`). Create your own tables at import time with a name prefix: `db.exec('CREATE TABLE IF NOT EXISTS acme_events(id TEXT PRIMARY KEY, received TEXT NOT NULL)')`. To add a column to a kernel table, `try { db.exec('ALTER TABLE …') } catch {}`. The control database is in every backup.
- **Settings**: `getSetting(key, fallback)` / `setSetting(key, value)` store JSON in the `settings` table. Use keys `<extension>.<what>`.
- **Files**: `root` is the data directory (`$HERALD_DATA`, default `/srv/herald`). Keep files in your own subfolder, for example `<root>/acme/`. Use `ensureDirIn`, `readFileIn`, `writeFileIn` when a path comes from a task: they refuse symlinks and paths outside the base.
- **Backups**: list your folders in `dataDirs` (relative to `root`, for example `['acme']`) and the nightly archive and the encrypted dashboard export include them. Declared folders are remembered in the settings for good, so data outlives its code (upgrade, disable, uninstall). An invalid entry stops the extension from loading.
- **Busy work**: see `busy_work` in section 7.3.

## 13. Isolation and failure behaviour

An extension shares the service process. The kernel contains failures where it can:

| Failure | What happens |
|---|---|
| Bad manifest, `herald` out of range, import error, name conflict, invalid `dataDirs`, a duplicate capability name | Not loaded; `[extension <name>] <reason>` in the log; the service runs. |
| Route clash or a throwing route function | Only this extension fails: its routes answer 503, it is unloaded, an `error` event is recorded, `/health` shows `plugins` under `degraded` (section 8). |
| `start` throws | The host calls `stop`, records the failure and unregisters the extension. |
| A tool's `run` throws | The call fails (7.2); the recorded write is stored as `failed` or `unknown` (7.3). |
| `prompt.*`, `mcpServers`, `taskFolders`, `outbound` throw | Logged and treated as empty / unchanged. |
| `state`, `status`, `continuity`, `traces`, `takeover`, `cliUserInfo`, `cliRedact`, `taskDetail`, `taskEnd` throw | Ignored (empty or unchanged). |
| `container` throws | Caught and logged (`[extension <name>] container hook: …`); the container starts without this extension's mounts, environment and PATH for that task, so the tools that need them fail inside. Keep it total. |
| Unhandled promise rejections or blocking loops | Not contained: they affect the whole service. Catch your async errors; never block the event loop. |

## 14. Self-installed extensions

**Upgrading an existing deployment.** Herald can still load the exact extension files approved by the owner in an earlier release. New extensions and updates are deployed by an administrator. Chat tasks cannot install code, run an extension trial or register a persistent container command.

1. Back up the control database, `extensions-installed.json`, `ext/` and the extension’s data. Preserve the approved folders unchanged. At startup the service verifies each enabled version’s fingerprint and disables it on a mismatch. Five consecutive starts without a minute of stable operation also disable that legacy version.
2. To take over maintenance, copy the approved source to your own repository, switch host imports to `@herald/sdk` and declare `herald` and `requiresSdk`. Replace scripts previously saved under `owntools/` with reviewed [extension tools](#7-tools). Backups preserve those files, but restoring them does not register commands.
3. Run the SDK’s `check`, `test` and `build` commands in a development environment. Tests execute your code with the current OS account’s permissions. Verify the resulting `dist/<name>` directory in a separate instance.
4. When switching to the reviewed build, use an explicit [module list](modules.md) naming all required extensions, and provide the selected directories. This excludes the old installation registry and avoids loading two copies. Follow [Deploy and upgrade](devkit.md#deploy-and-upgrade), including the checks for existing records, permissions and rollback.

## 15. Packaging and installation

### 15.1 Two ways to install

| | Copy into the kernel's `extensions/<name>/` | Point `HERALD_EXTENSIONS` at a folder |
|---|---|---|
| How | Copy the folder (not a symlink) | Comma- or colon-separated directories in the service environment (for example a systemd drop-in `Environment=HERALD_EXTENSIONS=/opt/acme-herald/extensions/acme`) |
| SDK import | `@herald/sdk` | `@herald/sdk` resolves at runtime through the host |
| `profile.extensions` | Applies (a list loads only names in it) | Does not apply: always loaded |
| `optIn: true` | Must be named in `profile.extensions` | Counts as named |
| `web/index.tsx` | Bundled by `pnpm build` | Bundled when listed at build time |
| Check before deployment | `node scripts/sdk.mjs check extensions/acme` | `node scripts/sdk.mjs check /opt/acme-herald/extensions/acme` |
| `cli.mjs`, `skills/`, `library/` | Work | Work |
| npm packages | The kernel's `node_modules` (not part of the SDK) | Only the folder's own `node_modules` |

Installing by copy on a server:

```sh
cp -r /path/to/acme-herald/extensions/acme extensions/acme
# add "acme" to profile.extensions if it is a list
scripts/check                  # must print check: OK
pnpm build                     # only when the extension has web/
deploy/restart-safe.sh         # waits for work that must not be interrupted
```

Then confirm the log line `[extensions] … acme …` and no line starting with `[extension acme]`. A failed extension is skipped while the service runs, so "the service is up" proves nothing. Note that `deploy/restart-safe.sh` syntax-checks the kernel before restarting but not `extensions/`: run `scripts/check` first.

### 15.2 Versions

Set `herald` to the host range you support and `requiresSdk` to the capabilities your application uses. For example, `~0.2.2` permits patches starting at 0.2.2 and stops before 0.3.0. Use the published `@herald/sdk` entry points and its subpaths. Importing the host's internal modules or relying on database table layouts ties a product to the host implementation.

Follow [Deploy and upgrade](devkit.md#deploy-and-upgrade) to test the existing artifact and original source against a candidate host. Use `node scripts/sdk.mjs features` to inspect its capabilities. An editor archive can be refreshed separately. Keep business code fixed during the upgrade test.

### 15.3 Dependencies

Runtime imports resolve upward from the file's real directory:

- Prefer Node built-ins (`node:crypto`, `node:sqlite`, global `fetch`); most extensions need nothing else.
- A copied extension can see the kernel's `node_modules` (`fastify`, `zod`, `ws`, …), but those are the kernel's choices and may change; type-only imports are safe.
- An external folder cannot see the kernel's `node_modules`.
- To bring dependencies, put a `package.json` in the extension folder and run `npm install --omit=dev` there; the kernel's `pnpm install` does not do it for you.

The extension runs on the host. What the task container can run is decided by the worker image (`deploy/worker/`); an extension only adds mounts, environment and PATH (`container`).

### 15.4 Checking an external extension

Run `node scripts/sdk.mjs init ../team-portal` from the host checkout to create an extension. For an existing project, run `node scripts/sdk.mjs check ../team-portal` with its actual directory. The checker validates the manifest, syntax and types. Test loading and delivery in an isolated instance with `HERALD_EXTENSIONS` set to that same directory. See [Development](development.md).

## 16. SDK reference

External extensions use `@herald/sdk`, dashboard components use `@herald/sdk/web`, and host drivers use `@herald/sdk/driver`. The host supplies the runtime modules.

### 16.1 Definitions and types

| Export | Signature | Use |
|---|---|---|
| `defineExtension` | `(e: HeraldExtension) => HeraldExtension` | Default export of `index.ts`. |
| `defineHarness` | `(h: Harness) => Harness` | Default export of `harness.ts` ([harnesses.md](harnesses.md)). |
| `defineChannel` | `(c: Channel) => Channel` | Default export of `channel.ts` ([channels.md](channels.md)). |
| `defineCapabilities` | `(defs: Record<string, {who: string, check: (task, ctx) => string \| null}>) => void` | Add capability rows ([permissions.md](permissions.md#defining-your-own-capabilities)). |
| `defineChoiceKind` | `(kind: string, def: ChoiceKind) => void` | Register a kind of owner message with reply buttons (`enqueue(..., {kind})`); the owner's answer is handled by `def.answer.handle(ref)` without a model run. |
| Types | `HeraldExtension, Worker, PromptTask, Setting, ExtensionTool, McpTool, BrokerContext, CliContext, OwnerAction, CliUserOp, UploadTarget, Harness, HarnessField, Role, Audience, CliTier, Capability, Channel, ChannelContext, Received, Inbound, RichMessage, Choice, ChoiceKind, ChoiceState` | `import type {…} from '@herald/sdk'`. |

### 16.2 Data

| Export | Signature | Use |
|---|---|---|
| `db` | `DatabaseSync` | The control database. |
| `root` | `string` | Data directory. |
| `seal` / `unseal` | `(value: any) => string` / `(value: string) => any` | Encrypt with the master key. |
| `hash` | `(s: string) => string` | SHA-256 hex. |
| `safeEqual` | `(a: string \| Buffer, b: string \| Buffer) => boolean` | Constant-time comparison. |
| `getSetting` / `setSetting` | `(key, fallback = null) => any` / `(key, value) => void` | JSON settings. |
| `credential` / `saveCredential` | `(space, kind) => any` / `(space, kind, value) => void` | Sealed credentials (`null` when absent). |
| `secret` | `(name: string, field = 'value') => string \| null` | A named credential's field. Server code only. |
| `event` | `(kind, message, space = null, task = null) => void` | A run event (dashboard Events). With a task, kinds `question`, `blocked` and (for dashboard tasks) `complete` notify the owner. |
| `now` | `() => string` | ISO time (UTC). |
| `monthKey` / `monthStart` | `() => string` | Current month `YYYY-MM` in the deployment's zone / its first instant as UTC ISO. |
| `getSpace` / `listSpaces` | `(id) => Space & {connectors} \| null` / `() => (Space & {connectors})[]` | Scenes and their connection cards. |
| `collabSettings` | `() => object` | Collaboration settings with defaults. |
| `HERALD_VERSION`, `satisfies` | `string`, `(version, range) => boolean \| null` | Kernel version; range test (`null`: unreadable). |

### 16.3 Deployment profile

`AGENT` (agent name), `OWNER`, `OWNER_FULL` ("name (nickname)"), `TZ` (IANA zone), `TZ_LABEL`, `profile` (merged with defaults; read-only), `profileEnv()` (`{HERALD_PROFILE}` for child processes), `localTime(at = new Date(), len = 16)` (`2026-12-06 08:30`; `len` 10 for the date, 19 with seconds), `localIso(at = new Date())` (ISO with offset), `tzOffset(at = new Date())` (minutes from UTC), `formatMoney(amount, currency)`.

### 16.4 Access

| Export | Signature | True when / does |
|---|---|---|
| `can` | `(task, capability, ctx = {}) => string \| null` | The refusal reason, or `null` when allowed. Unknown names throw. |
| `must` | `(task, capability, ctx = {}) => void` | Throws 403 with the reason. |
| `authorizedWork` | `(t) => boolean` | `mode = 'work'` and approved. |
| `ownerAsked` | `(t) => boolean` | The owner asked (his message or the dashboard), approved or not. |
| `ownerSpoke` | `(t) => boolean` | The owner started it himself (message, dashboard, his CLI); not delegated, overheard or a knowledge round. |
| `ownerSeat` | `(origin) => boolean` | The destination is the owner's own private chat or DM. |
| `ownerReleased` | `(t) => boolean` | Work the owner started and approved: he decides where its material goes. |
| `ownerOverview` | `(t) => boolean` | May see cross-company overviews (his seat, dashboard, his CLI, or him in the private scene or primary workspace). |
| `delegatedTask` | `(t) => boolean` | A member's work under the owner's standing member-work grant. |
| `memberConfig` | `(t) => boolean` | A primary workspace member asked: may change setting values. |
| `memberWork` | `(space, chatId?) => boolean` | Member work is turned on for this scene or chat. |
| `taskAudience` | `(task) => Audience` | `guest`, `owner` or `member`. |
| `tierOf` | `(user) => CliTier` | `owner`, `friend` or `visitor`. |
| `taskOrigin` | `(t) => any` | The parsed origin (`{}` when unreadable). |
| `hookOrigin` / `fromHook` | `(extension, sender: {id, name?}, ref, connection?) => object` / `(origin) => boolean` | Origin for a webhook's task ([integrations.md](integrations.md)). |
| `disclosable` | `(task, origin = task's own) => boolean` | The destination's audience may see everything the task read. |
| `taint` | `(taskId, labels: (string \| null \| undefined)[]) => void` | Mark data the task read. |
| `readableScopes` / `writableScopes` | `(space) => string[]` / `(t) => string[]` | Knowledge library scopes. |
| `requireApproval` | `(task, tool, fp, summary, waitMs = 15 * 60e3, opts: {anyTask?, op?} = {}) => Promise<string>` | Single approval (7.4). |
| `fingerprint` | `(x: any) => string` | First 32 hex of the SHA-256 of `JSON.stringify(x)`. |
| `grantCovers` / `grantWrite` | `(task, tool) => boolean` / `(task, tool, summary, amount = 0, operationId?) => Grant` | Standing grant checks and records ([permissions.md](permissions.md#standing-grants)). |

### 16.5 Tasks, messages, knowledge, files

| Export | Signature | Use |
|---|---|---|
| `taskCreate` | `(space, title, prompt, mode, origin, approved, sessionKey?) => Promise<string>` | New task; `mode` `'work'` or `'qa'`; `approved: false` waits for the owner. Approved tasks are queued and the scheduler runs. |
| `kick` | `() => void` | Run a scheduler pass now. |
| `brokerURL` | `string` | The broker address seen from task containers. |
| `recorded` | `(w, body, run: (operationId) => Promise<any>) => Promise<any>` | Once-only write record (7.3). |
| `runExtensionTool` | `(name, w, args) => Promise<any>` | Run a registered extension tool from server code (404 when none). Calls `run` directly: no audience or `mutating` handling. |
| `enqueue` | `(origin, body, opts = {}) => string \| null` | Put a message in the outbox. `opts`: `taskId`, `kind` (`'result'` default, `'notice'`, or a `defineChoiceKind` kind), `ref`, `replyTo`, `attachments`, `rich` (`RichMessage`), `notBefore` (ISO), `hold`. Every message passes the outbound check. Returns `null` for a `null` origin. |
| `ownerInbox` | `(company?: {space, kind, config} \| null) => object \| null` | The owner's private chat (a company's bot first, else the supervisor bot); `null` without one. |
| `ownerDestination` | `(configSpace, platform, config) => object` | The owner's DM through a given connection. |
| `changedBy` | `(w) => string` | Who made a change, for event text. |
| `redact` | `(s) => string` | Mask token-like text. |
| `tokenStats` | `(sinceIso) => {runs, input, cacheWrite, cacheRead, output, total, apiEquivalentUsd, maxContext}` | Token usage. |
| `receiptReminder` | `(task) => string \| null` | For harnesses: whether a chat task should acknowledge first. |
| `kbWrite` | `(p: {scope, id?, path?, move?, title?, summary?, tags?, body?, append?, source?, files?}, author = AGENT) => {id, version, path, assets}` | Write a knowledge page. No permission check of its own: check `can(task, 'knowledge.write')` and `writableScopes(task)` first. |
| `workspaceOf` / `sessionHome` | `(t) => string` | Host paths of `/workspace` and `/session`. |
| `ensureDirIn` / `readFileIn` / `writeFileIn` / `openFileIn` | see [channels.md](channels.md) | Path-safe file access. |
| `taskRoots` / `attachmentsFor` | `(t) => string[]` / `(t, list) => {path, name}[]` | Folders a task may attach from; container paths to host paths (at most 9). |
| `cliUserOf` / `guestForwards` | `(t) => string \| null` / `(user?) => any[]` | The CLI account behind a task; SSH forwards a friend lent. |

### 16.6 Channels and harnesses

Channel helpers (`record`, `registerChat`, `earlierMessages`, `EARLIER_MS`, `restartConnectors`, `sceneWith`, `refused`, `isOwnerDestination`, `choicesOf`, `choiceState`, `choiceKind`) are described in [channels.md](channels.md). Harness helpers (`keyRefused`, `clearHarnessDown`, `harnessOf`, `mainHarness`) and prompt helpers (`systemFor`, `sessionSystem`, `lineDiff`, `updateNote`) in [harnesses.md](harnesses.md).

### 16.7 `core/sdk-base.ts`

For code in its own process. It does not load the control service and exports only: `db, root, seal, unseal, hash, getSetting, setSetting, credential, saveCredential, event, now`, `AGENT, OWNER, OWNER_FULL, TZ, TZ_LABEL, profile, profileEnv, localTime, tzOffset, formatMoney`, `systemFor, sessionSystem, lineDiff, updateNote`, `kbWrite`. It needs `HERALD_DATA` and `HERALD_KEY` like the service.

## 17. Checklist

Structure
- [ ] Folder name = `extension.json` `name` = `name` in `index.ts`; `version` is `x.y.z`; `description` set; `herald` range tested; `license` set.
- [ ] `index.ts` default-exports `defineExtension({...})`; nothing runs at import time except table creation and `defineCapabilities`; loops and timers start in `start` and stop in `stop`.
- [ ] External extensions import host APIs through `@herald/sdk` and its public subpaths, including `@herald/sdk/web` for dashboard components and `@herald/sdk/driver` for standalone host drivers. Check, test and build the source with the developer toolkit. Have an administrator deploy the reviewed artifact.

Names
- [ ] Tool, alias and MCP entry names are valid, not reserved, not `my_…`, unique; no `tool` argument.
- [ ] `ownerActions`, `cliUserOps`, `sections`, `uploadTargets`, connector ids and settings keys do not collide with the kernel's or other extensions'.
- [ ] Routes live under `/api/<name>/`, `/api/cli/<name>/`, `/api/hooks/<name>/`, and broker `/<name>/…`; tables and settings keys carry the extension name.

Permissions
- [ ] Every tool has a deliberate `audience`; `guest` only when CLI members really need it, with further fences in `run`.
- [ ] Writes declare `mutating` (or call `must(w.task, 'tool.write')`); `run` throws `retrySafe` only when nothing happened remotely.
- [ ] Irreversible operations call `requireApproval` before the first `await`, with a fingerprint of the arguments that define the operation.
- [ ] "Who may" questions use `can()` / `must()` and SDK identity functions; extension-specific rules are `defineCapabilities` rows named `<extension>.<what>`.
- [ ] Reads of another scene's data call `taint`.
- [ ] Tasks created from webhooks use `hookOrigin`, never `platform: 'dashboard'`.

Secrets and data
- [ ] No secrets in code, repository, prompts, skills, events, logs, `state()`, `status()`, container `env` or error messages; credentials only through `credential`/`saveCredential`/`secret`.
- [ ] Inputs are validated in `run` and in every route; upstream errors are reported as status codes and short reasons.
- [ ] Files live under `root/<your folder>`, declared in `dataDirs`.

Failure
- [ ] `container` never throws (a throw drops its mounts for that task); async errors are caught; nothing blocks the event loop.
- [ ] Tested locally (section 2) and after deployment with `herald ask --test`, using test chats or accounts for tools that write outside.

## Team extensions in a separate checkout

Run these from the host. Skip initialization for existing extensions. The checker accepts a single directory or a parent directory of extensions.

```sh
node scripts/sdk.mjs features
node scripts/sdk.mjs init ../team-portal
node scripts/sdk.mjs check ../team-portal
```

Use `herald` in `extension.json` for the version range and `"requiresSdk": ["team.tasks", "chat.shared"]` for mandatory interfaces. The loader checks them before import. Use `supportsSdk(name)` for optional interfaces. Feature availability is independent of deployment settings and permissions. Extensions run in the host process. Install trusted code only.

The generated `GET /api/team-portal/workspace` combines active tasks and shared conversations for the authenticated actor. For writes, validate the request body and use the following handlers.

```ts
import {defineExtension, requireRole, teamTasks, webChat, z} from '@herald/sdk';

export default defineExtension({
 routes(app) {
  app.post('/api/planning/start', async req => {
   const actor = requireRole(req, ['owner', 'admin', 'member']);
   const {spaceId, title, prompt} = z.object({
    spaceId: z.string(), title: z.string(), prompt: z.string(),
   }).strict().parse(req.body);
   return teamTasks.submit(actor, {spaceId, title, prompt});
  });
  app.post('/api/planning/shared', async req => {
   const actor = requireRole(req, ['owner', 'admin', 'member']);
   const {spaceId, title} = z.object({spaceId: z.string(), title: z.string()}).strict().parse(req.body);
   return webChat.createThread(actor, {spaceId, title, shared: true});
  });
 },
});
```

- `teamTasks.submit` returns `id` and `awaitingApproval`. Page with `teamTasks.list(actor, {...query, ...next})`. Send turns with `webChat.sendMessage(actor, thread.id, {text})`. Shared threads require a team workspace. Each speaker has a separate execution session with limited published history.
- In team mode, supervisor groups retain their workspace policy and member DMs use account-scoped workspaces. Set `{"web":"review","chat":"members","memberConfig":false}` per workspace under `profile.team.spaces`. Web requests default to review, direct chat requests to delegation. The members policy requires a bound writer. After verifying the channel identity, use `bindChannelMember(owner, {platform, appId, senderId}, userId)`. This binding is independent of sign-in. Derive actors from authenticated requests. SDK calls respect both live membership and any narrower request scope.
- `routeTask(task, origin, context)` exposes `context.team`, `builtinRole`, `previous` and `cacheWarm`. Add roles through `registerTaskRole`. Execution and cache choices preserve origin and authority. See [harnesses](harnesses.md) and [channel events](channels.md).
- Use `container().appendPath` for user tools that follow system tools. Select nested collections via `skillDirs(task)` under non-null `task.userSkillDir` and `task.spaceSkillDir`. Only private conversations can use personal skills. Load a directory under `examples/` with `HERALD_EXTENSIONS`. See the optional `example-skill-review` and `example-fleet` extensions for review workflows and title-only proposals across instances.
- Web pages can set `fullBleed` and `visible(state)`. Declare `"web.settings-tabs"` in `requiresSdk` when using `settingsTabs` with `icon`, `group` (`general` | `system` | `runtime` | `extensions`), `order`, `keywords` and `visible(state)`: `order` sorts extension tabs within the same group after built-in items, and `visible(state)` only filters UI display (server routes must still authorize each request independently). Set `navOverrides.rail` for compact navigation. The server hook `publicAvatar` serves a PNG, JPEG or WebP up to 512 KiB at `/api/auth/avatar`.
- For large chunks, declare `hookLimits: {bodyLimit: 8388608, perMinute: 900}` in the extension and set `HERALD_HOOK_LIMITS='{"transfer":{"bodyLimit":8388608,"perMinute":900}}'` in the deployment, replacing transfer with the extension name. The lower value wins per field. Maximum deployment limits are 16 MiB and 3600 requests per minute. Align any reverse proxy body limits. Verify signatures over the raw body inside the extension.
- `validateSkillMarkdown(id, text)` validates content without writing a file. `instanceShmDir()` creates a private temporary directory for the current process on first use. Clean up individual files promptly. When given a name, it returns a path prefix for `mkdtemp` on Linux.

## Wide Orthogonal SDK Primitives

Declare only the feature groups your extension uses in `extension.json` (`requiresSdk`):

| Feature | Exports | Purpose |
|---|---|---|
| `sdk.containers` | `runReadOnlyContainer`, `buildReadOnlyContainerArgs` | Execute commands in a locked, network-disabled, read-only container mounted strictly to a task's `/session` or `/workspace` |
| `sdk.scoped-proxy` | `createScopedHttpProxy` | Build streaming, backpressured, ticket-scoped HTTP proxies with strict origin/path/method allowlists and host-side header injection |
| `sdk.storage` | `createExtensionStore`, `recordExtensionAudit` | Namespaced SQLite KV store (`extension_kv`) with atomic transactional `update()` and redacted, space-scoped structured audit events |
| `web.shell-primitives` | `useHeraldState`, `useHeraldApi`, `useHeraldRoute`, `useHeraldLocale`, `navFilter`, `shell` | Typed host hooks, composable sidebar entry filtering/reordering (`navFilter`), and ErrorBoundary-protected custom layout shells (`shell`) |

### Server primitives example

```ts
import {
  defineExtension,
  runReadOnlyContainer,
  createScopedHttpProxy,
  createExtensionStore,
  recordExtensionAudit,
} from '@herald/sdk';

const store = createExtensionStore('acme-tools');

export default defineExtension({
  async start({signal}) {
    const proxy = await createScopedHttpProxy({host: '127.0.0.1', port: 0, maxConcurrent: 4});
    signal.addEventListener('abort', () => void proxy.close(), {once: true});

    const ticket = proxy.issueTicket({
      ttlMs: 60_000,
      maxUses: 1,
      allowedOrigins: ['https://api.example.com'],
      allowedPaths: ['/v1/reports/'],
      allowedMethods: ['GET'],
      injectHeaders: {authorization: 'Bearer host-managed-token'},
    });
    void ticket;
  },
  tools: {
    acme_check: {
      description: 'Inspect files inside /workspace using an isolated read-only container.',
      inputSchema: {type: 'object', properties: {dir: {type: 'string'}}},
      async run(w, args) {
        const res = await runReadOnlyContainer({
          task: w.task,
          mount: 'workspace',
          workdir: String(args.dir || '/workspace'),
          image: 'acme-lint:1',
          cmd: ['lint', '--json'],
          memoryMb: 128,
          pidsLimit: 64,
        });
        const runs = store.update<number>('runs', n => (n ?? 0) + 1);
        recordExtensionAudit('acme-tools', {
          taskId: w.task_id,
          spaceId: w.space_id,
          action: 'lint.run',
          summary: `Completed run #${runs}`,
          detail: {ok: res.ok},
        });
        return res;
      },
    },
  },
});
```

- `runReadOnlyContainer` locks `--pull=never --rm --init --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user 10001:10001`, enforces caps (`memory <= 512m`, `pids-limit <= 128`), rejects traversal and secret-like environment variables, never inherits host `process.env`, and force-removes orphan containers on timeout.
- `createScopedHttpProxy` streams request and response bodies end-to-end without buffering whole payloads, aborts upstream work immediately on client disconnect or ticket revocation, sends `Connection: close` on early rejections, and provides `proxy.sanitize(text)` for output redaction.
- Store non-secret operational state in `createExtensionStore(pluginId)`; keep credentials and secrets in `credential` / `saveCredential`.

### Web navigation filter and custom shell

```tsx
import {
  defineWebExtension,
  useHeraldState,
  useHeraldLocale,
  type ShellRenderProps,
} from '@herald/sdk/web';

function CustomPortalShell({route, navigate, content, defaultShell}: ShellRenderProps) {
  const {state} = useHeraldState();
  const locale = useHeraldLocale();
  if (route.page === 'settings') return defaultShell();
  return (
    <div className="custom-portal" data-locale={locale}>
      <nav>
        <button type="button" onClick={() => navigate('overview')}>Overview ({state.tasks.length})</button>
      </nav>
      <main>{content}</main>
    </div>
  );
}

export default defineWebExtension({
  // Hide built-in spaces and tasks entries; exceptions keep the previous list unchanged.
  navFilter: items => items.filter(item => item.id !== 'spaces' && item.id !== 'tasks'),
  // Protected by a host ErrorBoundary that automatically falls back to defaultShell().
  shell: CustomPortalShell,
});
```

- When no extension defines `navFilter` or `shell`, the native sidebar and layout shell remain completely unchanged with zero overhead.
- Use `useHeraldApi()` for the core API client and `useHeraldRoute()` for `{page, id, query, navigate}`.

## Container placement extensions

Declare `worker.placement` in the manifest’s `requiresSdk`. Export a `workerPlacement` hook selected by the operator in [deployment settings](operations.md). The deployment supplies `backend.ts` in this example. Selection happens at startup and changes require a restart.

```ts
import {defineExtension, type WorkerPlacementProvider} from '@herald/sdk';
import {fleet} from './backend.ts';

const provider: WorkerPlacementProvider = {
  ready: (space, harness, wake) => fleet.ready(space, harness, wake),
  acquire: (space, harness, wake) => fleet.reserve(space, harness, wake),
  hasNode: id => fleet.contains(id),
  connection: async id => ({context: await fleet.verifiedContext(id)}),
  withdraw: () => fleet.withdraw(),
  close: () => fleet.close()
};
export default defineExtension({name: 'fleet', workerPlacement: provider});
```

- `ready` is a synchronous nonblocking predicate. Call `wake()` after an asynchronous probe. Allow only authorized spaces and harnesses.
- `acquire` returns `undefined` when full, otherwise `{nodeId,image,lease,mapSource}`. Use a stable ID of 1–48 lowercase letters or digits and an immutable image ID (`sha256:` followed by 64 lowercase hex digits). The host checks `lease.valid()` before launch and calls `release()` when startup finishes. Track running capacity for the lifetime of each container.
- `mapSource({source,target,readOnly,taskFolder})` maps only approved bind sources to absolute paths or returns `undefined`. The host retains destinations and access modes. Keep draining nodes in `hasNode`. Return a verified Docker context `{context}` or trusted SSH alias `{host}` from `connection`. Never accept node selectors from task input.
- Optional `health()` returns an array of `{engine,state}`. Use `withdraw()` to cancel queued admission and `close()` for cleanup. When using the SDK’s `createWorkerPool(config, listWorkers)`, give each remote engine its own local file and supply its live reservation IDs. Throw on inventory failure so unknown state retains capacity.
