[中文](../zh/cli.md)

# The CLI

`herald` is a command-line client for the agent: send a request (with files), wait for the answer, fetch results. The owner also manages CLI accounts with it, and extensions can add their own commands. Invited CLI members use the same client with fewer rights.

| Part | Where |
|---|---|
| Client: one file, Node.js 26.15.1+, no dependencies | `channels/cli/herald.mjs` |
| Server: `/api/cli/*`, Feishu sign-in, installer, update check | `channels/cli/server.ts` |
| Public page and changelog: `/cli`, `/cli/changelog` | `channels/cli/site.ts` |
| Accounts and keys: tables `cli_users`, `cli_keys`; CLI account boundaries | `channels/cli/guest.ts`, `core/access/` |

## Install

The deployment serves its own installer. It needs `publicUrl` on HTTPS (or HTTP on localhost):

```sh
curl -fsSL https://agent.example.com/cli/install.sh | sh
```

The script checks for Node.js, downloads `/cli/herald` to `~/.local/bin/herald` and, if there is no config yet, writes `~/.config/herald/config.json` with the server address (`$XDG_CONFIG_HOME` is respected; files are mode 600). Add `~/.local/bin` to `PATH` if the script says so.

The served client has the deployment's address built in as its **release server**: updates and extension code come only from there. The update is automatic and cannot be turned off: each run needs a stamp saying "this exact file (by SHA-256) is the latest", which the server hands out for one hour (`GET /cli/version?sha=…`). Without a valid stamp the client downloads `/cli/herald`, checks its SHA-256, replaces itself and re-runs the same command. After an update the first run prints what changed.

To talk to a different server, use `herald login --server <url>` or `HERALD_SERVER=<url>`. The URL must be HTTPS (or HTTP on localhost) without credentials, query or fragment. A key never follows you to another server, and extension commands run only against the release server.

## Signing in

```sh
herald login                 # with Feishu, in the browser
herald login --key <key>     # with a key the owner gave you
herald whoami                # tier, limits, usage today (--json for scripts)
herald logout
```

**Feishu sign-in** needs the dashboard's Feishu sign-in app (configured in the private scene, see [channels.md](channels.md)). The CLI opens `<publicUrl>/api/auth/feishu/start?purpose=cli…` and polls until you finish:

- the owner's bound Feishu account gets the owner account's key at once;
- anyone else becomes a **pending visitor**; the owner is notified and approves with `herald admin approve`; the person then runs `herald login` again;
- a revoked account is refused.

**Keys** look like `<prefix><random>` with the prefix from `cli.keyPrefix` (default `hrd_`). They are stored hashed, shown once, and listed by a short prefix. The outgoing message check and log redaction treat anything with that prefix as a credential.

The owner's own CLI key comes from Feishu sign-in with his bound account (admin commands need an owner key). A deployment without Feishu has no built-in way to issue the owner's first key.

## Account tiers

| | owner | friend | visitor |
|---|---|---|---|
| Who | the owner (account id `owner`) | invited people | self sign-ups until the owner approves them, or accounts he created as visitors |
| Can use | everything | `ask`, files, and what extensions offer CLI members | `ask` (with small attachments), `status`, `cancel` |
| Runs in | `private` scene by default; `--space` picks another | the isolated `guest` scene | the `guest` scene |
| Requests per day (default) | 1000 | 100 | 20 |
| In progress at once | no limit | 3 | 1 |
| Workspace | — | 10 GiB, up to 500 MB per file | 1 GB of attachments, up to 50 MB per file |

The server enforces the tiers; `herald help` shows each account only what it may use. Requests from CLI members and visitors are one-shot: Herald answers once and doesn't keep tracking them. They run in the `guest` space on the `herald-guest` network, with their own workspace, without the deployment's persona and without access to the owner's information.

## Commands

`herald help` lists the commands your tier can use; `herald help <command>` (or `herald <command> --help`) shows details and examples.

### Ask

```sh
herald ask "<request>" [-f file|folder]... [options]
herald ask "Summarise the method of this paper" -f paper.pdf
herald ask -c "More detail, please"
git diff | herald ask "Review this change" -
```

| Option | |
|---|---|
| `-f, --file <path>` | Attach a file or folder (repeatable); uploaded before the request is sent, resumable, SHA-256 checked. |
| `-c, --continue` | Continue the conversation of your previous request. |
| `--no-wait` | Return at once; read the answer later with `herald status <id>`. |
| `--note "<text>"` | A note kept with the request (friend and up; extensions may replace this option). |
| `--space <scene>` | Owner: run in another scene (default `private`). |
| `--executor <id>` | Owner: run on that harness (e.g. `claude-code`) instead of the main one. |
| `--test` | Owner: a test request: runs normally, nothing from it goes into the knowledge library, and the agent is told not to message real users. |

The request can also come from stdin (or append stdin with `-`). Limits: 30 000 characters, 20 inline files per request; going over the daily limit answers 429, a full workspace 507. Ctrl-C leaves the request running on the server. The exit code is 0 when the request completed, 1 otherwise, 3 when the key is not accepted.

| Command | |
|---|---|
| `herald status [id]` | Your recent requests with their state, or wait for and print one answer. |
| `herald status <id> --json` | Print one snapshot immediately, including progress. |
| `herald status <id> --json -t 30` | Wait up to 30 seconds. On timeout, print the last snapshot with `timedOut: true` and exit 124. If no snapshot arrived, the status is `unknown`. The task keeps running. |
| `herald cancel <id>` | Stop a request. |

### Files (friend and owner)

Your workspace on the server: uploads, and results Herald left for you. For small files; provide a direct download link for large files.

| Command | |
|---|---|
| `herald files [dir]` | List (default: the top). |
| `herald put <file\|folder>... [-d dir]` | Upload (default dir `uploads`); resumable, SHA-256 checked. |
| `herald get <path> [-o local-file]` | Rerun to resume a download. If the account, server, path or file identity changed, the client downloads the entire file again. |
| `herald rm [-r] <path>...` | Delete files or folders. |

### Account and administration

| Command | Tier | |
|---|---|---|
| `herald login`, `logout`, `whoami` | all | See above. |
| `herald version` | all | CLI version and release date (with the deployment's UTC offset). |
| `herald changelog [--all]` | all | What changed in the latest releases (all with `--all`). |
| `herald help [command]` | all | The command index, or one command's help. |
| `herald admin users` | owner | Every account with tier, status, limits and key prefixes. |
| `herald admin add <name> [--role friend\|visitor] [--daily N]` | owner | New account and key (default `friend`); prints the two lines to send: the install command and `herald login --key …`. |
| `herald admin approve <user> [--role …] [--daily N]` | owner | Activate a pending Feishu sign-up. |
| `herald admin set <user> [--role …] [--daily N] [--note text]` | owner | Change tier, limits or note. A tier change without `--daily` takes that tier's default. |
| `herald admin revoke <user>` | owner | Disable the account and all its keys. The owner account cannot be revoked. |
| `herald admin key <user> [--label label]` | owner | Issue another key (shown once). |
| `herald admin unkey <key-prefix>` | owner | Invalidate one key. |
| `pbpaste \| herald secret set <name> [field]` | owner | Store or replace an API key that extensions use, sealed on the server; the value is read from stdin. |
| `herald secret list`, `herald secret rm <name>` | owner | List names and fields, or remove one. |

Extensions can add options to `admin` (shown in its help) and columns to `admin users`.

## Commands from extensions

An extension adds CLI commands with files in its folder:

- `cli.mjs`: for the owner, and for members too when its `extension.json` sets `"cliTier": "friend"`;
- `cli.owner.mjs`: for the owner only.

On each run the signed-in client fetches the scripts its tier may load (`GET /api/cli/client`) and registers them in memory: new commands, help groups and topics, `whoami` lines, `ask`/`files` help lines, upload targets for `put`, `admin` options. They run with the same local rights as the CLI itself, so only the deployment's enabled extensions are offered, and only from the release server. Their server side lives under `/api/cli/<path>`, authenticated with the same keys. Writing one: [extensions.md](extensions.md).

## The public page and changelog

No sign-in needed:

| Route | |
|---|---|
| `GET /cli` | The CLI's page: HTML for browsers, plain text for agents and `curl` (an `Accept` without `text/html`). Built from the client's own help (a CLI member's view, including friend-tier extension commands), so it never drifts from `herald help`. |
| `GET /cli/changelog` | The changelog as text; `?format=json`, `?since=<version>`, `?latest=N` (at most 50). |
| `GET /cli/install.sh` | The installer. |
| `GET /cli/herald` | The client itself, with the release server and time zone filled in. |
| `GET /cli/version?sha=…` | The update check. |

Profile settings ([configuration.md](configuration.md#cli)):

- `cli.page`: the page's summary, lede and steps; built-in text otherwise.
- `cli.changelog`: custom changelog file in the config folder (default `config/cli-changelog.md`; falls back to `channels/cli/changelog.md` / `channels/cli/changelog.zh-CN.md`):

  ```markdown
  ## 0.0.28 · 2026-12-05
  - `herald get` resumes interrupted downloads.
  - Clearer message when the daily limit is reached.
  ```

  Sections are `## <version> · <date>` followed by `- ` lines, newest first. Backticks render as code.
- `cli.releaseChat`: `{"space": "<space id>", "chatId": "<chat id>"}`. One minute after start, a client version not yet announced is posted there, with the changelog lines of every release since the last announcement, through that scene's Feishu bot.

To release a new client version, bump `VERSION` (last number +1) and set `RELEASED` (the release date in the deployment's zone) at the top of `channels/cli/herald.mjs`, add its changelog section, and restart the service. Every installed client updates itself within the hour.
