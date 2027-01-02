[English](../en/configuration.md)

# 配置

一个部署在四个地方配置：

| 位置 | 内容 | 何时生效 |
|---|---|---|
| `config/profile.json` | 智能体是谁、为谁服务、时区、公网地址、可选的 GitHub / GitLab / 内网、加载哪些组件。不放密钥。 | 重启服务 |
| 环境变量（`HERALD_*`） | 路径、监听地址、HTTPS。写在 `deploy/herald.service`、它的 drop-in 或 `/etc/herald/env` 里。 | 重启服务 |
| `config/mcp.json`、`config/persona.md`、`config/library/`、`config/skills/` | 你自己的 MCP 服务、人设文字、指南和技能。 | 见各节 |
| 看板 | 凭据（加密存进数据库）、通道、执行器顺序与模型、群协作设置、偏好。 | 立即 |

凭据从不写进 `config/` 下的文件：机器人、GitLab、执行器登录和 API Key 都在看板里填写（扩展用的也可以用 `herald secret`），用主密钥加密保存。

## config/profile.json

控制服务读取 `config/profile.json`，或 `HERALD_CONFIG` 指定的文件。文件不存在时全部用默认值。文件内容叠加在 `core/profile.mjs` 的内置默认值上：对象逐键合并，数组和普通值整体替换。服务启动的进程（任务容器、Claude 驱动、MCP 服务）通过 `HERALD_PROFILE` 拿到一份精简副本（只有 `agent`、`timezone`、`language`、`owner.name/nickname/aliases`、`github.account/orgs`、`gitlab.host/label/note`）；`network`、`privacy`、`scenes`、`companyMarkers` 这类只属于服务端的部分不会进容器。

最小示例（`deploy/profile.example.json`，运行 `npm run init` 复制为 `config/profile.json`）：

```json
{
  "agent": {"name": "Herald"},
  "owner": {"name": "Alex", "nickname": ""},
  "timezone": {"id": "UTC", "label": "UTC"},
  "defaultLocale": "en",
  "language": "English",
  "publicUrl": "https://agent.example.com",
  "github": {"account": "your-github-login", "orgs": ["your-org"]},
  "gitlab": {"host": "gitlab.example.com", "label": "GitLab"},
  "network": {"intranetHosts": [], "intranetProxy": "", "ownerWrite": false}
}
```

### 身份、时间与语言

| 字段 | 默认值 | 说明 |
|---|---|---|
| `agent.name` | `Herald` | 智能体的名字：自我介绍、消息署名、群里被提到时识别；也是动态验证码的发行方名称。 |
| `owner.name` | `Owner` | 提示词、私信和审批请求里对主人的称呼。 |
| `owner.nickname` | `""` | 主人的另一个称呼，提示词里写成 `name（nickname）`。 |
| `owner.aliases` | `[]` | 别人称呼主人的其他方式（拼音、缩写）。和智能体名、`owner.name`、`owner.nickname` 一起作为群里没 @ 时触发旁听的关键词。看板群协作设置里保存的值优先。 |
| `timezone.id` | 主机时区 | IANA 时区名（如 `Asia/Tokyo`）。定时唤醒、每日简报、每晚快照和提示词里的「现在几点」都按它。 |
| `timezone.label` | 同 `id` | 消息里对这个时区的叫法（如「东京时间」）。 |
| `defaultLocale` | `en` | 看板和系统消息的默认语言，可选 `en`、`zh-CN`、`zh-HK` 或 `zh-TW`。 |
| `language` | `English` | 智能体默认的回复语言，可填写 `English` 或 `简体中文` 等语言名称。 |
| `publicUrl` | `http://127.0.0.1:18760` | 看板的公网地址，不带结尾斜杠。用于飞书登录回调（`<publicUrl>/api/auth/feishu/callback`）、命令行的下载 / 安装 / 登录链接，以及消息里的链接。看板设置里保存的值优先。命令行安装要求它是 HTTPS（本机可以是 HTTP）。 |

### 界面与回复语言

登录页可以选择英文、简体中文、香港繁体中文或台湾繁体中文。页面优先采用手动选择的语言，其次采用浏览器支持的首选语言，最后使用部署配置中的 `defaultLocale`。登录后，当前账号已保存的偏好优先。同一浏览器里的多个账号可以使用不同的界面语言。

**回复语言**可以单独设置。例如，保持中文看板，让智能体在一个共享对话里用英文回答，其他对话继续自动选择语言。自动模式下，智能体会跟随本次提问的语言，难以判断时使用部署配置中的 `language`。切换界面语言会保留已有消息的原文。

在网页会话中打开「对话设置 → 回复语言」即可修改后续回复的语言。共享对话中的设置对所有成员生效。选择「跟随默认设置」可清除会话偏好。

智能体依次查找会话偏好、接收者的账号偏好、空间默认语言。聊天平台的群聊采用所在空间的设置，成员的私人偏好只影响个人回复。各层均未指定时，智能体跟随本次提问的语言。部署方可在 `config/profile.json` 的 `team.spaces.<空间 ID>.locale` 中设置初始值，看板保存的空间设置优先。

看板通过以下接口保存偏好，调用时需要登录。语言值可以是 `en`、`zh-CN`、`zh-HK` 或 `zh-TW`，传入 `null` 可清除相应偏好。

| 范围 | 请求 | 谁能修改 |
|---|---|---|
| 账号 | `PUT /api/me/locale`，请求体 `{"locale":"zh-CN","replyLocale":"en"}` | 当前登录用户。省略 `replyLocale` 可保留原回复设置。 |
| 空间默认语言 | `PATCH /api/spaces/:space/locale`，请求体 `{"locale":"zh-CN"}` | 对该空间有写权限的所有者或管理员。 |
| 网页会话 | `PATCH /api/chat/threads/:id`，请求体 `{"replyLocale":"en"}` | 私人会话的所有者或共享会话的管理者。主对话沿用上层设置。 |

### GitHub 与 GitLab

| 字段 | 默认值 | 说明 |
|---|---|---|
| `github.https` | `false` | 未配置 GitHub SSH 密钥时允许通过 HTTPS 只读访问。优先匿名读取公开仓库，读取私有仓库需具备相应权限及宿主令牌。推送仍需 SSH。 |
| `github.account` | `""` | 主人的 GitHub 登录名。`github` 工具对主人的个人仓库用细粒度令牌，其余用组织令牌。 |
| `github.orgs` | `[]` | 组织令牌可以操作的组织（写进工具说明）。 |
| `github.orgSpaces` | 未设置 | `{"<组织>": ["<场景 id>", …]}`：这些公司场景的成员（在开了成员办事的地方）可以读该组织的私有仓库，问答里也可以。 |
| `github.orgTokenFile` | 未设置 | 组织令牌在 `<数据目录>/secrets/` 下的旧文件名；只在 `secrets/github-token-org` 不存在时使用。 |
| `gitlab.host` | `""` | 公司 GitLab 的主机名（`gitlab.example.com`）或地址。看板 GitLab 连接的默认地址、SSH Git 转发（`git_remote`）的目标。 |
| `gitlab.label` | `GitLab` | GitLab 在消息和工具说明里的显示名。 |
| `gitlab.scene` | `""` | 一个公司场景 id，它的连接页总会显示 GitLab 卡片。 |
| `gitlab.note` | `""` | 随 profile 传给任务进程；目前核心提示词没有用到它。 |

用 `HERALD_GIT_HTTPS=1` 开启或用 `0` 关闭，优先于实例配置；修改后重启。内部网关端口由 `HERALD_GIT_HTTPS_PORT` 指定，默认 2224，只供隔离网络内的辅助容器访问。每次操作获取一张限定仓库、带有效期的票据，宿主通过 HTTPS 与 GitHub 流式传输。

GitHub 令牌是文件：`<数据目录>/secrets/github-token`（细粒度，个人）和 `<数据目录>/secrets/github-token-org`（经典令牌，组织）。见 [integrations.md](integrations.md)。

### 网络

| 字段 | 默认值 | 说明 |
|---|---|---|
| `network.intranetHosts` | `[]` | 只能从公司内网访问的域名，如 `["corp.example.com"]`；每项匹配该域名及其子域名。即使解析到内网地址也允许访问，并经 `intranetProxy` 出去。对任务只读。 |
| `network.intranetProxy` | `""` | 通往公司内网的 HTTP 代理（例如跑着 VPN 客户端的容器），如 `http://192.0.2.10:8888`。为空则不走内网。 |
| `network.companyHosts` | `[]` | 公司域名：即使解析到内网地址也允许访问，服务端工具可以写，但直连、不经内网代理。 |
| `network.ownerWrite` | `false` | 主人写入出口，默认关闭；见下文。 |

`deploy/egress/run.sh` 从 profile 读出 `intranetHosts`、`intranetProxy`、`companyHosts`、`ownerWrite`，以 `INTRANET_HOSTS`、`INTRANET_PROXY`、`COMPANY_HOSTS`、`OWNER_WRITE` 传给代理容器（同名环境变量可以覆盖）。改完要重新运行它。

#### 主人写入出口

默认任务容器只能读网页。设 `"ownerWrite": true` 并重新运行 `deploy/egress/run.sh` 后，第三个代理 `herald-egress-owner`（`172.30.77.62:8080`，只接入 `herald-internal`）允许符合条件的任务对公网主机使用任意 HTTP 方法和 websocket，例如调用 webhook、测试 API Key。

- 符合条件的：主人本人的授权工作、主人亲自批准的请求，以及主人打开了成员办事的成员工作。访客、问答、旁听、webhook 任务和其他 agent 仍走只读代理。
- 这类任务的容器拿到 `HTTP(S)_PROXY=http://task:<令牌>@172.30.77.62:8080`，令牌每次启动随机生成。服务端把令牌的哈希和容器名写进 `<数据目录>/egress-owner/grants.json`（只读挂进代理），任务结束后 30 秒内删除。只有令牌有效、并且请求来自该任务自己的容器时才放行写操作。
- 内网地址和云元数据照旧拒绝，内网主机照旧只读，每个写请求都记日志：`docker logs herald-egress-owner | grep owner-write`。
- 写入代理没在运行时，任务自动退回只读代理，并在任务事件里提示。

关闭：改回 `false`，重新运行 `run.sh`（会删掉该容器），再重启服务。

### 场景与隐私

| 字段 | 默认值 | 说明 |
|---|---|---|
| `scenes` | `[]` | 关于你在看板里建好的公司场景的补充信息：`[{"id": "co-1a2b3c4d", "name": "Acme", "short": "Acme", "main": true, "larkFrom": "co-…"}]`。`short`（没有就用 `name`）是提示词里对这家公司的称呼；`main: true` 标出主工作区（它的成员可以改设置值）；`larkFrom` 指定一个没有自己飞书连接的场景借用哪个场景的飞书工具（看板设置 `larkBorrow` 优先）。`id` 必须是看板上显示的场景 id。 |
| `companyMarkers` | 未设置 | `{"<场景 id>": ["名称", …]}`：只属于某家公司的名称。发往另一家公司聊天（主人的全局入口群除外）、且收件人不是主人本人的消息里出现它们时，消息改发给主人。区分大小写的子串匹配，写得具体些。以 `_` 开头的键会被忽略。 |
| `privacy.serverAddresses` | `[]` | 服务器自己的地址；出现在发给主人以外的人的消息里时扣下。 |
| `privacy.platformNames` | `[]` | 外部服务名称，在「我的 `<平台>` token / 额度」这类说法里扣下。 |
| `privacy.secretTerms` | `[]` | 单独出现就算泄露的凭据名。 |
| `privacy.selfNames` | `[]` | 本部署自己的执行器或框架、不该对外说出的名字。多个词组成的名字出现在任何地方都扣下；短名字只在（开了 `hideSelf` 时）智能体说自己是它、跑在它上面时扣下。 |
| `privacy.hideSelf` | 未设置（关闭） | 设为 `true` 时，发给主人以外的人、说出智能体用的是哪个模型、框架或运行环境的消息会被扣下。 |

这些词扩充 `core/conversation/collab.ts` 的外发检查；凭据（包括命令行密钥）、服务器路径和内部标记无论如何都会被拦。

### 组件与模型

| 字段 | 默认值 | 说明 |
|---|---|---|
| `extensions` | 未设置 | 加载 `extensions/` 下哪些目录，如 `["my-extension", "example"]`。未设置：全部加载，标了 `optIn` 的除外（如 `example`）。`[]`：一个都不加载。`HERALD_EXTENSIONS` 里的目录不受它限制。见 [extensions.md](extensions.md)。 |
| `harnesses` | 未设置 | 加载 `harnesses/` 下哪些目录，如 `["claude-code", "codex"]`。未设置：全部。`HERALD_HARNESSES` 里的目录不受它限制。 |
| `models.defaults` | 未设置 | 各执行器按任务角色的默认模型：`{"<执行器 id>": {"work": "…", "listen": "…", "light": "…", "cli": "…"}}`；缺的角色用 `work`。主人在看板里选的模型优先。 |

### 运维

| 字段 | 默认值 | 说明 |
|---|---|---|
| `ops.restartLog` | `""` | `herald_ops action=health` 会显示它最后几行的日志文件（例如重启脚本的日志）。 |
| `ops.diskPaths` | `[]` | `herald_ops action=health` 报告剩余空间的路径。默认：数据目录和 `/`。 |

### 命令行

| 字段 | 默认值 | 说明 |
|---|---|---|
| `cli.keyPrefix` | `hrd_` | 新命令行密钥的前缀。外发检查和日志脱敏按它识别密钥。已有密钥不管当初是什么前缀都继续可用（按哈希查找）。 |
| `cli.changelog` | `cli-changelog.md` | 配置文件夹内的自定义更新记录文件（未配置时回退到 `channels/cli/changelog.md` / `channels/cli/changelog.zh-CN.md`）：`## <版本> · <日期>` 标题，下面是 `- ` 开头的行，新的在前。在 `/cli/changelog` 和 `/cli` 页面上提供。 |
| `cli.releaseChat` | 未设置 | `{"space": "<场景 id>", "chatId": "<会话 id>"}`：还没公告过的命令行新版本，在启动一分钟后连同更新记录发到这里。 |
| `cli.page` | 内置文字 | 公开页 `/cli` 的介绍：`{"summary": "…", "lede": "…", "steps": [{"title": "…", "text": "…"}]}`；反引号里的 `` `code` `` 显示为代码。 |

见 [cli.md](cli.md)。

## 环境变量

由 `deploy/herald.service` 设置，或者写进 `/etc/herald/env`（存在时读取）或 `/etc/systemd/system/herald.service.d/` 下的 drop-in。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `HERALD_DATA` | `/srv/herald` | 数据目录：`control/herald.sqlite`、`spaces/`、`library/`、`snapshots/`、`chambers/`、`logs/`、`secrets/`、`egress/`。 |
| `HERALD_KEY` | `/etc/herald/master.key` | 主密钥（恰好 32 字节），加密凭据。缺少时服务拒绝启动。和数据分开存放、单独备份。 |
| `HERALD_CONFIG` | `config/profile.json` | profile 文件。`persona.md`、`library/`、`skills/`、`mcp.json` 和命令行更新记录都从同一个文件夹读。 |
| `HERALD_SKILLS` | 未设置 | 额外的静态技能目录，使用绝对路径。为初始化、拉取和运行传入同一路径。 |
| `HERALD_LOW_MEMORY` | `0` | 设为 `1` 后运行 `deploy/install.sh` 并重启。控制进程启用低内存参数、实例独立编译缓存和受限 SQLite 缓存。 |
| `HERALD_HOSTS` | `""` | 额外允许的 `Host` 头，逗号分隔（你的域名）。`127.0.0.1:18760` 和 `localhost:18760` 总是允许；其他一律 403。 |
| `HERALD_HTTPS` | `""` | 设为 `1` 时会话 Cookie 带 `Secure`。经 HTTPS 提供时设置。 |
| `HERALD_BROKER_HOST` | `172.30.77.1` | broker 的监听地址（任务网络网关），也是调度器交给主人和公司任务的 broker 地址。没有 Docker 网络的本地开发设为 `127.0.0.1`。 |
| `HERALD_EXTENSIONS` | `""` | 管理员部署的扩展目录，多个路径用逗号或冒号分隔。看板构建和服务启动时使用相同的路径。显式[模块清单](modules.md)也会筛选这些目录。 |
| `HERALD_HARNESSES` | `""` | 额外的执行器目录（逗号或冒号分隔），不受 `harnesses` 字段限制。 |
| `HERALD_ALLOW_INCOMPATIBLE` | `""` | 设为 `1` 时，`herald` 版本范围不包含当前内核的扩展、通道、执行器也照常加载，只打印警告。 |
| `HERALD_IMAGE` | `herald-worker:0.1.0` | 每个新任务容器使用的执行镜像。可指定经过验证的新标签。 |
| `TZ` | `UTC`（服务单元） | 服务进程的时区；智能体的时区来自 `timezone.id`。 |

脚本用到的：

| 变量 | 使用者 | 说明 |
|---|---|---|
| `HERALD_APP_DIR` | `deploy/restart-safe.sh` | 脚本不是从 `<应用>/deploy` 运行时的应用目录（默认 `/opt/herald/app`）。 |
| `HERALD_SERVICE` | `deploy/restart-safe.sh` | 要重启的 systemd 单元名，默认 `herald`。用 `journalctl -u <单元名>` 查看扩展启动日志。 |
| `INTRANET_HOSTS`、`INTRANET_PROXY`、`COMPANY_HOSTS`、`OWNER_WRITE`、`MCP_ENDPOINTS` | `deploy/egress/run.sh` | 覆盖从 profile 和 `config/mcp.json` 读出的值。 |
| `HERALD_SERVER` | 命令行客户端 | 不用配置里的服务器，改连这个地址。 |

Herald 给自己的子进程设置、不需要你设置的：`HERALD_PROFILE`（精简后的 profile）、`HERALD_MCP_CONFIG`（MCP 服务用的 broker 地址和任务令牌）、`HERALD_TOKEN`（Codex 中转）、`HERALD_HELP_DUMP`（渲染 `/cli` 页面）。

## config/mcp.json

你自己的 MCP 服务，和 Herald 内置的 `herald` 服务一起提供给每个执行器：

```json
{"servers": {
  "acme-docs": {"url": "https://mcp.example.com/mcp", "headers": {"Authorization": "Bearer …"}, "audience": ["owner", "member"]},
  "acme-cli":  {"command": "npx", "args": ["-y", "@acme/mcp-server"], "env": {"ACME_TOKEN": "…"}, "audience": ["owner"]}
}}
```

- 名字：`[a-z0-9_-]`，最多 32 个字符，不能是 `herald`。既没有 `command` 也没有 `url` 的条目会被跳过（打日志）。
- `command` 类在任务自己的容器里运行，经出口代理联网。
- `url` 类：`deploy/egress/run.sh` 把每个 `主机/路径` 作为可写端点交给代理，任务只能对这个路径 POST。改了 `url` 要重新运行它。
- `audience`：任务为谁工作，`owner`、`member`、`guest`。**默认只给主人。**
- 文件最多每分钟重读一次，不用重启（上面的出口代理步骤除外）。
- 里面有密钥：只放在服务器上，不要进 git。

扩展也可以提供 MCP 服务（[extensions.md](extensions.md)）；与 `mcp.json` 重名时以 `mcp.json` 为准。

## 人设、指南与技能

不用写代码，文件都放在配置文件夹里（`config/`，或 `HERALD_CONFIG` 所在的文件夹）。

- **`config/persona.md`**：这个部署自己的话（语气、身份、长期偏好），追加到每个会话的系统提示词里。系统提示词的组装顺序：核心提示词（`prompts/system.mjs`）→ 扩展的 `prompt.system`（命令行成员用 `prompt.guest`）→ `persona.md` → 主人的长期规则 → 执行器的附注。`guest` 场景的任务（命令行成员和访客）不加。会话开始时读取；已在进行的会话以「规则更新」收到变化。不要写密钥。
- **`config/library/<id>.md`**：智能体用 `read_guide <id>` 读的指南。文件名与已有指南相同（`identity`、`collab`、`tools`、`work`、`security`、`memory`、`owner`、`extensions`、`extension-spec`，或扩展的指南）时替换它的正文，标题、索引里的短名和访问限制不变（`owner`、`extensions`、`extension-spec` 仍只给主人本人发起的任务）。新文件名就是新指南，所有任务可读，自动列进系统提示词的指南索引，第一行 `# ` 作为标题。文件名只用字母、数字、`-`、`_`。
- **`config/skills/<id>/SKILL.md`**：你自己的技能（Anthropic 技能格式：开头写 `name:` 和 `description:`）。挂进每个任务容器的 `/opt/worker/skills/<id>/`，覆盖同名的拉取技能或扩展技能。启动时读一次，新增后要重启。第三方技能由 `scripts/fetch-skills` 按 `skills/manifest.json`（由 `npm run init` 从 `deploy/skills-manifest.example.json` 初始化）拉取。独立实例用 `scripts/fetch-skills --instance`。每个任务启动时只读挂载这些技能。

中性的默认提示词在 `prompts/`（见 `prompts/README.md`）。不要为了一个部署去改它们：用上面这些文件，或扩展的提示词钩子。

## 在看板里的设置

看板偏好保存在 `settings` 表中，随备份一起保存。可以在看板调整执行器顺序、各角色的模型和思考强度、巡检间隔与每日简报时间（默认按部署时区的 `20:00`）。群协作默认并行 4 个任务，每群每小时最多回复其他智能体 20 次，带入 20 条聊天记录，上下文超过 150,000 个令牌时轮换会话。所有者也可用 `/reset` 提前开启新上下文。成员办事和预先授权可通过对话设置。

### 看板任务完成私信

只有所有者可以修改「看板任务完成后私信我」，默认开启。所有者通过看板、HTTP 客户端或私人网页对话提交的任务完成后，优先由任务所在空间的机器人私信提醒。空间内没有可用的机器人时，由已配置的主机器人发送。后台和内部任务跳过完成私信。

可以在偏好设置里关闭，也可向 `PUT /api/preferences` 提交 `{"dashboardCompleteNotice":false}`，或在所有者对话中使用 `owner_config action=settings key=preferences.dashboardCompleteNotice value=false`。修改立即生效。审批请求、提问和任务受阻提醒仍会发送。只想跳过一次时，可在新建任务时勾选静音，或[传入 `silent: true`](client.md)。

## 外部登录与团队邀请

两种功能默认关闭。在控制服务中分别设置环境变量，值为逗号分隔的 `authProviders[].id`，重启后生效。

- `HERALD_OWNER_CLAIM_PROVIDERS` 允许在首次初始化时通过指定提供方验证身份，再输入 `<数据目录>/control/setup-token` 认领主所有者账号。原有密码和动态验证码初始化仍可使用。无密码所有者需保留可用的登录提供方，更换前先绑定并验证备用身份。
- `HERALD_TEAM_INVITE_PROVIDERS` 在团队模式下启用「成员与权限 → 邀请外部账号」。所有者或全局管理员指定提供方、租户、成员或访客角色及空间权限，还可限定外部账号。空租户只匹配空租户。邀请码只显示一次，24 小时内有效，可在成员页撤销。受邀人完成外部验证后输入邀请码。

登录扩展先验证上游响应与浏览器发起的认证请求，再以稳定的 `{subject, tenant}` 调用 `ctx.identityBound(identity)`。已有绑定时调用 `ctx.startIdentitySession(reply, identity)`，新身份调用 `ctx.prepareIdentityClaim(reply, identity)` 后跳转到 `/`。看板通过 HttpOnly Cookie 在 5 分钟内关联已验证身份，用户通过 POST 确认。扩展自行处理同源 POST 时可调用 `ctx.claimInitialOwner(reply, setupToken, identity)` 或 `ctx.acceptInvitation(reply, token, identity)`。令牌只放请求体。

`dashboardInitialized()` 和兼容接口 `personalOnboarded()` 表示管理员已初始化。个人引导由 `personalOnboardingComplete(userId)` 查询、`completePersonalOnboarding(userId)` 标记完成。

## 授权完成后继续任务

扩展在 `extension.json` 的 `requiresSdk` 中声明 `auth.task-resume`。例如，文档工具需要用户先授权访问云盘。服务端扩展可在发起外部写入前，用 `ctx.worker(req)` 或工具收到的 `Worker` 暂停当前尝试。仅支持已批准且能确定本地发起账号的看板、网页或聊天任务。

```ts
import {taskAuthorization, type Worker, type Actor} from '@herald/sdk';

const provider = 'drive.files';

export function begin(worker: Worker) {
  return taskAuthorization.wait(worker, provider);
}

export function finish(actor: Actor, state: string, granted: boolean) {
  return granted
    ? taskAuthorization.resume(actor, provider, state)
    : taskAuthorization.decline(actor, provider, state);
}
```

1. 在服务端调用 `begin`。任务进入 `blocked`，执行令牌立即失效，执行器停止。返回的 `TaskAuthorizationWait` 包含一次性 `state`、`expiresAt`（Unix 毫秒）、`provider`、`userId`、`spaceId`、`taskId` 和 `attempt`。可用 `wait(worker, provider, ttlMs)` 设置有效期，默认 10 分钟，最长 1 小时。
2. 由扩展把授权入口私下发给发起人。把 `state` 关联到扩展的服务端流程，数据库仅保留其摘要。避免将原值写入日志、任务正文、工具返回值或群聊。提供方名称由扩展固定，建议带扩展名前缀。
3. 扩展校验提供方响应、授权范围、发起会话与账号归属，安全保存凭据。用已认证的本地账号调用 `finish`。只有获准后才传 `true`。明确拒绝时传 `false`，任务保持阻塞。两者都消耗一次性状态。
4. 恢复时重新检查账号、空间权限、渠道身份和共享会话。成功后原任务重新排队，保留请求来源、权限和会话。取消、手动继续、任务内容或尝试变更会使原回调失效。已过期、已消费或绑定不符的回调返回 409，撤权返回 403。未确认的外部操作会阻止自动恢复。

这三个调用在服务端事务之外执行。等待与回调可以跨服务重启。扩展应在独立的预检步骤请求授权，避免在已经登记的写操作中调用 `wait`。

## 群聊免打扰

在实例配置中添加 `"groupQuietHours": {"start":"22:00","end":"07:00"}` 即可按实例时区暂停群聊投递。省略或设为 `false` 可关闭。时段含起点、不含终点，支持跨午夜。待发送消息会在实际投递前再检查，旁听插话和临时进度过期不补发，私聊照常。修改配置后重启生效。
