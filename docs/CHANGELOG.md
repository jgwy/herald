# Changelog

**English** | [简体中文](CHANGELOG.zh-CN.md)

## 0.2.4 - 2027-01-02

### Added

- Run `npm run init` to create the configuration, extension and skill directories. Running it again keeps existing files.
- Set `scheduler.startPool.maxWorkers` to cap the total number of running workers across instances on one machine. Containers that survive a service restart still count toward the limit.
- When the local machine is full, a [worker placement extension](en/operations.md) can send eligible tasks to another machine through the SDK’s `workerPlacement` interface. After a disconnect, Herald checks the original node before starting another attempt.
- Declare `cli.mjs` and `cli.owner.mjs` separately in `assets` to include those commands in the extension you ship with `herald-dev build`.
- Owners can turn off completion notifications for dashboard tasks or mute a single task. Its result stays on the dashboard.
- Added Traditional Chinese for Hong Kong and Taiwan to the dashboard and CLI.
- The website remembers your light or dark theme. The shorter homepage links to deployment, SDK development and upgrade checks. You can jump to a specific version in the changelog.

### Fixed

- Fixed Feishu replies leaving a thread when the second message replies to a different participant. Long card buttons now wrap on mobile.
- Fixed the dashboard settings search field overflowing on narrow screens. Dropdown menus support keyboard navigation and follow the active theme.
- Fixed resumed downloads combining parts of two different files with the same name.
- Fixed a permission check that could return the result of an in-flight query after access was revoked.
- Fixed a worker image permission issue that prevented the CLI from reading its configuration on some Docker builds. Rebuild the worker image if you were affected.

### Other

- **Refactored the project layout.** In build scripts, replace `image/Dockerfile` with `deploy/worker/Dockerfile`. Scripts that launch the MCP server directly should use `core/mcp/server.mjs` in place of `mcp/server.mjs`. Sample extensions moved to `examples/`. Keep your own extensions in `extensions/`.
- **Refactored host maintenance.** Community installations retain manual upgrades, backup and restore. Move tasks that let an agent edit, deploy or roll back the host application to your own deployment process.
- **Refactored extension installation.** Administrators now build and deploy extensions. Previously approved extensions still load after fingerprint verification. Replace chat-based installation, trial runs and saved scripts with [SDK builds and deployment](en/extensions.md#14-self-installed-extensions).
- **Refactored memory retrieval.** Herald filters results by audience, then ranks matches by keyword coverage and title. A request can include up to five task summaries and three library references. Use `recall` or `knowledge` to read the full records.
- **Refactored session handoff.** A fresh session can pick up the most recent eligible exchange from the same conversation within the past day. Idle time alone no longer triggers rotation or compaction. Context limits still apply. Use `/reset` to start fresh.
- **Review knowledge maintenance before upgrading.** Applications that rely on automatic group profiles, agent notes or background summaries now need to provide those workflows. Use `remember` to save confirmed decisions.
- Task startup errors now tell you whether an attachment, prompt, container or harness failed.

## 0.2.3 - 2026-12-31

### Added

- Build extensions in your own repository. Install `@herald/dev`, run `herald-dev init team-portal` and use `check`, `test` and `build` to package your extension. [Start in an empty directory](en/devkit.md)
- Use [`@herald/client`](en/client.md) to send messages, submit tasks, follow progress and handle approvals in your own app. Each operation checks the signed-in user’s permissions.
- Load only the channels, extensions and harnesses you need. You can disable the dashboard or CLI and limit simultaneous worker starts across instances on one machine.
- Webhook retries can now return the original task ID. Enable `hooks.deduplicate` for authenticated Q&A requests. Reusing a delivery ID with different content returns `409`.
- Extensions can close private cards they sent using a delivery receipt, so users can see which requests have already been handled.
- The SDK reports separate format versions for databases, backups and component manifests. Existing backups remain readable.

### Fixed

- The dashboard rechecks permissions before returning batched updates so earlier requests cannot show data after access changes.

### Other

- Queues of long prompts use less memory.
- Guest workspaces now have a 10 GiB limit. If you’re over the limit, you can still download or remove existing files to make room for new uploads.
- **Refactored continuous integration.** Use `scripts/check` to run type, permission, runtime and SDK checks separately. Documentation-only changes run the relevant documentation and link checks.

## 0.2.2 - 2026-12-31

### Added

- Choose English or Simplified Chinese at sign-in. If you share a browser, the dashboard switches to your saved preference after sign-in.
- Set the agent’s reply language separately from the interface language. Administrators can set a workspace default, and conversation managers can override it for a thread.
- Use `herald --lang en help` to select a language for one command or set `HERALD_LANG` for future commands.
- Extensions can translate messages, add a conversation side panel and restrict tools to tasks from a specific webhook.

### Fixed

- Rapid follow-ups are handled together. When a new card replaces an old one, the previous controls stop accepting submissions to prevent duplicates.

### Other

- **Refactored language settings.** The interface defaults to English. Set `"defaultLocale": "zh-CN"` in `config/profile.json` for Simplified Chinese. Existing `language` settings still control replies. Before upgrading, install Node.js 26.15.1 or later and pnpm 12.31.0. Reinstall dependencies and rebuild the dashboard before restarting.

## 0.2.1 - 2026-12-30

### Added

- Invite members to a workspace, link their chat accounts and pin shared conversations. Participants see published messages. Personal skills stay in private conversations.
- OpenCode and Pi can select model profiles by workspace and role. Extensions can choose an eligible profile and track costs and cache hits. Custom harnesses can use the Gemini relay.
- A task can pause for external consent and resume after verification. Linking a chat account to a different identity invalidates old forms.
- Feishu now supports document comments, timelines, selection fields and retries for failed card submissions.
- Run `node scripts/sdk.mjs features` to see what the host supports and declare dependencies with `requiresSdk`. Check independent channels with `check-channel` and load them through `HERALD_CHANNELS`.

### Fixed

- Fixed `herald status <id> --json -t 30` missing a timeout after receiving progress. It now prints the latest snapshot with `timedOut: true` and exits with code 124. The task keeps running.
- Fixed an invalid request disabling a model profile for other users.

### Other

- **Refactored member session isolation.** Each participant in a conversation now has a separate execution session. Herald checks access again when a task leaves the queue and before a retry.

## 0.2.0 - 2026-12-30

### Added

- Added team mode and web chat. Members get access by workspace, can search tasks, keep drafts and attachments per conversation and answer pending questions in chat.
- Develop server logic and dashboard components in one independent extension. Use `@herald/sdk` and `@herald/sdk/web` to customize sign-in, incoming messages, task routing, pages and settings. [Build an extension](en/extensions.md)
- Added OpenCode, Pi and generic ACP harnesses. The model relay supports OpenAI, Anthropic and Gemini and can switch keys when a provider rate-limits a request.
- Owners can import, disable and test MCP servers in the dashboard and check which harnesses support each transport.
- Added six dashboard themes and settings search.
- Upload files in parallel with `herald put -j 4`. Task status and file listings now support `--json`.

### Fixed

- Pressing Enter to confirm a Chinese input suggestion no longer sends the message.

### Other

- **Refactored task roles and permissions.** The four built-in roles are `work`, `listen`, `light` and `cli`. Review configurations that reference the removed `memberWork` role. Direct requests from group members now run as delegated work by default. Overheard tasks remain read-only. Answering a question grants no approval rights.
- Tightened path checks for uploads, downloads and Git archives. Sensitive code changes and secret deletion require a request from the owner, even for approved work.
- Background maintenance prunes old logs and caches. Repeatedly failing tool calls now stop instead of keeping a task busy.
- **Before upgrading from 0.1**, back up your database and library. The first startup migrates tables and indexes. Refresh the worker image before using OpenCode or Pi. If you use the intranet monitor with an extension allowlist, include `intranet`. External sign-in requires a linked local account.

## 0.1.8 - 2026-12-29

### Added

- `herald get --sha256` prints a checksum after download so you can compare it with the publisher’s value. CLI extensions can call `sha256Of` too.
- Import secrets from a temporary file, including multiple fields from JSON. Herald removes the source file by default after encrypting the values.
- Antigravity can connect to remote HTTP MCP servers.

### Fixed

- Fixed replies being held back as duplicates or mistaken for reports from another conversation.

### Other

- Owners can start administrative actions in group chats. Tasks still cannot approve their own deployments.

## 0.1.7 - 2026-12-28

### Added

- Usage reports now attribute costs by provider. Cache hit rate measures the share of all input tokens read from cache.
- Self-deployment backs up dashboard assets alongside source files. After restarting, Herald checks service status and HTTP health, then reports success or rollback in the original chat.

### Fixed

- Fixed Feishu sign-in identifying the bot as the user. New messages pick up changed connection settings.
- Fixed card taps, direct mentions and short answers to follow-up questions being dismissed as greetings.
- Antigravity now isolates session directories and reports usage across turns and peak context for a single step more accurately.

### Other

- This release restricted sensitive changes to secrets, grants, accounts and global harness settings to owner direct messages. Version 0.1.8 revised the group chat policy.

## 0.1.6 - 2026-12-26

### Added

- Owners can ask Herald to check, deploy or roll back its own code. Deployments keep a backup and roll back automatically if the restart fails.
- Enable `ownerDirectGithub` to let owner-initiated commits and pull requests proceed with an audit trail. Inviting users and making a repository public still require approval.

### Fixed

- Fixed unrelated requests from different people in a group being merged and scheduled reports being hidden by a silence marker.
- Fixed guest files being subtracted twice when checking backup space. Cleanup now retains a verified daily archive.

### Other

- Workers reuse more development tool caches, including Python, JavaScript and Rust toolchains.

## 0.1.5 - 2026-12-25

### Added

- Continue a specific task with `herald ask -c <id>`. Set a wait limit in seconds with `-t` on `ask` and `status`. On timeout the CLI exits with code 124 while the task continues on the server.

### Fixed

- Misspelled options now produce an error and exit code 2. Use `--` before a prompt that starts with a hyphen.

### Other

- The CLI caches verified extension code. It still checks account access on every request and clears the cache on logout or revocation.

## 0.1.4 - 2026-12-25

### Added

- Sign in to Antigravity with a Google account and run it on the host. Stale conversation IDs recover automatically.
- Use `sharedContext` to share knowledge, tasks and documents between selected workspaces for reading. Writes still require access to the individual workspace.
- Owners can designate trusted chat identities with `ownerAliases`.
- Active group tasks now see messages sent into the group from another conversation.
- If a harness loses its login, Herald switches to a ready backup when available.
- QQ preloads non-voice attachments and preserves filenames.

### Fixed

- Fixed duplicate messages being sent while the first delivery was still in progress.
- Answering a question card preserves the original sender’s identity.

### Other

- The first progress reminder now arrives after 30 seconds.
- Daily archives now exclude the guest workspace.

## 0.1.3 - 2026-12-21

### Added

- Workers can reuse downloaded dependencies and build caches. Daily archives skip virtual environments and build directories that can be recreated.
- Herald alerts the owner if a recurring task ends without scheduling another run or explaining why it stopped.
- Owners can issue CLI keys from chat. Keys arrive by direct message only. Accounts with duplicate names require an ID.
- Use `denyRoles` to exclude a harness from particular kinds of work, including during automatic failover.

### Fixed

- Feishu replies fall back to the original chat when the quoted message is unavailable.
- Knowledge maintenance no longer blocks context compaction in other idle sessions.

## 0.1.1 - 2026-12-17

### Added

- The owner, each group, each direct contact and each CLI user have separate agent notes. A task can move to another session of the same chat that still has the context.
- Feishu cards can update a message in place, show key figures, link to a page and offer quick replies.
- Messages from the same person within five seconds are grouped, with a maximum wait of 30 seconds. Group chats filter near-duplicate replies.
- Link chat identities to CLI accounts. The new `write:web` grant counts each task start as one use.
- After a restart, the control service reattaches to running containers. Stalled tasks can be requeued a limited number of times.

### Other

- **Refactored the control service.** Split scheduling, chat, harnesses, extensions and CLI services into smaller modules. Developers can now inspect task startup, message delivery, harness failover and extension loading separately.

## 0.1.0 - 2026-12-06

Herald’s first public release lets you host an agent on your own server and submit tasks from Feishu/Lark, QQ, WeChat or the CLI.

### Added

- Each task runs in its own container. Claude Code, Codex and Antigravity can take over tasks in the order you choose.
- Each workspace has separate credentials, knowledge, conversations and files. The control service checks external actions and asks the owner to approve sensitive ones.
- The Chinese-language dashboard supports two-factor authentication, task tracking, approvals and usage reports.
- Extensions can add tools, HTTP endpoints, dashboard cards, CLI commands and background jobs. Deployment tools support HTTPS, encrypted backups and safe restarts.
