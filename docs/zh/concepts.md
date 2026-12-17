[English](../en/concepts.md)

# 概念

Herald 是怎么搭起来的，以及其余文档用到的名词。安装步骤见 [getting-started.md](getting-started.md)。

## 架构

```
  飞书 · QQ · 微信 ───────────┐
  (channels/<id>)             │                                   ┌──────────── 任务容器（每个任务一个）──────────────┐
  命令行 (channels/cli) ──────┼──▶ 控制服务 (core/) ─────────────▶│ 执行器运行器 (harnesses/<id>)                       │
  看板 (web/) ────────────────┘    127.0.0.1:18760                 │ Herald MCP 服务 (mcp/server.mjs) + 你自己的 MCP     │
                                   · 存储（SQLite，凭据加密）      │ shell、文件、/workspace、/library（只读）           │
                                   · 权限规则 (core/access)        └───────┬──────────────────────────┬──────────────────┘
                                   · 调度器 (core/tasks)                   │ HTTP + 任务令牌           │ 只读网页
                                   · 会话、知识库                          ▼                           ▼
                                   · 扩展 (extensions/<id>)         broker (core/broker)        出口代理 (deploy/egress)
                                          ▲                         172.30.77.1:18761           172.30.77.60:8080
                                          └──── 放行 / 拒绝 ◀───────┘                                  │
                                                                                                       ▼
                                                                                                    公网
```

- **通道**把消息带进来、把回复发出去。无论哪个平台，每条消息都走同一条处理管线（`core/conversation/inbound.ts`）。命令行有自己的路由（`/api/cli/*`），不实现通道契约。见 [channels.md](channels.md)。
- **控制服务**（`core/main.ts`）掌管数据，决定谁能做什么，调度任务，提供看板 API。
- **任务容器**里跑执行器。容器不持有凭据，也没有出网路由；它对外做的一切都经 broker，读网页经出口代理。
- **扩展**通过 `core/sdk.ts` 增加工具、HTTP 路由、看板卡片、命令行命令、提示词钩子和后台任务，不改内核。见 [extensions.md](extensions.md)。

## 场景（space）

场景是一个隔离单元，有自己的凭据、资料、会话和工作目录（`<数据目录>/spaces/<id>/`）。数据库和代码里叫 *space*，profile 和看板里叫「场景」（scene）。种类：

| id / kind | 说明 |
|---|---|
| `private` | 主人自己的跨公司私密空间（「个人全局记忆」）。首次启动时创建。 |
| `shared` | 所有公司都能读的共同知识。首次启动时创建；任务不在这里运行。 |
| 公司（`co-xxxxxxxx`，kind `company`） | 一个组织及其聊天平台（`feishu`、`qq`）。在看板里新建。 |
| `guest` | 命令行朋友和访客的请求在这里跑，使用单独的 `herald-guest` 网络。首次启动时创建。 |

任务读过的资料会给它打上来源标记（*taint*）。回复只有在目标聊天的受众能看到全部来源时才发到那里；否则改为私信主人，聊天里只收到一句提示。可以把一个机器人设为主人的**全局入口**：在它的聊天里主人可以跨公司办事，但敏感结果仍然只发到主人的私聊。

任务为谁工作，叫它的**受众**（audience）：`owner`（主人本人）、`member`（公司场景里的其他人、其他 agent、旁听、后台轮次）、`guest`（`guest` 场景里的任务）。工具、MCP 服务和指南都按受众提供。

## 任务

Herald 做的每件事都是一个任务（`tasks` 表）：来自聊天、看板、命令行、扩展 webhook 的请求，或者后台轮次。

**模式**

| 模式 | 含义 |
|---|---|
| `work` | 授权工作；在权限范围内可以写（发消息、提交代码、调用写工具）。 |
| `qa` | 只读问答；工作目录只读挂载。 |
| `distill` | 后台整理知识：不发消息，只读外部，只写知识库。 |

**生命周期**

```
awaiting_approval ──批准──▶ queued ──▶ running ──▶ complete
                              ▲  │         │
          scheduled ───唤醒───┘  │         ├──▶ blocked     （需要主人处理，或外部写入结果未确认）
（到 next_wake 时继续或重试）    │         ├──▶ paused      （主人暂停）
                                 └─────────┴──▶ cancelled
```

- 主人自己的请求直接进入 `queued`；其他人的办事请求从 `awaiting_approval` 开始。
- `scheduled` 的任务睡到 `next_wake`：可能是它自己预约的后续（`schedule_wake`），也可能是额度用完后的重试。30 分钟以内的唤醒由进程内调度器负责；更远的可以交给 Cryochamber（[operations.md](operations.md)）。
- 主人可以在看板上暂停、取消、批准或继续一个任务。
- 默认同时跑 4 个任务，另留 1 个位置给交互消息；同一个会话里的任务依次执行。这些以及其他协作设置在看板「群协作」里。
- 服务重启时，运行中的执行器会被重新接管。外部写入结果未确认的任务会被置为 `blocked`，不会盲目重做。

**会话。** 同一个聊天（或话题）的所有任务共用一个会话。会话闲置时压缩；上下文超过阈值（默认 60 000 token）或读过不宜在该聊天出现的资料后，换一个新会话。`/session/notes.md` 里的笔记随之带过；被污染会话的笔记不带。

## 执行器与接替

执行器（harness）是实际跑任务的智能体程序：`claude-code`、`codex`、`antigravity`（`harnesses/` 下的目录）。它们是平级的，内核不点名任何一个。它们拿到同样的系统提示词、同样的工具（经 Herald 的 MCP 服务 `herald`）、同样的容器和同样的权限。

主人在看板上给执行器排序。第一个可用的执行新任务。遇到下面的情况，任务会交给顺序里的下一个，并交接对话和产物：

- 账号完全不能用（登录过期、订阅欠费）：暂时移出轮换，通知主人一次；
- 用量到上限：下一个接手这个任务（重置前的新任务也交给它）；没有可用的就等重置后重试；
- 经中转的执行器背后的模型服务出故障；
- 模型自身的安全机制拒绝了这一轮。

每个执行器保存自己的原生会话；换执行器时，新的那个读交接记录接着做。各任务角色（`work`、`qa`、`light`、`cli`、`quiet`）的默认模型可以来自 profile（`models.defaults`）或看板。见 [harnesses.md](harnesses.md)。

## broker

任务对外的每个动作（发消息、读收件箱、检索和写知识库、Git、场景里的 shell、扩展工具、模型中转）都是对任务网络网关上 broker 的一次 HTTP 调用（`172.30.77.1:18761`；访客任务经 `172.30.78.1` 上的转发到达）。每次调用带着任务令牌。broker 检查任务为谁工作、在哪个场景、读过什么、主人授权过什么，然后在服务端（凭据所在的地方）执行，或者带着智能体能理解的原因拒绝。

权限规则全部在 `core/access/`（`can()` / `must()`）；路由和工具只问、不自己判断。见 [permissions.md](permissions.md)。

## 出口代理

任务容器在 `--internal` 的 Docker 网络上，唯一通往网页的路是出口代理（`deploy/egress`）。默认只允许读公网（GET/HEAD/OPTIONS 和 `git clone`），拒绝内网地址段、云元数据和 Herald 自己的网络。可以配置经内网代理访问的内网主机；`url` 类 MCP 服务的端点会被单独放开 POST。主人自己的授权工作可以通过 `network.ownerWrite`（默认关闭）获得对公网的完整写权限。见 [configuration.md](configuration.md)。

## 知识库与记忆

- **知识库**：`<数据目录>/library/<范围>/` 下的 Markdown 页面和附件（范围：各公司 id、`shared`、`private`）。目录是一个 git 仓库，每次写入一个提交，`<范围>/INDEX.md` 自动生成。SQLite（`documents`、`kb_fts`，trigram 分词，中文检索可用）只是索引。直接在服务器上改的文件每 10 分钟以及启动时重新索引。容器只读挂载 `/library`：公司任务看到本公司和 `shared`；`private` 只在主人私聊和看板任务里挂载。工具：`knowledge`（检索 / 读取）和 `remember`（写入，可写范围受任务读过的资料限制）。
- **智能体自己的笔记**：每类受众一个笔记文件夹，`<data>/spaces/<space>/agent-memory/<scope>/`（`MEMORY.md` 索引加每件事一个文件）。范围：`owner`（主人自己的私聊、看板和 CLI）、每个群一个 `chat-<hash>`、其他人的私聊各一个 `person-<hash>`、每个 CLI 用户一个 `cli-<hash>`，互不相通。有原生记忆的执行器（Claude Code 的 auto-memory）自己读写；其他执行器在对话开头拿到 `MEMORY.md`。
- **整理知识**：对没有原生记忆的执行器，闲置会话压缩之前，如果有实质内容，Herald 先在同一会话里跑一轮 `distill`，把值得留下的写进知识库，再压缩。
- **对自己工作的记忆**：每个完成的任务变成一条 *episode*（在哪、谁、问了什么、做了什么、留下了什么痕迹）。适合当前受众的最相关几条会附在每条新消息上；`recall` 工具按需检索。
- **指南与技能**：指南是智能体按需读的操作说明（`read_guide`）；技能是挂在 `/opt/worker/skills/` 的 `SKILL.md` 目录。两者都不写代码就能添加（[configuration.md](configuration.md)）。

## 审批一览

| 情形 | 结果 |
|---|---|
| 主人要求办事 | 立即作为授权工作执行。 |
| 其他人要求办事（`/任务 …`，或任务的 `request_work`） | 进入 `awaiting_approval`；主人在看板上批准，或回复 `批准 <编号>` / `拒绝 <编号>`（或 `approve <编号>` / `reject <编号>`）。 |
| 工具要做有风险的事（合并、推到默认分支、改仓库设置……） | 单项操作审批：主人私聊收到一个短码，回 `批准 ab12cd`（或 `approve ab12cd`）。只对这一项操作有效。 |
| 主人说过「这类事以后不用问我」 | *预先授权*：限定做什么、在哪、为谁、每天几次、到哪天。删除、强推、公开、加人、装扩展和凭据永远不在其列。 |
| 某公司的成员应该能直接让它干普通的活 | 主人为该公司或该群打开成员办事。 |

详见 [permissions.md](permissions.md)。

## 名词表

| 名词 | 含义 | 在哪 |
|---|---|---|
| 主人 / 本人（owner） | 部署的拥有者，唯一拥有全部权限的人。 | `profile.owner` |
| 智能体名 | 智能体对自己的称呼，默认「Herald」。 | `profile.agent.name` |
| 场景（space / scene） | 隔离单元：`private`、`shared`、公司、`guest`。 | `spaces` 表、`profile.scenes` |
| 执行器（harness / executor） | 跑任务的智能体程序。数据库里叫 executor。 | `harnesses/<id>/`、`tasks.executor` |
| 通道（channel） | 聊天平台接入。它在看板上的卡片叫「连接」（connector）。 | `channels/<id>/` |
| 连接卡片（connector） | 场景「连接」页上的一张卡片；通道、执行器、扩展都可以提供。 | `core/extensions.ts` |
| 任务模式 | `work`、`qa`、`distill`。 | `tasks.mode` |
| 角色（role） | 选模型用的任务类别：`work`、`qa`、`light`、`cli`、`quiet`。 | `core/harness.ts` |
| 受众（audience） | 任务为谁工作：`owner`、`member`、`guest`。 | `core/access/who.ts` |
| 命令行级别 | `owner`、`friend`、`visitor`。 | [cli.md](cli.md) |
| 来源标记（taint） | 任务读过的资料范围，决定输出能发到哪里。 | `core/access/disclosure.ts` |
| 全局入口 | 主人借以跨公司办事的那个机器人。 | 通道配置 |
| 旁听（implicit） | 群消息没 @ 智能体、但提到它或主人时生成的任务。 | `origin.implicit` |
| 整理知识（distill） | 只写知识库的后台轮次。 | `tasks.mode='distill'` |
| 交接 / 接替（handoff / takeover） | 新执行器或新会话拿到的前情。 | `core/tasks/continuity.ts` |
| broker | 任务借以对外行动的服务端 HTTP 接口。 | `core/broker/` |
| 出口代理 | 任务容器通往网页的唯一途径。 | `deploy/egress/` |
| worker | 任务镜像 `herald-worker`、镜像里的 `/opt/worker/` 路径，或 broker 里代表一个任务的对象。 | `image/` |
| episode | Herald 记忆里的一个已完成任务。 | `core/knowledge/memory.ts` |
| 指南（guide） | 智能体用 `read_guide` 按需读的文档。 | `prompts/guides/`、`config/library/` |
| 技能（skill） | 挂进容器的 `SKILL.md` 目录。 | `skills/`、`config/skills/` |
| 预先授权（standing grant） | 主人对某类操作的长期许可，不用每次询问。 | `core/access/grants.ts` |
| 初始化令牌（setup token） | 首次运行时创建管理员所需的一次性令牌。 | `<数据目录>/control/setup-token` |
| worker-ready | 告诉调度器执行镜像已就绪的标记文件。 | `<数据目录>/control/worker-ready` |
