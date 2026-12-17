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

最小示例（`config/profile.example.json`）：

```json
{
  "agent": {"name": "Herald"},
  "owner": {"name": "Alex", "nickname": ""},
  "timezone": {"id": "UTC", "label": "UTC"},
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
| `owner.name` | `主人` | 提示词、私信和审批请求里对主人的称呼。 |
| `owner.nickname` | `""` | 主人的另一个称呼，提示词里写成 `name（nickname）`。 |
| `owner.aliases` | `[]` | 别人称呼主人的其他方式（拼音、缩写）。和智能体名、`owner.name`、`owner.nickname` 一起作为群里没 @ 时触发旁听的关键词。看板群协作设置里保存的值优先。 |
| `timezone.id` | 主机时区 | IANA 时区名（如 `Asia/Tokyo`）。定时唤醒、每日简报、每晚快照和提示词里的「现在几点」都按它。 |
| `timezone.label` | 同 `id` | 消息里对这个时区的叫法（如「东京时间」）。 |
| `language` | `English` | 智能体默认的回复语言（对方用别的语言提问时仍按对方的语言答）。看板界面无论如何都是中文。 |
| `publicUrl` | `http://127.0.0.1:18760` | 看板的公网地址，不带结尾斜杠。用于飞书登录回调（`<publicUrl>/api/auth/feishu/callback`）、命令行的下载 / 安装 / 登录链接，以及消息里的链接。看板设置里保存的值优先。命令行安装要求它是 HTTPS（本机可以是 HTTP）。 |

### GitHub 与 GitLab

| 字段 | 默认值 | 说明 |
|---|---|---|
| `github.account` | `""` | 主人的 GitHub 登录名。`github` 工具对主人的个人仓库用细粒度令牌，其余用组织令牌。 |
| `github.orgs` | `[]` | 组织令牌可以操作的组织（写进工具说明）。 |
| `github.orgSpaces` | 未设置 | `{"<组织>": ["<场景 id>", …]}`：这些公司场景的成员（在开了成员办事的地方）可以读该组织的私有仓库，问答里也可以。 |
| `github.orgTokenFile` | 未设置 | 组织令牌在 `<数据目录>/secrets/` 下的旧文件名；只在 `secrets/github-token-org` 不存在时使用。 |
| `gitlab.host` | `""` | 公司 GitLab 的主机名（`gitlab.example.com`）或地址。看板 GitLab 连接的默认地址、SSH Git 转发（`git_remote`）的目标，也是经 `network.intranetProxy` 定期探测的主机。 |
| `gitlab.label` | `GitLab` | GitLab 在消息和工具说明里的显示名。 |
| `gitlab.scene` | `""` | 一个公司场景 id，它的连接页总会显示 GitLab 卡片。 |
| `gitlab.note` | `""` | 随 profile 传给任务进程；目前核心提示词没有用到它。 |

GitHub 令牌是文件：`<数据目录>/secrets/github-token`（细粒度，个人）和 `<数据目录>/secrets/github-token-org`（经典令牌，组织）。见 [integrations.md](integrations.md)。

### 网络

| 字段 | 默认值 | 说明 |
|---|---|---|
| `network.intranetHosts` | `[]` | 只能从公司内网访问的域名，如 `["corp.example.com"]`；每项匹配该域名及其子域名。即使解析到内网地址也允许访问，并经 `intranetProxy` 出去。对任务只读。 |
| `network.intranetProxy` | `""` | 通往公司内网的 HTTP 代理（例如跑着 VPN 客户端的容器），如 `http://192.0.2.10:8888`。为空则不走内网。 |
| `network.companyHosts` | `[]` | 公司域名：即使解析到内网地址也允许访问，服务端工具可以写，但直连、不经内网代理。 |
| `network.vpnName`、`network.vpnContainer` | `""` | 内网探测失败时，提醒里用的名字（「请检查 `<vpnContainer>` 的 VPN 是否已连接」）。 |
| `network.intranetCheckMinutes` | `15` | 经 `intranetProxy` 访问 `gitlab.host` 的间隔（启动三分钟后第一次）。连不上时提醒本人一次，恢复后再说一次。 |
| `network.intranetRepair` | `[]` | 可选的修复命令（argv 数组，在主机上运行），检查失败时先试一次，例如把 VPN 客户端重新打开的脚本；它输出的最后一行写进事件。为空则只提醒。 |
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
| `scenes` | `[]` | 关于你在看板里建好的公司场景的补充信息：`[{"id": "co-1a2b3c4d", "name": "Acme", "short": "Acme", "main": true, "larkFrom": "co-…"}]`。`short`（没有就用 `name`）是提示词里对这家公司的称呼；`main: true` 标出主公司（它的成员可以改设置值，知识整理会把主公司的资料归到这里）；`larkFrom` 指定一个没有自己飞书连接的场景借用哪个场景的飞书工具（看板设置 `larkBorrow` 优先）。`id` 必须是看板上显示的场景 id。 |
| `companyMarkers` | 未设置 | `{"<场景 id>": ["名称", …]}`：只属于某家公司的名称。发往另一家公司聊天（主人的全局入口群除外）、且收件人不是主人本人的消息里出现它们时，消息改发给主人。区分大小写的子串匹配，写得具体些。以 `_` 开头的键会被忽略。 |
| `privacy.serverAddresses` | `[]` | 服务器自己的地址；出现在发给主人以外的人的消息里时扣下。 |
| `privacy.platformNames` | `[]` | 算力平台的名称，在「我的 `<平台>` token / 额度」这类说法里扣下。 |
| `privacy.secretTerms` | `[]` | 单独出现就算泄露的凭据名。 |
| `privacy.selfNames` | `[]` | 本部署自己的执行器或框架、不该对外说出的名字。多个词组成的名字出现在任何地方都扣下；短名字只在（开了 `hideSelf` 时）智能体说自己是它、跑在它上面时扣下。 |
| `privacy.hideSelf` | 未设置（关闭） | 设为 `true` 时，发给主人以外的人、说出智能体用的是哪个模型、框架或运行环境的消息会被扣下。 |

这些词扩充 `core/conversation/collab.ts` 的外发检查；凭据（包括命令行密钥）、服务器路径和内部标记无论如何都会被拦。

### 组件与模型

| 字段 | 默认值 | 说明 |
|---|---|---|
| `extensions` | 未设置 | 加载 `extensions/` 下哪些目录，如 `["my-extension", "example"]`。未设置：全部加载，标了 `optIn` 的除外（如 `example`）。`[]`：一个都不加载。`HERALD_EXTENSIONS` 里的目录不受它限制。见 [extensions.md](extensions.md)。 |
| `harnesses` | 未设置 | 加载 `harnesses/` 下哪些目录，如 `["claude-code", "codex"]`。未设置：全部。`HERALD_HARNESSES` 里的目录不受它限制。 |
| `models.defaults` | 未设置 | 各执行器按任务角色的默认模型：`{"<执行器 id>": {"work": "…", "qa": "…", "light": "…", "cli": "…", "quiet": "…"}}`；缺的角色用 `work`。主人在看板里选的模型优先。 |
| `selfInstall` | 未设置（关闭） | 设为 `true` 时，智能体可以把自己写的扩展装进运行中的服务（`owner_config action=extension op=install`），每一个都要主人在私聊里批准确切的文件后才装。否则安装被拒绝；在任务容器里跑的小工具（`op=tool_save`）照常可用。 |

### 运维

| 字段 | 默认值 | 说明 |
|---|---|---|
| `ops.restartCommand` | `""` | 服务自己重启时用的命令（如装好扩展后）。默认：应用目录下的 `bash deploy/restart-safe.sh`。 |
| `ops.restartLog` | `""` | `herald_ops action=health` 会显示它最后几行的日志文件（例如重启脚本的日志）。 |
| `ops.diskPaths` | `[]` | `herald_ops action=health` 报告剩余空间的路径。默认：数据目录和 `/`。 |

### 命令行

| 字段 | 默认值 | 说明 |
|---|---|---|
| `cli.keyPrefix` | `hrd_` | 新命令行密钥的前缀。外发检查和日志脱敏按它识别密钥。已有密钥不管当初是什么前缀都继续可用（按哈希查找）。 |
| `cli.changelog` | `cli-changelog.md` | 更新记录文件，相对配置文件夹：`## <版本> · <日期>` 标题，下面是 `- ` 开头的行，新的在前。在 `/cli/changelog` 和 `/cli` 页面上提供。 |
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
| `HERALD_HOSTS` | `""` | 额外允许的 `Host` 头，逗号分隔（你的域名）。`127.0.0.1:18760` 和 `localhost:18760` 总是允许；其他一律 403。 |
| `HERALD_HTTPS` | `""` | 设为 `1` 时会话 Cookie 带 `Secure`。经 HTTPS 提供时设置。 |
| `HERALD_BROKER_HOST` | `172.30.77.1` | broker 的监听地址（任务网络网关），也是调度器交给主人和公司任务的 broker 地址。没有 Docker 网络的本地开发设为 `127.0.0.1`。 |
| `HERALD_EXTENSIONS` | `""` | 额外的扩展目录（逗号或冒号分隔），不受 `extensions` 字段限制，`optIn` 的也加载。 |
| `HERALD_HARNESSES` | `""` | 额外的执行器目录（逗号或冒号分隔），不受 `harnesses` 字段限制。 |
| `HERALD_ALLOW_INCOMPATIBLE` | `""` | 设为 `1` 时，`herald` 版本范围不包含当前内核的扩展、通道、执行器也照常加载，只打印警告。 |
| `HERALD_IMAGE` | `herald-worker:0.1.0` | 执行镜像：每个任务容器和自装扩展的试运行都用它。想试另一个构建（例如新标签）时设置。 |
| `TZ` | `UTC`（服务单元） | 服务进程的时区；智能体的时区来自 `timezone.id`。 |

脚本用到的：

| 变量 | 使用者 | 说明 |
|---|---|---|
| `HERALD_APP` | `deploy/restart-safe.sh` | 脚本不是从 `<应用>/deploy` 运行时的应用目录（默认 `/opt/herald/app`）。 |
| `HERALD_SERVICE` | `deploy/restart-safe.sh`、服务本身 | systemd 单元名（默认 `herald`）：脚本重启的单元，也是服务读取扩展日志行（`owner_config` `extension` `op=logs`）的 journal。 |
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

- **`config/persona.md`**：这个部署自己的话（语气、身份、长期偏好），追加到每个会话的系统提示词里。系统提示词的组装顺序：核心提示词（`prompts/system.mjs`）→ 扩展的 `prompt.system`（命令行朋友用 `prompt.guest`）→ `persona.md` → 主人的长期规则 → 执行器的附注。`guest` 场景的任务（命令行朋友和访客）不加。会话开始时读取；已在进行的会话以「规则更新」收到变化。不要写密钥。
- **`config/library/<id>.md`**：智能体用 `read_guide <id>` 读的指南。文件名与已有指南相同（`identity`、`collab`、`tools`、`work`、`security`、`memory`、`owner`、`extensions`、`extension-spec`，或扩展的指南）时替换它的正文，标题、索引里的短名和访问限制不变（`owner`、`extensions`、`extension-spec` 仍只给主人本人发起的任务）。新文件名就是新指南，所有任务可读，自动列进系统提示词的指南索引，第一行 `# ` 作为标题。文件名只用字母、数字、`-`、`_`。
- **`config/skills/<id>/SKILL.md`**：你自己的技能（Anthropic 技能格式：开头写 `name:` 和 `description:`）。挂进每个任务容器的 `/opt/worker/skills/<id>/`，覆盖同名的拉取技能或扩展技能。启动时读一次，新增后要重启。第三方技能由 `scripts/fetch-skills` 按 `skills/manifest.json` 拉取，打进镜像。

中性的默认提示词在 `prompts/`（见 `prompts/README.md`）。不要为了一个部署去改它们：用上面这些文件，或扩展的提示词钩子。

## 在看板里的设置

有些行为在看板里设置，不在文件里：执行器顺序、各角色的模型和思考强度；群协作：并行任务数（默认 4）、每群每小时回复其他 agent 的次数（默认 8）、带入的聊天上下文条数（默认 20）、换新会话的阈值（默认 60 000 token）、巡检间隔；每日简报时间（「偏好」，默认按 profile 时区的 `20:00`）；成员办事和预先授权（通过和智能体对话设置）。它们存在 `settings` 表里，随备份一起保存。
