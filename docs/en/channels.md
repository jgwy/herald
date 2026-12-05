[中文](../zh/channels.md)

# Writing a chat channel

A channel connects one chat platform to Herald: it receives messages and hands them to the kernel, and it delivers the kernel's outgoing messages back to the platform. Feishu/Lark, QQ and WeChat are channels; the kernel names none of them. Terms (scene, origin, outbox, supervisor bot) are in [concepts.md](concepts.md); the interface is `interface Channel` in `core/channel.ts`.

The `herald` CLI (`channels/cli/`) is a different kind of entry point: it has its own server routes and client and does not implement this contract (it has no `channel.ts`, so the channel loader ignores it).

Before writing a channel, check whether you need one: an outside service that pushes events, or that the agent should call, is an extension ([integrations.md](integrations.md)). A channel is for a platform where people chat with the agent.

## At a glance

```
platform ──push / long connection / polling──▶ your listener in start()
         ──ctx.receive(message, received)──▶ kernel pipeline (core/conversation/inbound.ts)
                                              dedupe, record, addressed?, approvals, small talk, tasks …
platform ◀── deliver(config, origin, outbox, files, roots) ◀── outbox (core/conversation/connectors.ts)
```

| You do | The kernel does |
|---|---|
| Connect to the platform, receive messages, convert them to `Inbound` | Dedupe, record, decide whether Herald is addressed, permissions, task creation, harness choice |
| Send one outbox row, return the platform's message id | Outbound check, data-flow check, queueing, retries, state across restarts |
| Declare what the platform can do (reactions, typing, threads, owner DM) | Choose how to acknowledge and reply from those capabilities |
| Validate the connection configuration, show a connection card | Seal credentials, never return secrets, start and stop connections |

## Folder layout

```
channels/<id>/
  channel.json      manifest (required)
  channel.ts        export default defineChannel({...}) (required)
  web/index.tsx     connection card on the dashboard (needed in practice: without it the card has no body)
  routes.ts         dashboard routes: QR login, binding the owner, … (optional)
  attachments.ts    file download used by preload (optional)
  notes.mjs         platform rules added to every message's prompt (optional, a convention)
  <protocol>.ts     your connection and send code, any name
```

- **`<id>` = folder name = `id` in `channel.ts` = `origin.platform` = the credential kind = the connection card id.** Use lowercase letters, digits and hyphens.
- `channel.json`:

  ```json
  {"name": "webchat", "version": "0.1.0", "description": "Generic HTTP chat channel", "herald": ">=0.1 <1", "license": "AGPL-3.0-only"}
  ```

  `name` must equal the folder name and `version` must start with `x.y.z`, else the channel is skipped with an error (`loadChannels` in `core/channel.ts`). The `herald` range is checked like an extension's ([extensions.md](extensions.md#4-extensionjson)).
- The kernel loads **every** folder under `channels/` that has a `channel.ts`. There is no profile switch and no `.`/`_` skipping. To turn a channel off, disable or remove its connections on the dashboard.
- Channels load before extensions and harnesses: their ids are reserved connection names that cards may not reuse.

### Import only the SDK

```ts
import {defineChannel, credential, event, now, readFileIn, record, registerChat, refused} from '../../core/sdk.ts';
import type {Inbound, Received, RichMessage, ChannelContext} from '../../core/sdk.ts';
```

`scripts/check` rejects any `.ts` or `.mjs` under `channels/<id>/` (except `channels/cli`) that imports `core/`, `prompts/`, `mcp/` or another component other than through `core/sdk.ts` (or `core/sdk-base.ts` in a process of its own), and any web part that imports anything but `web/sdk.ts`. If you need something the SDK lacks, propose adding it to the SDK.

## The `Channel` interface

### Required

| Field | Type | Meaning |
|---|---|---|
| `id` | `string` | See above. |
| `label` | `string` | Name on the dashboard and in events. |
| `appName` | `string` | How prompts name the platform: "`<appName>` private chat", "`<appName>` group". |
| `scenes` | `{primary?: boolean, alsoOn?: string[]}` | `primary: true`: a company scene can use this platform as its own. `alsoOn: ['<other channel id>']`: an extra entry into scenes of those platforms (tasks use that company's tools and material). |
| `start(space, config, ctx)` | `=> {stop?} \| void \| Promise<…>` | Connect one scene's bot. |
| `deliver(config, origin, outbox, files, roots)` | `=> Promise<string \| null>` | Send one outbox row; return the platform's message id. |
| `card(config, message?)` | `=> {configured, unconfigured?, problem?, idle?}` | The connection card's state. |
| `config` | `{secrets: string[], linked?: string[], save: 'bot' \| ((old, body) => any)}` | How the connection is stored. |

`description` (optional) is shown on the dashboard.

### Optional capabilities

| Field | Signature | How the kernel uses it |
|---|---|---|
| `react` | `(config, messageId, emoji?) => Promise<boolean>` | Reaction as the pick-up signal; small talk ("ok", "thanks") gets only a reaction, no model run. |
| `greet` | `(text, isOwner) => string \| null` | Without reactions: a canned reply to small talk (no model run), or `null` to stay silent. Not called when `react` exists. |
| `admit` | `(config, senderId) => boolean` | Only senders it admits may start work (the owner always may); others are recorded, not answered. |
| `typing` | `(config, origin) => void` | A "typing…" signal once a task is created. |
| `idempotentDelivery` | `boolean` | Sending the same outbox row twice never posts twice (for example a uuid per piece). Then a send without a definite answer is retried. |
| `threads` | `boolean` | Group replies attach to the asking message or its topic; otherwise a reply is a plain message to the chat. |
| `ownerDM` | `boolean` | Can message the owner directly by his platform id (company bots send him notices this way). |
| `globalGroups` | `boolean` | The platform has the owner's global-entry groups (supervisor bot). |
| `poll` | `({receive}) => Promise<void>` | Periodic catch-up for messages the platform does not push: first 15 s after start, then every `pollSeconds` (collaboration setting). `receive(space, config, m, x)` takes the scene and config explicitly. |
| `notes` | `(origin, {lender, fullMessages}) => string[]` | Platform rules added to the message prompt after the source line (for example "plain text only"). |
| `preload` | `(task, origin, home) => Promise<string[]>` | Download the request's files into the session's `/session/downloads` before the task starts; return the image paths. |
| `configView` | `(space, config, refresh) => Promise<Record<string, any>>` | Extra fields in `GET /api/config/:space/:kind` (for example a permission self-check). |
| `routes` | `(app: FastifyInstance) => void` | Dashboard routes (`127.0.0.1:18760`, login required, writes need a same-origin `Origin`), isolated like extension routes. |
| `tools` | `Record<name, {run(w, body), risk?(w, body), daily?}>` | Agent tools of the platform. See "Platform tools"; usually an extension tool is better. |

Channel-specific permission rules are not a field: call `defineCapabilities({...})` in the channel's module and ask with `must()` in its tools ([permissions.md](permissions.md#defining-your-own-capabilities)).

## Lifecycle

1. **Load** (`core/main.ts`): `loadChannels()`, then extensions, then harnesses.
2. **Routes**: after the kernel's dashboard routes, `routes(app)` in the channel's own scope. A clash or a throw fails only this channel (its routes answer 503).
3. **Start connections** (`startConnectors`, after the broker and task recovery): for every stored credential whose kind is a channel id, `restartConnectors(space, kind)`:
   - no credential, or `enabled` not true: not started;
   - else `await channel.start(space, config, ctx)` and keep the returned `stop`;
   - `start` throws: logged, an error event, the card shows "connection failed to start" (needs action), `/health` lists `connections` under `degraded`, and the next connection starts. The kernel does **not** retry; the mark clears when a later `start` succeeds.
4. **Configuration change**: when the dashboard saves or removes a connection, the old connection's `stop()` runs, then `start()` with the new configuration.
5. **Shutdown**: the process exits; `stop` is not called one by one. Do not rely on it for persistence.

`ctx` (type `ChannelContext`):

| Member | Meaning |
|---|---|
| `ctx.receive(m: Inbound, x: Received)` | Hand a received message to the pipeline. Resolves once the message is recorded and any task is created. |
| `ctx.status(text)` | Connection status: shown on the card and recorded as a `connection` event. No secrets. |

`start` may return synchronously or asynchronously. When the platform is unreachable, do **not** throw: report with `ctx.status('connection failed: …')` and reconnect with backoff yourself.

### `Inbound`: one received message

| Field | Meaning |
|---|---|
| `messageId` | The platform's message id. With `config.appId` it is the dedupe key: a message received twice is handled once. |
| `chatId` | Conversation id (a private chat needs a stable id too). |
| `senderId`, `senderName` | The sender. `senderId === config.ownerId` is the owner. |
| `senderType` | `'user'`; another bot or agent is `'app'` (subject to an hourly call budget, never treated as delegated member work). |
| `text` | Plain text. Write mentions as `@name` so the model can tell who is addressed. |
| `mentions` | Mentioned ids. In a group, Herald is addressed only when this contains the bot's own id (`x.self`). |
| `replyTo` | Platform id of the message this one replies to. The kernel matches it against `platform_message_id` of its outbox to recognise answers to approval requests and questions. |
| `threadId` | Topic id, or `null`. |
| `created` | ISO time. |
| `isPrivate` | A private chat. |
| `source` | `'event'` (pushed) or `'poll'` (caught up). |
| `backfill` | An old message caught up: recorded, never answered. |
| `system` | A platform notice (joined, renamed): never addresses Herald. |

`Received` (`core/channel.ts`): `self` (the bot's own id; required), `origin` (platform fields kept on the task's origin, such as attachments or the message time), `hasFiles` (a greeting with a file is not small talk), `recorded(row, fresh)` (called once the message is stored).

Herald is *addressed* by: a private chat, an @-mention of the bot, a reply to Herald's message, or a message in a topic Herald answered (without @-ing someone else). Group messages that are not addressed but name Herald or the owner (`profile.owner.nickname`, aliases) go to overheard rounds.

## The inbound pipeline (`receive` in `core/conversation/inbound.ts`)

Every channel shares it. After `ctx.receive`, in order:

| # | Step | Channel capability used |
|---|---|---|
| 1 | Drop messages without `messageId` or `chatId`; record into `chat_messages` (dedupe, addressed?); call `x.recorded` | `x.self` |
| 2 | Unaddressed group messages are buffered; after 90 s of quiet in the chat (5 min at most) they become one overheard round | |
| 3 | Duplicates, backfill and unaddressed messages stop here (except those naming Herald or the owner, which become overheard rounds) | |
| 4 | Allow-list: a non-owner sender `admit` refuses is recorded only | `admit` |
| 5 | The supervisor bot's private chat with the owner, and the owner's global-entry groups, run in the private scene | `globalGroups` |
| 6 | Append the raw message to `spaces/<scene>/archive/<date>.jsonl`; build the task origin | `x.origin` |
| 7 | Small talk: a reaction, else a canned reply or silence | `react` / `greet` |
| 8 | Replies to Herald's questions and work-approval requests go back to the task that asked | `replyTo` |
| 9 | The owner's answers to single-operation approvals (`批准 ab12cd` / `拒绝 ab12cd`, or a bare yes/no quoted under the request), to reply-button messages of extensions, and "approve" for requests waiting in this chat: recorded without a model run | `replyTo`, `react` |
| 10 | Owner chat commands (`/状态` status, `/新会话` new session, …) | |
| 11 | Hourly budget for other agents (`senderType: 'app'`) | `react` |
| 12 | Create the task: the owner → approved work; member work turned on → approved delegated work; `/任务 …` from others → work waiting for the owner; anything else → Q&A | `react`, `typing` |
| 13 | A request waiting for approval: started at once if a standing grant covers it, else the chat is told it was recorded and the owner is asked | `ownerDM` or the supervisor bot |

The task's origin, used for delivery and every permission decision afterwards:

```
{platform, configSpace, appId, senderId, senderName, senderType, chatId, messageId, threadId,
 isPrivate, globalGroup, isOwner, selfId, ...x.origin}
```

## Delivery: outbox and `deliver`

Every message Herald sends (final answers, `send_message`, notices, approval requests) goes into the `outbox` table first. `enqueue` runs the extensions' `outbound` rewrites and the outbound check:

| Status | Meaning |
|---|---|
| `pending` | Waiting to be delivered. |
| `silent` | The answer carried the silence marker; not sent. |
| `held` | The outbound check stopped it (internal details, secrets, another company's names); the text goes to the owner instead. |

`deliverOutbox()` (`core/conversation/connectors.ts`) runs every 3 seconds and on each enqueue; rows with `notBefore` wait until then. For each row:

1. A row left `sending` by a restart is treated as "no definite answer" (below).
2. Test tasks' messages, scheduled messages of cancelled tasks, rows whose connection was removed, changed `appId`, was disabled, or lost its global-group permission → `blocked`.
3. The task read material the destination's audience may not see → sent to the owner instead; the original chat gets a short note.
4. `channel.deliver(config, origin, outbox, files, roots)`:
   - returns an id → stored as `platform_message_id`, status `sent`;
   - throws an error made by `refused(message)` (the platform answered and refused: wrong receiver, no permission, content rejected) → `failed`, no retry;
   - throws anything else (no definite answer): with `idempotentDelivery`, retried after 30 s, 2 min and 10 min within 50 minutes of the first try; without it → `unknown`, never retried (to avoid double posts). Both record a `delivery` event; when an answer to the asker was not delivered, the owner gets a note.

Parameters of `deliver`:

| Parameter | Meaning |
|---|---|
| `config` | This scene's connection configuration (unsealed). |
| `origin` | Where to: `chatId`; `messageId` (the message to reply to; `null` for a new message); `threadId` / `inThread` (threads); `isPrivate`. |
| `outbox` | The row: `body` (the complete plain text), `kind` (`result`, `notice`, `message`, `approval`, `opapproval`, `ask`, or an extension's choice kind), `ref`, `task_id`, `rich` (JSON `RichMessage`, for platforms that can show cards); `choicesOf(outbox)` gives the replies that can be drawn as buttons, `choiceState(outbox)` whether the request behind them is still open. |
| `files` | Attachments `{path, name}[]`. |
| `roots` | The sending task's folders. **Read attachments only with `readFileIn(roots, path, maxBytes)`**: it refuses paths outside them and symlinks. |

Notes:

- **Return the platform's message id.** When the owner quotes Herald's message and replies "approve", the kernel finds the request by this id. Without an id (`null`), only the code form (`批准 <code>`) works.
- **The owner's DM**: when there is no supervisor bot, messages to the owner have `origin = {chatId: null, openId: <ownerId>, ownerDM: true}`. Send them by `openId` if the platform can; otherwise throw `refused(…)` and do not declare `ownerDM`.
- An attachment that cannot be read must not fail the whole message: append the names of the files that were not sent.
- Platform reply windows and length limits are the channel's job.
- `RichMessage = {title, tone?: 'info' | 'decide' | 'done' | 'fail' | 'warn', lines?, fields?: {label, value}[], more?: {title, lines}, links?: {label, url}[], note?}`. `body` always carries the full text; show `rich` only to people.

## Credentials and configuration

A scene's connection is stored as `credential(<scene id>, <channel id>)`, sealed with the master key.

| `config` field | Meaning |
|---|---|
| `secrets` | Write-only field names: `GET /api/config/:space/:kind` never returns them, only lists them in `saved`. |
| `linked` | Other credential kinds removed together with this connection (for example a user authorisation of the app). |
| `save: 'bot'` | The shared bot form: `appId`, `appSecret`, `ownerId`, `privateChatId`, `listenChats`, `supervisor`, `enabled`. An empty `appSecret` keeps the stored one; changing `appId` requires a new secret. Use `secrets: ['appSecret']`. |
| `save: (old, body) => next` | Your own validation: return the configuration to store, throw an error with a 4xx `statusCode` to refuse. Keeping a stored secret when the field is empty is up to you. |

Fields the kernel reads from every configuration (your own `save` must provide them):

| Field | Used for |
|---|---|
| `enabled` | Start the connection and deliver only when true. |
| `appId` | The bot's identity: message dedupe, "was the bot replaced" in the outbox. Use a stable value if the platform has none. |
| `ownerId` | The owner's id on the platform: recognise him, DM him. |
| `privateChatId` | The owner's private chat with the bot (required for a supervisor bot). |

## Dashboard part

- `web/index.tsx` default-exports `{connectors: {<id>: Component}}` (the same `ExtensionWeb` shape as extensions). The component gets `{space}` and reads and writes with `api.config(space, id)`, `api.saveConfig(space, id, body)`, `api.revokeConfig(space, id)`, inside a `ConnectorCard`. Import only from `web/sdk.ts`. Channel and harness web parts are collected at build time (`pnpm build`) and type-checked by `scripts/check`.
- `card(config, message)` decides the card state: `configured: false` shows `unconfigured`; a non-empty `problem` shows "needs action"; else `message || idle`. `message` is the last `ctx.status`.
- `scenes.primary`: the dashboard's New scene dialog lists every loaded channel of this kind (`platforms` in `/api/state`, showing `appName`; `description` on hover). The API is `POST /api/spaces {"name", "platform": "<id>"}`.
- `scenes.alsoOn`: the card appears in company scenes of those platforms too.

## Platform tools

A channel may bring agent tools (calls arrive as `POST /tool {tool: <name>, …}`). Limits today:

- They are **not in the MCP tool list** unless the kernel's `prompts/tools.mjs` describes them (a kernel change). The container shell can still call `echo '{…}' | herald-tool <name>`.
- The kernel does only two things: when `risk(w, body)` returns anything but `'read'`, the call is recorded as a write (once per task and arguments); and for delegated member work, a non-`daily` write requires `tool.write`. Everything else must be checked in `run` with `must()`.

So, unless the tool needs the channel's internal state, write an extension tool instead: it is listed in MCP automatically and gets `audience` and `mutating`.

## `notes.mjs`

A convention, not a kernel hook: `channel.ts` imports `notes` from `./notes.mjs` and sets `notes` on the channel. Keep it to platform rules the model must follow (reply windows, plain text only, size limits, how mentions work). It may import `AGENT` and `OWNER` from the SDK; never hard-code a deployment's names.

```js
// channels/webchat/notes.mjs
export const notes = (origin, {lender, fullMessages}) => [
 'Web Chat: plain text only, no Markdown; messages over 4000 characters are cut.',
];
```

## Failures and limits

| Situation | Kernel behaviour | What you do |
|---|---|---|
| The platform is unreachable | — | `ctx.status('connection failed: …')`, back off and reconnect; never throw from `start`. |
| `deliver` throws `refused(…)` | Row `failed`, no retry, `delivery` event | Use it when the platform clearly refused. |
| `deliver` throws anything else | Retried with `idempotentDelivery`, else `unknown`; `delivery` event | Throw only when the message was not sent or you cannot tell; no secrets in the message. |
| `poll` throws | An error event; the next round continues | One failing chat must not stop the round. |
| `ctx.receive` throws | Your caller catches it | Wrap it; answer the platform with an error status. |
| A sender `admit` refuses | Recorded only, a `collab` event | — |
| The same message pushed twice | Deduped by `appId` + `messageId` | Keep `messageId` stable. |

## Example: a generic HTTP chat channel (webchat)

The platform POSTs each message to a local port the channel opens; Herald POSTs replies to the platform's callback URL; both sides use a shared secret. (The channel opens its own port because the dashboard server has no public inbound path for channels: non-API writes there need a same-origin `Origin`. Long connections, polling, or a port of your own behind the reverse proxy are the existing patterns.)

`channels/webchat/channel.json`:

```json
{"name": "webchat", "version": "0.1.0", "description": "Generic HTTP chat channel: messages POSTed in, replies POSTed to a callback.", "herald": ">=0.1 <1", "license": "AGPL-3.0-only"}
```

`channels/webchat/channel.ts`:

```ts
import {createServer, type Server} from 'node:http';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {defineChannel, event, now, readFileIn, refused} from '../../core/sdk.ts';
import type {Inbound} from '../../core/sdk.ts';
import {notes} from './notes.mjs';

const MAX_BODY = 1024 * 1024;
const MAX_FILE = 10 * 1024 * 1024;

const configSchema = z.object({
 appId: z.string().trim().min(1).max(100).optional(),
 port: z.number().int().min(1024).max(65535).optional(),
 callbackUrl: z.string().url().optional(),
 secret: z.string().max(200).optional(),
 ownerId: z.string().trim().max(200).optional(),
 enabled: z.boolean().optional(),
}).strict();

const inboundSchema = z.object({
 messageId: z.string().min(1).max(200),
 chatId: z.string().min(1).max(200),
 senderId: z.string().min(1).max(200),
 senderName: z.string().max(100).default(''),
 text: z.string().max(20000),
 isPrivate: z.boolean().default(true),
 mentions: z.array(z.string()).max(50).default([]),
 replyTo: z.string().max(200).nullable().default(null),
});

export default defineChannel({
 id: 'webchat',
 label: 'Web Chat',
 appName: 'Web Chat',
 description: 'Generic HTTP chat channel (example).',
 scenes: {primary: true},
 notes,

 start(space, c, ctx) {
  if (!c.port || !c.secret) return;
  const server: Server = createServer((req, res) => {
   if (req.method !== 'POST' || req.url !== '/inbound') {
    res.writeHead(404).end();
    return;
   }
   if (req.headers.authorization !== `Bearer ${c.secret}`) {
    res.writeHead(401).end();
    return;
   }
   let raw = '';
   req.on('data', b => {
    raw += b;
    if (raw.length > MAX_BODY) req.destroy();
   });
   req.on('end', async () => {
    try {
     const p = inboundSchema.parse(JSON.parse(raw));
     const m: Inbound = {...p, senderType: 'user', threadId: null, created: now(), source: 'event'};
     // In a group, Herald is addressed when mentions contains the bot's own id (self).
     await ctx.receive(m, {self: c.appId});
     res.writeHead(200, {'content-type': 'application/json'}).end('{"ok":true}');
    } catch (e: any) {
     res.writeHead(400, {'content-type': 'application/json'}).end(JSON.stringify({error: String(e?.message || e).slice(0, 200)}));
    }
   });
  });
  server.on('error', e => ctx.status(`listen failed: ${String(e.message).slice(0, 100)}`));
  server.listen(c.port, '127.0.0.1', () => ctx.status('connected'));
  return {stop: () => server.close()};
 },

 async deliver(c, origin, outbox, files, roots) {
  // This platform has no DM by user id: refuse the owner-DM form instead of failing silently.
  if (!origin.chatId) throw refused('Web Chat cannot message a user directly');
  const sent: {name: string, base64: string}[] = [];
  const failed: string[] = [];
  for (const f of files) {
   try {
    sent.push({name: f.name, base64: readFileIn(roots, f.path, MAX_FILE).toString('base64')});
   } catch (e: any) {
    failed.push(`${f.name} (${String(e?.message || e).slice(0, 80)})`);
   }
  }
  const text = failed.length ? `${outbox.body}\n\nNot attached: ${failed.join(', ')}` : outbox.body;
  const r = await fetch(c.callbackUrl, {
   method: 'POST',
   headers: {'content-type': 'application/json', authorization: `Bearer ${c.secret}`},
   body: JSON.stringify({chatId: origin.chatId, replyTo: origin.messageId || null, text, files: sent}),
   signal: AbortSignal.timeout(30000),
  });
  if (r.status === 400 || r.status === 403 || r.status === 404) throw refused(`callback refused: ${r.status}`);
  if (!r.ok) {
   // Status code only: never the secret or the body.
   event('delivery', `Web Chat callback answered ${r.status}`, origin.configSpace);
   throw new Error(`callback ${r.status}`);
  }
  const d: any = await r.json().catch(() => ({}));
  return String(d.messageId || randomUUID());
 },

 greet: (_text, isOwner) => isOwner ? 'Here.' : null,

 card: (c, message) => ({
  configured: !!c?.callbackUrl,
  unconfigured: 'No callback URL yet',
  problem: message && /failed/.test(message) ? message : '',
  idle: 'Enabled',
 }),

 config: {
  secrets: ['secret'],
  save(old, body) {
   const p = configSchema.parse(body);
   const next = {...old};
   for (const [k, v] of Object.entries(p)) {
    if (v === undefined) continue;
    if (k === 'secret' && v === '') continue;
    next[k] = v;
   }
   if (next.secret && String(next.secret).length < 16) throw Object.assign(new Error('secret: at least 16 characters'), {statusCode: 400});
   if (!next.appId || !next.port || !next.callbackUrl || !next.secret) {
    throw Object.assign(new Error('appId, port, callbackUrl and secret are required'), {statusCode: 400});
   }
   return next;
  },
 },
});
```

`channels/webchat/web/index.tsx` (the connection card):

```tsx
import { api, useApp, useAsync, Button, Checkbox, ErrorNote, Field, Loading, SecretField, secretSaved, useBusy, ConnectorCard, RevokeButton } from '../../../web/sdk';

function WebChatConnector({ space }: { space: string }) {
  const { run } = useApp();
  const { data: config, error, reload } = useAsync(() => api.config(space, 'webchat'), [space]);
  const [busy, wrap] = useBusy();
  if (error) return <ConnectorCard space={space} connector="webchat"><ErrorNote>{error}</ErrorNote></ConnectorCard>;
  if (!config) return <ConnectorCard space={space} connector="webchat"><Loading /></ConnectorCard>;
  return (
    <ConnectorCard space={space} connector="webchat" description="Messages are POSTed to a local port; replies go to the callback URL.">
      <form
        className="form"
        key={JSON.stringify(config)}
        onSubmit={e => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const body: Record<string, unknown> = {
            appId: String(f.get('appId') || '').trim(),
            port: Number(f.get('port')),
            callbackUrl: String(f.get('callbackUrl') || '').trim(),
            ownerId: String(f.get('ownerId') || '').trim(),
            enabled: f.get('enabled') === 'on',
          };
          const secret = String(f.get('secret') || '');
          if (secret) body.secret = secret;
          void wrap(async () => { if (await run(() => api.saveConfig(space, 'webchat', body), 'Saved')) reload(); });
        }}
      >
        <div className="form-grid">
          <Field label="Bot ID"><input name="appId" required defaultValue={String(config.appId || '')} /></Field>
          <Field label="Port"><input name="port" type="number" required defaultValue={String(config.port || '')} /></Field>
          <Field label="Callback URL" wide><input name="callbackUrl" required defaultValue={String(config.callbackUrl || '')} /></Field>
          <SecretField name="secret" label="Shared secret" saved={secretSaved(config, 'secret')} />
          <Field label="Owner's ID on the platform"><input name="ownerId" defaultValue={String(config.ownerId || '')} /></Field>
        </div>
        <Checkbox name="enabled" label="Enabled" defaultChecked={!!config.enabled} />
        <div className="button-row">
          <Button type="submit" busy={busy}>Save</Button>
          {config.configured && <RevokeButton space={space} kind="webchat" onDone={reload} />}
        </div>
      </form>
    </ConnectorCard>
  );
}

export default { connectors: { webchat: WebChatConnector } };
```

### Running it locally

Start a service on a temporary data directory ([development.md](development.md#running-the-service-locally)) and get a dashboard session cookie, then:

```sh
O=(-H "Origin: http://127.0.0.1:18760" -H "Cookie: herald=$COOKIE" -H 'content-type: application/json')
# 1. a company scene whose platform is webchat
curl -s "${O[@]}" -X POST http://127.0.0.1:18760/api/spaces -d '{"name":"Demo","platform":"webchat"}'
# → {"id":"co-xxxxxxxx"}
# 2. save the connection (the kernel starts it at once)
curl -s "${O[@]}" -X PUT http://127.0.0.1:18760/api/config/co-xxxxxxxx/webchat \
  -d '{"appId":"bot-1","port":18790,"callbackUrl":"http://127.0.0.1:18791/reply","secret":"0123456789abcdef0123","ownerId":"u-owner","enabled":true}'
# 3. a message from the owner
curl -s -H 'authorization: Bearer 0123456789abcdef0123' -H 'content-type: application/json' \
  http://127.0.0.1:18790/inbound -d '{"messageId":"m1","chatId":"c-owner","senderId":"u-owner","senderName":"Alex","text":"hi"}'
```

A small local server on port 18791 that prints what it receives and answers `{"messageId": "…"}` plays the platform. The owner's "hi" gets `greet`'s canned reply; a real request from the owner creates an approved `work` task; someone else's message creates a `qa` task. `GET /api/config/...` does not contain `secret`, only `"saved": ["secret"]`.

## Checklist

- [ ] `channel.json` `name` and `version` correct; `id` equals the folder name; `herald` range set.
- [ ] `start` never throws; status goes through `ctx.status` without secrets; reconnects with backoff.
- [ ] `deliver` returns the platform's message id; reads attachments only through `readFileIn(roots, …)`; throws `refused(…)` for definite refusals; declares `idempotentDelivery` only if a repeat cannot post twice.
- [ ] The owner-DM form (`chatId: null`, `openId`) is handled, or `ownerDM` is not declared.
- [ ] Secret fields are in `config.secrets`; a custom `save` validates input and keeps stored secrets when a field is empty.
- [ ] `web/index.tsx` exists and imports only `web/sdk.ts`; `scripts/check` prints `check: OK`.
- [ ] Platform tools, if any, check permissions in `run` with `must()` and report `risk()` honestly.
