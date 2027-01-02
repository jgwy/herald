# HTTP client

Herald exposes a versioned JSON API for applications with a signed-in user. It uses the same sessions, personal language settings, workspace visibility and owner decisions as the dashboard. A client never submits its own role, authority or origin. Feature names indicate protocol support. Each operation checks current access independently.

## Install

Generate the dependency-free ESM package from a host checkout with its development dependencies installed. In a separate project, install the resulting archive with `npm install /path/to/herald-client-<version>.tgz`. TypeScript declarations are included.

```sh
node scripts/client.mjs pack ./packages
```

Browsers use a same-origin HttpOnly session. Native clients supply a Fetch-compatible transport with a per-user cookie jar established through the host sign-in flow. Use HTTPS, trust only the configured service origin, refuse redirects and include that origin in the Origin header on writes. The SDK sets this header for non-browser transports. Keep cookies out of application logs and browser storage. Calls do not retry automatically. A caller can supply an AbortSignal to bound a sequence of requests.

```ts
import {createClient} from '@herald/client'

const api = createClient(location.origin, {locale: 'en'})
const session = await api.session()
const {threads} = await api.threads()
const thread = threads.find(t => t.canWrite)
if (thread) {
  const sent = await api.send(thread.id, {text: 'Summarize the notes', mode: 'qa'})
  console.log(sent.taskId)
}
```

## Protocol v1

Prefix every path with `/api/v1`. Use JSON request bodies and URL-encoded query values. The server returns Content-Language. A saved account preference takes priority over Accept-Language.

| Method and path | Client call and data |
|---|---|
| GET /session | session() returns apiVersion, version, features, user, locale, readableSpaces and writableSpaces |
| GET /threads, POST /threads | threads() or createThread({spaceId, title, shared}). Shared threads require an eligible team workspace |
| GET /threads/:id/messages | messages(id, limit) returns recent text in chronological order. Limit 10–120 |
| POST /threads/:id/messages | send(id, {text, mode, newSession, silent}) returns the task ID and coalescing status |
| GET /tasks | tasks({space, filter, q}) lists summaries. Pass both before and id from next to fetch older results |
| GET /tasks/:id | task(id) returns status and a result preview of up to 300 characters |
| POST /tasks | submit({spaceId, title, prompt, mode, silent}) returns id and awaitingApproval. Mode is qa or work |
| POST /tasks/:id/actions | control(id, action) sends an object with action set to pause, resume or cancel |
| GET /decisions, GET /decisions/:kind/:id | decisions({spaceId, limit, before}) lists pending owner requests. Supply next unchanged as before. decision({kind, id}) reads details |
| POST /decisions | decide({kind, id, action, requestId}) approves or rejects a task or operation. For a question, use action answer and include answer |
| GET /events | events({spaceId, after, limit}) returns items, cursor and hasMore. Limit 1–100 |

Use the exact kind and ID from a pending request. After explicit confirmation send one of `approve`, `reject` or `answer`. Generate a unique requestId per decision. If a receipt is lost, resend the same payload with the same requestId. For task and chat submissions with uncertain results, reconcile state before submitting again.

## Skip a completion message

For a single task or private chat request, the owner can set `silent: true`. The result stays on the dashboard. Approval requests, questions and alerts for blocked tasks still arrive.

```ts
await api.send(thread.id, {text: 'Summarize the notes', silent: true})
await api.submit({spaceId, title: 'Weekly report', prompt: 'Draft the report', silent: true})
```

A merged follow-up, replacement run or redelivered follow-up keeps the opt-out. A separate task follows the [dashboard preference](configuration.md) again. Member and shared requests keep their existing approval rules and ignore this option.

The host SDK accepts the same field in `webChat.sendMessage` and `teamTasks.submit`. Dashboard clients can also pass it to `POST /api/tasks`, `POST /api/chat/threads/:id/messages` or its `/send` alias.

## Resuming events

Persist the opaque cursor per instance, user and workspace after processing a page. Deduplicate by event ID. Pass the cursor as after, drain while hasMore is true and back off between polls. A retained cursor expires when the history window advances. On HTTP 410 reload the task list and start without after. The host limits the facts returned to the caller's current permissions.

The HTTP error body contains code and localized error text. The client throws HeraldError with status, code and message. Handle 401 by signing in, 403 by refreshing access, 404 TASK_NOT_FOUND by discarding a missing or inaccessible task, 409 by refreshing the affected state and 410 EVENT_CURSOR_EXPIRED by resynchronizing. Malformed event cursors return 400 INVALID_EVENT_QUERY. Never parse translated messages for control flow.

## Recovering a work indicator

With `tasks.activity`, use `taskEvents.activity(actor,{spaceId})` or `client.activity(spaceId)` (GET `/api/v1/activity?spaceId=...`). A single snapshot returns counts of visible running and queued tasks plus an event cursor. Resume with `after: snapshot.cursor`. Refresh the counts when relevant events arrive, permissions change or a cursor expires. A completion can overlap another running task. These are task counts, not user presence. No task payload is returned.
