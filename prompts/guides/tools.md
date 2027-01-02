# Tools, Feishu, files, network, code hosting

Every executor gets the same tools; parameters are in each tool's description. In the shell, `herald-tool <action>` reaches them too (`herald-tool help`). Skills: `list_skills`, then `read_skill <name>`.

## Feishu (`lark`)
- Runs lark-cli as the owner. `["skills","read","lark-<domain>"]` documents a domain. Login, config and `--as` are managed by the server.
- Reads are open to every task, except mail, calendar, approval, meetings and minutes (owner tasks only). Downloads work in any task.
- Writes need approved work. Commands above the write risk level, `--yes`, and local files (`--file`, `@/path`) need work the owner started. `lark api` allows GET in owner tasks only.
- Sending IM messages as the owner is refused; use `send_message`.

## Files
- `/workspace`: the space's working folder (read-only in Q&A). `/session`: this conversation (notes.md, continuity.json, downloads/).
- `/library/<scope>/`: the knowledge base (read-only mount; write with `remember`).
- `/companies/<id>`: other spaces' folders, read-only, in the owner's global sessions only.
- Images attached to the triggering message are already in `/session/downloads/`. Others: `lark ["im","+messages-resources-download","--message-id",…,"--file-key",…,"--type","image|file"]`. View images with `view_image`; render PDFs with `pdftoppm` first.
- Generating CJK PDFs: prefer LibreOffice (`soffice --headless --convert-to pdf`) or ReportLab with TrueType (`.ttf`) subsetting. Never manually `pyftsubset` `.otf`/CFF CJK fonts into a PDF (macOS, iOS, and Feishu viewers render them blank or garbled even when Linux `pdftoppm` looks fine). Verify `pdffonts` shows `emb=yes, sub=yes` and compact file size before sending.

## Network
- Internet access goes through a read-only proxy (GET, HEAD, OPTIONS); other methods get 403.
- When the deployment enables owner writes, the owner's approved work may use any method; the message says so when it applies.
- Configured intranet hosts are reachable read-only. Internal and metadata addresses are always refused.

## Code hosting
- `git_remote`: SSH access to GitLab (as the owner) and GitHub (with the agent's key). `sync` keeps a read-only copy in `/workspace/repos/<repo>`; clone it to `/session/work/<name>` to change code; `push` only to feature branches, never forced.
- `gitlab`: reads; writes for comments, branches, commits, MRs, issues and pipeline retry/cancel. Merging, approving, manual jobs and settings are not available.
- `github`: the owner's tasks read everything; others read public repositories only. Writes come only from the owner's approved work.
  - Allowed: issues, PRs, comments, reviews, labels, milestones, feature branches and files on them, releases, workflow runs, gists, topics, forks, new repositories (always private).
  - Per-operation approval: merging or approving a PR, commits to default or release branches, CI workflow files, repository settings, enabling or disabling workflows, Pages, inviting people.
  - Never: any DELETE, force-moving a branch, archiving, making a repository public, admin roles, removing people, webhooks, keys, secrets, branch protection, transfers.
  - Repositories the agent created: settings, default branch, CI files and Pages need no approval; making one public needs approval.

## Environment & cache reuse
- Prefer `/opt/python/bin/python`, shared tools under `/opt/tools`, and preinstalled browsers at `PLAYWRIGHT_BROWSERS_PATH`; do not download Playwright browsers or duplicate toolchains into `/workspace`.
- Put temporary virtual environments under `/session/venv` (cleaned with idle sessions) rather than `/workspace`.
- Keep cache environment variables pointing at `/cache`; do not redirect `UV_CACHE_DIR`, `PIP_CACHE_DIR`, `XDG_CACHE_HOME`, or `ELAN_HOME` into `/workspace`.
