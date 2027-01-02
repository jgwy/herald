# MCP request sources

The host selects external MCP servers at task start. An entry must pass its enabled, audience, source, workspace and transport checks. The same rules apply to managed servers, `config/mcp.json` and the `mcpServers(task)` extension hook. A managed entry shadows a same-name file or extension entry, even when disabled or excluded. A file entry takes precedence over an extension.

## Choosing a source

Omitting `sources` allows ordinary requests within the server's audience and workspaces. **Webhooks always require an exact source grant.** Older servers with `audience: ["member"]` remain available to ordinary member tasks. Existing webhook integrations must declare the specific receiver they serve. Extensions relying on this behavior should require `mcp.sources` in their manifest.

| Source | Origin |
|---|---|
| `chat` | Chat channels |
| `web` | Web chat |
| `dashboard` | Tasks created in the dashboard |
| `cli` | CLI requests |
| `system` | Internal jobs |
| `hook:desk` | The desk extension's webhook without a connection ID |
| `hook:desk:west` | Only the west connection of desk |

Choose one or more source IDs. Webhook source IDs also require `member` in the audience. Multiple connections must have distinct IDs. Use 1–80 lowercase letters, digits, underscores, dots or hyphens for each ID and start with a letter or digit. There are no wildcards. A malformed or empty list is rejected on save and disables a file or extension entry. Overheard and distillation tasks never receive these servers. Guest access requires a current CLI member account. References to private credentials are restricted to the owner.

## Example

An extension verifies a delivery against its configured west receiver, then uses `hookOrigin('desk', {id: senderId}, deliveryId, 'west')` to create the task origin. Derive the connection ID from the verified receiver. The following configuration grants that connection a dedicated server in one workspace.

```json
{
  "servers": {
    "desk-west": {
      "url": "https://tools.example.org/mcp",
      "audience": ["member"],
      "sources": ["hook:desk:west"],
      "spaces": ["support"]
    }
  }
}
```

In the MCP editor select Members, clear the other sources and enter `desk:west` in Webhook IDs. A JSON import requires an explicit webhook grant in the import options. Updating existing entries by import preserves their access settings. For extensions, check the task's connection binding before resolving a scoped credential. Keep long-lived credentials in the host. The harness calls external servers directly, so enforce action and recipient restrictions on the server or use a brokered extension tool.

New attempts resolve the registry again. Managed edits invalidate the cache immediately. File entries refresh within one minute. Revoke an active token at its provider if running clients must lose access immediately.
