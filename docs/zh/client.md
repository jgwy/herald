# HTTP 客户端

Herald 为已登录的应用用户提供版本化 JSON 接口，沿用现有会话、成员语言偏好、空间可见性和所有者审批规则。客户端不传角色、授权或请求来源。功能清单描述协议支持情况，每次操作仍需验证当前权限。

## 安装

在已安装开发依赖的宿主源码目录生成无运行时依赖的 ESM 包。进入独立项目，运行 `npm install /path/to/herald-client-<版本>.tgz` 安装生成的归档。包内含 TypeScript 类型声明。

```sh
node scripts/client.mjs pack ./packages
```

浏览器使用同源 HttpOnly 会话。原生应用通过宿主登录流程建立按用户隔离的 Cookie 存储，再传入兼容 Fetch 的请求函数。使用 HTTPS，只信任配置的服务来源，拒绝重定向。写请求需要携带与服务同源的 Origin，SDK 会为非浏览器环境设置该请求头。不要将会话凭据写入应用日志或浏览器本地存储。客户端不会自动重试，可以传入 AbortSignal 限制一组请求的执行时间。

```ts
import {createClient} from '@herald/client'

const api = createClient(location.origin, {locale: 'zh-CN'})
const session = await api.session()
const {threads} = await api.threads()
const thread = threads.find(t => t.canWrite)
if (thread) {
  const sent = await api.send(thread.id, {text: '整理会议纪要', mode: 'qa'})
  console.log(sent.taskId)
}
```

## v1 协议

所有路径均加前缀 `/api/v1`，请求体使用 JSON，查询参数做 URL 编码。响应中的 Content-Language 标明语言。成员保存的个人偏好优先于 Accept-Language。

| 方法与路径 | 客户端用法 |
|---|---|
| GET /session | session() 返回 apiVersion、version、features、user、locale、readableSpaces 和 writableSpaces |
| GET /threads、POST /threads | threads() 获取列表，createThread({spaceId, title, shared}) 创建对话。共享对话需要符合条件的团队空间 |
| GET /threads/:id/messages | messages(id, limit) 按时间顺序返回最近的文字消息。limit 范围为 10–120 |
| POST /threads/:id/messages | send(id, {text, mode, newSession, silent}) 返回任务 ID 和消息合并状态 |
| GET /tasks | tasks({space, filter, q}) 返回摘要。把 next 中的 before 和 id 一并传入以读取下一页 |
| GET /tasks/:id | task(id) 获取状态和最多 300 字符的结果预览 |
| POST /tasks | submit({spaceId, title, prompt, mode, silent}) 返回 id 和 awaitingApproval。mode 可选 qa 或 work |
| POST /tasks/:id/actions | control(id, action) 提交含 action 的对象，支持 pause、resume 和 cancel |
| GET /decisions、GET /decisions/:kind/:id | decisions({spaceId, limit, before}) 列出所有者待办，将 next 原样用作下一页的 before。decision({kind, id}) 读取详情 |
| POST /decisions | decide({kind, id, action, requestId}) 审批任务与操作。回答问题时 action 使用 answer 并附上 answer 字段 |
| GET /events | events({spaceId, after, limit}) 返回 items、cursor 和 hasMore。limit 范围为 1–100 |

待办使用原始 kind 和完整 ID。用户明确确认后再提交 `approve`、`reject` 或 `answer`。每次决定生成独立 requestId。回执丢失时用原 requestId 重发相同内容。普通任务或对话提交的结果不确定时，先核对已有记录再决定是否重发。

## 跳过单次完成私信

所有者提交任务或在私人网页对话中发消息时，可以传入 `silent: true`。结果仍可在看板查看，审批请求、提问和任务受阻提醒照常发送。

```ts
await api.send(thread.id, {text: '整理会议纪要', silent: true})
await api.submit({spaceId, title: '周报', prompt: '起草本周周报', silent: true})
```

后续消息合并到同一任务、替换执行或重新投递时，会保留本次静音。独立的新任务重新遵循[看板偏好](configuration.md)。成员和共享对话的请求会忽略此选项，沿用各自的审批规则。

宿主 SDK 的 `webChat.sendMessage` 和 `teamTasks.submit` 接受同一字段。看板客户端也可以通过 `POST /api/tasks`、`POST /api/chat/threads/:id/messages` 及其 `/send` 别名传入。

## 事件恢复

处理完一页后，按实例、用户、空间保存游标，按事件 ID 去重。下一页把游标原样传给 after。hasMore 为真时继续取页，追平后降低轮询频率。游标超出保留窗口时返回 HTTP 410，应重新获取任务状态，再省略 after 开始同步。服务端按当前权限筛选事件。

HTTP 错误体提供 code 和本地化的 error。客户端抛出的 HeraldError 含 status、code 和 message。401 需要重新登录，403 需要刷新授权。404 TASK_NOT_FOUND 表示任务不可见或不存在。409 应先刷新状态，410 EVENT_CURSOR_EXPIRED 需要重新同步。无效事件游标对应 400 INVALID_EVENT_QUERY。程序分支只使用状态和错误码。

## 恢复忙闲显示

宿主声明 `tasks.activity` 时，调用 `taskEvents.activity(actor,{spaceId})` 或 `client.activity(spaceId)`（GET `/api/v1/activity?spaceId=...`），一次读取当前可见的运行中数量、排队数量及同一时刻的事件游标，不返回任务正文。用 `after: snapshot.cursor` 接续事件。收到相关事件、权限变更或游标过期时重新读取。一个任务结束时可能还有其他任务在运行。统计值仅表示任务状态。
