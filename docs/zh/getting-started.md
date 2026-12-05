[English](../en/getting-started.md)

# 快速开始

这一篇带你从一台空的 Linux 服务器开始，把 Herald 跑起来：能在聊天里回话，也能跑完第一个任务。背后的概念（场景、任务、执行器、broker）见 [concepts.md](concepts.md)，全部配置项见 [configuration.md](configuration.md)。

> **关于语言。** 看板和服务端的很多消息（报错、通知、审批提示）目前是中文，文案还没有抽取出来做多语言。智能体自己的回复语言取 `config/profile.json` 的 `language`（默认 `English`），对方用别的语言提问时按对方的语言回答。

## 准备

- 一台 Linux 服务器（下文以 Debian / Ubuntu 为例）。建议 4 核、8 GB 内存起步；每个运行中的任务是一个容器，并行越多，内存越多。
- Docker CE，服务要能访问 `/run/docker.sock`。
- Node.js 26.13 及以上，装在 `/usr/local/bin/node`（systemd 单元和代码都从这个路径启动辅助进程）；另外需要 `pnpm`、`git`、`curl`。
- `sqlite3`（`deploy/restart-safe.sh` 要用）、`tar` 和 `pigz`（每晚快照）。
- 至少一个执行器账号：Claude Code 订阅、Codex 的 API 凭据，或 Antigravity 用的 Gemini API Key。见 [harnesses.md](harnesses.md)。
- 可选：一个指向服务器的域名（HTTPS、飞书登录和给别人用 CLI 都需要），以及飞书、QQ 或微信上的机器人。见 [channels.md](channels.md)。

下面这些路径写死在代码和服务单元里，请照此安装：

| 路径 | 内容 |
|---|---|
| `/opt/herald/app` | 本仓库（服务单元的 `WorkingDirectory`） |
| `/opt/herald/claude-install` | Claude Code，安装时 `HOME` 指向这里（可执行文件在 `.local/bin/claude`） |
| `/opt/herald/worker` | 宿主机上 `image/package.json` 的依赖（飞书通道用的 `lark-cli`） |
| `/srv/herald` | 数据目录（`HERALD_DATA`） |
| `/etc/herald/master.key` | 主密钥（`HERALD_KEY`），和数据分开放 |
| `/usr/local/bin/cryo` | Cryochamber，可选，用于长期唤醒（见 [operations.md](operations.md)） |

## 1. 代码与 profile

```sh
git clone <仓库地址> /opt/herald/app && cd /opt/herald/app
pnpm install --frozen-lockfile
pnpm build                                            # 看板构建到 dist/
cp config/profile.example.json config/profile.json   # 不存在时 deploy/install.sh 也会复制
```

至少改 `owner.name`、`timezone`（`id` 是 IANA 时区名；不写就用主机的时区）、`language` 和 `publicUrl`。用到 GitHub、GitLab 或公司内网时再填 `github`、`gitlab`、`network`。全部字段见 [configuration.md](configuration.md)。

`config/profile.json`、`config/persona.md`、`config/library/`、`config/skills/` 和 `config/mcp.json` 属于你的部署，不会进 git：仓库的 `.gitignore` 已经忽略它们（以及所有 `config/*.local.*` 文件）。想把它们整个放到检出之外，让 `HERALD_CONFIG` 指向别处的 `profile.json`，其余文件就从那个文件所在的文件夹读取。

## 2. 宿主机工具

```sh
# lark-cli：飞书通道用它代表主人读写飞书资料
mkdir -p /opt/herald/worker && cp image/package.json image/package-lock.json /opt/herald/worker/
(cd /opt/herald/worker && npm ci --omit=dev)

# Claude Code，装在独立的 HOME 里；账号稍后在看板里登录
mkdir -p /opt/herald/claude-install
HOME=/opt/herald/claude-install bash -c 'curl -fsSL https://claude.ai/install.sh | bash'
```

用不到的可以跳过：不接飞书就不用 `lark-cli`，不用 Claude Code 执行器就不用装它。Antigravity 需要把 `agy` 放在 `<数据目录>/tools/antigravity/bin/agy`（见 [harnesses.md](harnesses.md)）。

## 3. 执行镜像与辅助容器

每个任务都在镜像 `herald-worker:0.1.0` 的容器里运行（`HERALD_IMAGE` 可以指定另一个构建；Debian 13、Node 26、带 `uv` 的 Python 3.13、LibreOffice、Poppler、Tesseract、pandoc）。在仓库根目录构建：

```sh
scripts/fetch-skills                                       # 按 skills/manifest.json 拉第三方技能到 skills/
docker build -t herald-worker:0.1.0 -f image/Dockerfile .  # 会从 ghcr.io/astral-sh/uv 拉 uv
docker build -t herald-git:1 deploy/git                    # git over SSH（git_remote 工具）用的一次性容器
mkdir -p /srv/herald/control && touch /srv/herald/control/worker-ready
```

`worker-ready` 标记告诉调度器镜像已经就绪。没有任何程序会替你创建它；它不存在时任务一个也不会启动，`/health` 的 `degraded` 里会出现 `worker-image`。

执行器目录（`harnesses/<id>/`）、`prompts/*.mjs`、`core/profile.mjs` 和 `mcp/server.mjs` 在运行时挂进容器，改它们不用重建镜像。`image/herald-tool.mjs` 打在镜像里，改了要重建。只想更新现有镜像里的软件包，见 [operations.md](operations.md)。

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
  - `herald-guest`：`172.30.78.0/24`，网关 `172.30.78.1`，命令行朋友和访客的任务；
- 安装 `deploy/herald.service` 并启动。

服务以 root 身份运行 `node core/main.ts`，开了 `ProtectSystem=strict`，只能写 `/srv/herald`、Docker socket 和 `/dev/shm`。额外的环境变量写进 `/etc/herald/env`（可选）。看板监听 `127.0.0.1:18760`，broker 监听任务网络网关 `172.30.77.1:18761`。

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

## 7. 首次运行：管理员账号

不能让第一个打开页面的人成为管理员。所以在管理员建好之前，服务会生成一次性的**初始化令牌**，写进 `/srv/herald/control/setup-token`（权限 600），同时打印到日志：

```sh
cat /srv/herald/control/setup-token
journalctl -u herald | grep setup
```

打开看板：

1. 填初始化令牌、用户名和至少 14 位的密码。
2. 用身份验证器 App 扫二维码（TOTP，6 位，30 秒），输入验证码。
3. 保存只显示一次的 10 个恢复码。每个恢复码可以代替一次动态验证码，用过即作废。

管理员建好后令牌文件立即删除。之后登录需要密码加新的动态验证码（同一个验证码不能用两次），会话有效 12 小时。除了登录接口、命令行 API 和扩展的 webhook，所有 `/api/` 路由都要求这个会话。也可以在「个人全局记忆」场景配置飞书登录应用并绑定自己的飞书账号，改用飞书登录（见 [channels.md](channels.md)）。

## 8. 连接执行器和聊天渠道

1. **执行器。** 在看板里至少连上一个执行器：用订阅账号登录 Claude Code（看板给出登录链接，并接收授权码），或填写 Codex / Antigravity 的凭据。在「系统 → 执行器」里排好顺序：第一个可用的执行新任务，它出问题时由后面的接手。详见 [harnesses.md](harnesses.md)。
2. **场景与渠道。** 新建一个公司场景，选平台（飞书或 QQ；微信作为飞书场景的第二个入口），填机器人凭据。凭据保存后不再回显。各平台的配置（权限、事件订阅、主人的 ID、「全局入口」机器人）见 [channels.md](channels.md)。
3. **可选：** 公司场景的 GitLab（地址、个人访问令牌、代理）、给自己和朋友用的命令行（[cli.md](cli.md)）、扩展（[extensions.md](extensions.md)）。

## 9. 第一个任务

- **在看板里：** 新建任务 → 选场景，填标题、内容，选模式（`work` 可以写，`qa` 只读）。任务会显示状态、进展和结果。
- **在聊天里：** 私聊机器人，或在群里 @ 它。主人自己的消息默认是授权工作；其他人的消息是只读问答。成员要让它真正办事，发 `/任务 <目标>`，请求会等主人批准（在聊天里回 `批准 <编号>`，或在看板上批准）。
- **在命令行：** `herald ask "…"`（[cli.md](cli.md)）。

主人在聊天里可用的指令：`/状态`（也可以 `/status`）、`/新会话`（也可以 `/reset`）。

## 安全相关的默认值

- **初始化令牌**保护首次设置，之后是密码加动态验证码；恢复码一次一个。
- **仓库里没有任何凭据。** 看板里填的一切都用主密钥以 AES-256-GCM 加密；`/etc/herald/master.key` 与数据分开存放、单独备份。
- **自装扩展默认关闭**（`selfInstall` 不设或不是 `true`）：智能体不能把自己写的代码装进服务。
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
head -c 32 /dev/urandom > /tmp/herald-dev.key
HERALD_DATA=/tmp/herald-dev HERALD_KEY=/tmp/herald-dev.key HERALD_BROKER_HOST=127.0.0.1 node core/main.ts
```

`HERALD_BROKER_HOST=127.0.0.1` 让 broker 监听本机回环地址，而不是任务网络网关。初始化令牌会打印在终端里。打开 `http://127.0.0.1:18760`。

只改看板时，用假数据跑 Vite：

```sh
VITE_MOCK=1 pnpm exec vite
```

假后端（`web/dev/mock.ts`）只在开发服务器里生效，不会进生产构建。写扩展、通道、执行器以及测试方法见 [development.md](development.md)。
