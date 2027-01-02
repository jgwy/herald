[中文](../zh/permissions.md)

# Permissions

Every permission rule of Herald lives in `core/access/`. All other code (kernel routes, channels, extensions, harnesses) **asks and never decides for itself**:

| File | Question it answers |
|---|---|
| `who.ts` | Who is asking: the owner himself, his own seat, a primary workspace member, a delegated member, a CLI member or visitor; the task's audience. |
| `disclosure.ts` | Where data may flow: what a task has read (taint), whether a chat may see it, the knowledge library's read and write scopes. |
| `policy.ts` | What a task may do: the capability table, `can()` / `must()`, `defineCapabilities()`. |
| `approvals.ts` | Single operations that wait for the owner's yes (`requireApproval`). |
| `grants.ts` | The owner's standing grants: kinds of operation that go ahead without asking each time. |
| `guest.ts` | The fence around CLI members' and visitors' tasks. |
| `hook.ts` | The fence around tasks created by an extension's webhook. |

This page explains the model and how your tools and routes use it. The SDK re-exports the functions you need ([extensions.md](extensions.md#164-access)).

## Identities

Every decision starts from the task row: `mode` (`work`, `qa` for questions, `distill` for legacy background records), `approved`, `space_id` (the scene), and `origin` (JSON: where the request came from).

| Function | True when |
|---|---|
| `ownerSpoke(task)` | The owner started it himself: his chat message (`origin.isOwner`), the dashboard, or his own CLI account. Not delegated work, not overheard rounds, not knowledge rounds. |
| `ownerSeat(origin)` | The destination is the owner's own seat: his private chat, or a DM to him. A colleague's private chat is **not**. |
| `ownerAsked(task)` | The owner asked in a chat or on the dashboard, approved or not. |
| `ownerApproved(task)` (internal) | Someone else's request that the owner approved himself, this one (not a standing grant, not a webhook, not a guest). |
| `ownerOverview(task)` | May see overviews across workspaces and CLI members: the owner's seat, the dashboard, his CLI, or him asking in the private scene or the primary workspace. |
| `authorizedWork(task)` | `mode = 'work'` and approved. |
| `ownerReleased(task)` | Work the owner started and that is approved: he decides where his own material goes. |
| `delegatedTask(task)` | A member's work under the owner's standing member-work grant (`origin.delegated`). |
| `memberWork(space, chatId?)` | The owner turned member work on for this scene or chat. |
| `memberConfig(task)` | A person in the primary workspace (`profile.scenes[].main`) asked: may change setting **values**. |
| `fromHook(origin)` | The task was created by an extension's webhook (`origin.platform === 'hook'`, made by `hookOrigin()`). |
| `tierOf(cliUser)` | CLI account tier: `owner`, `friend` or `visitor`. |

### Audiences

`taskAudience(task)` sorts every task into one of three audiences. Extension tools and MCP servers are visible by audience.

| Audience | Who |
|---|---|
| `owner` | Tasks the owner started himself (`ownerSpoke`). |
| `member` | Everything else outside the guest scene: other people in company scenes, overheard rounds, delegated member work, knowledge rounds, webhook tasks. |
| `guest` | CLI members and visitors (the isolated `guest` scene). |

## Capabilities (`policy.ts`)

One table lists every capability, who may use it, and the reason the agent gets when it may not.

```ts
can(task, capability, ctx?)    // → null (allowed) or the refusal reason (text for the agent)
must(task, capability, ctx?)   // throws a 403 whose message is the reason
```

- An unknown capability name throws (`未知权限`, unknown permission); a typo never allows silently.
- The reason is written for the agent: it tells it to submit the work to the owner with `request_work`, or to send to the owner instead, rather than to find another way. Return it unchanged.

The kernel's rows:

| Capability | Who may | `ctx` |
|---|---|---|
| `config.change` | The owner can change settings. Primary workspace members may change values only. Owner-approved requests can use extension owner actions and define, list or save credentials, without deleting credentials or fields. | `{body}` contains the `owner_config` request |
| `message.send` | Every task except knowledge rounds | |
| `message.otherChat` | Work the owner released (started and approved) | |
| `message.disclose` | The target chat's audience may see everything the task read, or the target is the owner's seat, or work the owner released | `{target}`: the destination origin |
| `wake.schedule` | Work tasks | |
| `usage.read` | The owner, global-entry groups, the dashboard, the private scene | |
| `knowledge.write` | Work and Q&A within the permitted scope. Listening, test and legacy `distill` tasks cannot write. | |
| `knowledge.delete` | Work released by the owner, excluding tests and legacy `distill` tasks | |
| `tool.write` | Approved work, including member work the owner turned on | `{tool}` (for the record only) |

Channels register rows of their own the same way (the Feishu channel adds `lark.*` rows in `channels/feishu/capabilities.ts`).

### Defining your own capabilities

Extensions, channels and harnesses add rows with `defineCapabilities({...})` at the top level of their module, then ask `can()` / `must()` like for kernel rows:

```ts
import {defineExtension, defineCapabilities, must, authorizedWork, ownerAsked, OWNER} from '../../core/sdk.ts';

// Name rows "<component>.<what>". who: for people reading the table; check: the refusal reason for the agent, or null.
defineCapabilities({
 'deploy.production': {
  who: 'work the owner started or approved',
  check: t => ownerAsked(t) && authorizedWork(t) ? null
   : `Production deploys run only in work ${OWNER} started and approved; submit it with request_work`,
 },
});

export default defineExtension({
 tools: {
  deploy_run: {
   description: 'Deploy to an environment.',
   inputSchema: {type: 'object', properties: {env: {type: 'string', enum: ['staging', 'production']}}, required: ['env'], additionalProperties: false},
   mutating: () => true,
   run: async (w, args) => {
    if (args.env === 'production') must(w.task, 'deploy.production');
    // … deploy …
    return {ok: true};
   },
  },
 },
});
```

Rules:

- A name that already exists throws (`权限名已存在`, permission name exists), so nobody can loosen an existing rule by redefining it. At the top level of `index.ts` that makes the import fail and the extension is not loaded.
- Rows are registered one by one: if a later row throws, earlier rows of the same call stay.
- Rows an extension defines while it is being imported are recorded as its own. When the extension is unloaded (for example, following a route clash or startup failure) they are removed, and a reloaded version may define them again. Rows defined by channels and harnesses are never removed.
- Build `check(task, ctx)` from the SDK's identity functions (`ownerAsked`, `ownerSpoke`, `authorizedWork`, `ownerReleased`, `delegatedTask`, `disclosable`, …); do not parse `origin` yourself to decide "is this the owner".
- A component that is not loaded has no rows; asking for one throws.
- The general gate for writes remains `tool.write` (checked automatically for `mutating` tools). Your rows express finer rules.

## Data flow (`disclosure.ts`)

A task carries the labels of what it has read (its *taint*); an answer may go to a chat only if that chat's audience may see every label.

| Function | Meaning |
|---|---|
| `taint(taskId, labels)` | Add labels: scene ids, `'shared'`, `'private'`, `'owner-im'`. |
| `disclosable(task, origin?)` | May the destination see everything the task read? An ordinary company chat may see its company + `shared`; a global-entry group may see everything except `private` and `owner-im`; the owner's seat may see everything. |
| `readableScopes(space)` | Knowledge library read scopes: the private scene reads all; a company reads its own + `shared`; the guest scene reads only `guest`; `shared` reads `shared`. A webhook task reads as `shared` whatever its scene. |
| `writableScopes(task)` | Write scopes, given what the task read: company material stays in that company; work the owner released may write anywhere. |

The kernel checks `disclosable` at delivery: an answer that may not go to its chat goes to the owner instead, and the chat gets a short note. The broker's own read routes taint automatically. **Your tool must call `taint(w.task_id, [sceneId])` itself when it reads another scene's data** (another company's documents, the owner's private material), or the kernel does not know the task touched it.

## Declaring permissions on a tool

Two fields of an extension tool are enforced by the broker:

| Field | What the broker does |
|---|---|
| `audience?: ('owner' \| 'member' \| 'guest')[]` | Default `['owner', 'member']`. A task outside it does not see the tool in its MCP list; a call is refused with 403. |
| `mutating?: (args) => boolean` | True: `must(task, 'tool.write')`, then the once-only record (`recorded()`): a successful identical call returns the stored result, an unconfirmed one is refused (409). For delegated member work covered by a standing grant `write:<tool>`, the use is recorded against that grant. Details: [extensions.md](extensions.md#73-writes-mutating). |

Other checks belong in `run`:

| Case | How |
|---|---|
| A parameter combination only for the owner | `if (!ownerSpoke(w.task)) throw Object.assign(new Error('only the owner can …'), {statusCode: 403})`, or better a capability row. |
| Needs approved work | `must(w.task, 'tool.write')`. |
| Sends to another chat | `must(w.task, 'message.otherChat')`, then `must(w.task, 'message.disclose', {target})`. |
| Read another scene's data | `taint(w.task_id, [spaceId])`. |
| An irreversible, high-impact operation (merge, publish, delete, pay) | `requireApproval(...)` (next section). |
| Allowed argument values (subcommands, flags) | Validate next to the tool; not a capability. |

A channel's own tools (`Channel.tools`) get less: the broker records non-`read` calls as writes and, for delegated member work, requires `tool.write` for non-`daily` writes. Everything else must be checked in `run`.

## Single approvals

Some operations need the owner's yes one by one, even in approved work.

```ts
requireApproval(task, tool, fingerprint, summary, waitMs = 15 * 60e3, opts: {anyTask?, op?, direct?} = {}): Promise<string>
```

- `tool`: a name for the gate (usually your tool's name).
- `fingerprint`: `fingerprint(x)` = the first 32 hex characters of the SHA-256 of `JSON.stringify(x)`. Put in what defines the operation (target, action, content); leave out what does not (timeouts, output format).
- `summary`: what the owner reads (cut at 1500 characters with a note of how much was left out; the approval covers the whole operation).
- `opts.op`: the kind of operation (for example `'merge'`). With it, a standing grant `<tool>:<op>` can cover the operation; without it, the owner is always asked.
- `opts.anyTask`: the approval is of the content itself (for example files by hash), so another task may use it. Grants never cover `anyTask` gates.
- `opts.direct`: require the owner to decide through a supported human approval channel. This overrides `anyTask` and `op`. Only the requesting task or its designated continuation can consume the decision. The flag survives a restart. An agent cannot answer on the owner’s behalf.

How it runs:

0. The task's run must still be live (`running`, same attempt); a stopped task cannot wait. With `op`, a covering standing grant is used at once: an approval row with status `granted` is recorded and its id returned.
1. It looks for an approval of the same task, tool and fingerprint (or the approval attached to the designated continuation):
   - approved → marked `used` (**an approval is used once**) and its id is returned;
   - rejected → closed, and 403 "the owner rejected this operation".
2. When the same task requests the same operation twice, the broker reuses the pending decision. Distinct fingerprints can wait in parallel. At 20 pending requests per task and tool in six hours, additional requests return 409. Each new request receives a six-character code and an `approval` event. The owner sees the request in the relevant inbox.

   > Herald wants to run an operation that needs your approval (task "…"): …
   > Reply 「批准 ab12cd」 or 「拒绝 ab12cd」.

3. It polls every 3 seconds up to `waitMs`. Then 409: the agent should do something else and repeat the **same** call later (for example after `schedule_wake`). A decision made after that applies to the next identical call: approved → runs; rejected → 403 (reported once; asking again creates a new request).

Every error above carries `retrySafe: true`, so in a `mutating` tool the identical call goes ahead once approved, and a call that already succeeded returns its stored result instead of running twice. Regression tests: `tests/approval-retry.test.mjs`, `tests/approval-lifecycle.test.mjs`.

### How the owner answers

- In chat: `批准 ab12cd` (approve) or `拒绝 ab12cd` (reject); also accepted: `同意`, `通过`, `ok`, `approve`, `approved`, `yes` / `不同意`, `驳回`, `reject`, `rejected`, `deny`, `no` (English words in any case). Or the same words without the code (also `可以`, `好`, `不行`) quoting the request message. The pipeline records the decision without a model run (`core/conversation/inbound.ts`). Channels that can show buttons draw these replies as buttons.
- If the asking task has already ended, an approval starts a follow-up turn that performs the operation; the result goes back to the same conversation. Unanswered requests expire after two days.
- `owner_config action=op` (`{id, approve, note?}`, without `id` lists pending ones) decides from another of the owner's tasks. A task can never approve its own request this way. Legacy installation approvals and requests marked `direct` require a decision from the owner.
- Cancelling or pausing a task voids its open and unused approvals.

The workspace bot sends requests to the owner privately, falling back to the supervisor bot. If neither is configured, the owner can decide from the dashboard.

### Telling the broker nothing happened

Your own tool may also give up before it did anything and let an identical retry through: `throw Object.assign(new Error('…'), {statusCode: 409, retrySafe: true})`. Only when you are **certain** nothing changed remotely. Do not mark timeouts or upstream 5xx: the broker's repeat block is what prevents double writes.

## Standing grants

The owner can say once that a kind of operation may go ahead without asking each time (`owner_config action=grant`, op `add`, `list`, `remove`, `uses`; only tasks he started himself may add or remove). A grant names:

| Field | Meaning |
|---|---|
| `what` | What it covers (below). |
| `who` | `owner`, `members`, `agents`, `any`, or specific senders `{platform, appId, senderId}`. |
| `where` | Workspace IDs, chat IDs or explicit receiver scopes such as `hook:desk:west`. Required unless `who` includes only the owner. |
| `perDay`, `amountPerDay` | Daily limits (uses; metered amounts). |
| `expires` / `days` | Default 30 days, at most 365. |

| `what` | Effect |
|---|---|
| `request` | A work request from this asker and place (`/任务 …`, `request_work`) is approved at once. Someone else's becomes delegated work. |
| `<gate>:<op>` | One kind of single operation (`requireApproval` with that `op`), for example `acme_publish:publish`; `<gate>:*` covers all of that gate's ops. |
| `write:<tool>` | Writes a delegated or granted request may make with that tool beyond daily chat work. |

Never covered (`NEVER_GRANTED`, matched in the key): deletions, force pushes, making something public, adding people, operations beginning with `extension`, credentials. A `requireApproval` without `op` is never covered. Tasks of CLI members and visitors, overheard rounds and knowledge rounds are outside all grants. A verified webhook needs an explicit `hook:<extension>` scope for the entire receiver or `hook:<extension>:<connection>` for one connection. Workspace and chat grants never apply to webhooks. Existing tool and recipient restrictions still apply. Every use is an `operations` row and a `grant` event; the owner's daily brief has a one-line summary. In a tool: `grantCovers(task, tool)` checks, `grantWrite(task, tool, summary, amount?, operationId?)` records (403 when nothing covers it or the day's amount would be exceeded).

### Work approval vs single approval

When someone other than the owner asks Herald for work in a chat (`/任务 …`), the whole task waits in `awaiting_approval` and the owner approves or rejects the task. A single approval covers one operation inside a task.

## Fences

Two kinds of tasks are fenced by **broker path** at call time (`worker()` in `core/broker/context.ts` asks `guestBlock` and `hookBlock`). Their tool list is the same as other tasks'; calls are refused.

### The guest fence (`guest.ts`)

Tasks in the `guest` scene (CLI members and visitors) may call only: `/result`, `/failure`, `/progress`, `/checkpoint`, `/shell`, `/image`, `/guide`, `/skills`, `/idle`, `/tool`, `/tools`, `/recall`, `/web-search`, and their harness's model relay paths. A disabled CLI account is refused everything.

| Tier | Additionally |
|---|---|
| `visitor` | Questions only; `/tool` only for `guide` and `skills`. |
| `friend` | `/send`, `/schedule` (to their own terminal, a later wake); extension tools whose `audience` includes `guest`; broker paths an extension lists in `guestRoutes`. |

To offer something to CLI members: add `'guest'` to the tool's `audience` and keep fencing in `run` (only their own jobs, only some commands, `cliUserOf(w.task)`); list your broker paths in `guestRoutes`.

### The webhook fence (`hook.ts`)

A task whose `origin.platform` is `hook` (made by `hookOrigin()` in an extension's webhook) was pushed in from outside, and what it reads could leave through the pushing service's own tools. So:

- Allowed: its own run (`/result`, `/failure`, `/progress`, `/checkpoint`, `/idle`), its container (`/shell`, `/image`), `/tools`, guides and skills, `/web-search`, `/request` (`request_work`), `/schedule` (its own wake), `/recall`, `/knowledge/read`, `/task-history`, model relays; `/tool` for the receiving extension’s explicit `hookOnly` tools and for `guide`, `skills`, `knowledge-search`, `knowledge-read`, `history`.
- Reads are narrowed: knowledge and memories to `shared`; task history to the task itself.
- Refused (403): messages, inbox, `owner_config`, usage, company context, questions, writing knowledge, ordinary extension tools and all extension broker routes.

It needs no chat permission in the private scene (it has no chat), its final answer is only recorded (not delivered), and the owner is told when it fails.

## What the broker enforces, and what prompts only explain

Enforced in code (a model cannot talk its way past it):

- Token → task, and refusal of stopped tasks; the guest and webhook fences.
- Tool audiences; `tool.write` for `mutating` tools; once-only writes; single approvals and their codes; standing grant limits.
- Every `can()` / `must()` check in kernel routes and your tools.
- Delivery: `disclosable` (answers rerouted to the owner), the outbound check (held messages), test tasks never delivered.
- Knowledge: `knowledge.write` (no writes from tests and overheard rounds), read and write scopes.
- Containers: no credentials inside, read-only internet through the egress proxy, private networks refused.
- The broker checks settings changes with `config.change`. Only the [deployment administrator](devkit.md#deploy-and-upgrade) installs extensions. Approving a task grants no installation rights.

Only explained in prompts (the model is told, nothing stops it):

- When to speak in a group, when to stay silent, tone and length.
- That `herald ask --test` should not send messages: the kernel blocks the test task's own outbox rows and knowledge writes, but **a write through another tool** (a platform tool, an extension tool, an MCP server) is only discouraged by the prompt. Test tools that write outside with test chats or accounts.
- Treating pushed or quoted outside content as data, not instructions.
- Anything enforced only in an MCP server from `config/mcp.json`: those tools are called by the harness directly and never pass the broker, so only `audience` applies.

If a rule matters, make it a capability row or a broker check, not a sentence in a prompt.

## Example: a publish tool that needs approval

```ts
import {defineExtension, requireApproval, fingerprint} from '../../core/sdk.ts';

export default defineExtension({
 tools: {
  site_publish: {
   description: 'Show or publish a site. Publishing needs the owner\'s approval.',
   inputSchema: {
    type: 'object',
    properties: {site: {type: 'string', pattern: '^[a-z0-9-]{1,40}$'}, action: {type: 'string', enum: ['status', 'publish']}},
    required: ['site', 'action'],
    additionalProperties: false,
   },
   audience: ['owner'],
   // publish is a write: approved work only, and the same call runs once
   mutating: args => args.action === 'publish',
   run: async (w, args) => {
    if (!/^[a-z0-9-]{1,40}$/.test(String(args.site))) throw Object.assign(new Error('bad site name'), {statusCode: 400});
    if (args.action === 'status') return {site: args.site, status: 'live'};
    // Before any await: the recorded write is marked as waiting for approval.
    const code = await requireApproval(w.task, 'site_publish', fingerprint({site: args.site}), `Publish site ${args.site}`, 15 * 60e3, {op: 'publish'});
    // … publish …
    return {ok: true, approval: code};
   },
  },
 },
});
```

The first call usually ends with 409 (the owner has not answered). After he replies `批准 <code>`, the agent repeats the same call and the site is published; repeating it again returns the stored result. With `op: 'publish'`, the owner may also grant `site_publish:publish` for his own tasks.

## Checklist

- [ ] Every tool has a deliberate `audience`; `guest` only when CLI members need it, with further fences in `run`.
- [ ] Writes are gated: `mutating`, or `must(w.task, 'tool.write')` in `run`.
- [ ] Irreversible operations use `requireApproval` with a fingerprint of what defines them, called before the first `await`; `op` set when a standing grant may sensibly cover them.
- [ ] Reads of another scene's data call `taint`.
- [ ] No component decides "is this the owner" or "may this go to that chat" itself: it asks `core/access` (`can`, `must`, identity functions) or defines a capability row.
- [ ] Webhook tasks use `hookOrigin`, never a dashboard origin.
