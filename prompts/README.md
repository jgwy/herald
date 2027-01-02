# Prompts

Everything a model sees, by **when** it sees it. Files in this folder hold the text. The code that fills in data
(who asks, which chat, what was read) lives next to its data and calls these functions. `index.mjs` re-exports all of
them. For terms such as role, audience and implicit requests, see [Concepts](../docs/en/concepts.md).

Where to start: to change what the model is always told, edit `system.mjs`; for something it must do on every message,
edit `turn.mjs`; for a how-to it reads on demand, edit or add a guide (rules at the end).

The text here is Herald's neutral default. A deployment changes what its agent is told through `config/persona.md`,
`config/library/<id>.md` and extension prompt hooks, not by editing these files.

| Category | When | File | Assembled by |
|---|---|---|---|
| System prompt | once per session (kept for the session, so the prompt cache survives) | `system.mjs` (`systemFor`) | each harness runner / driver |
| Rule updates | when rules changed since the session started | `session.mjs` (`sessionSystem`, `updateNote`) | harness runners / driver |
| Turn notes: who asks | every message | `turn.mjs` (`turnNote`) | `core/tasks/scheduler.ts` |
| Turn notes: the message | every message: source, chat context, platform rules, siblings, permission, receipt, grounding | `turn.mjs` (`messageNotes`, `GROUND`) | `core/conversation/conversation.ts` (`buildPrompt`) |
| Hand-over | a fresh native session may receive the latest eligible exchange | `turn.mjs` (`messageNotes.handoff`) | `core/conversation/conversation.ts` (`handoff`) |
| Reminders | a chat task silent for 30 s / 8 min | `turn.mjs` (`messageNotes.receiptReminder`) | `core/conversation/conversation.ts` (`receiptReminder`), injected by the broker (`core/broker/runtime.ts`) |
| Tool descriptions | listed by every harness's MCP server | `tools.mjs` (`coreTools`, `webSearchTool`, `ORDER`) | `core/mcp/server.mjs` (+ extension tools from the broker) |
| Guides | on demand (`read_guide`), by audience | `guides/*.md` | `core/knowledge/library.ts` |
| Permission answers | when a capability is refused | `core/access/policy.ts` (`CAPABILITIES[].check`) | `can()` / `must()` |

Not in this folder, by design — each belongs to the component that owns it:

- **Harness notes** (`harnesses/<id>/notes.mjs`): what a harness adds after the rules (its tool names, its style section).
- **Takeover note** (`core/harness-failover.ts`): a reminder to inspect the workspace and operation receipts before repeating work, with any applicable extension notes.
- **Extension prompts** (`extensions/<id>/`, the `prompt` hooks and `library/*.md` guides).
- **Deployment text** (`config/persona.md`, `config/library/<id>.md` replacing a core guide) and the owner's standing
  rules (settings `ownerRules`, set by owner_config).

Order of the system prompt: `system.mjs` base → extension `prompt.system` (or `prompt.guest` for CLI members) →
`config/persona.md` → the owner's rules → the harness's notes.

Rules for changing prompts:

1. Text that stays for a whole session goes in the system prompt; anything that depends on the message goes in turn
   notes (the system prompt must not change between turns).
2. `system.mjs`, `turn.mjs`, `session.mjs` and `tools.mjs` run inside task containers too: keep their host dependencies limited to
   `core/profile.mjs`.

## Language selection

The worker loads the English or Simplified Chinese prompt modules using the task locale.
A supported `replyLocale` selects the language for replies and progress updates independently.
With automatic replies, the sender’s current request determines the language and
`profile.language` supplies the fallback. Keep the preference in the per-turn note so
resumed sessions pick up changes. Keep MCP tool definitions in `tools.mjs` because the
MCP process mounts this file separately.
