[English](../en/harnesses.md)

# 接入执行器（Harness）

执行器是真正跑模型、调工具、把任务做完的智能体程序：Claude Code、Codex、Antigravity，或者你加的新程序。代码和数据库里也叫 executor：`tasks.executor` 存的就是执行器 id。所有执行器在 Herald 里平等：同一套规则、同一套 Herald 工具（经 MCP）、每个任务同样一个隔离容器。本人在看板上给它们排顺序，第一个可用的接新任务，出问题时下一个接手。

接口是 `core/harness.ts` 里的 `interface Harness`。名词见 [concepts.md](concepts.md)。

## 两种运行方式

| | 容器运行器（`launch: {where: 'container', runner}`） | 主机驱动（`launch: {where: 'host', driver}`） |
|---|---|---|
| 智能体进程在哪 | 任务容器里 | 主机上，和控制服务在一起 |
| 内核怎么启动 | `docker run -d … node /opt/worker/harnesses/<id>/<runner>`，通过 `HERALD_INPUT` 指定文件 | 先把容器起成一个 shell（`sleep infinity`），在里面跑 `/opt/worker/prepare.mjs` 准备 `/session`，再在主机上 `node <driver>`，输入从 stdin 传入 |
| 命令在哪执行 | 容器里 | 驱动用 `docker exec <task.container> …` 在容器里执行 |
| 能引用什么 | 容器路径：`/opt/worker/prompts/index.mjs`、`/opt/worker/core/profile.mjs`、镜像里的 `node_modules` | `core/sdk-base.ts`（轻量 SDK，不加载控制服务） |
| 控制服务重启时 | 容器被停掉，任务重新排队（有未确认的对外写操作时改为阻塞） | 驱动继续跑；新服务按 `driverMarker` 找到它并接管 |
| 例子 | `codex`、`antigravity` | `claude-code` |

**优先选容器运行器。** 模型密钥不进容器，智能体也只碰得到这个任务的文件。只有智能体程序必须用主机上的登录状态（订阅账号）时才用主机驱动。

## 目录结构

```
harnesses/<id>/
  harness.json   name（= 文件夹名）、version（x.y.z）、description、herald、license
  harness.ts     export default defineHarness({...})，运行在控制服务里
  run.mjs        容器运行器（launch.where = 'container'）
  driver.mjs     主机驱动（launch.where = 'host'）
  notes.mjs      export const notes = (task, {AGENT}) => '…'   规则之后追加的文字
  web/index.tsx  可选看板部件：export default {connectors: {<id>: Component}}
```

- 整个文件夹只读挂到容器的 `/opt/worker/harnesses/<id>/`，挨着镜像的 `node_modules`，所以运行器能直接引用镜像里装好的包。
- `notes.mjs` 在容器和主机上都会用到：不要在里面引用 profile，`AGENT` 由调用方传入。
- `harness.ts` 只引用 `../../core/sdk.ts`，主机驱动只引用 `../../core/sdk-base.ts`。`scripts/check` 拒绝 `harnesses/` 下其他对内核的引用。容器运行器用的是容器路径（`/opt/worker/...`），这条检查管不到。

### 加载（`loadHarnesses`）

- `harnesses/` 下不以 `.` 或 `_` 开头、带 `harness.ts` 的文件夹；`profile.harnesses` 是列表时只加载列出的 id。`HERALD_HARNESSES`（逗号或冒号分隔）里的目录总会加载。
- `harness.json`：`name` 等于文件夹名，`version` 以 `x.y.z` 开头；`herald` 范围和扩展一样检查（[extensions.md](extensions.md)）。`harness.ts` 里的 `id` 等于文件夹名；重名被拒。坏掉的执行器记日志后跳过。
- `connectors` 卡片和扩展卡片一样登记（默认 `order: 'first'`）；id 不能和通道 id、内核卡片或已有卡片重名。
- 路由（`routes`、`brokerRoutes`）按执行器隔离：冲突或抛异常只让这个执行器的路由失败（503）。

## `Harness` 接口

### 必需字段

| 字段 | 类型 | 含义 |
|---|---|---|
| `id` | `string` | = 文件夹名，存在 `tasks.executor`。 |
| `label` | `string` | 看板、事件、通知里的名字。 |
| `launch` | `{where: 'container', runner: string} \| {where: 'host', driver: string}` | `runner` 是相对本文件夹的文件名；`driver` 是**绝对路径**（如 `join(import.meta.dirname, 'driver.mjs')`）。 |
| `ready()` | `() => {ok: boolean, reason?: string}` | 已配置、现在能用吗（有密钥、已登录）。密钥被拒、额度用完由内核另行记录，这里不用管。 |
| `hasSession(home, key)` | `(home, key) => boolean` | 这个对话已经有本执行器的原生会话（续接时不需要交接文字）。`home` 是会话目录在主机上的路径（容器里的 `/session`）。 |

### 可选字段

| 字段 | 含义 |
|---|---|
| `description` | 看板上的说明。 |
| `connection` | `{kind, fields: HarnessField[]}`：模型连接。看板「系统 → 执行器」按 `fields` 生成表单，加密存为 `credential('private', kind)`。`HarnessField = {key, label, secret?, type?: 'text' \| 'number', required?, placeholder?, help?}`。`kind` 不要和任何通道 id 相同（内核不查这一条，重名会共用同一份凭据）。用登录代替密钥的执行器不写它。 |
| `models` | `{perRole?, defaults?, suggestions?, pattern?}`。`perRole: true`：每种任务角色单独选模型（本人设置 `harnessModels`）；否则所有角色都用连接里的 `model`。`defaults`：按角色给默认值，或只给 `work`。`suggestions`：选择框里的候选；`pattern`：接受的模型名。 |
| `model(space, role)` | 特殊的取模型方式（比如某个场景有自己的连接）；返回 `undefined` 时走默认规则。 |
| `input(task, space)` | 并入运行器输入的额外字段。 |
| `handoff` | 默认开启。新原生会话可以收到同一对话中最近一条符合条件的交接记录。 |
| `limitReset(error, lastSaid)` | 撞到用量上限：返回恢复时间（ISO），否则 `null`。 |
| `refused(error)` | 模型自己的安全审查拒绝了这一轮：返回 `true` 交给下一个执行器。 |
| `authFailed(error)` | 账号现在不能用（登录过期、欠费）：返回简短原因，否则 `null`。 |
| `relayed` | 模型调用经本执行器的 broker 中转并记进 `usage`（失败时能追到模型服务）。 |
| `relayRoutes` | 中转路径（精确路径，或以 `/` 结尾的前缀）。命令行（访客）任务和 webhook 任务也能访问。 |
| `brokerRoutes(app, {worker})` | broker 路由，一般就是模型中转。 |
| `routes(app)` | 看板 API 路由（登录流程），要看板登录。 |
| `connectors` | 看板卡片 `{<id>: {label, scenes?, order?, status(space)}}`（私人空间下的执行器账号卡片显示在「执行器与模型」）；正文在 `web/index.tsx`。 |
| `settings` | `owner_config action=settings` 能改的键：`{desc, check, get, set}`。 |
| `status()` | 看板执行器列表和 `owner_config action=executor` 里的附加字段。 |
| `statusLines()` | 聊天 `/状态` 里的行。 |
| `compact(job)` | 为兼容保留的可选接口。社区版调度器不会在会话闲置时调用它。 |
| `driverMarker` | 主机驱动命令行里的一段标记；重启后服务靠它找到还在跑的驱动。 |

## 谁来跑一个任务

| 函数（`core/harness.ts`） | 规则 |
|---|---|
| `harnessOrder()` | 本人排的顺序（设置 `harnesses.order`）；没排进去的已加载执行器排在后面。 |
| `ready(id)` | `ready().ok`，且没有因密钥被拒而退出轮换。 |
| `available(id)` | `ready(id)`，且不在额度暂停期（`limitedUntil`）。 |
| `mainHarness()` | 顺序里第一个 `ready` 的（都不 ready 时就是第一个）。 |
| `routeFor(task, origin, role)` | 本人的长期分派（设置 `harnesses.routes`）：按来源（`origin.extension` 或 `origin.platform`）、会话、话题、标题或提示末尾里的关键词、任务角色匹配。 |
| `pickHarness(task, role)` | 任务上钉住的执行器（`origin.executor`：本人指定、命令行 `--executor`、故障转移）→ 本人的分派 → `mainHarness()`。唤醒和续跑不会沿用上次跑它的执行器。选中的不 `available` 就按顺序找下一个可用的；都没有就把任务阻塞并写明原因。 |

所以**一个执行器都没配好时，新任务会立刻被阻塞**（「……，且没有可接手的执行器」）。

**按角色选模型。** 内置角色有 `work`（交互任务）、`listen`（群聊旁听）、`light`（后台处理）和 `cli`（非所有者的命令行请求）。`harnessModel(id, role, space)` 依次取第一个非空的：`model(space, role)` → 本人按角色的设置（`perRole` 时）或连接里的 `model` → 部署默认值 `profile.models.defaults[<id>][role]`（再退到其中的 `work`）→ 执行器的 `models.defaults[role]` → `models.defaults.work`。交互任务使用协作设置中的推理强度，其他角色使用各自的设置。旁听兼容原问答强度设置，默认低强度。后台和命令行任务默认中等强度。

## 运行器拿到什么

`core/tasks/start.ts` 组装输入 JSON。宿主驱动从 stdin 读取。独立容器运行器从 `HERALD_INPUT` 指向的文件读取并立即删除。

| 字段 | 含义 |
|---|---|
| `id`、`space`、`mode`、`executor`、`sessionKey` | 任务 id、场景、模式（`work`、`qa`、`distill`）、本执行器 id、会话键。 |
| `home`、`forkFrom`、`container` | 会话目录的主机路径、分叉来源、容器名（主机驱动用它 `docker exec`）。 |
| `prompt` | 这一轮完整的用户消息：交接文字（需要时）+ 每轮附注 + 请求本身 + 图片提示。 |
| `rules`、`guides`、`skills`、`knowledge`、`continuity`、`images` | 本人的长期规则、指南索引、技能目录、知识库概览、续接记录、已下载的图片。 |
| `audience`、`ownerControl`、`chat` | `'owner'` 或 `'others'`、是否本人发起、聊天上下文。 |
| `model`、`effort`、`role`、`maxOutputTokens` | 模型、推理强度、任务角色、输出上限。 |
| `mcpServers` | 本任务能用的部署 MCP 服务，已按受众过滤：`{name, command?, args?, env?, url?, headers?}[]`。 |
| `broker`、`token` | broker 地址和本任务的令牌。**地址用这个字段，不要写死**（访客任务走另一个网关）。 |
| `persona`、`extensionSystem`、`extensionPrivacy`、`guestBase`、`webSearch`、`idleMinutes` | `systemFor(task)` 要用的部署和扩展文字、开关。 |
| `input()` 返回的字段 | 你自己加的。 |

容器里：

| 路径 | 内容 |
|---|---|
| `/workspace` | 场景工作目录（`work` 任务可写，其他只读）。 |
| `/session` | 本对话的目录（可写，跨轮保留）：原生会话、`notes.md`、`continuity.json`。 |
| `/opt/worker/prompts/*.mjs`、`/opt/worker/core/profile.mjs` | 规则和部署资料，当前版本。 |
| `/opt/worker/harnesses/<id>/` | 你的文件夹（只读）。 |
| `/opt/herald-mcp/core/mcp/server.mjs` | Herald 的 MCP 服务（容器运行器）。 |
| `/opt/worker/skills/` | 技能。 |
| `/tmp` | 512 MB tmpfs。 |

容器的根文件系统只读，以用户 10001 运行，去掉全部 capability，`no-new-privileges`，4 GB 内存、2 个 CPU、限制进程数。上网只能经只读出口代理（GET/HEAD/OPTIONS；见 [integrations.md](integrations.md)），broker 直连。

任务容器按空间、请求者、会话受众、请求来源和授权级别复用依赖缓存。受限连接不挂载缓存。宿主驱动可以从 `@herald/sdk/driver` 调用 `depCacheHostEnv(task.space, task.driverCacheKey)` 获取按会话和上述条件划分的独立缓存路径。受限连接的 `driverCacheKey` 为 `null`，此时返回空对象。将可重建文件放在缓存里，长期状态留在会话目录。旧缓存池保留在原位置，超出磁盘预算时才按闲置时间回收。

## 运行器要做的事

1. **写 `/tmp/herald-task.json`**：`{"broker": task.broker, "token": task.token}`，权限 600。容器 shell 里的 `herald-tool` 靠它。（主机驱动不用写：`prepare.mjs` 已经写好。）
2. **系统提示词**：`systemFor(task)` + `notes(task, {AGENT})`，交给 `sessionSystem(current, recordPath, fresh)`：
   - 新会话（`fresh = true`）记下这份系统提示词并原样返回；
   - 续接的会话返回开始时记下的那份（保住提示缓存），规则有变化时 `update` 是一段规则更新，接在这一轮消息后面。
3. **工具**：接上 Herald 的 MCP 服务，再加上 `task.mcpServers` 里的每一个：

   ```js
   const herald = {
    command: 'node',
    args: ['/opt/herald-mcp/core/mcp/server.mjs'],   // 主机驱动：仓库里的 core/mcp/server.mjs
    env: {HERALD_MCP_CONFIG: JSON.stringify({broker: task.broker, token: task.token}), HERALD_PROFILE: process.env.HERALD_PROFILE || ''},
   };
   ```

   `HERALD_MCP_CONFIG` 还可以带 `webSearch: true`（程序没有自带搜索、且有扩展提供后端时，加上 `web_search` 工具）和 `exclude: [工具名]`（去掉程序已有的同类 Herald 工具）。MCP 服务名 `herald` 是保留名。
4. **模型**：经 broker 中转时，把 `task.broker + <你的中转路径>` 当作模型服务地址，`task.token` 当作 API 密钥。容器里不放任何真实凭据。
5. **过程**：`POST /checkpoint` 记录过程，供核对和恢复使用，`POST /progress` 报进度。
6. **结束**：成功 `POST /result`，失败 `POST /failure`。被控制服务重启打断（SIGTERM）时**什么都不报**，直接退出，任务会重新排队。
7. **从错误和进程输出里去掉令牌**：`String(err).split(task.token).join('[redacted]')`。内核记录 checkpoint 文字和进程输出时还会替换一次，但别依赖它。

### 翻译 `mcpServers`

| 执行器 | `command` 服务 | `url` 服务 |
|---|---|---|
| `claude-code`（主机） | 写进 `--mcp-config`，形如 `docker exec -i -e K=V <容器> <command> <args>`，即在任务容器里运行；`mcp__<名字>__*` 工具自动放行 | `{type: 'http', url, headers}`，从主机连接 |
| `codex`（容器） | `config.toml` 的 `[mcp_servers.<名字>]`：`command`、`args`、`env`；启动超时 60 秒，调用超时 600 秒 | `[mcp_servers.<名字>]` 的 `url` 和 `http_headers` |
| `antigravity`（容器） | `mcp_config.json`：`{command, args, env}` | `{serverUrl, headers}` |

新执行器把 `task.mcpServers` 逐个翻译成自己的配置，和 `herald` 服务放在一起。

## 运行器用的 broker 接口

broker 监听 18761 端口（生产环境在任务网络的网关上；本地开发用 `HERALD_BROKER_HOST=127.0.0.1`）。每个请求带 `Authorization: Bearer <token>`（或 `x-api-key: <token>`）。

令牌每次启动任务时随机生成，只以 SHA-256 存在 `worker_tokens` 表，7 天有效，进程退出时删除。`worker(req)`（`core/broker/context.ts`）把令牌换成任务，拒绝已取消、暂停、被拦的任务（`/checkpoint` 除外）；访客和 webhook 任务还要过各自的路径围栏。

生命周期接口（`core/broker/routes/lifecycle.ts`）：

| 接口 | 请求体 | 作用 |
|---|---|---|
| `POST /checkpoint` | `{executor, kind, text}` | 记一步过程。`kind` 用 `assistant` 表示模型输出，用 `tool/call` 表示工具调用。接手的执行器可按需查阅任务历史。 |
| `POST /progress` | `{message}` | 一条进度事件（看板可见）。 |
| `POST /result` | `{executor, text, sessionId?, schedule?, usage?}` | 本轮完成。`text` 是最终答复，内核负责发出（经外发检查）。`sessionId` 存到任务上；`schedule: {at, reason}` 安排下次唤醒（只对工作任务）；`usage.contextTokens` 超过阈值时轮换会话。 |
| `POST /failure` | `{error}` | 本轮失败，由 `handleFailure` 决定接下来怎么办。 |
| `GET /idle` | — | 本场景是否还有排队的任务。 |
| `POST /question`、`GET /question/:id` | `{question}` | 向本人提问并轮询答案。 |
| `POST /request` | `{title, prompt}` | 登记一项等本人批准的工作。 |

工具接口（`/shell`、`/tool`、`/tools`、`/send`、`/skills` 等）由 MCP 服务调用，运行器很少直接碰。

`/result` 的文字为空、只有静默标记、或以静默标记结尾时，不发消息；旧版 `distill` 任务的结果也不会发出。

## 故障转移（`handleFailure`）

`POST /failure {error}` 之后按顺序判断：

| # | 条件 | 处理 |
|---|---|---|
| 1 | `authFailed(error)` 返回原因 | 本执行器暂停 30 分钟（只通知本人一次）；下一个可用的立即接手（这一轮钉住它）；没有就排到 30 分钟后。 |
| 2 | `limitReset(error, lastSaid)` 返回时间 | 本执行器暂停到那个时间；下一个接手；没有就到点重跑。 |
| 3 | `relayed`，且本任务近 1 小时的 `usage` 里有 `rejected` 或 `outcome_unknown` | 当作模型服务故障：下一个接手一次（钉住）。 |
| 4 | `refused(error)` 为真 | 下一个接手。 |
| 5 | 第 3 条成立但没人能接手 | 等额度最先恢复的那个执行器到点，由它重跑。 |
| — | 都不是 | 任务阻塞；提问的人收到「没能处理完」；本人在看板上看到。 |

接手时宿主用新的 `executor` 将原请求重新排队。存在检查点或扩展交接记录时，提示会提醒新执行器先检查工作目录和 `/session/continuity.json`。可通过扩展的 `takeover` 钩子列出已经执行过的外部操作，避免重复提交。

有两种情况不经过 `/failure`：

- **进程退出却没报结果**：任务阻塞，错误是「执行器退出（退出码）」加最后的输出（令牌已替换）。
- **中转发现密钥被拒**（401、402、403，或正文含 `plan_expired`、`invalid api key`）：中转调用 `keyRefused(id, status, text, space, task)`；执行器退出轮换，直到连接凭据重新保存或某次调用成功（`clearHarnessDown(id)`），只通知本人一次。

`limitReset`、`authFailed`、`refused` 只匹配确定的错误文字：误判会把任务白白挪来挪去。

## 模型中转与计量

通过 SDK 的 `createModelRelay` 注册模型路由。超时计入并发队列的等待时间。请求在排队期间断开或超时，预留金额会释放。等待后、切换凭据和改写请求重试前都会复核执行授权。若使用 `executionRelay`，也会核对档案和服务商的最新配置。

需要预算控制时，提供 `getBudgets` 返回全局 `monthly`、空间 `spaceMonthly` 和本次估算 `estimate`。按相同币种设置单价与额度。设置上限后，宿主在一个事务内检查已用及预留金额并记入本次预留。估算影响准入，实际费用取自上游返回的用量。流式转换只影响交付格式。无法确定计费时检查 `usage_unknown`，连接中断且结果不明时检查 `outcome_unknown`。

## 附注与工具名

内核规则（`prompts/system.mjs`）用 Claude Code 的内置工具名（WebSearch、WebFetch、Agent、Grep 等）和 Herald 工具的短名（`bash`、`send_message`、`recall` 等）。每个执行器的 `notes.mjs` 把它们对应到这个程序实际有的工具，再加上自己的风格说明。附注只写工具对照和本执行器特有的行为，不要写某个部署的名字。

| 执行器 | Herald 工具 | 规则里的 WebSearch / WebFetch | 其他 |
|---|---|---|---|
| `claude-code` | 全名 `mcp__herald__<短名>`，前缀只有一个（不是 `mcp__herald__mcp__herald__bash`，也不是光写短名） | 原生 WebSearch / WebFetch | 原生 Agent |
| `codex` | MCP 服务 `herald` 里的工具 | `web_search` / 容器里的 `curl` | 改文件用 `apply_patch`；另有风格一节 |
| `antigravity` | MCP 服务 `herald` 里的工具 | 自带的搜索和网页读取 / `curl` | Agent → 自带子代理 |

容器 shell 里还能用 `echo '{…}' | herald-tool <名字>` 调同一批工具（`deploy/worker/herald-tool.mjs`）。

## 现有执行器

| id | 运行方式 | 模型接入 |
|---|---|---|
| `claude-code` | 主机驱动，容器作 shell | 本人的订阅登录；会话加密保存、可分叉 |
| `codex` | 容器运行器 | OpenAI Responses 兼容接口，经 `/v1/responses` 中转 |
| `antigravity` | 容器运行器 | Gemini API 密钥，经 `/gemini/` 中转；服务器上要装 `agy` |

## 看板

- `connection` 表单在「系统 → 执行器」，保存接口是 `PUT /api/harnesses/:id/connection`：密钥字段留空表示保留原值，缺 `required` 字段返回 400，`number` 字段必须是数字；保存后调用 `clearHarnessDown(id)`。
- 读取时密钥字段只返回 `saved: true/false`。

## 骨架：一个最小的容器执行器

`harnesses/mini/harness.json`：

```json
{"name": "mini", "version": "0.1.0", "description": "Minimal harness: a container runner calling an OpenAI-compatible Chat Completions endpoint through a broker relay.", "herald": ">=0.1 <1", "license": "AGPL-3.0-only"}
```

`harnesses/mini/notes.mjs`：

```js
export const notes = (task = {}, {AGENT} = {}) => `Harness notes (mini)
- This harness has no tools of its own; answer in one message. ${AGENT || 'The agent'}'s tools are not available here.`;
```

`harnesses/mini/harness.ts`：

```ts
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {clearHarnessDown, createModelRelay, credential, db, defineHarness, event, keyRefused, monthKey, now} from '../../core/sdk.ts';

const KIND = 'mini';

export default defineHarness({
 id: 'mini',
 label: 'Mini',
 description: 'Minimal example harness (OpenAI-compatible Chat Completions).',
 connection: {kind: KIND, fields: [
  {key: 'endpoint', label: 'Endpoint', required: true, placeholder: 'https://api.example.com/v1'},
  {key: 'apiKey', label: 'API key', secret: true, required: true},
  {key: 'model', label: 'Model', placeholder: 'example-model'},
 ]},
 launch: {where: 'container', runner: 'run.mjs'},
 ready: () => credential('private', KIND)?.apiKey ? {ok: true} : {ok: false, reason: 'No Mini connection configured'},
 hasSession: home => existsSync(join(home, 'mini', 'history.json')),
 limitReset: err => /rate limit.*reset at (\S+)/i.exec(err)?.[1] || null,
 authFailed: err => /account suspended/i.test(err) ? 'account suspended' : null,
 relayed: true,
 relayRoutes: ['/mini/v1/chat/completions'],
 brokerRoutes(broker, ctx) {
  const relay = createModelRelay({
   id: KIND, db, monthKey, now, clearHarnessDown, keyRefused, event,
   getConfig: () => credential('private', KIND),
   adjustRequest(body) { body.stream = false; },
  });
  relay.registerRoute(broker, '/mini/v1/chat/completions', ctx, '/v1/chat/completions');
 },
});
```

`harnesses/mini/run.mjs`：

```js
import {systemFor, sessionSystem} from '/opt/worker/prompts/index.mjs';
import {AGENT} from '/opt/worker/core/profile.mjs';
import {notes} from './notes.mjs';
import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';

let raw = '';
if (process.env.HERALD_INPUT) {
 raw = readFileSync(process.env.HERALD_INPUT, 'utf8');
 rmSync(process.env.HERALD_INPUT, {force: true});
} else {
 for await (const chunk of process.stdin) raw += chunk;
}
const task = JSON.parse(raw);
const call = async (path, body) => {
 const r = await fetch(task.broker + path, {
  method: body ? 'POST' : 'GET',
  headers: {authorization: `Bearer ${task.token}`, ...(body ? {'content-type': 'application/json'} : {})},
  body: body ? JSON.stringify(body) : undefined,
 });
 const d = await r.json();
 if (!r.ok) throw new Error(d.error?.message || d.error || `broker ${r.status}`);
 return d;
};
writeFileSync('/tmp/herald-task.json', JSON.stringify({broker: task.broker, token: task.token}), {mode: 0o600});

const home = '/session/mini';
mkdirSync(home, {recursive: true});
const historyFile = `${home}/history.json`;
const resume = existsSync(historyFile);
const {system, update} = sessionSystem(`${systemFor(task)}\n\n${notes(task, {AGENT})}\n`, `${home}/system.json`, !resume);
const history = resume ? JSON.parse(readFileSync(historyFile, 'utf8')) : [];
const user = {role: 'user', content: update ? `${task.prompt}\n\n${update}` : task.prompt};

let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
try {
 const d = await call('/mini/v1/chat/completions', {model: task.model, messages: [{role: 'system', content: system}, ...history, user]});
 const text = String(d.choices?.[0]?.message?.content || '').trim();
 if (stopping) process.exit(1);   // 控制服务在重启：不算失败
 if (!text) throw new Error('the model returned no text');
 await call('/checkpoint', {executor: 'mini', kind: 'assistant', text: text.slice(0, 24000)});
 writeFileSync(historyFile, JSON.stringify([...history, user, {role: 'assistant', content: text}].slice(-40)));
 await call('/result', {executor: 'mini', text, sessionId: null, usage: {contextTokens: d.usage?.prompt_tokens, total: d.usage || {}}});
} catch (e) {
 await call('/failure', {error: String(e.message).split(task.token).join('[redacted]').slice(0, 1500)}).catch(() => {});
 process.exitCode = 1;
}
```

这个骨架只演示契约：它没有工具循环，用不上 Herald 的 MCP 工具。真正的执行器会启动一个智能体程序（CLI 或 SDK），按第 3 步把 MCP 配置交给它，再把它的事件流写成 `/checkpoint`。完整写法见 `harnesses/codex/run.mjs`（容器）和 `harnesses/claude-code/driver.mjs`（主机）。

## 在哪里能测到什么

不装 Docker 能测：加载、`ready()`、看板表单、用手工令牌调中转路由（见 [development.md](development.md)）、`/result` 和 `/failure` 之后内核的处理。

需要任务容器：运行器本身（它引用 `/opt/worker/...`）、MCP 工具、命令执行。部署之后用 `herald ask --test --executor <id> "…"` 给某个执行器发测试请求（[cli.md](cli.md)）。

## 自查清单

- [ ] `harness.json` 正确；`id` 等于文件夹名；`harness.ts` 只引用 `core/sdk.ts`，主机驱动只引用 `core/sdk-base.ts`。
- [ ] 模型密钥只在 `connection`（`secret: true`）里，经 broker 中转使用；不进容器、不进运行器输入、不进日志。
- [ ] 中转记 `usage` 行且状态准确；被拒时调 `keyRefused`，成功时调 `clearHarnessDown`。
- [ ] `limitReset`、`authFailed`、`refused` 只匹配确定的错误文字。
- [ ] 运行器写 `/tmp/herald-task.json`，用 `sessionSystem` 保持系统提示词，记 `/checkpoint`，收到 SIGTERM 不报失败，翻译了 `task.mcpServers`。
- [ ] 错误信息里没有令牌；`scripts/check` 输出 `check: OK`。

## 为同一个执行器配置多条模型通道

服务商定义上游地址和协议，执行档案把它与执行器、模型、推理强度、计价及适用范围关联起来。OpenCode 支持 OpenAI 兼容协议，Pi 另支持 Anthropic Messages。下例让私人空间的工作任务先使用 `daily`，失败时在同一执行器上切换到 `standby`。将示例地址和模型名替换为实际值。

```json
{
  "execution": {
    "providers": [
      {"id": "primary", "protocol": "openai", "endpoint": "https://a.example.org/v1"},
      {"id": "backup", "protocol": "openai", "endpoint": "https://b.example.org/v1"}
    ],
    "profiles": [
      {"id": "daily", "harness": "opencode", "provider": "primary", "model": "model-a",
       "roles": ["work"], "spaces": ["private"], "effort": "high", "cacheTtlMs": 1800000,
       "currency": "USD", "inputPrice": 2, "outputPrice": 8, "cachePrice": 0.2},
      {"id": "standby", "harness": "opencode", "provider": "backup", "model": "model-b",
       "roles": ["work"], "spaces": ["private"], "effort": "medium"}
    ]
  }
}
```

可在看板的模型设置中管理，或在 `config/profile.json` 声明 `execution` 交由部署管理。声明存在时看板保留凭据管理和临时停用功能。仅拥有全部空间权限的本人能访问 `/api/execution`。在看板分别录入各服务商的主密钥和备用密钥，宿主加密保存。地址需使用 HTTPS，本地测试可用回环 HTTP。地址中不能含认证信息或查询参数。

- `roles` 和 `spaces` 同时匹配才进入候选池，省略某一项表示匹配该维度的全部值。未匹配任何档案的任务沿用原生连接。命中策略后只在匹配池内调度，停用或拒绝凭据的档案也保留其作用范围。全部不可用时等待最早的冷却结束，或在没有恢复时间时阻塞。
- 指定执行器和常设路由在候选池内优先，随后由 `selectHarness` 和执行器顺序决定。同一执行器内默认按档案声明顺序选择。故障转移时可以切换到其他合格档案，原任务权限不变。
- `effort` 可单独配置。省略时运行器沿用角色设置，对 OpenAI 和 Anthropic 协议，显式设置时中转按协议写入请求，请选择上游模型支持的值。`cacheTtlMs` 设置路由扩展看到的缓存有效期，单位毫秒。设为零时，扩展收到缓存已冷却的状态。默认使用已配置的模型，路由钩子可选择其他合格档案。
- 单价按每百万 token 计算，币种默认 USD。未填的输入、输出和缓存读取单价按零记账，缓存写入单价 `cacheWritePrice` 默认沿用输入单价。用量记录的 `provider` 为 `profile:<档案 ID>`。密钥被拒后仅暂停该档案，轮换凭据后可重新调度。

### 接入自定义执行器

在 `defineHarness` 声明 `executionProfiles: ['openai']`（支持 Messages 时加入 `'anthropic'`），用 SDK 的 `executionRelay(options).register(broker, '/v1/my-agent', ctx)` 注册中转。`options` 沿用 `createModelRelay` 的参数，`getConfig` 提供原生连接。中转按已认证工作令牌关联的任务选择档案并固定模型。支持的相对路径为 `/chat/completions`、`/responses`、`/messages`，可带 `/v1` 前缀。

当 `input(task, space, protocol)` 收到第三个参数时，仅传递运行所需的协议选项，保留宿主已选择的模型和强度。运行器按 `task.sessionScope` 分目录保存原生会话，`hasSession(home, key, sessionScope)` 应检查同一目录。未配置档案时沿用原目录。目录分离控制自动恢复行为，工作区和任务权限仍由原有空间及会话策略管理。可参考 `harnesses/pi` 和 `tests/execution-profiles.test.mjs`。

### 为任务选择档案并观察用量

在扩展清单的 `requiresSdk` 中声明 `execution.select-profile` 和 `execution.usage`。下面的扩展按任务标题选择同一执行器下的备用档案，并记录每次调用的缓存读取占比。

```ts
import {defineExtension} from '@herald/sdk';

export default defineExtension({
 selectExecutionProfile(task, {role, candidates}) {
  if (role !== 'work' || !task.title?.startsWith('[batch]')) return null;
  return candidates.find(p => p.id === 'standby')?.id ?? null;
 },
 onExecutionUsage(event) {
  if (event.status !== 'settled' || !event.inputTokens) return;
  const share = event.cacheReadTokens / event.inputTokens;
  console.info(event.profileId, share, event.cost, event.currency);
 },
});
```

- 宿主先确定执行器，再过滤当前空间和角色无权使用的档案，以及停用、冷却、缺少凭据和本轮已失败的档案。仅在仍有多个候选且没有明确恢复目标时调用选择器。`task` 是副本，`context.team` 和 `context.candidates` 只读。同步返回首个有效候选 ID 的扩展生效。全部跳过、报错或返回无效值时采用第一个候选。
- `executionRelay` 在用量记录结束时投递一次 `ExecutionUsage`，一个请求内的密钥重试和多个流式片段共享一个事件 ID。原生连接的档案 ID 可为空。按 `sessionTag`、档案和模型分组，可比较同一会话中相邻调用的间隔与缓存命中情况。没有会话时 `sessionTag` 为空。只对 `settled` 使用计数和费用，`inputTokens` 含缓存读取和写入量。其余状态是 `usage_unknown`、`outcome_unknown` 或 `rejected`。事件省略正文、URL、凭据和用户标识。回调异步工作不阻塞响应，重启后不重放事件。
- 支持 Gemini 的执行器可声明 `executionProfiles: ['gemini']`，在清单要求 `execution.gemini`。模型填单个 ID。使用 `/models/<id>:generateContent` 或 `/models/<id>:streamGenerateContent?alt=sse`，可带 `/v1` 或 `/v1beta` 前缀。基础地址上的版本优先，否则使用请求路径中的版本，默认 `v1beta`。宿主始终使用档案中的模型 ID 并添加服务商密钥。执行器自行解释推理强度。

### 独立目录开发

把 `HERALD_HARNESSES` 指向执行器目录或包含多个执行器的父目录，执行 `node scripts/sdk.mjs check-harness "$HERALD_HARNESSES"`。构建看板和启动宿主时传入相同的目录。每个目录包含 `harness.json`、`harness.ts` 和可选的 `web/index.tsx`。建议为执行器使用唯一 ID。同名替换时，在构建与启动环境都设置 `HERALD_REPLACE_HARNESSES`，用逗号分隔允许替换的执行器 ID。校验命令也检查目录中 driver.mjs、run.mjs 和 login.mjs 的 JavaScript 语法。

服务端入口从 `@herald/sdk` 导入。由宿主启动的独立宿主机驱动可以从 `@herald/sdk/driver` 导入轻量接口。另行启动登录助手时，通过 `node --import /absolute/path/to/core/sdk/register.ts /path/to/login.mjs` 启用解析。容器执行器通过 broker 请求授权资源。仅加载可信的宿主机代码。
