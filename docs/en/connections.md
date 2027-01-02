[简体中文](../zh/connections.md)

# Scoped external connections

Use `externalConnections` when a trusted server extension receives requests from a paired device or an external service. Declare `connections.scoped` in `requiresSdk`. Use the [client API](client.md) for signed-in dashboard users.

## Bind one conversation

An instance owner grants access in an authenticated extension route. The adapter verifies the remote peer and controls the receiver, space, capabilities and lifetime. Keep the returned reference in the adapter. It identifies a binding and carries no proof of identity. Never accept an entire reference, actor, capability list or task origin from a remote request.

```ts
import {externalConnections as connections, type Actor, type ConnectionRef} from '@herald/sdk';

function pair(owner: Actor, verifiedPeer: string, thread: string) {
  return connections.bind(owner, {
    extension: 'review', connection: 'inbox', senderId: verifiedPeer,
    conversation: thread, spaceId: 'private',
    expiresAt: Date.now() + 3600000,
  });
}

async function ask(ref: ConnectionRef, requestId: string, prompt: string) {
  return connections.submit(ref, {
    requestId, title: 'Review', prompt, locale: 'en', replyLocale: 'en',
  });
}
```

1. Authenticate every incoming request and poll. Look up the stored binding by verified extension, receiver, peer and conversation. Use a separate binding for each privacy boundary. Bindings have distinct sessions and workspaces, even for the same sender.
2. Use a stable request ID. Repeating a request while its task is retained returns the same task ID. Changing its title, prompt or language under the same ID returns HTTP 409 with code `CONNECTION_REQUEST_CONFLICT`.
3. Call `connections.get(ref, taskId)` to obtain `id`, `status` and, on completion, `result`. Deliver the result only to this authenticated conversation. The adapter manages delivery receipts and retries.
4. Call `await connections.revoke(owner, ref.bindingId)` to stop unfinished tasks and revoke result access. Revoke the old binding before replacing it. Expiry uses epoch milliseconds. The host checks access at dispatch, on broker calls and before releasing results. Expiry prevents further calls but does not undo work already performed.

## Least privilege

The default is `mode: 'qa'` with an isolated session, a read-only workspace, no knowledge library and no extension tools. The task is a hook request with no owner seat. It cannot send chat messages, access other sessions, update memory, obtain external MCP credentials or request elevated work. The host retains task records for owner oversight. It excludes these conversations from automatic episode recording and distillation.

A grant may select `knowledge: 'shared'` for the shared library, `mode: 'work'` for a writable isolated workspace, or list specific `tools` declared as `hookOnly` by the receiving extension. Each opt-in is independent. Tools must derive the destination from authenticated task metadata and validate authorization again before any external side effect. Never let a model choose a recipient for a scoped response. In-process extensions are trusted code with host privileges.

Use `INVALID_CONNECTION` (400) for invalid input and `CONNECTION_UNAVAILABLE` (403) for an unavailable binding or inaccessible result. Check the code independently of the translated message. After access is lost, require a new owner-authorized binding.
