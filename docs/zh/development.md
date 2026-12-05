[English](../en/development.md)

# 开发

仓库怎么组织、组件要守哪些规矩、怎么检查和测试改动、提示词和技能怎么组织，以及代码风格。名词先看 [concepts.md](concepts.md)，第一次部署看 [getting-started.md](getting-started.md)。

## 仓库结构

| 路径 | 是什么 | 可以依赖 |
|---|---|---|
| `core/` | 内核：存储、权限规则、调度、会话管线、知识库、broker、看板 API。入口 `core/main.ts`。 | 自身、`prompts/`、`mcp/` |
| `core/access/` | 所有权限规则（[permissions.md](permissions.md)）。 | |
| `core/broker/` | 任务容器调用的 broker（`:18761`）：路由、本人工作台、自装扩展、命名凭据。 | |
| `core/conversation/` | 入站管线、发件箱与投递、聊天记录。 | |
| `core/tasks/` | 调度器、operations（只执行一次的写）、续接、维护与备份。 | |
| `core/knowledge/`、`core/container/`、`core/api/`、`core/tools/` | 知识库与记忆；容器文件与 MCP 配置；看板 API 路由；内核工具（Git、GitHub、GitLab）。 | |
| `core/sdk.ts`、`core/sdk-base.ts` | SDK：组件唯一可以引用的内核接口。 | |
| `channels/<id>/` | 聊天通道（[channels.md](channels.md)）。`channels/cli/` 是内核自己的命令行服务端和客户端（`herald.mjs`），不是通道。 | 只经 SDK（`channels/cli` 除外） |
| `harnesses/<id>/` | 执行器（[harnesses.md](harnesses.md)）。 | 只经 SDK；容器运行器用容器路径 |
| `extensions/<name>/` | 扩展（[extensions.md](extensions.md)）；内核自带 `extensions/example/`。 | 只经 SDK |
| `prompts/` | 模型看到的全部文字，按何时看到分类（见下）。 | 只依赖 `core/profile.mjs` |
| `mcp/server.mjs` | 所有执行器共用的 Herald MCP 服务（内核工具和扩展工具）。 | `prompts/tools.mjs`、`core/profile.mjs` |
| `web/` | React 看板；`web/sdk.ts` 是组件的看板部件唯一可以引用的接口。 | 看板 API |
| `image/` | 执行镜像（`Dockerfile`、`herald-tool.mjs`、`prepare.mjs`）。 | |
| `deploy/` | systemd 单元、安装脚本、安全重启、反向代理、出口代理、备份解密。 | |
| `config/` | 部署自己的设置（`profile.json`、`mcp.json`、`persona.md`、`library/`、`skills/`）；仓库里只有示例和说明（[configuration.md](configuration.md)）。 | |
| `skills/` | 第三方技能的 `manifest.json`；拉取下来的技能本身不提交。 | |
| `scripts/` | `check`、`fetch-skills`。 | |
| `tests/` | 内核回归测试（`*.test.mjs`）。 | |

### 规矩

1. **一个组件一个文件夹。** 执行器的定义、运行器、附注、看板部件都在 `harnesses/<id>/`；扩展的一切都在 `extensions/<name>/`。
2. **内核不点名任何组件。** `core/` 里不出现具体的执行器、扩展、部署或公司名。需要组件参与的地方由组件声明（执行器的 `connectors`、扩展的 `prompt` 钩子、通道的能力）。
3. **组件只经 SDK 引用内核。** 用 `core/sdk.ts`，在自己进程里用 `core/sdk-base.ts`。SDK 没导出的都是内部实现，随时会变。缺什么就提议加进 SDK。
4. **看板部件只经 `web/sdk.ts` 引用看板**，服务端代码从不引用 `web/`。
5. **容器路径是接口。** 在任务容器里运行的文件（执行器运行器、`prompts/*.mjs`、`mcp/server.mjs`、`image/*.mjs`）用容器路径引用：`/opt/worker/prompts/index.mjs`、`/opt/worker/core/profile.mjs`、`/opt/herald-mcp/…`。挂载关系在 `core/tasks/scheduler.ts`。
6. **部署特有的东西不进内核。** 人名、公司名、内部平台名、标志、格式放在 `config/`（persona、library、skills）、知识库，或者扩展里。

## `scripts/check`

```sh
scripts/check        # 输出 "check: OK"，或最多 40 行问题
```

它做这些事：

- 类型检查 `core/main.ts`、`core/*.ts`、`core/*/*.ts`、`channels/*/*.ts`、`extensions/*/*.ts`、`harnesses/*/harness.ts`（忽略 TS7016，即 `.mjs` 没有类型声明）；
- 类型检查看板（`web/main.tsx`）以及每个 `channels/*/web/index.tsx`、`harnesses/*/web/index.tsx`、`extensions/*/web/index.tsx`；
- 对 `core/*.mjs`、`core/*/*.mjs`、`channels/*/*.mjs`、`mcp/*.mjs`、`prompts/*.mjs`、`image/*.mjs`、`extensions/*/cli.mjs`、`extensions/*/cli.owner.mjs`、`harnesses/*/*.mjs` 跑 `node --check`；
- 引用规则：`extensions/`、`harnesses/`、`channels/*`（`channels/cli` 除外）下的 `.ts`、`.mjs` 引用 `core/`、`channels/`、`harnesses/`、`extensions/`、`prompts/`、`mcp/` 时，除了 `core/sdk.ts` / `core/sdk-base.ts` 一律报出（`SDK only: …`）；服务端代码引用 `web/` 报出；看板部件引用 `web/sdk` 以外的模块报出。

它需要 `node_modules`（`pnpm install`）。它只查仓库里面的东西：经 `HERALD_EXTENSIONS` 加载的扩展要自己跑 `tsc`（见 [extensions.md](extensions.md) 第 2.4 节）。

## 在本机跑服务

| 需要 | 版本 |
|---|---|
| Node.js | `>=26.13.0`（`package.json` 的 `engines`）；服务端直接运行 `.ts`（类型剥离），不需要编译 |
| pnpm | 仓库带 `pnpm-lock.yaml`、`pnpm-workspace.yaml` |
| Docker | 开发不需要；真正跑任务需要（[operations.md](operations.md)） |

```sh
pnpm install
scripts/check
pnpm test                          # = node --test tests/*.test.mjs
pnpm build                         # 把看板构建到 dist/（服务从这里提供页面）
VITE_MOCK=1 npx vite               # 看板接假数据，不需要服务
```

在临时数据目录上起服务：

```sh
T=$(mktemp -d)
head -c 32 /dev/urandom > $T/master.key
echo '{"agent":{"name":"Herald"},"owner":{"name":"Alex"},"timezone":{"id":"UTC","label":"UTC"}}' > $T/profile.json
HERALD_DATA=$T/data HERALD_KEY=$T/master.key HERALD_CONFIG=$T/profile.json HERALD_BROKER_HOST=127.0.0.1 node core/main.ts
```

| 变量 | 含义 | 默认 |
|---|---|---|
| `HERALD_DATA` | 数据目录（数据库、场景文件） | `/srv/herald` |
| `HERALD_KEY` | 主密钥文件，正好 32 字节 | `/etc/herald/master.key` |
| `HERALD_CONFIG` | `profile.json` 的路径；**它所在的文件夹就是 `config/`**（`mcp.json`、`persona.md`、`library/`、`skills/` 都从这里读） | `config/profile.json` |
| `HERALD_BROKER_HOST` | broker 监听地址 | 任务网络的网关 |
| `HERALD_EXTENSIONS`、`HERALD_HARNESSES` | 额外的扩展 / 执行器目录 | — |
| `HERALD_ALLOW_INCOMPATIBLE` | `1` 时加载 `herald` 范围不含当前内核的组件 | — |

在仓库根目录启动。18760（看板）和 18761（broker）端口要空着。`curl -s 127.0.0.1:18760/health` 显示 `ok`、版本、组件数量和 `degraded`；本地 `degraded` 里出现 `harnesses`、`worker-image` 是正常的（没配执行器、没有执行镜像）。日志开头是 `[channels] …`、`[extensions] …`、`[harnesses] …`。

没有 Docker 时：

| 能用 | 不能用 |
|---|---|
| 加载通道、扩展、执行器；看板 API；broker | 任务容器：任务不会真正运行 |
| 通道连接（平台连得上的话）、入站管线、建任务 | `bash`（`/shell` 要 `docker exec`）、容器里的 MCP 服务 |
| 发件箱投递、外发检查、单项批准、本人命令 | 出口代理、长期唤醒容器（启动时记一条错误事件） |
| 扩展工具（`POST /tool`）、中转路由、`/result` 和 `/failure` 之后的处理 | 访客网络的转发 |

没有一个执行器 `ready` 时，新任务立刻被阻塞；有执行器 ready 但没有 `control/worker-ready` 文件时，任务停在排队。下面的手工令牌两种情况都能测。

### 看板会话

正式登录是用户名、密码加一次性验证码。本地调接口时，直接往**临时**数据库写一个会话（不要对真实部署这么做）：

```js
// dev-session.mjs — node dev-session.mjs $T/data/control/herald.sqlite
import {DatabaseSync} from 'node:sqlite';
import {createHash, randomBytes} from 'node:crypto';
const db = new DatabaseSync(process.argv[2]);
const token = randomBytes(32).toString('base64url');
db.prepare('INSERT INTO sessions VALUES(?,?)').run(createHash('sha256').update(token).digest('hex'), Date.now() + 3600e3);
console.log(token);
```

```sh
COOKIE=$(node dev-session.mjs $T/data/control/herald.sqlite)
O=(-H "Origin: http://127.0.0.1:18760" -H "Cookie: herald=$COOKIE" -H 'content-type: application/json')
curl -s "${O[@]}" http://127.0.0.1:18760/api/harnesses
curl -s "${O[@]}" -X POST http://127.0.0.1:18760/api/spaces -d '{"name":"Demo","platform":"webchat"}'
```

写请求要带同源的 `Origin`；`/api/` 下除 `/api/auth/`、`/api/cli/`、`/api/hooks/` 外都要会话。

### 用手工令牌调 broker

```js
// dev-token.mjs — node dev-token.mjs <herald.sqlite> <任务 id 前缀> [executor]
// 把任务改成在该执行器上运行，打印一个 1 小时有效的令牌。只用于临时数据。
import {DatabaseSync} from 'node:sqlite';
import {createHash, randomBytes} from 'node:crypto';
const [file, prefix, executor = 'codex'] = process.argv.slice(2);
const db = new DatabaseSync(file);
const t = db.prepare('SELECT id, space_id FROM tasks WHERE id LIKE ?').get(prefix + '%');
if (!t) throw new Error('no such task');
db.prepare("UPDATE tasks SET status='running', executor=?, error='' WHERE id=?").run(executor, t.id);
const token = randomBytes(32).toString('base64url');
db.prepare('INSERT INTO worker_tokens VALUES(?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), t.id, t.space_id, Date.now() + 3600e3);
console.log(token);
```

```sh
TOKEN=$(node dev-token.mjs $T/data/control/herald.sqlite <任务-id-前缀>)
B=(-H "authorization: Bearer $TOKEN" -H 'content-type: application/json')
curl -s "${B[@]}" http://127.0.0.1:18761/checkpoint -d '{"executor":"codex","kind":"assistant","text":"working"}'
curl -s "${B[@]}" http://127.0.0.1:18761/progress -d '{"message":"read the material"}'
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:18761/tools
curl -s "${B[@]}" http://127.0.0.1:18761/tool -d '{"tool":"example_clock","text":"hi"}'
curl -s "${B[@]}" http://127.0.0.1:18761/result -d '{"executor":"codex","text":"Draft ready."}'
```

任务的 `origin` 决定它的权限。要测测试模式，把 `origin.test` 设成 `true`：写知识库会被拒，它的发件箱行被记为 `blocked`。要测围栏，造几个来源不同的任务（本人、成员、访客、`hookOrigin`），调同样的接口对比。

## 测试

### 内核测试

```sh
pnpm test                                       # node --test tests/*.test.mjs
node --test tests/approval-retry.test.mjs       # 只跑一个文件
```

每个测试文件在**引用内核模块之前**把 `HERALD_DATA`、`HERALD_KEY` 指向一个新的临时目录（内核模块在 import 时就打开数据库），然后用 `await import('../core/…')` 引入。新测试照这个写：

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'herald-my-'));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'test.key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
const {db} = await import('../core/store.ts');

test('what it guarantees', async t => {
 t.after(() => { db.close(); rmSync(dir, {recursive: true, force: true}); });
 // …
});
```

| 方面 | 文件 |
|---|---|
| 批准与写操作 | `approval-lifecycle`、`approval-retry`、`member-work-writes`、`grant-subjects` |
| 围栏与路由 | `fences`、`route-auth`、`plugin-isolation` |
| 扩展 | `extension-mcp` |
| 命令行 | `cli-admission`、`cli-deadline`、`cli-revocation`、`cli-test-mode` |
| 投递 | `outbox-retry`、`owner-inbox`、`timed-send`、`url-spacing`、`name-call` |
| 数据 | `backup`、`backup-consistency`、`knowledge-storage`、`memory-recall` |

修一个涉及保证（权限、只执行一次的写、投递、备份）的 bug，要附一个修之前会失败的测试。

### 每类组件测什么

| 组件 | 本地（无 Docker） | 部署后 |
|---|---|---|
| 通道 | `scripts/check`；能加载；建场景、保存连接；`GET /api/config/...` 不含密钥；模拟推送：本人寒暄、本人请求、别人请求、群里没叫 Herald、重复推送；`/result` 投递到平台；批准代码的回路；连接断开时卡片有显示 | 真实消息、附件、话题、私信本人 |
| 执行器 | `scripts/check`；能加载、`ready()` 的原因；连接表单（密钥不回显）；用手工令牌调中转：成功记 `settled`、上游 4xx 记 `rejected`、密钥被拒后退出轮换；`POST /failure` 带各种错误文字 | `herald ask --test --executor <id>`：工具调用、续接会话、规则更新、额度用完时的接手 |
| 扩展工具 | 按受众 `GET /tools`；`POST /tool`：受众外 403、问答任务里 `mutating` 被拒、同样的写只执行一次；`requireApproval` 的批准、拒绝、超时 | 在本人私聊、公司群和命令行里各调一次 |
| webhook | 签名正确 200、错签名和过期时间戳 401、重放 409、超大 413、未配置 503 | 外部服务往部署的域名推一个测试事件 |
| 技能 | `SKILL.md` 的 frontmatter；重启后 `POST /skills` 能列出（`{}`）、能读全文（`{"name": "<id>"}`） | 任务里 `list_skills` / `read_skill` |
| MCP 服务 | `config/mcp.json` 是合法 JSON；没有 `[mcp.json] skipped` | 各受众看得到 / 看不到；出口放行 |

### 在部署上：`herald ask --test`

```sh
herald ask --test "list the tools you can use"
herald ask --test --executor codex "print the number of files in /workspace with bash"
herald ask -c "try again"          # 续接测试请求，仍然是测试
```

`--test` 只对本人的账号生效。任务 origin 带上 `test: true`，提示里加一段测试模式说明。由代码强制：拒绝写知识库，不写也不附带记忆，不参加知识整理和每日简报，用量记为测试，任务自己的消息只回终端。**不由代码强制**：经其他工具（平台工具、扩展工具、MCP 服务）的写只是提示词里不鼓励；测这类工具用测试群或测试账号。见 [cli.md](cli.md)。

## 提示词

模型看到的全部文字，按**何时**看到分类（`prompts/README.md`）：

| 类别 | 何时 | 文件 | 由谁组装 |
|---|---|---|---|
| 系统提示词 | 每个会话一次（为提示缓存保持不变） | `system.mjs`（`systemFor`） | 各执行器的运行器或驱动 |
| 规则更新 | 会话开始后规则有变化时 | `session.mjs`（`sessionSystem`、`updateNote`） | 运行器和驱动 |
| 每轮附注 | 每条消息：谁在问、来源、聊天上下文、平台规则、权限、回执 | `turn.mjs` | `core/tasks/scheduler.ts`、`core/conversation/conversation.ts` |
| 工具说明 | MCP 服务列出时 | `tools.mjs` | `mcp/server.mjs`（加上 broker 给的扩展工具） |
| 后台轮次 | 知识整理、知识库维护、闲时压缩 | `tasks.mjs` | `core/tasks/maintenance.ts` |
| 指南 | 按需（`read_guide`） | `guides/*.md` | `core/knowledge/library.ts` |
| 拒绝理由 | 能力被拒时 | `core/access/policy.ts` | `can()` / `must()` |

刻意不放在 `prompts/` 里的：执行器附注（`harnesses/<id>/notes.mjs`）、通道附注、接手提示（`core/harness.ts`）、扩展的提示词钩子和指南、部署自己的文字。

系统提示词的顺序：`system.mjs` 基础部分 → 扩展的 `prompt.system`（访客为 `prompt.guest`）→ `config/persona.md` → 本人的长期规则 → 执行器附注。

改提示词的规矩：

1. 整个会话都不变的放进系统提示词；随消息变化的放进每轮附注。系统提示词在轮与轮之间不能变。
2. `system.mjs`、`turn.mjs`、`session.mjs`、`tools.mjs` 也在任务容器里运行：它们只引用 `core/profile.mjs`。
3. 内核提示词保持中立：只写通用规则，不写某个部署的人、公司或平台名。
4. 关乎安全的规则在代码里强制（能力行、broker 检查），不能只靠提示词里一句话（见 [permissions.md](permissions.md)）。

### 部署怎么改变智能体被告知的内容

不用改 `prompts/`（这样内核升级时保持干净）：

| 方式 | 效果 |
|---|---|
| `config/persona.md` | 部署自己的话（语气、身份、偏好），追加在每个非访客会话的系统提示词里，位于扩展文字之后。 |
| `config/library/<id>.md` | 和内核或扩展的指南同 `id`：替换它的正文（标题、索引短名、访问限制不变）。新的 `id`：一份所有任务都能读的新指南，自动列进系统提示词的指南索引；首行 `# 标题`。文件名只用字母、数字、`-`、`_`。 |
| 扩展的 `prompt` 钩子和 `guides` | 由代码计算的文字：`system`、`turn`、`guest`、`privacy`、`guestBase`、`cli`（见 [extensions.md](extensions.md) 第 6.5 节）。 |
| 本人的长期规则 | 在对话里设定（`owner_config action=rule_add`），每轮注入；正在运行的任务会在下一次工具结果里收到新规则。 |

内核指南：`identity`、`collab`、`tools`、`work`、`security`、`memory`、`owner`、`extensions`，以及 `extension-spec`，它就是本文档的 [extensions.md](extensions.md) 本身（`docs/en/extensions.md`）。`owner`、`extensions`、`extension-spec` 只给本人发起的任务（后两份也给他批准过的请求）。只有部署确实需要不同的文字时才经 `config/library/` 改它们；通用的改进请提交到上游。

`config/persona.md` 和 `config/library/` 的改动在服务重启后生效；进行中的会话以规则更新的形式收到。

## 技能

### 格式

通用的 Agent Skills 格式：一个文件夹，里面一个以 frontmatter 开头的 `SKILL.md`。

```markdown
---
name: weekly-report
description: Write a weekly report in the team's template. Use when asked for a weekly report, a week summary or this week's progress.
---

# Weekly report

1. Use recall to find this week's finished tasks.
2. The template is template.md in this folder.
```

- 文件夹名就是技能 id（字母、数字、`.`、`_`、`-`）。
- `name:`、`description:` 按行读取（不支持多行 YAML）；`description` 只保留前 550 个字符。写清楚**什么时候**用：智能体靠它决定读不读。
- 同目录可以放脚本和模板；在容器里位于 `/opt/worker/skills/<id>/`，只读。

### 来源与优先级

| 来源 | 位置 | 目录里的来源标签 | 进仓库吗 |
|---|---|---|---|
| 部署自己的 | `config/skills/<id>/SKILL.md`（`config/` = `profile.json` 所在文件夹） | 自定义 | 不进 |
| 扩展带的 | `extensions/<name>/skills/<id>/SKILL.md` | 扩展的 `skills-manifest.json` 里的 `label`，否则是智能体的名字 | 随扩展 |
| 第三方 | `skills/<id>/`，由 `scripts/fetch-skills` 按 `skills/manifest.json` 拉取 | `sources` 里该项的 `label`，否则是清单顶层的 `label`，再否则是 `source` 的仓库路径（例如 `anthropics/skills`）；`own` 里的名字显示智能体的名字 | 只有清单 |

同名时：**部署自己的 > 扩展的 > 拉取的**。

### `skills/manifest.json` 与 `scripts/fetch-skills`

```json
{
 "source": "https://git.example.com/skills",
 "commit": "<40 位提交哈希>",
 "license": "Apache-2.0",
 "label": "Example Skills",
 "skills": ["doc-coauthoring", "skill-creator"],
 "own": ["house-style"],
 "sources": {
  "my-skill": {"repo": "https://git.example.com/team/skills", "commit": "<40 位提交哈希>", "path": "skills/my-skill", "license": "MIT", "label": "Example Team"},
  "big-format": {"repo": "https://git.example.com/skills", "commit": "<40 位提交哈希>", "path": "skills/big-format", "license": "source-available", "optional": true}
 }
}
```

- `skills` 里的名字从 `source` 的 `commit` 取，路径 `skills/<名字>`；`sources` 里每项从自己的 `repo` 和 `path` 取，钉在自己的 `commit` 上。全部钉在完整的提交哈希上。
- `label`：技能目录里显示的来源名（顶层的给 `skills`，`sources` 里每项各自一个）；没有时显示 `source` 的仓库路径（去掉 `https://github.com/`）。
- `own`：`skills/` 里属于部署自己、不是拉取来的技能文件夹；目录里标成智能体的名字，不显示提交。`scripts/fetch-skills` 和对待清单不拉取的其他文件夹一样，不去动它们。
- `scripts/fetch-skills` 拉取所有非可选的技能；`scripts/fetch-skills <名字>…` 拉取点名的（可选的也行）。每个仓库和提交一次浅克隆、稀疏检出。清单里列出的会被替换；清单没列的 `skills/` 子目录不会被动。
- **许可证**：第三方技能保留各自的许可证，从不提交（`.gitignore` 只保留 `skills/manifest.json`）。不是开源许可的标上 `"optional": true`，只有被点名时才拉取；加新来源之前先看它的许可证。随附清单的默认一组（`doc-coauthoring`、`frontend-design`、`internal-comms`、`skill-creator`、`web-artifacts-builder`）是 Apache-2.0；`docx`、`pdf`、`pptx`、`xlsx` 的许可证是 source-available，所以是可选的（读过许可证后用 `scripts/fetch-skills docx pdf pptx xlsx` 拉取）。执行镜像在构建时复制 `skills/`。
- 清单里的 `installedFor` 字段没有代码读取。

### 技能怎么到达智能体

1. **文件**：容器里的 `/opt/worker/skills/`。镜像里是构建时拉取的技能；运行时部署自己的和扩展的技能逐个只读挂到 `/opt/worker/skills/<id>/`，覆盖同名的拉取技能。挂载点要事先存在：服务会在应用目录里建 `skills/<id>/`；应用目录只读时建不了，这个技能就不挂载并记一条 `system` 事件，这时要随代码带上空目录。
2. **目录**：运行器输入里的 `skills`（每项 `{id, name, description, path, source, commit}`）。
3. **工具**：每个执行器都有 `list_skills` 和 `read_skill {name}`（broker `POST /skills`）；容器 shell 里是 `echo '{}' | herald-tool skills`。访客任务也能用。

技能目录在扩展加载后读一次：**增删改技能后要重启服务**（拉取的技能还要重建镜像，或者挂载 `skills/`）。

## 代码风格

- **和所在文件保持一致。** 内核的 TypeScript 用一个空格缩进、单引号、分号；看板的 TSX 用两个空格。不要重排你没改的代码。
- **新代码一行一条语句。** 旧代码里紧凑的写法可以留到被改动时再说；新写和重写的代码把语句分开写。
- **注释写规则，不写故事**：这一行为什么存在、保证了什么，用平实的英文，不点名某个部署或某次事故。
- **名字说清是什么**；限制用常量（`MAX_FILES`、`WINDOW_S`），不要裸数字。
- **给调用方的错误**带 `statusCode` 和读者能据此行动的消息；永远不带密钥或上游响应体。
- **不随便加依赖**：先用 Node 内置模块（`node:sqlite`、`node:crypto`、全局 `fetch`）。
- **提交改动之前**：`scripts/check` 输出 `check: OK`，`pnpm test` 通过，动到的保证有测试覆盖。
