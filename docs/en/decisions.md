# Owner decisions

Server extensions can use `decisions` from `@herald/sdk` to list pending items, inspect a request and submit a decision. Include `team.decisions` in `extension.json` under `requiresSdk`.

## Identity and access

Resolve the current account from the authenticated server request. Device adapters verify device identity, binding, revocation and session expiry. Resolve the caller on every request. Never accept an actor, role or workspace list from the body. The SDK rechecks the account, owner role and workspace read and write permissions, including on retries. A previously narrowed actor keeps that restriction.

```ts
import {decisions, defineExtension, requireRole, type DecisionInput} from '@herald/sdk';

export default defineExtension({
  routes(app) {
    app.get('/api/review/pending', async req =>
      decisions.list(requireRole(req, ['owner']), {limit: 20}));
    app.post<{Body: DecisionInput}>('/api/review/submit', async req =>
      decisions.submit(requireRole(req, ['owner']), req.body));
  },
});
```

## Display and confirmation

`decisions.list(actor, {spaceId?, limit?, before?})` returns `{items, next}` in descending creation order. The default page size is 40, with a range of 1 to 100. Pass the returned `next` object unchanged as `before` until it is `null`. Each item contains `kind`, `id`, `taskId`, `spaceId`, `title`, `created`, `summary` and `tool`. The list preview is limited to 600 characters.

Before asking for confirmation, read the full stored text with `decisions.get(actor, {kind, id})`. Show the task, workspace, tool and exact action. When the original operation summary was clipped, verify the full target and parameters before proceeding. Leave an ambiguous request pending. Preserve user text, localize button labels and send stable identifiers to the SDK.

| kind | action | Effect |
|---|---|---|
| `task` | `approve` or `reject` | Approve the current request and record the approver, or decline and cancel it. The task retains its original mode and source. |
| `operation` | `approve` or `reject` | Decide the specified operation. The tool, argument fingerprint, expiry and single-use checks remain in force. An ended run can receive the usual continuation. |
| `question` | `answer` plus an `answer` string | Save the reply and preserve the original authority. A reply such as “approve” remains plain text. |

Custom cards use their own `ChoiceKind` or form callbacks. Supply the full `kind` and `id` for each item. Prefix matches and implicit approvals are unsupported. Refresh the list after a change.

## Retries and audit

Generate one `requestId` when the user explicitly decides, for example a UUID. The key accepts 1 to 128 ASCII letters, digits, underscores, hyphens, periods or colons. The server validates the entire input. Answers must contain 1 to 10,000 characters after trimming.

```ts
const receipt = decisions.submit(actor, {
  kind: 'operation', id: item.id, action: 'reject', requestId,
});
```

To retry, send the same input and original `requestId` under the same account. While the task is retained, a retry returns the original receipt containing `actorId`, `requestId`, `taskId`, `kind`, `id`, `action` and `decidedAt`. A receipt records the decision at that time. Check task status separately for the outcome. The receipt commits with the decision, omits the answer text and is deleted with the task.

Invalid parameters return 400. Authentication and permission errors return 401 or 403. An unavailable detail returns 404. A stale submission or a request key reused for a different decision returns 409. Refresh pending items on conflict and let the user choose again.
