[English](../en/operations.md)

# 运维

日常运行 Herald：升级与重启、备份、健康检查、日志与事件、长期唤醒，以及出问题时查什么。路径按默认值（`/opt/herald/app`，数据在 `/srv/herald`），见 [configuration.md](configuration.md)。

## 单机多实例部署

以下选项默认关闭或保持原有行为。每个实例仍需使用独立的服务名、数据目录、主密钥、Docker 网络、端口和出口代理。

- 使用与安装时相同的实例参数执行 `HERALD_LOW_MEMORY=1 deploy/install.sh`，再重启服务。生成的 systemd 服务只对控制进程启用 `--optimize-for-size --max-semi-space-size=2`。请在真实负载下观察 CPU 和延迟。恢复默认设置时使用 `HERALD_LOW_MEMORY=0` 重新安装并重启。
- 将下列选项合入实例配置。在没有任务运行的维护时段，先运行 `deploy/egress/run.sh` 更新代理容器标签，再重启服务。旧容器缺少标签，无法按需启停。

```json
{
  "network": {"egressIdleSeconds": 180, "serverWriteProxy": false},
  "scheduler": {"minFreeMiB": 2048, "maxStarting": 1}
}
```

`egressIdleSeconds` 是空载检查间隔，范围为 30–86400 秒，默认 0 表示关闭。启动中、运行中或仍有独立任务容器时跳过检查。空载时停止本实例的只读代理和本人写入代理，下次启动任务时按权限唤醒对应代理并等待就绪。第一次请求会多出冷启动时间。仅当这两个代理专供任务容器使用时启用此功能。服务端内网写入代理默认启用，不参与空载停机。确认没有集成依赖它之后才能将 `serverWriteProxy` 设为 `false`。保持 `ownerWrite` 原有设置。

当 Node 报告的可用内存低于 `minFreeMiB`，健康检查会标记 `memory-pressure`，新任务留在队列中，约五秒后重新检查。`maxStarting` 限制本进程同时启动的任务数。两项默认均为 0，表示不限制。`maxParallel` 仍控制运行并发。这些设置没有跨进程预留内存。

在隔离的 Linux 环境运行 `node tests/idle-memory.bench.mjs`，再加 `--low-memory` 对比。用 `--load-sdk` 可预载飞书 SDK，无需登录。脚本默认启动三个临时实例，可用 `--headless --instances=10` 测量十个精简实例。加上 `--low-memory --restart` 测量无编译缓存的首次启动与重启，再将 `--restart` 换为 `--compile-cache` 对照安装脚本的低内存模式。每个阶段分别输出 PSS 和从启动到健康检查通过的耗时中位数。确认内存有余量再增加数量。脚本从 27100 起连续使用回环端口，通过 `smaps_rollup` 统计控制进程内存。部署容量还要计入代理、容器垫片、在线通道、热会话、磁盘缓存、操作系统和并发沙箱峰值。

运行 `node tests/dispatch.bench.mjs` 可以测量从 1,500 个排队任务中挑选下一项的耗时。每条提示词为 24 KiB。脚本执行 15 次选择，报告中位耗时和包含建库过程的进程峰值 RSS，不会执行任务。

低内存模式还会将 SQLite 页缓存目标设为 8 MiB，并关闭文件映射。默认模式保留 64 MiB 页缓存目标和 256 MiB 映射上限。这些参数只描述数据库配置。调优时应使用相同数据集对比磁盘读写和请求延迟。会话过期、用户角色与成员撤权始终以当前记录为准。

团队部署可在相同的 Node 版本和硬件上分别执行以下命令，使用临时数据库与模拟账号。

- `node tests/team-auth.bench.mjs` — 会话鉴权和可写空间查询
- `node tests/task-events.bench.mjs` — 空闲订阅、状态快照和事件补收
- `HERALD_LOW_MEMORY=1 node --optimize-for-size --max-semi-space-size=2 tests/dashboard.bench.mjs` — 看板响应和事件分发

### 多实例共享启动额度

同一台主机上，使用同一系统账号的受信控制进程可以通过 `scheduler.startPool` 分摊突发启动压力。将以下设置合入各实例的配置。省略此项时沿用本地调度，不打开共享数据库，也不轮询。

```json
{"scheduler":{"startPool":{"file":"/var/lib/herald-pool/starts.sqlite","slots":4}}}
```

在本地文件系统创建父目录，所有者设为服务账号，权限设为 `0700`。如使用随附的 systemd 沙箱，为每个参与单元的 `[Service]` 覆盖配置添加 `ReadWritePaths=/var/lib/herald-pool`，重新加载 systemd 并重启服务。各实例使用相同的绝对路径和正整数额度。避开网络文件系统、各单元独立的临时目录和工作容器可访问的路径。调整额度或迁移文件前，先等待启动结束并停止相关实例。

每个进程最多保留一个按先来先服务排序的等待位置。任务获得额度前保留在队列中。启动成功或失败时归还额度，运行中的任务继续受各自实例的并发限制。等待记录在停止重试五秒后失效，启动租约有效期为 30 秒，每 7.5 秒续约。进程异常退出后，其他实例下次申请时清理过期记录。数据库仅存临时调度标识、额度和期限。生效中的额度配置冲突或数据库不可用时，调度器暂停启动并自动重试。登录后查看健康报告中的 `detail.startPool`，其取值为 `disabled`、`ready`、`waiting`、`capacity` 或 `unavailable`。仅 `unavailable` 会将 `start-pool` 标为降级。

如需限制整台主机同时运行的任务容器数量，在同一池的所有实例上设置正整数 `maxWorkers`。例如，下面的配置允许最多 4 个并发启动，启动中和运行中的任务容器合计最多 8 个。省略 `maxWorkers` 时只限制启动并发。根据实际容器峰值选取额度，并为控制服务、代理和系统留出余量。

```json
{"scheduler":{"startPool":{"file":"/var/lib/herald-pool/workers.sqlite","slots":4,"maxWorkers":8}}}
```

所有参与实例应运行相同的调度实现，连接同一个 Docker 守护进程，并共享同一个池文件。首次启用或更改运行额度前，先排空任务容器并停止各实例，再统一切换到新的池文件。平时重启保留原文件。已有的无标签容器、独立工具和其他池的任务不计入此额度。

容量用尽时，`detail.startPool` 显示 `capacity`。队首实例按需查询 Docker，以随机标签确认哪些任务仍在运行。控制进程退出后仍存活的容器继续占用额度。查询失败时保留记录并重试。可在本机运行 `node tests/worker-capacity.integration.mjs <本地镜像>` 验证退出与替换。镜像需提供 Node，临时容器关闭网络且不挂载宿主机目录。

运行 `node tests/start-pool.bench.mjs 100 4` 可单独测量突发启动，最多十个进程共用 100 个独立连接和四个额度，每个客户端模拟 50 毫秒的准备工作，全程无需 Docker 或外部服务。可改变额度，对比占用峰值、等待时间第 95 百分位和总耗时。

第三个参数可以指定总启动数。例如 `node tests/start-pool.bench.mjs 12 4 48` 会让 12 个客户端争用 4 个启动额度，每个客户端在同一连接上依次启动 4 次。此模式最多使用 16 个进程。所有工作同时入队，等待时间第 95 百分位包含同一实例内前序任务的启动耗时。调整启动额度时，应测量实际负载下的启动时间，并计入唤醒空闲代理的耗时。任务释放启动额度后仍可继续运行。

第四个参数可设置模拟运行上限。`node tests/start-pool.bench.mjs 11 4 38 8` 在启动后继续模拟 150 毫秒的运行时间，分别输出启动峰值 `peak` 和包含启动阶段的容器峰值 `workerPeak`。

评估内存时，分别记录控制进程、各出口代理、容器垫片和工作容器的 PSS。保持渠道、扩展和任务历史规模一致，再比较调优前后数据。空数据库的无界面基准仅用于测量控制进程的基础开销。并发启动数和运行中工作容器的峰值应分别统计。

### 工作节点调度

默认只使用本机。需要跨机时，先安装并启用提供 `workerPlacement` 的受信扩展，再在部署配置中指定扩展名。例如，已安装名为 `fleet` 的扩展时可以使用以下设置。

```json
{
  "scheduler": {
    "startPool": {"file": "/var/lib/herald-pool/starts.sqlite", "slots": 2, "maxWorkers": 4},
    "placementProvider": "fleet"
  }
}
```

容器名前缀 `hw-<节点标识>--` 用于路由。实例名请避开这一前缀，也请避开恰好以 `hw-<节点标识>-` 结尾的同名形式。某个空间和执行器组合没有空位时，调度器会在同一轮继续尝试其他可用组合。

此例优先在本机启动，最多同时启动 2 个、本机合计 4 个任务容器。本机运行额度用尽后才将符合条件的任务交给扩展选择节点。控制服务仍负责请求鉴权、会话、审批和结果。私人空间、本人请求、本人补答、历史知识整理任务、宿主驱动、需要写代理或外部 MCP 的任务都留在本机。自定义挂载无法映射、扩展需要额外环境变量时，也会保留在本机等待。

- 节点地址、容量和连接配置由部署方的扩展管理。仅填写节点列表不会启用调度。指定的扩展未加载或缺少运行额度时，服务会在开始处理任务前给出配置错误。
- 在每台节点上预置固定镜像、相同的应用与依赖、独立的内部网络、指向本实例 broker 的受保护中继和常驻只读出口。只共享任务允许的文件子树，保证目录映射、UID/GID 和写入可见性一致。控制库、宿主凭据和 Docker 套接字不进入任务容器。
- 在已登录的 `/api/health` 中查看 `detail.startPool` 和扩展报告的 `detail.remoteNodes`。先用无敏感数据的测试空间验证文件读写、取消、断线和重启接管。扩展须始终将同一节点标识解析到原引擎。
- 更换扩展或节点前先排空在途任务。失联时保留原任务归属；恢复原配置并核对旧容器状态后再继续，避免重复执行。接口与示例见[扩展文档](extensions.md)。

## 升级与安全重启

升级前先备份，在预发布环境验证候选版本。独立产品请按[部署与升级](devkit.md#部署与升级)核对原有成品。执行 `pnpm build` 时使用与服务相同的 `HERALD_EXTENSIONS` 和 `HERALD_MODULES`。以下示例假设当前分支跟踪目标版本。

```sh
cd /opt/herald/app
git pull --ff-only
pnpm install --frozen-lockfile
pnpm build
deploy/restart-safe.sh
```

`deploy/restart-safe.sh` 重启服务而不打断进行中的工作：

1. `core/`、`channels/`、`harnesses/` 下有 `.ts` 文件解析失败，或 `core/`、`channels/`、`harnesses/`、`prompts/`、`deploy/worker/` 下有 `.mjs` 过不了 `node --check` 时，拒绝重启（退出码 2，`NOT restarting, syntax errors`）。
2. 服务单元不是 `KillMode=process` 时拒绝（退出码 3，提示在单元里加上 `KillMode=process`）。有了这个设置，驱动跑在宿主机上的任务（Claude Code）能挺过重启，新进程会重新接管它们。随附的 `deploy/herald.service` 已经设置了它（见 [getting-started.md](getting-started.md#4-系统服务网络与主密钥)）；自己写的服务单元也要加上这一行。
3. 每 10 秒检查一次、最多等 2 小时，直到下面几项都为零，然后 `systemctl restart`：
   - 最近 10 分钟内 `operations` 里记录为待定的外部写入（服务端正在等对方的答复，重启会丢掉结果）；
   - 视图 `busy_work` 的合计（如果存在）；
   - 运行中的 `herald-git:*` 容器（正在推送的 git）。

成功时打印 `restarted <时间>`，等满 2 小时打印 `gave up <时间>`。需要 `sqlite3` 命令，没有时打印提示（`apt install sqlite3`）并以退出码 4 退出。环境变量：`HERALD_DATA`、`HERALD_APP_DIR`、`HERALD_SERVICE`。管理员更新扩展后，用这个脚本重启对应实例。

### `busy_work` 视图

扩展发起了内核看不见的工作（比如在工具调用之外向 Acme 的 API 提交作业）时，可以建一个视图 `busy_work` 推迟重启。视图只有一列 `n`，是一个计数：

```sql
CREATE VIEW IF NOT EXISTS busy_work AS
  SELECT COUNT(*) AS n FROM acme_jobs WHERE status = 'submitting';
```

多个来源用 `UNION ALL` 合起来；脚本对 `n` 求和。

### 升级执行镜像

只把现有镜像里的软件包（`deploy/worker/package-lock.json` 和 Debian 安全更新）更新到最新时，先打一个回滚标签，在它上面构建：

```sh
docker tag herald-worker:0.1.0 herald-worker:pre-2026-12-06
docker build -t herald-worker:0.1.0 --build-arg BASE=herald-worker:pre-2026-12-06 -f deploy/worker/Dockerfile.update .
```

新容器用新镜像，运行中的不受影响。其他改动（`deploy/worker/Dockerfile`、`deploy/worker/herald-tool.mjs`）按 [getting-started.md](getting-started.md) 第 3 步用 `deploy/worker/Dockerfile` 重建。升级执行器本身见 [harnesses.md](harnesses.md)。

## 备份与恢复

有两种备份。两者都包含控制数据库和数据目录下的这些内容：`spaces/`、`library/`（页面、附件和 git 历史）、`chambers/`、`control/claude-sessions/`；存在时还有 `ext/`、`extensions-installed.json` 和 `owntools/`（旧版扩展和脚本的备份）、`control/guest-forwards.json`、`control/kb-edit/`，以及扩展声明的数据目录。符号链接按链接本身归档：在新主机上，链接目标要部署在相同的位置。

### 本机快照

- 每天按 profile 时区 03:00 之后、没有任务运行时自动生成，也可以在看板「系统 → 备份与服务」里手动生成。
- 写到 `<数据目录>/snapshots/`，成对出现：`herald-<标签>.sqlite` + `herald-<标签>.tar.gz`。保留最近 7 份数据库和最近 2 份文件归档。会话文件夹只归档会话状态（顶层 50 MB 以内的文件和 `trace`、`harness`、`codex` 目录），任务在里面留下的临时内容（home、工作区、克隆的仓库、构建产物）不进归档；闲置 14 天的会话（相关任务 14 天没有变化，也没有排队、运行、定时、待批准或暂停中的）每天 04:00 后清掉这些临时内容，会话记忆保留。
- 归档跳过 `spaces/*/` 里可以重建的东西（`.cache`、`node_modules`、`site-packages`、`__pycache__`、`.uvcache`、`uvcache`、`ms-playwright`），以低优先级用 `pigz -p 2` 压缩。
- 剩余空间不足「上一份归档大小 × 1.3 + max(10 GB, 磁盘的 5%)」时跳过文件归档（数据库快照照常完成），并记一条 `error` 事件。
- 快照不含主密钥和 `secrets/`（文件型 Git 凭据），要另外保存。

### 加密导出

在看板「系统 → 备份与服务」下载，口令 16–256 个字符。每次导出都记一条带客户端地址的 `backup` 事件。导出额外包含 `master.key` 和 `secrets/`，对老部署还包括数据目录下未登记的顶层目录。导出文件和口令分开保管，并在别的机器上留一份。应用代码、profile、宿主工具和镜像不在其中，由你的部署流程提供。

格式（`HERALD01`）：8 字节标识 `HERALD01`、16 字节 salt、12 字节 IV、AES-256-GCM 加密的 `tar.gz`、16 字节认证标签。密钥是 `scrypt(口令, salt, 32)`。解密：

```sh
node deploy/decrypt-backup.mjs herald-2026-12-06.enc /restore/out    # 会提示输入口令
```

它先写 `backup.tar.gz.partial`，认证通过后才改名为 `backup.tar.gz`。输出所在的卷要放得下归档，解包时还要放得下里面的文件。

快照和导出都在知识库没有写入时进行；如果数据库复制完到文件归档结束之间有知识库写入，这次归档会作废，而不是留下不一致的备份。导出遇到这种情况时重试即可。

### 在新主机上恢复

1. 部署对应版本的应用、profile、宿主工具、镜像和网络（[getting-started.md](getting-started.md)），保持服务停止。恢复到一个新的数据目录，保留旧目录的副本。
2. 把 `backup.tar.gz` 解到一个私有的临时目录，保留所有者和权限。把 `master.key` 装到 `/etc/herald/master.key`（权限 600），`herald.sqlite` 装到 `/srv/herald/control/herald.sqlite`，其余条目按原相对路径恢复到 `/srv/herald/`。用本机快照恢复时，用同一标签的 `.sqlite` / `.tar.gz` 配对，加上另外保存的主密钥和 `secrets/`。
3. 核对 `library/` 下的页面和附件。使用[旧版已批准的扩展](extensions.md#14-自装扩展)时，核对 `extensions-installed.json` 里的版本在 `ext/` 下存在，`ext/core` 符号链接指向当前部署的 `core/`（应用路径变了要更新它）。
4. 重建 `<数据目录>/control/worker-ready`，启动服务，打开一页带附件的知识页，并在 `/api/health` 里确认没有加载失败的扩展。

`library/` 齐全之后再启动：否则定期同步会把缺失页面的索引条目删掉。旧的加密备份用同一个工具解密；用 `tar -tzf backup.tar.gz` 列出内容，缺的部分先从旧主机补齐再启动。

## 健康检查

网关应使用 `GET /ready`。只有启动和任务恢复完成、依赖正常且没有排空标记时才会返回 200。启动期间其他业务接口返回 503，调用方应稍后重试。始终可以访问 `/health` 判断数据库与 broker 是否存活。

在运维服务配置中将 `HERALD_DRAIN_FILE` 设为应用数据目录外、仅操作员可写的绝对路径。升级前先从网关摘除实例，暂停外部入口，再创建该标记。此时 `/ready` 返回 503 和 `draining: true`，已运行的任务继续回传，队列停止启动新任务。标记不会拒绝所有新请求，单独启用它不能保证队列归零。核对运行中的任务、未确认写操作和待发消息后再切换。删除标记后调度器自动恢复，待 `/ready` 返回 200 后再恢复流量。

| 地址 | 登录 | 内容 |
|---|---|---|
| `GET /health` | 不需要 | 给监控和负载均衡用：状态和计数，不含名字和原因。 |
| `GET /api/health` | 看板会话 | 同上，外加 `detail`：加载失败的插件及错误、断开的连接、未就绪的执行器及原因。 |

数据库能应答、broker 在监听时两者都返回 **200**，否则 **503**：

```json
{"ok": true, "version": "0.1.0", "uptimeSeconds": 5400,
 "checks": {"database": "ok", "broker": "ok"},
 "components": {"channels": 3, "extensions": 1, "harnesses": 3, "harnessesReady": 2, "failedPlugins": 0, "connectionsDown": 0},
 "degraded": []}
```

`degraded` 列出只能部分工作的部分：`plugins`（某个扩展、通道或执行器加载失败）、`connections`（某个聊天或服务连接断开）、`harnesses`（没有就绪的执行器）、`worker-image`（没有 `<数据目录>/control/worker-ready`）、`dashboard`（没有 `dist/index.html`：运行 `pnpm build`）。

请求要用允许的 Host：在服务器上 `curl http://127.0.0.1:18760/health`，或经 Caddy 用你的域名。智能体给主人看的版本是 `herald_ops action=health`，另外包括磁盘空间（`ops.diskPaths`）和 `ops.restartLog` 的最后几行。

## 请求日志

对看板服务和 broker 的每个 HTTP 请求都在 `<数据目录>/logs/access-<UTC 日期>.jsonl` 里留一行 JSON（`core/observe.ts`）。超过 30 天的文件自动删除。

```json
{"t":"2026-12-06T02:10:11.123Z","id":"3f9c2a7d1e0b4c55","svc":"web","m":"GET","route":"/api/tasks/:id","url":"/api/tasks/9b1e…","st":200,"ms":12,"ip":"203.0.113.7","ua":"Mozilla/5.0 …","who":"owner"}
```

| 字段 | 含义 |
|---|---|
| `t`、`id` | 时间（UTC）和请求编号 |
| `svc` | `web`（看板、命令行 API、webhook）或 `broker` |
| `m`、`route`、`url`、`st`、`ms` | 方法、匹配到的路由模式、原始 URL、状态码、耗时 |
| `ip`、`ua` | 客户端地址、User-Agent（前 120 个字符） |
| `who` | `owner`、`cli:<用户 id>`、`task:<id>` 或 `-` |
| `flags` | 有可疑之处时出现：`encoded-path`（把普通 ASCII 字符写成 `%xx`）、`dot-path`（含 `.` / `..` 段或 `//`）、`refused`（API 路径上的 401/403） |

不记录任何机密：除 User-Agent 外不记请求头，不记请求体，名字像凭据的查询参数（`key`、`token`、`secret`、`password`、`code`、`sig`、`auth`……）的值替换为 `…`。

**请求编号。** 每个响应都带 `X-Request-Id`。调用方（Caddy）发来 8–64 个 `[A-Za-z0-9._-]` 字符的 `X-Request-Id` 时，服务沿用它，于是一个编号能串起 Caddy 日志、Herald 日志和错误事件：意外的服务端错误返回「操作未完成，请查看运行事件（请求 <编号>）」，并记一条带同一编号的 `error` 事件。

```sh
jq -c 'select(.flags)' /srv/herald/logs/access-2026-12-06.jsonl | tail      # 可疑请求
grep 3f9c2a7d1e0b4c55 /srv/herald/logs/access-*.jsonl /var/log/caddy/herald-access.log
```

**Caddy 日志与客户端地址。** `deploy/Caddyfile` 把自己的 JSON 日志写到 `/var/log/caddy/herald-access.log`（50 MiB 滚动，保留 10 份、30 天；Caddy 会遮蔽 `Cookie` 和 `Authorization`），设置 `X-Request-Id {http.request.uuid}`，并发送 `X-Forwarded-For {client_ip}`：只有一个值，即 Caddy 判定的客户端地址。Herald 只信任来自 `127.0.0.1` 的 `X-Forwarded-For`，所以它的日志和限流里的地址就是 Caddy 传来的那个。放在 CDN 后面时，Caddy 看到的会是 CDN 的地址：取消 Caddyfile 顶部全局块的注释，在 `trusted_proxies static …` 里列出 CDN 公布的地址段，在 `client_ip_headers` 里写它的客户端头，`{client_ip}` 就又是访问者了。不要信任不归你控制的地址段。

## 事件

`events` 表是服务的流水账：任务进展、审批、配置变更、登录、备份、错误。时间是 UTC 的 ISO 字符串。看板显示最近 100 条，通过服务端推送流（`GET /api/events`，推送的是 `update` 通知，不是事件本身）刷新。

常见种类：`error`、`config`、`auth`、`progress`、`task`、`blocked`、`question`、`approval`、`grant`、`collab`、`delivery`、`backup`、`recovery`、`connection`、`system`、`client`（看板页面出错）、`egress`。

任务的 `question` 和 `blocked` 事件（以及看板任务的 `complete`）也会发给主人：公司机器人能直接私信主人时经它发，否则经全局入口发到主人私聊。命令行和测试任务改在终端里跟进。

```sh
sqlite3 /srv/herald/control/herald.sqlite \
  "SELECT created, kind, substr(message,1,120) FROM events ORDER BY id DESC LIMIT 20"
```

## 定时唤醒

`schedule_wake` 将唤醒时间保存在 SQLite 的 `next_wake`。控制进程为最早到期的任务设置一个计时器，超长间隔分段等待。服务重启后会重新读取计划。到期仍受会话互斥、可用内存和并发额度约束。排查时先看任务状态、下一次唤醒时间及 `/api/health` 的调度信息。无需单独安装定时守护进程。

## 排查

| 现象 | 查什么 |
|---|---|
| 看板返回「无效的访问地址」（403） | Host 头不被允许：把域名加进 `HERALD_HOSTS`（`deploy/https.conf`）。 |
| 写操作返回「请求来源不匹配」（403） | 浏览器的 `Origin` 与 Host 不一致：用代理提供的同一个域名打开看板，代理不要改写 `Origin`。 |
| 初始化页面不认令牌 | 用当前的令牌：`cat /srv/herald/control/setup-token`。文件不在时，下一次提交初始化会重新生成，下次启动时打印。 |
| 丢了动态验证码设备 | 用恢复码登录。一个都没有时：停服务，`sqlite3 /srv/herald/control/herald.sqlite "DELETE FROM admin; DELETE FROM sessions;"`，再启动，用新的初始化令牌重新设置。数据和凭据都保留。 |
| 任务一个都不启动 | 看 `/api/health`：`degraded` 里有 `worker-image`（构建镜像后创建 `<数据目录>/control/worker-ready`）、没有就绪的执行器（`detail.harnessesNotReady`），或 `broker: down`。 |
| `/health` 显示 `broker: down` | broker 的地址（`HERALD_BROKER_HOST`，默认 `172.30.77.1`）不存在：缺少 `herald-internal` 网络（`deploy/install.sh` 会创建）。 |
| 任务读不了网页 | `docker ps` 里应该有 `herald-egress`（和 `herald-egress-rw`）；重新运行 `deploy/egress/run.sh`，确认有 `<数据目录>/egress/ca-bundle.pem`。 |
| 启动后出现内网不通的事件 | 经 `network.intranetProxy` 探测 `gitlab.host` 失败：检查 `network.vpnContainer` 指的 VPN 容器。 |
| `restart-safe.sh` 退出码 3 | 在服务单元的 `[Service]` 里加上 `KillMode=process`（随附的 `deploy/herald.service` 已有），再 `systemctl daemon-reload`。退出码 4：安装 `sqlite3`。退出码 2：修好列出的语法错误。`gave up`：有东西忙了 2 小时，看上面哪一项条件一直不为零。 |
| 某个扩展、通道或执行器不见了 | `/api/health` → `detail.failedPlugins`；服务日志（`journalctl -u herald`）。`herald` 版本范围不包含当前内核的组件会被拒绝，除非设 `HERALD_ALLOW_INCOMPATIBLE=1`。 |
| 消息没发出去 | 外发检查发现问题（凭据、服务器路径、别家公司的名字，见 [configuration.md](configuration.md)）时，消息留在 `outbox` 里，`status='held'`；看板上任务的时间线能看到。 |
| 带请求编号的笼统 500 | 用这个编号去搜事件和请求日志（见上文）。 |
| 每晚快照没有文件归档 | 磁盘空间不足：看那条 `error` 事件；清理空间或把 `snapshots/` 挪走。 |
