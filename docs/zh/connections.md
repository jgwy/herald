[English](../en/connections.md)

# 受限外部连接

受信任的服务端扩展可以使用 `externalConnections` 接收配对设备或外部服务的请求。在扩展清单的 `requiresSdk` 声明 `connections.scoped`。已登录看板的用户使用[客户端 API](client.md)。

## 绑定一个会话

实例所有者通过已认证的扩展路由授权。适配器核验远端身份，决定接收端、工作空间、能力和有效期。返回的引用保存在适配器内，只用于定位绑定。每次都要认证调用方。禁止直接接受远端传来的完整引用、操作者、权限列表或任务来源。

```ts
import {externalConnections as connections, type Actor, type ConnectionRef} from '@herald/sdk';

function pair(owner: Actor, verifiedPeer: string, thread: string) {
  return connections.bind(owner, {
    extension: 'review', connection: 'inbox', senderId: verifiedPeer,
    conversation: thread, spaceId: 'private',
    expiresAt: Date.now() + 3600000,
  });
}

async function ask(ref: ConnectionRef, requestId: string, prompt: string) {
  return connections.submit(ref, {
    requestId, title: '审阅', prompt, locale: 'zh-CN', replyLocale: 'zh-CN',
  });
}
```

1. 每次请求和轮询都要鉴权。按核实的扩展、接收端、发送方、会话查找已保存的绑定。不同隐私范围使用不同绑定，同一人的各个绑定也拥有独立会话和工作目录。
2. 使用稳定的请求编号。在任务记录保留期间，重试相同请求返回同一任务编号。用同一编号修改标题、提示词或语言会返回 HTTP 409 和 `CONNECTION_REQUEST_CONFLICT`。
3. 调用 `connections.get(ref, taskId)` 查询 `id`、`status` 和完成后的 `result`。结果仅送回该授权会话。适配器负责投递回执与重试。
4. 调用 `await connections.revoke(owner, ref.bindingId)` 停止未完成的任务并撤销结果读取权限。换绑前先撤销原绑定。过期时间使用 Unix 时间戳，单位为毫秒。宿主在调度、调用 broker 和返回结果时复核权限。到期后禁止继续调用，已经执行的操作仍然有效。

## 最小权限

默认使用 `mode: 'qa'`，会话独立、工作目录只读，无权读取知识库或调用扩展工具。任务来源为 hook，不具备所有者身份，不能向聊天发送消息、读取其他会话、写入记忆、获取外部 MCP 凭据或申请提权。宿主保留任务记录，供所有者管理。这类会话不自动生成情景记忆，也不参与知识提炼。

如需读取共享知识库，可启用 `knowledge: 'shared'`。如需在独立工作目录写入，可选 `mode: 'work'`。还可通过 `tools` 逐项允许接收扩展声明为 `hookOnly` 的工具。三项授权互相独立。工具根据已认证的任务信息确定目标，执行外部操作前再次检查权限。禁止由模型自行选择结果接收者。同进程扩展拥有宿主权限，仅安装受信任的代码。

输入无效时检查 `INVALID_CONNECTION`（400），绑定失效或结果不可访问时检查 `CONNECTION_UNAVAILABLE`（403）。业务判断使用错误码，显示时使用本地化文案。失去权限后需由所有者重新授权。
