# Herald CLI release notes

## 0.2.4 · 2027-01-02
- Added · Traditional Chinese for Hong Kong (`zh-HK`) and Taiwan (`zh-TW`). Use `herald --lang zh-HK help` or `herald --lang zh-TW help`, or set `HERALD_LANG`.
- Fixed · Resuming a download no longer combines two different files that share a name.
- Other · Task startup errors now identify whether the attachment, prompt, container or harness step failed.

## 0.2.3 · 2026-12-31
- Fixed · If you select an unavailable harness for a test, the CLI tells you which one failed. Regular tasks can still switch to a backup.
- Other · Guest workspaces now have a 10 GiB limit. You can still download or remove existing files when the workspace is full.

## 0.2.2 · 2026-12-31
- Added · Use `herald --lang en help` or `herald --lang zh-CN help` for English or Simplified Chinese. The language applies to help, sign-in, status, errors and release notes.
- Added · Set `HERALD_LANG` to override the terminal locale. Command names, JSON fields and exit codes stay the same.
- Other · The CLI now requires Node.js 26.15.1 or later.

## 0.2.1 · 2026-12-30
- Fixed · `herald status <id> --json -t 30` missing a timeout after receiving progress. It now prints the latest status with `timedOut: true` and exits with code 124. The task keeps running.
