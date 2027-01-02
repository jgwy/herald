[English](../en/cli.md)

# 命令行

`herald` 是智能体的命令行客户端：发请求（可以带文件）、等答复、取回结果。主人还用它管理命令行账号，扩展可以加自己的命令。主人邀请的成员用同一个客户端，权限更少。

| 部分 | 位置 |
|---|---|
| 客户端：单个文件，Node.js 26.15.1+，无依赖 | `channels/cli/herald.mjs` |
| 服务端：`/api/cli/*`、飞书登录、安装脚本、更新检查 | `channels/cli/server.ts` |
| 公开页和更新记录：`/cli`、`/cli/changelog` | `channels/cli/site.ts` |
| 账号与密钥：`cli_users`、`cli_keys` 表；成员任务的围栏 | `channels/cli/guest.ts`、`core/access/` |

## 安装

部署自己提供安装脚本，要求 `publicUrl` 是 HTTPS（本机可以是 HTTP）：

```sh
curl -fsSL https://agent.example.com/cli/install.sh | sh
```

脚本检查 Node.js，把 `/cli/herald` 下载到 `~/.local/bin/herald`；还没有配置时写入 `~/.config/herald/config.json`，记下服务器地址（尊重 `$XDG_CONFIG_HOME`，文件权限 600）。脚本提示时把 `~/.local/bin` 加进 `PATH`。

下发的客户端里写死了部署地址作为它的**发布服务器**：更新和扩展代码只从那里来。更新是自动的，不能关闭：每次运行都需要一个「这个文件（按 SHA-256）就是最新版」的标记，服务端每次发放有效期一小时（`GET /cli/version?sha=…`）。没有有效标记时，客户端下载 `/cli/herald`，核对 SHA-256，替换自己，再重新执行同一条命令。更新后第一次运行会打印变更内容。

要连别的服务器，用 `herald login --server <地址>` 或 `HERALD_SERVER=<地址>`。地址必须是 HTTPS（本机可以是 HTTP），不能带账号密码、查询参数或片段。密钥不会跟着换到别的服务器，扩展命令只对发布服务器生效。

## 登录

```sh
herald login                 # 用飞书，在浏览器里完成
herald login --key <密钥>    # 用主人给你的密钥
herald whoami                # 级别、额度、今日用量（--json 给脚本用）
herald logout
```

**飞书登录**需要看板的飞书登录应用（在「个人全局记忆」场景里配置，见 [channels.md](channels.md)）。命令行打开 `<publicUrl>/api/auth/feishu/start?purpose=cli…`，然后轮询直到你完成：

- 主人绑定的飞书账号立即拿到主人账号的密钥；
- 其他人成为**待批准的访客**，主人收到通知，用 `herald admin approve` 批准，对方再运行一次 `herald login`；
- 已停用的账号被拒绝。

**密钥**的形式是 `<前缀><随机串>`，前缀取 `cli.keyPrefix`（默认 `hrd_`）。密钥以哈希保存，只显示一次，列表里按一段短前缀区分。外发检查和日志脱敏会把带这个前缀的内容当作凭据。

主人自己的命令行密钥来自用绑定账号的飞书登录（管理命令需要主人密钥）。没有接飞书的部署，目前没有内置的办法发放主人的第一把密钥。

## 账号级别

| | owner | friend | visitor |
|---|---|---|---|
| 是谁 | 主人（账号 id `owner`） | 受邀的人 | 主人批准前自行注册的人，或主人建成访客的账号 |
| 能用 | 全部 | `ask`、文件，以及扩展开放给成员的功能 | `ask`（可带小附件）、`status`、`cancel` |
| 在哪跑 | 默认 `private` 场景；`--space` 指定别的 | 隔离的 `guest` 场景 | `guest` 场景 |
| 每天请求数（默认） | 1000 | 100 | 20 |
| 同时进行 | 不限 | 3 | 1 |
| 工作区 | — | 10 GiB，单个文件最多 500 MB | 附件共 1 GB，单个文件最多 50 MB |

级别由服务端强制执行；`herald help` 只给每个账号看它能用的命令。成员和访客的请求是一次性的：Herald 答复一次，不再持续跟进。它们在 `guest` 场景、`herald-guest` 网络里运行，有自己的工作区，不带部署的人设，也读不到主人的信息。

## 命令

`herald help` 列出你的级别能用的命令；`herald help <命令>`（或 `herald <命令> --help`）给出详细说明和例子。

### 提问

```sh
herald ask "<请求>" [-f 文件|目录]... [选项]
herald ask "总结这篇论文的方法" -f paper.pdf
herald ask -c "再详细一点"
git diff | herald ask "帮我 review 这段改动" -
```

| 选项 | |
|---|---|
| `-f, --file <路径>` | 附上文件或目录（可重复）；在发请求前上传，可续传，校验 SHA-256。 |
| `-c, --continue` | 接着你上一条请求的对话。 |
| `--no-wait` | 立即返回；之后用 `herald status <编号>` 看答复。 |
| `--note "<说明>"` | 随请求保存的一句说明（friend 及以上；扩展可以替换这个选项）。 |
| `--space <场景>` | 主人：在别的场景里运行（默认 `private`）。 |
| `--executor <id>` | 主人：指定执行器（如 `claude-code`），不用主执行器。 |
| `--test` | 主人：测试请求，照常运行，但不写进知识库，并且会告诉智能体不要给真实用户发消息。 |

请求内容也可以从标准输入读（或用 `-` 把标准输入追加在后面）。限制：30 000 个字符，每个请求最多 20 个内联文件；超过每日额度返回 429，工作区满返回 507。按 Ctrl-C 不会停掉服务器上的请求。退出码：请求完成为 0，否则为 1，密钥不被接受为 3。

| 命令 | |
|---|---|
| `herald status [编号]` | 你最近的请求和状态，或等待并打印某一条的答复。 |
| `herald status <编号> --json` | 立即输出当前状态和进度的 JSON 快照。 |
| `herald status <编号> --json -t 30` | 最多等待 30 秒。超时后输出带 `timedOut: true` 的最后一份快照，退出码为 124。若尚未收到快照，状态为 `unknown`。任务继续运行。 |
| `herald cancel <编号>` | 停掉一条请求。 |

### 文件（friend 和 owner）

你在服务器上的工作区：上传的文件，以及 Herald 留给你的结果。只适合小文件；大文件请提供直接下载链接。

| 命令 | |
|---|---|
| `herald files [目录]` | 列出（默认顶层）。 |
| `herald put <文件\|目录>... [-d 目录]` | 上传（默认目录 `uploads`）；可续传，校验 SHA-256。 |
| `herald get <路径> [-o 本地文件]` | 下载中断后可重试续传。账号、服务器、路径或文件标识变化时，客户端会重新下载完整文件。 |
| `herald rm [-r] <路径>...` | 删除文件或目录。 |

### 账号与管理

| 命令 | 级别 | |
|---|---|---|
| `herald login`、`logout`、`whoami` | 全部 | 见上文。 |
| `herald version` | 全部 | 命令行版本和发布日期（带部署时区的 UTC 偏移）。 |
| `herald changelog [--all]` | 全部 | 最近几个版本的变更（`--all` 看全部）。 |
| `herald help [命令]` | 全部 | 命令索引，或某个命令的说明。 |
| `herald admin users` | owner | 所有账号及其级别、状态、额度和密钥前缀。 |
| `herald admin add <名字> [--role friend\|visitor] [--daily N]` | owner | 新建账号和密钥（默认 `friend`）；打印要发给对方的两行：安装命令和 `herald login --key …`。 |
| `herald admin approve <用户> [--role …] [--daily N]` | owner | 激活待批准的飞书注册。 |
| `herald admin set <用户> [--role …] [--daily N] [--note 说明]` | owner | 改级别、额度或备注。改级别而不带 `--daily` 时，用新级别的默认额度。 |
| `herald admin revoke <用户>` | owner | 停用账号及其全部密钥。主人账号不能停用。 |
| `herald admin key <用户> [--label 标签]` | owner | 再发一把密钥（只显示一次）。 |
| `herald admin unkey <密钥前缀>` | owner | 作废一把密钥。 |
| `pbpaste \| herald secret set <名字> [字段]` | owner | 保存或替换扩展要用的 API Key，在服务端加密保存；值从标准输入读。 |
| `herald secret list`、`herald secret rm <名字>` | owner | 列出名字和字段，或删除一个。 |

扩展可以给 `admin` 加选项（显示在它的帮助里），给 `admin users` 加列。

## 扩展提供的命令

扩展用自己目录里的文件添加命令行命令：

- `cli.mjs`：给主人；它的 `extension.json` 设了 `"cliTier": "friend"` 时也给成员；
- `cli.owner.mjs`：只给主人。

每次运行时，已登录的客户端取回它的级别能加载的脚本（`GET /api/cli/client`），在内存里注册：新命令、帮助分组和专题、`whoami` 的行、`ask` / `files` 帮助里的说明、`put` 的上传目标、`admin` 的选项。这些脚本和命令行本身拥有同样的本地权限，所以只提供部署里已启用的扩展，而且只从发布服务器获取。它们的服务端路由在 `/api/cli/<路径>` 下，用同样的密钥认证。怎么写见 [extensions.md](extensions.md)。

## 公开页与更新记录

不需要登录：

| 路由 | |
|---|---|
| `GET /cli` | 命令行的介绍页：浏览器拿到 HTML，智能体和 `curl`（`Accept` 不含 `text/html`）拿到纯文本。内容由客户端自己的帮助生成（成员的视角，包括成员级别的扩展命令），所以永远和 `herald help` 一致。 |
| `GET /cli/changelog` | 文本格式的更新记录；`?format=json`、`?since=<版本>`、`?latest=N`（最多 50）。 |
| `GET /cli/install.sh` | 安装脚本。 |
| `GET /cli/herald` | 客户端本身，已填好发布服务器和时区。 |
| `GET /cli/version?sha=…` | 更新检查。 |

profile 里的设置（[configuration.md](configuration.md)）：

- `cli.page`：页面的摘要、导语和步骤；不设就用内置文字。
- `cli.changelog`：配置文件夹里的自定义更新记录文件（默认 `config/cli-changelog.md`；未配置时回退到 `channels/cli/changelog.md` / `channels/cli/changelog.zh-CN.md`）：

  ```markdown
  ## 0.0.28 · 2026-12-05
  - `herald get` 可以续传中断的下载。
  - 达到每日额度时提示更清楚。
  ```

  每节是 `## <版本> · <日期>`，下面是 `- ` 开头的行，新的在前。反引号显示为代码。
- `cli.releaseChat`：`{"space": "<场景 id>", "chatId": "<会话 id>"}`。服务启动一分钟后，还没公告过的客户端版本会经该场景的飞书机器人发到这里，附上自上次公告以来每个版本的更新记录。

发布新的客户端版本：在 `channels/cli/herald.mjs` 开头把 `VERSION` 的最后一位加一，把 `RELEASED` 设为发布日期（部署时区），补上对应的更新记录，然后重启服务。所有已安装的客户端会在一小时内自动更新。
