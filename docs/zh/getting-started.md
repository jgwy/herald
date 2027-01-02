[English](../en/getting-started.md)

# 快速开始

这一篇带你从一台空的 Linux 服务器开始，把 Herald 跑起来：能在聊天里回话，也能跑完第一个任务。背后的概念（场景、任务、执行器、broker）见 [concepts.md](concepts.md)，全部配置项见 [configuration.md](configuration.md)。

> **语言。** 登录页和账号设置支持英文、简体中文、香港繁体中文和台湾繁体中文。可以用中文看板，让智能体用英文回复。参见[界面与回复语言](configuration.md#界面与回复语言)。

## 准备

- 一台 Linux 服务器（下文以 Debian / Ubuntu 为例）。建议 4 核、8 GB 内存起步；每个运行中的任务是一个容器，并行越多，内存越多。
- Docker CE，服务要能访问 `/run/docker.sock`。
- Node.js 26.15.1 及以上，装在 `/usr/local/bin/node`（systemd 单元和代码都从这个路径启动辅助进程）；另外需要 `pnpm`、`git`、`curl`。
- `sqlite3`（`deploy/restart-safe.sh` 要用）、`tar` 和 `pigz`（每晚快照）。
- 至少一个执行器账号：Claude Code 订阅、Codex 的 API 凭据，或 Antigravity 用的 Gemini API Key。见 [harnesses.md](harnesses.md)。
- 可选：一个指向服务器的域名（HTTPS、飞书登录和给别人用 CLI 都需要），以及飞书、QQ 或微信上的机器人。见 [channels.md](channels.md)。

以下示例采用默认安装路径。使用命名实例时，所有部署脚本都要传入同一组实例参数。

| 路径 | 内容 |
|---|---|
| `/opt/herald/app` | 本仓库（服务单元的 `WorkingDirectory`） |
| `/opt/herald/claude-install` | Claude Code，安装时 `HOME` 指向这里（可执行文件在 `.local/bin/claude`） |
| `/opt/herald/worker` | 宿主机上 `deploy/worker/package.json` 的依赖（飞书通道用的 `lark-cli`） |
| `/srv/herald` | 数据目录（`HERALD_DATA`） |
| `/etc/herald/master.key` | 主密钥（`HERALD_KEY`），和数据分开放 |

## 1. 代码与 profile

```sh
git clone https://github.com/jgwy/herald.git /opt/herald/app && cd /opt/herald/app
pnpm install --frozen-lockfile
npm run init                                          # 从 deploy/profile.example.json 生成 config/profile.json（不存在时 deploy/install.sh 也会复制）
pnpm build                                            # 看板构建到 dist/
```

至少改 `owner.name`、`timezone`（`id` 是 IANA 时区名；不写就用主机的时区）、`defaultLocale`、`language` 和 `publicUrl`。用到 GitHub、GitLab 或公司内网时再填 `github`、`gitlab`、`network`。全部字段见 [configuration.md](configuration.md)。

`config/profile.json`、`config/persona.md`、`config/library/`、`config/skills/` 和 `config/mcp.json` 属于你的部署，不会进 git：仓库的 `.gitignore` 已经忽略它们（以及所有 `config/*.local.*` 文件）。想把它们整个放到检出之外，让 `HERALD_CONFIG` 指向别处的 `profile.json`，其余文件就从那个文件所在的文件夹读取。

可用 `npm run init -- --dry-run` 查看将要创建的文件。初始化会保留已有配置和技能清单。将配置放在检出目录之外时，显式设置 `HERALD_CONFIG` 与 `HERALD_DATA`，再运行 `npm run init -- --instance`。外部技能目录通过 `HERALD_SKILLS` 指定。构建看板、安装服务、配置代理和重启服务时使用相同的实例参数。环境变量示例见 [deploy/.env.example](../../deploy/.env.example)。

## 2. 宿主机工具

```sh
# lark-cli：飞书通道用它代表主人读写飞书资料
mkdir -p /opt/herald/worker && cp deploy/worker/package.json deploy/worker/package-lock.json /opt/herald/worker/
(cd /opt/herald/worker && npm ci --omit=dev)

# Claude Code，装在独立的 HOME 里；账号稍后在看板里登录
mkdir -p /opt/herald/claude-install
HOME=/opt/herald/claude-install bash -c 'curl -fsSL https://claude.ai/install.sh | bash'
```

用不到的可以跳过：不接飞书就不用 `lark-cli`，不用 Claude Code 执行器就不用装它。Antigravity 需要把 `agy` 放在 `<数据目录>/tools/antigravity/bin/agy`（见 [harnesses.md](harnesses.md)）。

## 3. 执行镜像与辅助容器

每个任务都在镜像 `herald-worker:0.1.0` 的容器里运行（`HERALD_IMAGE` 可以指定另一个构建；Debian 13、Node 26、带 `uv` 的 Python 3.13、LibreOffice、Poppler、Tesseract、pandoc）。在仓库根目录构建：

```sh
scripts/fetch-skills                                              # 共享检出目录的技能，单实例目录用法见下文
docker build -t herald-worker:0.1.0 -f deploy/worker/Dockerfile .  # 会从 ghcr.io/astral-sh/uv 拉 uv
docker build -t herald-git:1 deploy/git                    # git over SSH（git_remote 工具）用的一次性容器
deploy/check-worker.sh herald-worker:0.1.0
install -d -m 700 /srv/herald /srv/herald/control
touch /srv/herald/control/worker-ready
```

`worker-ready` 标记告诉调度器镜像已经就绪。没有任何程序会替你创建它；它不存在时任务一个也不会启动，`/health` 的 `degraded` 里会出现 `worker-image`。

各实例独立管理技能时，用以下命令替换默认的初始化和拉取步骤。两次调用使用相同的环境变量。拉取命令只处理 `$HERALD_DATA/skills` 下的清单和技能，指定 `HERALD_SKILLS` 时使用该目录。共用同一检出目录的实例都能读取仓库下的 `skills/`。

```sh
export HERALD_DATA=/srv/herald-team
export HERALD_CONFIG="$HERALD_DATA/config/profile.json"
npm run init -- --instance
scripts/fetch-skills --instance
```

每个任务启动时挂载只读技能目录。修改技能目录后重启服务即可。

执行器目录（`harnesses/<id>/`）、`prompts/*.mjs`、`core/profile.mjs` 和 `core/mcp/server.mjs` 在运行时挂进容器，改它们不用重建镜像。`deploy/worker/herald-tool.mjs` 打在镜像里，改了要重建。只想更新现有镜像里的软件包，见 [operations.md](operations.md)。

## 4. 系统服务、网络与主密钥

```sh
deploy/install.sh
```

这个脚本（以 root 运行）会：

- 创建 `/etc/herald` 和 `/srv/herald`（权限 700）；
- 没有主密钥时生成 32 字节的 `/etc/herald/master.key`；
- `config/profile.json` 不存在时从示例复制一份；
- 创建两个任务网络，都是 `--internal`（没有出网路由）：
  - `herald-internal`：`172.30.77.0/24`，网关 `172.30.77.1`，主人和公司的任务；
  - `herald-guest`：`172.30.78.0/24`，网关 `172.30.78.1`，命令行成员和访客的任务；
- 安装 `deploy/herald.service` 并启动。

服务以 root 身份运行 `node core/main.ts`，开了 `ProtectSystem=strict`，只能写 `/srv/herald`、Docker socket 和 `/dev/shm`。额外的环境变量写进 `/etc/herald/env`（可选）。看板监听 `127.0.0.1:18760`，broker 监听任务网络网关 `172.30.77.1:18761`。

运行期间保持应用目录只读。更新服务时请遵循[运维文档](operations.md)。

服务单元设置了 `KillMode=process`：重启只停服务进程，运行中任务的执行器（宿主机上的驱动如 Claude Code，以及容器）继续运行，新进程会重新接管它们。`deploy/restart-safe.sh` 依赖这个设置，单元没有它时拒绝重启。

检查：

```sh
systemctl status herald
journalctl -u herald -n 50
curl -s http://127.0.0.1:18760/health
```

## 5. 出口代理

任务容器没有出网路由，只能经任务网络上的代理（mitmproxy）读网页：

```sh
deploy/egress/run.sh
```

它构建 `herald-egress:1` 并启动：

- `herald-egress`，`172.30.77.60:8080`（在 `herald-guest` 上是 `172.30.78.60`）：只读。对公网只放行 GET/HEAD/OPTIONS，外加 `git clone` 用的只读 POST；内网地址段、云元数据和 Herald 自己的网络一律拒绝。
- `herald-egress-rw`，`172.30.77.61`：带口令，只给服务端代执行的工具用，只能写内网 / 公司主机。
- `herald-egress-owner`，`172.30.77.62`：只在 `network.ownerWrite` 为 `true` 时启动（默认关闭），见 [configuration.md](configuration.md)。

容器信任 `<数据目录>/egress/ca-bundle.pem`（系统根证书加代理的 CA）。改了 profile 的 `network.*` 或 `config/mcp.json` 里的 `url` 服务器后，重新运行这个脚本。

## 6. 用 Caddy 配 HTTPS（可选）

没有域名时，用 SSH 隧道，然后打开 `http://127.0.0.1:18760`：

```sh
ssh -N -L 127.0.0.1:18760:127.0.0.1:18760 <用户>@<服务器>
```

有域名（比如 `agent.example.com`）时：

1. 把 `deploy/Caddyfile` 复制到 `/etc/caddy/Caddyfile`，把 `agent.example.com` 换成你的域名。第一次重载前先建好它要写的日志文件，否则重载会失败：
   ```sh
   install -d -o caddy -g caddy /var/log/caddy
   install -o caddy -g caddy -m 640 /dev/null /var/log/caddy/herald-access.log
   systemctl reload caddy
   ```
2. 把 `deploy/https.conf` 换好域名，复制到 `/etc/systemd/system/herald.service.d/https.conf`。它设置 `HERALD_HOSTS`（服务接受的 Host 头）和 `HERALD_HTTPS=1`（登录 Cookie 带 `Secure`）。然后 `systemctl daemon-reload && systemctl restart herald`。
3. 把 `config/profile.json` 的 `publicUrl` 设为 `https://agent.example.com`，重启服务。

Caddyfile 还会写 JSON 请求日志并传递请求编号；放在 CDN 后面时要告诉 Caddy CDN 的地址段。这两件事见 [operations.md](operations.md)。

### 同机运行多个实例

为每个实例分配不同的 `HERALD_INSTANCE`、`HERALD_PORT` 和两个互不重叠的 /24 子网（`HERALD_SUBNET_INTERNAL`、`HERALD_SUBNET_GUEST`）。命名实例默认使用 `/opt/<实例名>/app`、`/srv/<实例名>`、`/etc/<实例名>`。安装程序将实例参数写入配置目录里的 `instance.env`。后续运行出口和重启脚本时传入同一实例名和自定义配置目录，反向代理指向对应端口。

### 更新执行器镜像

从旧版升级时，用本版 Dockerfile 重建或用 `deploy/worker/Dockerfile.update` 更新 worker 镜像。OpenCode 和 Pi 在容器中运行，需要模型名、接口地址和密钥。OpenCode 使用 OpenAI 兼容接口，Pi 支持 OpenAI 与 Anthropic。通用 ACP 命令需要额外安装到容器中。

## 7. 首次运行：管理员账号

不能让第一个打开页面的人成为管理员。所以在管理员建好之前，服务会生成一次性的**初始化令牌**，写进 `/srv/herald/control/setup-token`（权限 600）：

```sh
cat /srv/herald/control/setup-token
```

打开看板：

1. 填初始化令牌、用户名和至少 14 位的密码。
2. 用身份验证器 App 扫二维码（TOTP，6 位，30 秒），输入验证码。
3. 保存只显示一次的 10 个恢复码。每个恢复码可以代替一次动态验证码，用过即作废。

管理员建好后令牌文件立即删除。之后登录需要密码加新的动态验证码（同一个验证码不能用两次），会话有效 12 小时。除了登录接口、命令行 API 和扩展的 webhook，所有 `/api/` 路由都要求这个会话。也可以在「个人全局记忆」场景配置飞书登录应用并绑定自己的飞书账号，改用飞书登录（见 [channels.md](channels.md)）。

## 8. 连接执行器和聊天渠道

1. **执行器。** 在看板里至少连上一个执行器：用订阅账号登录 Claude Code（看板给出登录链接，并接收授权码），或填写 Codex / Antigravity 的凭据。在「智能体与系统 → 执行器与模型」里排好顺序：第一个可用的执行新任务，它出问题时由后面的接手。详见 [harnesses.md](harnesses.md)。
2. **可选的聊天渠道。** 新建一个公司场景，选平台（飞书或 QQ；微信作为飞书场景的第二个入口），填机器人凭据。凭据保存后不再回显。各平台的配置（权限、事件订阅、主人的 ID、「全局入口」机器人）见 [channels.md](channels.md)。
3. **可选：** 公司场景的 GitLab（地址、个人访问令牌、代理）、给自己和成员用的命令行（[cli.md](cli.md)）、扩展（[extensions.md](extensions.md)）。

## 9. 第一个任务

先从看板创建一个只读任务，例如“17 加 25 是多少？只回答数字。”完成后应显示 `42`。若一直排队，检查 `worker-ready` 和 `/health` 中的执行器就绪情况。跑通后可以在独立项目中[构建自己的团队门户](devkit.md)。

- **在看板里：** 新建任务 → 选场景，填标题、内容，选模式（`work` 可以写，`qa` 只读）。任务会显示状态、进展和结果。
- **在聊天里：** 私聊机器人，或在群里 @ 它。成员可用 `/任务 <目标>` 发起工作请求。空间策略决定是否需要审批。收到审批请求后，所有者可以回复 `批准 <编号>` 或 `拒绝 <编号>`，也可以在看板上决定。
- **在命令行：** `herald ask "…"`（[cli.md](cli.md)）。

主人在聊天里可用的指令：`/状态`（也可以 `/status`）、`/新会话`（也可以 `/reset`）。

## 安全相关的默认值

- **初始化令牌**保护首次设置，之后是密码加动态验证码；恢复码一次一个。
- **仓库里没有任何凭据。** 看板里填的一切都用主密钥以 AES-256-GCM 加密；`/etc/herald/master.key` 与数据分开存放、单独备份。
- **扩展由管理员部署。** 用[开发工具包](devkit.md#部署与升级)检查、测试和构建扩展。应用目录可以保持只读，扩展放在独立目录中。
- **隐藏自身模型 / 框架需要主动开启**（`privacy.hideSelf`）。
- **主人写入出口默认关闭**（`network.ownerWrite: false`）：任务只能读网页。
- **`X-Forwarded-For` 只信任来自 `127.0.0.1` 的**（本机反向代理）；Host 头必须是 `127.0.0.1:18760`、`localhost:18760` 或 `HERALD_HOSTS` 里列出的；非 GET 请求必须带匹配的 `Origin`。
- **命令行的安装和更新要求 HTTPS**（本机可以用 HTTP）。

## 本地开发

可以在工作站上不建 Docker 网络就跑内核（没有 Docker 和执行镜像时任务跑不起来，但看板、API 和扩展都能加载）：

```sh
pnpm install --frozen-lockfile
scripts/check                          # 类型检查、.mjs 语法检查、「组件只经 SDK 引用内核」检查
pnpm build                             # 服务从 dist/ 提供看板
T=$(mktemp -d)
(umask 077; head -c 32 /dev/urandom > "$T/master.key")
HERALD_DATA="$T/data" HERALD_KEY="$T/master.key" HERALD_BROKER_HOST=127.0.0.1 node core/main.ts
```

`HERALD_BROKER_HOST=127.0.0.1` 让 broker 监听本机回环地址，而不是任务网络网关。从 `$T/data/control/setup-token` 读取初始化令牌。打开 `http://127.0.0.1:18760`。

只改看板时，用假数据跑 Vite：

```sh
VITE_MOCK=1 pnpm dev
```

假后端（`web/dev/mock.ts`）只在开发服务器里生效，不会进生产构建。写扩展、通道、执行器以及测试方法见 [development.md](development.md)。
