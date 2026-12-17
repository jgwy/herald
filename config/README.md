# 部署配置（profile）

一个部署里所有「属于你」的设置都在 `config/profile.json`：智能体叫什么、主人是谁、用哪个时区说话、公网地址、可选的 GitHub / GitLab / 内网。这里**不放任何密钥**：飞书、QQ、GitLab、Claude 等凭据在看板里填写，加密后存进数据库。

```sh
cp config/profile.example.json config/profile.json   # 然后按下面的说明修改
```

`config/profile.json`、`config/persona.md`、`config/library/`、`config/skills/` 和 `config/mcp.json` 属于你的部署，不要提交进仓库。仓库的 `.gitignore` 已经忽略它们；也可以用 `HERALD_CONFIG` 把配置文件放到仓库外。`deploy/install.sh` 在 `config/profile.json` 不存在时会从示例复制一份。

- 控制服务启动时读取 `config/profile.json`；要放在别处，设置环境变量 `HERALD_CONFIG=/path/to/profile.json`。
- 它启动的进程（任务容器、Claude 驱动、MCP 工具服务）通过环境变量 `HERALD_PROFILE` 拿到同一份内容，不需要读文件。
- 缺省的字段使用内置默认值（见 `core/profile.mjs`）；文件不存在时全部使用默认值。
- 修改后重启控制服务生效（`systemctl restart herald`）。

## 字段

| 字段 | 默认值 | 说明 |
|---|---|---|
| `agent.name` | `Herald` | 智能体的名字：自我介绍、群里被提到时识别、消息署名。 |
| `owner.name` | `主人` | 主人（唯一拥有全部权限的人）的称呼，出现在提示词、私信和审批消息里。 |
| `owner.nickname` | 空 | 主人的别名。群里提到智能体名、`owner.name` 或这个别名时，智能体会旁听并判断是否回应。 |
| `timezone.id` | `UTC` | IANA 时区名。定时唤醒、每日简报、提示词里的「现在几点」都按这个时区。 |
| `timezone.label` | `UTC` | 时区在中文消息里的叫法，如「东京时间」「UTC」。 |
| `language` | `English` | 智能体默认使用的语言。 |
| `publicUrl` | `http://127.0.0.1:18760` | 看板的公网地址（不带结尾斜杠）。用于飞书登录回调（`<publicUrl>/api/auth/feishu/callback`）和命令行客户端的下载、登录链接。看板设置里保存的值优先。 |
| `github.account` | 空 | 主人的 GitHub 登录名。GitHub 工具据此区分「主人自己的仓库」和其他仓库。不用 GitHub 可留空。 |
| `github.orgs` | `[]` | 主人所在、允许用组织令牌操作的 GitHub 组织。 |
| `gitlab.host` | 空 | 公司 GitLab 的主机名（如 `gitlab.example.com`）或完整地址。看板 GitLab 连接的默认地址，也是 SSH Git 转发的目标。 |
| `gitlab.label` | `GitLab` | GitLab 在消息里的显示名。 |
| `network.intranetHosts` | `[]` | 只能从公司内网访问的域名，如 `["corp.example.com"]`；每项匹配该域名及其子域名。这些主机即使解析到内网地址也允许访问，并经 `intranetProxy` 出去。 |
| `network.intranetProxy` | 空 | 通往公司内网的 HTTP 代理（例如跑着 VPN 客户端的容器），如 `http://10.0.0.5:8888`。留空则不走内网代理。 |
| `network.companyHosts` | `[]` | 公司域名（同样按域名及子域名匹配）：即使解析到内网地址也允许访问，服务端工具的写入代理可以写，但**直连**、不经内网代理（公开的公司站点这样更快）。 |
| `network.vpnName` / `network.vpnContainer` | 空 | 内网 VPN 的叫法和容器名，用于内网不通时的提醒（如「公司内网不通…请检查 herald-vpn 容器是否已连接」）。 |
| `network.intranetCheckMinutes` | `15` | 内网探测间隔（分钟）。 |
| `network.intranetRepair` | 空 | 探测失败时先运行一次的修复命令（argv 数组，主机上运行）。 |
| `owner.aliases` | `[]` | 主人的其他叫法（拼音、缩写等）。和智能体名、`owner.name`、`owner.nickname` 一起作为群里的旁听关键词（看板协作设置里保存的值优先）。 |
| `github.orgTokenFile` | 空 | 组织令牌在 `<数据目录>/secrets/` 下的旧文件名；默认 `github-token-org`，那个文件不存在时才用这里的。 |
| `gitlab.scene` | 空 | GitLab 所属的公司场景 id：这个场景的连接页总会显示 GitLab 卡片。 |
| `gitlab.note` | 空 | 写进 `git_remote` 工具说明、跟在 GitLab 主机名后的一句话（如经 VPN 的速度提醒）。 |
| `scenes` | `[]` | 部署自己的公司场景：`[{id, name, platform, position, short?, main?, larkFrom?}]`。启动时给还没有位置的同 id 场景设好名字、平台和看板位置；`short` 是提示词里提到这家公司时的简称；`main: true` 标出主公司（知识整理提示里会点名）；`larkFrom` 是没有自己飞书连接的场景（如 QQ）借用谁的飞书工具（看板设置 `larkBorrow` 优先）。 |
| `companyMarkers` | 未设置 | `{场景 id: [名称…]}`：只属于某家公司的名称。发给另一家公司聊天（全局入口群除外）、且不是本人的消息里出现它们时，消息改发给本人。区分大小写的子串，写得具体一些。 |
| `privacy.serverAddresses` / `privacy.platformNames` / `privacy.secretTerms` / `privacy.selfNames` | `[]` | 外发检查（`core/conversation/collab.ts`）额外拦下的：服务器自己的地址；算力平台的名称（「我的 <平台> token/额度」这类说法）；单独出现就算泄露的凭据名；部署自己的执行器或框架、不该对外说出的名字。只对本人以外的收件人生效。 |
| `models.defaults` | 未设置 | 各执行器按任务角色的默认模型：`{<执行器 id>: {work, qa, light, cli, quiet}}`，缺的角色用 `work`。看板里本人选的模型优先。 |
| `harnesses` | 未设置 | 加载哪些执行器（`harnesses/<id>/`），如 `["claude-code", "codex"]`。未设置时全部加载。 |
| `ops.restartCommand` | 空 | 服务自己重启时用的命令（如装好扩展后）；默认 `deploy/restart-safe.sh`。 |
| `ops.restartLog` | 空 | `herald_ops action=health` 会显示它的最后几行（重启脚本的日志）。 |
| `ops.diskPaths` | `[]` | `herald_ops action=health` 检查剩余空间的路径；默认数据目录和 `/`。 |
| `extensions` | 未设置 | 启用哪些扩展（`extensions/<名字>/`），如 `["my-extension", "example"]`。未设置时加载 `extensions/` 下全部（标了 `optIn` 的除外，如 `example`）；`[]` 一个都不加载。见 `docs/en/extensions.md`。 |

`intranetHosts`、`intranetProxy`、`companyHosts` 同时影响：

- 出口代理 `deploy/egress`：`run.sh` 从这里读出后以 `INTRANET_HOSTS`（逗号分隔）、`INTRANET_PROXY`、`COMPANY_HOSTS` 传给容器；也可以直接用同名环境变量覆盖。都为空时，没有任何主机被当作内网。
- 看板 GitLab 连接的默认代理、经内网访问 GitLab 的 Git over SSH 转发。

### 主人任务的写入出口（`network.ownerWrite`）

| 字段 | 默认 | 含义 |
|---|---|---|
| `network.ownerWrite` | `false` | 设为 `true` 时，**主人本人发起的已授权工作任务**可以对公网主机使用任何 HTTP 方法（POST/PUT/PATCH/DELETE、websocket），例如测试 API key 的速度、调用 webhook、向外部服务提交数据。 |

默认关闭：任务容器只能读公网（GET/HEAD/OPTIONS）。开启后：

- `deploy/egress/run.sh` 额外启动写入代理 `herald-egress-owner`（172.30.77.62，只接入 `herald-internal`，不接入访客网络）；改完要重新运行 `run.sh` 并重启服务。
- 只有满足全部条件的任务拿到写入凭据：主人本人发起（私聊、群里 @、看板或主人的命令行；不含成员代办、旁听、访客、知识整理），模式为已授权工作，不在访客空间。凭据每次启动随机生成，只在任务运行期间有效，而且只能从该任务自己的容器使用；拷给别的容器也无效。
- 其他人的任务、问答、访客照旧走只读代理。内网地址、云元数据、本机地址照旧一律拒绝；`intranetHosts` 里的主机照旧只读。每个写请求都记在代理日志里（`docker logs herald-egress-owner | grep owner-write`）。
- 写入代理没有运行时，任务自动退回只读代理，并在运行事件里提示。

## 不写代码的自定义：persona 与 guide

和 `profile.json` 放在同一个文件夹（`config/`，或 `HERALD_CONFIG` 所在的文件夹），都是可选的，改完重启控制服务生效（已在进行的会话以「规则更新」收到变化）：

- `config/persona.md`：这个部署自己的话（语气、身份补充、长期偏好），原样追加到每个会话的系统提示词末尾，在扩展提示词之后、本人的长期规则之前。命令行朋友的访客会话不加（那里不谈本人的信息）。不要写密钥。
- `config/library/<id>.md`：guide（智能体用 `read_guide <id>` 按需读的说明）。文件名与已有 guide 相同（`identity`、`collab`、`tools`、`work`、`security`、`research`、`memory`、`owner`、`extensions`、`extension-spec`，或扩展的 guide）时替换它的正文，标题、索引里的短名和访问限制不变（`owner`、`extensions`、`extension-spec` 仍只给本人发起的任务）；新文件名就是新 guide，所有任务可读，并自动出现在系统提示词的指南索引里，第一行 `# 标题` 作为标题。文件名只用字母、数字、`-`、`_`。

需要代码的能力（工具、接口、看板卡片、CLI 命令、后台任务）写成扩展，见 `docs/en/extensions.md`。

## 其他环境变量

由 systemd 单元（`deploy/herald.service`）设置，一般不用改：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `HERALD_DATA` | `/srv/herald` | 数据目录：控制库、各场景工作目录、知识库、快照。 |
| `HERALD_KEY` | `/etc/herald/master.key` | 主密钥文件（32 字节随机数），加密数据库里的凭据。与数据分开存放、单独备份。 |
| `HERALD_HOSTS` | 空 | 允许的 Host 头（逗号分隔），用域名访问看板时填域名。 |
| `HERALD_HTTPS` | 空 | 设为 `1` 时登录 Cookie 带 `Secure`，经 HTTPS 访问时启用。 |
| `HERALD_CONFIG` | `config/profile.json` | profile 文件位置；`persona.md`、`library/` 在它所在的文件夹。 |
| `HERALD_EXTENSIONS` | 空 | 额外加载的扩展目录（逗号或冒号分隔），不受 `extensions` 字段限制。 |
| `HERALD_BROKER_HOST` | `172.30.77.1` | broker 监听地址（任务网络的网关），也是调度器交给主人和公司任务的 broker 地址。本地开发、没有 Docker 网络时设为 `127.0.0.1`。 |
| `HERALD_HARNESSES` | 空 | 额外加载的执行器目录（逗号或冒号分隔），不受 `harnesses` 字段限制。 |
| `HERALD_ALLOW_INCOMPATIBLE` | 空 | 设为 `1` 时，`herald` 版本范围不包含当前内核的扩展、通道、执行器也照常加载（只打印警告），用来在新内核上试旧组件。 |
| `HERALD_IMAGE` | `herald-worker:0.1.0` | 执行镜像：每个任务容器和智能体自装扩展的试运行（`op=try`）都用它。 |

额外的环境变量（例如 `HERALD_CONFIG`）可以写进 `/etc/herald/env`，服务单元会读取它（文件可不存在）。
