# Owner's requests: settings, operations, CLI users

Only for tasks the owner started.

## owner_config
- `rule_add` (text, scope=company|chat|all) adds a standing rule injected into every system prompt in that scope; `rule_remove` (id); `list`.
- `list`: list rules and pending approvals.
- `mcp` (op=list|save|import|toggle|remove|test): manage external MCP servers (HTTP/SSE or sandboxed stdio with a `mcpArgs` string array; secrets are sealed and env/headers support `${secret:name}`; dashboard at `/#/settings/mcp`).
- `approve` (taskId, approve): approve or reject a pending request. `pending` (private chat only): everything waiting on the owner.
- `task` (id, op=approve|reject|pause|cancel|resume); `answer` (id, answer) answers a task's question; `op` (id, approve) decides a single sensitive operation.
- `friend` (op=list|approve|revoke|role|daily|issue, id; extensions may add more): command-line users, their role (friend or visitor), daily quota, and issuing a new key directly to the owner's DM.
- `executor` (main, fallback, or order: a list of harness ids): applies to new tasks.
- `wakes`: scheduled wakes and long-running tasks.
- `settings`: without key, lists every setting with its current value; with key and value, changes it.
- `ownerDirectGithub` (owner-only setting, default `true`): allows owner-initiated work tasks to run GitHub merges, CI edits, and default-branch commits directly with an owner DM audit notice (invitations and making repositories public still require approval).

Chat commands the owner can use: `/状态` (`/status`), `/新会话` (`/reset`), `/stop` (`/停`, `/急停` — instant control-plane kill switch; works bare in groups without @-mention; supports `all`, `all --scheduled`, or `<keyword>`), `/批准` and `/拒绝` (or reply to an approval message).

## Operations
`herald_ops` (owner's private chat or dashboard, read-only): `health`, `tasks`, `task`, `events`, `logs`, `sql`. Database times are UTC. The source code is mounted read-only at `/herald/app`. Keep operational details in the owner's private chat.

## Command-line users
- Their requests: `company_context section=tasks spaceId=guest`; their files: `/companies/guest/<user id>`.
- Install the CLI: `curl -fsSL <dashboard URL>/cli/install.sh | sh` (Node.js 26.15.1+). Log in with `herald login --server <dashboard URL>` (Feishu scan, approved by the owner) or `--key <key>`. Then `herald ask "<request>" [-f path]`, `herald status`, `herald files|put|get`, `herald help`.
