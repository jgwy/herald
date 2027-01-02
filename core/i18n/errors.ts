// Match only known system errors at the API boundary. The original strings remain valid for old clients.
import {z} from 'zod';
import {accessError} from './access-errors.ts';
import {getLocale} from './server.ts';
import {interpolate} from './shared.ts';
import {toChineseVariant} from './zh-convert.ts';

export type ApiError = {error: string; code: string; params?: Record<string, unknown>};

const messages: Record<string, [string, string]> = {
 LONGWAKE_DOWN: ['Cryochamber 长期唤醒舱没有启动，长期任务暂由内置调度器负责','The long-term wake service is unavailable. The built-in scheduler will handle long-term tasks.'],
 HARNESS_AGY_NOT_INSTALLED: ['服务器未安装 agy','agy is not installed on this server.'],
 PROFILE_FALLBACK: ['【执行档案接手】上一通道不可用，已切换服务','Switched profiles because the previous service was unavailable.'],
 PROFILE_RETRY: ['【执行档案重试】等待通道恢复','Waiting for the model service to recover before retrying.'],
 CONTEXT_RESET: ['【上下文已重置】模型返回历史上下文格式错误，已轮换新会话并重试','The model rejected the previous context. Retrying in a new session.'],
 APPROVAL_CANCELLED: ['任务已停止，操作批准作废','The task stopped. Approval is void.'],
 APPROVAL_EXPIRED: ['审批超期或原任务已停止','Approval expired or the original task stopped.'],
 REQUEST_TIMED_OUT: ['两天没等到批准，自动作废','Closed automatically after two days without approval.'],
 INVALID_HOST: ['无效的访问地址', 'Invalid host.'],
 INVALID_ORIGIN: ['请求来源不匹配，请刷新页面', 'The request origin does not match. Refresh the page and try again.'],
 ENDPOINT_NOT_FOUND: ['接口不存在', 'Endpoint not found.'],
 AUTH_REQUIRED: ['请先登录', 'Please sign in first.'],
 AUTH_ACCOUNT_MISSING: ['账号不可用', 'Account unavailable.'],
 TEAM_WORKSPACE_INVALID: ['请选择团队工作空间', 'Choose a team workspace.'],
 AUTH_CHANGED: ['账号或权限已变更，请重新登录', 'Your account or permissions changed. Sign in again.'],
 ACCESS_DENIED: ['权限不足：当前账号无权执行此操作', 'Your account does not have permission to do this.'],
 FULL_OWNER_REQUIRED: ['需要拥有全部工作空间权限的所有者', 'Only an owner with access to all workspaces can do this.'],
 AUTH_BIND_POST_REQUIRED: ['登录绑定需要 POST 请求', 'Use POST to change a sign-in binding.'],
 AUTH_ACCOUNT_UNAVAILABLE: ['登录账号不存在或已停用', 'The sign-in account does not exist or is disabled.'],
 AUTH_IDENTITY_INVALID: ['登录身份无效', 'Invalid sign-in identity.'],
 AUTH_PROVIDER_DISABLED: ['登录方式已停用', 'This sign-in method is disabled.'],
 AUTH_EXTERNAL_REQUIRED: ['请通过已绑定的外部身份登录', 'Sign in with the linked external account.'],
 AUTH_IDENTITY_TAKEN: ['此登录身份已有绑定', 'This identity is already linked to an account.'],
 AUTH_BACKUP_REQUIRED: ['请先绑定其他可用的管理员登录身份', 'Link another working administrator sign-in method first.'],
 AUTH_IDENTITY_UNBOUND: ['登录身份未绑定', 'This identity is not linked to an account.'],
 AUTH_ALREADY_LINKED: ['此登录身份已有绑定，请直接登录', 'This account is already linked. Sign in to continue.'],
 AUTH_CLAIM_DISABLED: ['该登录方式未开放认领', 'This sign-in method does not allow account claims.'],
 AUTH_CLAIM_BUSY: ['待确认的登录过多，请稍后重试', 'Too many pending sign-ins. Try again later.'],
 AUTH_CLAIM_POST_REQUIRED: ['请通过 POST 确认认领', 'Use POST to confirm an account claim.'],
 AUTH_CLAIM_EXPIRED: ['登录确认已失效，请重新登录', 'The confirmation expired. Sign in again.'],
 AUTH_CLAIM_TOKEN_REQUIRED: ['请输入有效的认领凭据', 'Enter a valid claim token.'],
 AUTH_ALREADY_INITIALIZED: ['管理员已初始化', 'Administrator setup is already complete.'],
 AUTH_SETUP_INVALID: ['初始化令牌无效', 'Invalid setup token.'],
 AUTH_SETUP_CREDENTIALS: ['请输入用户名和至少 14 位密码', 'Enter a username and a password of at least 14 characters.'],
 AUTH_SETUP_EXPIRED: ['初始化已失效，请重新开始', 'Setup expired. Start again.'],
 AUTH_TOTP_INVALID: ['动态验证码不正确', 'Invalid one-time code.'],
 AUTH_INVALID_CODE: ['账号、密码或验证码不正确，请使用新的验证码', 'Invalid username, password or code. Try a new verification code.'],
 AUTH_INVALID_CREDENTIALS: ['账号、密码或验证码不正确', 'Invalid username, password or verification code.'],
 AVATAR_UNAVAILABLE: ['暂无头像', 'No avatar available.'],

 TEAM_DISABLED: ['团队模式已关闭', 'Team mode is disabled.'],
 TEAM_REQUIRED: ['请启用团队模式', 'Enable team mode first.'],
 TEAM_WORKSPACE_REQUIRED: ['仅工作空间可设置成员策略', 'Member policies are available only for workspaces.'],
 TEAM_POLICY_MANAGED: ['此策略由部署配置管理', 'This policy is managed by the deployment configuration.'],
 TEAM_ADMIN_REQUIRED: ['需要完整的成员管理权限', 'Full member management permissions are required.'],
 TEAM_MEMBER_REQUIRED: ['需要已启用的非访客账号', 'Choose an active account with a role other than guest.'],
 TEAM_IDENTITY_TAKEN: ['该渠道身份已有绑定，请先解除原绑定', 'Unlink this channel identity from its current account first.'],
 TEAM_ACCOUNT_DISABLED: ['绑定的账号已停用，请联系空间所有者。', 'The linked account is disabled. Contact the space owner.'],
 TEAM_MEMBERS_ONLY: ['此空间仅限已绑定账号的成员发起任务，请联系空间所有者。', 'Only members with linked accounts can start tasks here. Contact the space owner.'],
 TEAM_APPROVAL_CHANGED: ['空间已改为逐项审批，请重新提交任务', 'This space now requires approval for each task. Submit the task again.'],
 TEAM_GROUP_CHANGED: ['群聊工作空间已变更，请重新提交任务', 'The group workspace changed. Submit the task again.'],
 TEAM_WORKSPACE_CHANGED: ['成员工作空间已变更', 'The member workspace changed.'],
 TEAM_CHANNEL_CHANGED: ['渠道连接或发起人身份已变更，请重新提交任务', 'The channel connection or requester changed. Submit the task again.'],
 TEAM_PERMISSION_CHANGED: ['成员权限或账号绑定已变更，请重新提交任务', 'Member permissions or linked accounts changed. Submit the task again.'],
 INVITATION_DUPLICATE_SPACE: ['空间重复', 'Select each space only once.'],
 INVITATION_SPACE_DENIED: ['无法授予该空间权限', 'You cannot grant access to this space.'],
 INVITATION_GUEST_READ_ONLY: ['访客只能获得只读权限', 'Guests can only receive read access.'],
 INVITATION_DISABLED: ['该登录方式未开放团队邀请', 'This sign-in method does not support team invitations.'],
 INVITATION_INVALID: ['邀请码无效、已过期或与登录身份不匹配', 'The invitation code is invalid, expired or for another account.'],
 INVITATION_ISSUER_UNAVAILABLE: ['邀请人账号不可用', 'The account that issued this invitation is unavailable.'],
 OWNER_GRANT_DENIED: ['只有 owner 可以创建或授予 owner 角色', 'Only an owner can create an owner account or grant the owner role.'],
 USER_ADMIN_RESTRICTED: ['当前管理员权限受限，无法管理全局用户', 'Your administrator permissions do not allow global user management.'],
 USERNAME_TAKEN: ['用户名已存在', 'This username is already in use.'],
 USER_NOT_FOUND: ['用户不存在', 'User not found.'],
 USER_EDIT_DENIED: ['只有 owner 可以修改 owner 或其他 admin 账号', 'Only an owner can edit an owner or another administrator account.'],
 PRIMARY_OWNER_DEMOTION: ['不能降级主 owner 账号', 'The primary owner cannot be demoted.'],
 PRIMARY_OWNER_DISABLE: ['不能停用主 owner 账号', 'The primary owner cannot be disabled.'],
 PRIMARY_OWNER_DELETE: ['不能删除主 owner 账号', 'The primary owner cannot be deleted.'],
 USER_EXTERNAL_ONLY: ['此账号仅支持外部登录，无法设置本地密码', 'This account uses external sign-in only. A local password cannot be set.'],
 USER_DELETE_DENIED: ['只有 owner 可以删除 owner 或 admin 账号', 'Only an owner can delete an owner or administrator account.'],
 USER_SPACE_EDIT_DENIED: ['只有 owner 可以修改 owner 或其他 admin 空间权限', 'Only an owner can change space access for an owner or another administrator.'],

 SPACE_REQUIRED: ['缺少空间标识', 'A space ID is required.'],
 SPACE_NOT_FOUND: ['空间不存在', 'Space not found.'],
 SCENE_NOT_FOUND: ['场景不存在', 'Space not found.'],
 SPACE_ACCESS_DENIED: ['无权访问该空间', 'You do not have access to this space.'],
 SPACE_WRITE_DENIED: ['无权写入该空间', 'You cannot write to this space.'],
 SPACE_READ_ONLY: ['当前空间仅授予只读权限', 'You have read-only access to this space.'],
 GUEST_READ_ONLY: ['访客账号仅限只读访问', 'Guest accounts have read-only access.'],
 COLLAB_ADMIN_REQUIRED: ['群协作需要完整的空间权限', 'Group collaboration requires access to all spaces.'],
 COLLAB_CALL_NOT_FOUND: ['未找到待处理的呼叫记录', 'Pending mention was not found.'],
 TASK_SPACE_INVALID: ['请选择可执行的场景', 'Choose a space where tasks can run.'],
 TASK_NOT_FOUND: ['任务不存在', 'Task not found.'],
 TASK_ACCESS_DENIED: ['无权访问该任务', 'You do not have access to this task.'],
 TASK_OWN_ONLY: ['只能操作自己的任务', 'You can only manage your own tasks.'],
 TASK_APPROVAL_REQUIRED: ['任务需要本人先批准', 'The owner must approve this task first.'],
 TASK_ACTION_UNKNOWN: ['未知操作', 'Unknown action.'],
 TASK_ACTION_UNAVAILABLE: ['当前状态不能执行此操作', 'This action is unavailable in the current state.'],
 TASK_QUESTION_NOT_FOUND: ['问题不存在', 'Question not found.'],
 TASK_WEB_ACCESS_CHANGED: ['网页任务未获批准或账号权限已变更', 'This web task lacks approval or the account permissions have changed.'],
 TASK_AUTH_INVALID: ['授权请求已失效，请从原任务重新发起', 'Authorization expired. Request it again from the original task.'],
 TASK_AUTH_PENDING: ['等待发起人完成外部授权', 'Waiting for the requester to complete external authorization.'],
 TASK_AUTH_APPROVAL_REQUIRED: ['需要已批准且有明确发起账号的任务', 'Choose an approved task with an identified requester.'],
 TASK_AUTH_REQUESTER_ONLY: ['仅原任务发起人可完成授权', 'Only the original requester can complete authorization.'],
 TASK_AUTH_IDENTITY_CHANGED: ['渠道或发起人身份已变更', 'The channel or requester has changed.'],
 TASK_AUTH_CONFIRM: ['请先确认正在进行的外部操作', 'Confirm the pending external action first.'],
 TASK_AUTH_PROVIDER_INVALID: ['授权提供方或有效期无效', 'Invalid authorization provider or expiration time.'],
 TASK_AUTH_DECLINED: ['外部授权已拒绝，请重新发起', 'External authorization was denied. Request it again.'],
 TASK_AUTH_EXPIRED: ['外部授权已过期，请重新发起', 'External authorization expired. Request it again.'],

 CHAT_MESSAGE_REQUIRED: ['请输入消息或附带图片', 'Enter a message or attach an image.'],
 CHAT_NOT_FOUND: ['会话不存在', 'Conversation not found.'],
 CHAT_CHANGE_SPACE: ['切换空间请新建对话', 'Start a new conversation to switch spaces.'],
 CHAT_RESET_DENIED: ['只有对话创建者或所有者可以重置上下文', 'Only the creator or owner can reset the conversation context.'],
 CHAT_MESSAGE_CHANGED: ['目标消息已经变化，请刷新后重试', 'The message changed. Refresh and try again.'],
 CHAT_REPLACE_UNAVAILABLE: ['当前消息已无法替换，请发送新消息', 'This message can no longer be replaced. Send a new message.'],
 CHAT_MERGE_LIMIT: ['替换后内容超过合并上限，请另发一条消息', 'The replacement exceeds the merge limit. Send a separate message.'],
 CHAT_SHARING_DISABLED: ['共享对话已关闭', 'Conversation sharing is off.'],
 CHAT_SHARING_UNAVAILABLE: ['该空间未开放共享对话', 'Shared conversations are unavailable in this space.'],
 CHAT_ACCESS_DENIED: ['无权访问该对话', 'You do not have access to this conversation.'],
 CHAT_MAIN_DENIED: ['主对话需要完整的空间权限', 'The main conversation requires access to all spaces.'],
 CHAT_NO_SPACE: ['当前账号没有可用的对话空间', 'This account has no available spaces for chat.'],
 CHAT_SPACE_INVALID: ['请选择可对话的空间', 'Choose a space that supports chat.'],
 CHAT_SHARED_MANAGE_DENIED: ['只有创建者或所有者可以管理共享对话', 'Only the creator or owner can manage a shared conversation.'],
 CHAT_SHARED_TEAM_ONLY: ['请在团队工作空间中新建共享对话', 'Create a shared conversation in a team workspace.'],
 CHAT_MAIN_RENAME_DENIED: ['主对话不可重命名', 'The main conversation cannot be renamed.'],
 CHAT_MAIN_LANGUAGE: ['请在账号设置中修改主对话的回复语言。', 'Use your account settings to change the reply language for the main chat.'],
 CHAT_CHANGE_VISIBILITY: ['更改可见范围请新建对话', 'Start a new conversation to change visibility.'],
 CHAT_MAIN_DELETE_DENIED: ['主对话不可删除', 'The main conversation cannot be deleted.'],
 IMAGE_FORMAT_REQUIRED: ['仅支持 PNG / JPG / WebP / GIF 格式图片', 'Use a PNG, JPG, WebP or GIF image.'],
 IMAGE_UNSUPPORTED: ['不支持的图片格式', 'Unsupported image format.'],
 IMAGE_EMPTY: ['图片内容为空', 'The image is empty.'],
 IMAGE_TOO_LARGE: ['单张图片不能超过 8MB', 'Each image must be 8 MB or smaller.'],
 IMAGE_NAME_INVALID: ['无效的图片文件名', 'Invalid image filename.'],
 IMAGE_NOT_FOUND: ['图片不存在', 'Image not found.'],
 FILE_NOT_REGULAR: ['不是普通文件', 'A regular file is required.'],
 FILE_NOT_FOUND: ['文件不存在', 'File not found.'],
 FILE_SPACE_MISMATCH: ['文件不属于当前空间', 'This file is outside the current space.'],
 FILE_DOWNLOAD_EXPIRED: ['下载链接已过期或文件不存在', 'The download link expired or the file no longer exists.'],
 DIRECTORY_REQUIRED: ['请选择目录', 'Choose a directory.'],
 DOCUMENT_NOT_FOUND: ['资料不存在', 'Document not found.'],
 DOCUMENT_VERSION_NOT_FOUND: ['版本不存在', 'Version not found.'],
 BACKUP_INVALID: ['备份格式错误或文件不完整', 'The backup format is invalid or the file is incomplete.'],
 BACKUP_ARCHIVE_FAILED: ['tar 打包失败', 'Could not create the tar archive.'],

 PLATFORM_UNKNOWN: ['没有这个平台', 'Unknown platform.'],
 CONNECTION_UNKNOWN: ['连接类型不存在', 'Unknown connection type.'],
 LOGIN_APP_PRIVATE_ONLY: ['飞书登录应用只在私人场景配置', 'Configure the Feishu sign-in app in the private space.'],
 GITLAB_URL_REQUIRED: ['请填写 GitLab 地址', 'Enter the GitLab URL.'],
 GITLAB_TOKEN_REQUIRED: ['请填写个人访问令牌', 'Enter a personal access token.'],
 APP_ID_REQUIRED: ['请填写 App ID', 'Enter the app ID.'],
 APP_SECRET_ROTATION: ['更换应用时请同时填写新的 App Secret', 'Enter the new app secret when switching apps.'],
 APP_SECRET_REQUIRED: ['请填写 App Secret', 'Enter the app secret.'],
 APP_CREDENTIALS_REQUIRED: ['请填写 App ID 和 App Secret', 'Enter the app ID and app secret.'],
 CHANNEL_OWNER_CHAT_REQUIRED: ['设为全局入口时，需要本人私聊会话 ID', 'Enter the owner’s direct message ID to use this as the global entry point.'],
 CHANNEL_SPACE_MISSING: ['工作空间没有此渠道', 'This channel is unavailable in the workspace.'],
 CHANNEL_SETUP_INVALID: ['无效的接入方式', 'Invalid setup method.'],
 CHANNEL_SETUP_USED: ['接入请求无效或已处理', 'The setup request is invalid or has already been processed.'],
 CHANNEL_SETUP_EXPIRED: ['接入请求已过期或连接已更改，请重新开始', 'Setup expired or the connection changed. Start again.'],
 CHANNEL_LOOKUP_UNAVAILABLE: ['渠道不支持群成员查询', 'This channel cannot look up group members.'],
 CHANNEL_DISABLED: ['请先启用渠道', 'Enable the channel first.'],
 CHANNEL_GROUP_INVALID: ['无效的群标识', 'Invalid group ID.'],
 CHANNEL_CHANGED: ['连接已变更', 'The connection changed.'],
 CHANNEL_SPACE_MISMATCH: ['会话与工作空间不匹配', 'The conversation belongs to another workspace.'],
 EXECUTION_OWNER_REQUIRED: ['仅限具有完整空间权限的本人管理执行档案', 'Only an owner with access to all spaces can manage execution profiles.'],
 EXECUTION_PROVIDER_CREDENTIAL: ['凭据必须对应唯一、已声明的服务商', 'Each credential must match one distinct, configured provider.'],
 EXECUTION_CREDENTIAL_ROTATION: ['更换地址或协议时，请同时填写新密钥或撤销原凭据', 'When changing the endpoint or protocol, enter a new key or revoke the old credential.'],
 EXECUTION_IN_USE: ['正在运行的任务仍在使用此档案或服务商，请在任务结束后重试', 'A running task is using this profile or provider. Try again when it finishes.'],
 EXECUTION_CONFLICT: ['配置已更新，请刷新后重试', 'The configuration changed. Refresh and try again.'],
 EXECUTION_NOT_FOUND: ['找不到此服务商或档案', 'Provider or profile not found.'],
 EXECUTION_DISABLED: ['请先在配置中启用此项', 'Enable this item in the configuration first.'],
 EXECUTION_MANAGED: ['部署文件已声明执行配置，无法从看板覆盖', 'The deployment file controls execution settings. Edit that file to change them.'],
 EXECUTION_INPUT_REQUIRED: ['请指定配置或凭据', 'Provide configuration or credentials.'],
 EXECUTION_ENDPOINT: ['需要 HTTPS 服务地址或本地测试地址，不能含凭据、参数或片段', 'Use an HTTPS or local test URL without credentials, query parameters or fragments.'],
 EXECUTION_DUPLICATE_PROVIDER: ['服务商 ID 重复', 'Duplicate provider ID.'],
 EXECUTION_DUPLICATE_PROFILE: ['执行档案 ID 重复', 'Duplicate execution profile ID.'],
 EXECUTION_GEMINI_MODEL: ['Gemini 模型名须为单个模型 ID，不含路径或查询参数', 'Enter one Gemini model ID without a path or query parameters.'],
 EXECUTION_UNKNOWN_PROVIDER: ['执行档案引用了未知服务商', 'The execution profile refers to an unknown provider.'],
 EXECUTION_UNAVAILABLE: ['当前空间和任务类型没有可用的执行档案', 'No execution profile is available for this space and task type.'],
 EXECUTION_CREDENTIAL_MISSING: ['缺少匹配的服务商凭据', 'No matching provider credentials.'],
 EXECUTION_PROTOCOL_UNAVAILABLE: ['执行器未启用或不支持该协议', 'The harness is disabled or does not support this protocol.'],
 EXECUTION_CREDENTIAL_REJECTED: ['凭据已被拒绝', 'Credentials rejected.'],
 EXECUTION_COOLDOWN: ['冷却中', 'Cooling down'],
 DISABLED: ['已停用', 'Disabled'],
 HARNESS_DENY_ROLES: ['denyRoles 要是工作类型数组', 'denyRoles must be an array of task types.'],
 HARNESS_CONNECTION_UNAVAILABLE: ['这个执行器没有模型连接可配置', 'This harness has no configurable model connection.'],
 HARNESS_ROUTE_EMPTY: ['路由至少要有一个条件：source、chat、thread、words 或 roles', 'Set at least one routing condition (source, chat, thread, words or roles).'],
 HEALTH_CHECK_FAILED: ['状态检查失败', 'Health check failed.'],
 HARNESS_AGY_MISSING: ['服务器上还没有安装 agy', 'Install agy on the server.'],
 HARNESS_GEMINI_LOGIN: ['没有配置 Gemini API Key，也还没有登录 Google 账号', 'Configure a Gemini API key or sign in to a Google account.'],
 HARNESS_CLAUDE_MISSING: ['服务器未安装 Claude Code', 'Install Claude Code on the server.'],
 HARNESS_CLAUDE_LOGIN: ['未登录 Claude 账号', 'Sign in to your Claude account.'],
 HARNESS_ACP_MISSING: ['没有配置 ACP 执行器命令', 'Configure the ACP harness command.'],

 MCP_OWNER_REQUIRED: ['MCP 服务仅限具有完整空间权限的本人管理', 'Only an owner with access to all spaces can manage MCP servers.'],
 MCP_ENABLED_REQUIRED: ['需要指定启用状态', 'Specify whether the server is enabled.'],
 MCP_NAME_INVALID: ['MCP 名称只能是小写字母、数字、下划线或连字符，以字母或数字开头（1–32 位）', 'Use 1–32 lowercase letters, digits, underscores or hyphens. Start with a letter or digit.'],
 MCP_URL_INVALID: ['无效的 MCP URL', 'Invalid MCP URL.'],
 MCP_URL_SCHEME: ['MCP URL 仅支持 http:// 或 https://', 'MCP URLs must start with http:// or https://.'],
 MCP_URL_CREDENTIAL: ['请使用加密请求头保存凭据，URL 中不能包含认证信息', 'Remove credentials from the URL and store them in encrypted headers.'],
 MCP_METADATA_DENIED: ['不允许访问云元数据地址', 'Access to cloud metadata addresses is blocked.'],
 MCP_SECRET_MISSING: ['凭据引用不可用，请检查凭据名、字段和已填值', 'Check the referenced credential name, field and saved value.'],
 MCP_SECRET_INVALID: ['凭据引用格式无效', 'Invalid credential reference.'],
 MCP_READ_ONLY: ['服务已删除或由文件、扩展管理，请刷新后重试', 'The server was removed or is managed by a file or extension. Refresh and try again.'],
 MCP_TARGET_REQUIRED: ['请填写远程 URL（http/sse）或本地命令 command（stdio）', 'Enter a remote URL (HTTP/SSE) or a local command (stdio).'],
 MCP_COMMAND_INVALID: ['command 格式不合法', 'Invalid command format.'],
 MCP_SECRET_ENV: ['请在加密环境变量中引用凭据', 'Reference credentials in encrypted environment variables.'],
 MCP_TARGET_CHANGED: ['目标已变更，请在编辑中确认清除旧凭据并填写新值', 'The target changed. Edit the server, confirm removal of the old credentials and enter new ones.'],
 MCP_SECRET_OWNER_ONLY: ['引用私人凭据的 MCP 服务仅限本人，请将可用受众改为本人', 'This server references private credentials. Set its audience to owner only.'],
 MCP_SCOPE_INVALID: ['MCP 受众和空间须为有效标识数组，请至少选择一个受众', 'Provide arrays of valid audiences and workspaces. Select at least one audience.'],
 MCP_SOURCE_INVALID: ['MCP 请求来源无效，Webhook 须指定连接并允许成员受众', 'Invalid MCP request sources. For webhooks, specify a connection and allow the member audience.'],
 MCP_HOOK_IMPORT: ['请在导入选项中明确授权 Webhook 连接', 'Explicitly allow the webhook connection in the import options.'],
 MCP_JSON_INVALID: ['JSON 格式错误，无法解析', 'Invalid JSON.'],
 MCP_JSON_OBJECT: ['JSON 顶层必须是对象', 'The top-level JSON value must be an object.'],
 MCP_JSON_STRUCTURE: ['未识别到 mcpServers 或 servers 字段，也不包含单个服务的 name + url/command', 'Provide mcpServers, servers, or a single server with a name and URL or command.'],
 MCP_CONFIG_OBJECT: ['配置不是对象', 'The configuration must be an object.'],
 MCP_DUPLICATE_ID: ['同一批次已有此标识', 'Duplicate ID in this import.'],
 MCP_RESERVED_ID: ['标识已由文件或扩展使用，请更换服务标识', 'A file or extension uses this ID. Choose a different ID.'],
 MCP_KEEP_EXISTING: ['已存在，默认保留原服务', 'Kept the existing server.'],
 MCP_ADDRESS_REQUIRED: ['请填写服务地址或命令', 'Enter a server address or command.'],
 MCP_PROBE_TARGET: ['测试需要提供 url 或 command', 'Provide a URL or command to run a test.'],
 MCP_CONFIG_INCOMPLETE: ['MCP 服务配置不完整', 'Incomplete MCP server configuration.'],
 MCP_STDIO_UNVERIFIED: ['保存后将在任务容器中启动，请在目标执行器中验证命令和工具。', 'The command will start in the task container after saving. Verify the command and tools in the target harness.'],
 MCP_TOOLS_UNDECLARED: ['握手成功，服务未声明工具能力', 'Handshake succeeded. This server does not advertise tools.'],
 MCP_TOOLS_TRUNCATED: ['仅显示首批工具', 'Showing only the first batch of tools.'],
 MCP_CONNECT_TIMEOUT: ['连接超时', 'Connection timed out.'],
 MCP_HANDSHAKE_TIMEOUT: ['协议握手超时', 'Protocol handshake timed out.'],
 MCP_TOOLS_TIMEOUT: ['工具发现超时', 'Tool discovery timed out.'],
 MCP_CONNECT_FAILED: ['连接失败，请检查服务地址、协议和认证信息', 'Connection failed. Check the server URL, protocol and credentials.'],
 MCP_HANDSHAKE_FAILED: ['协议握手失败，请检查服务地址、协议和认证信息', 'Handshake failed. Check the server URL, protocol and credentials.'],
 MCP_TOOLS_FAILED: ['工具发现失败，请检查服务地址、协议和认证信息', 'Tool discovery failed. Check the server URL, protocol and credentials.'],

 SECRET_NAME_INVALID: ['凭据名只能是小写字母、数字和连字符，字母开头', 'Use lowercase letters, digits and hyphens for credential names. Start with a letter.'],
 SECRET_FIELDS_REQUIRED: ['fields 至少要有一个字段：[{key,label,secret,required}]', 'Provide at least one field with key, label, secret and required properties.'],
 SECRET_FORMS_LIMIT: ['凭据表单太多了，先删掉不用的', 'The credential form limit has been reached. Remove unused forms first.'],
 SECRET_LAST_FIELD: ['至少留一个字段；整个不要了用 op=remove', 'Keep at least one field or use op=remove to remove the form.'],
 SECRET_NO_CHANGE: ['没有要保存的内容', 'There are no changes to save.'],
 SECRET_CONFLICT: ['凭据字段在等待批准期间已修改，请重新确认后提交', 'Credential fields changed during approval. Review them and submit again.'],
 SECRET_PERMISSION_DENIED: ['删除凭据或字段仅限本人发起，其他凭据操作需要本人批准', 'Only the owner may request deletion of credentials or fields. Other credential actions require owner approval.'],
 SECRET_OPERATION_INVALID: ['op 只能是 list / define / save / remove', 'Use list, define, save or remove for op.'],
 SECRET_SOURCE_REQUIRED: ['op=save 请传 file（+ 可选 jsonKey/jsonMap）、values / value，或 match（凭据开头 6 位以上字符）', 'Provide file, values, value or a match prefix of at least six characters.'],
 SECRET_MATCH_MISSING: ['这条请求里没有以它开头的凭据；请重新发一次，或传 file/values，或在看板 系统 → 凭据 里填', 'No matching credential found. Try again, provide file or values, or enter it in the dashboard under System → Credentials.'],
 SECRET_MATCH_AMBIGUOUS: ['有多个以它开头的字符串，match 多给几位', 'Several values match. Use a longer prefix.'],
};

// Only messages with explicit argument boundaries can populate params. Never inspect arbitrary
// request bodies or translate substrings in a task, a document, or a provider response.
const templates: [string, RegExp, string, string][] = [
 ['SERVER_STARTED', /^(?<agent>.+) 控制服务已启动$/, '{agent} control service started.', '{agent} 控制服务已启动'],
 ['INITIALIZED_VIA', /^管理员通过 (?<provider>.+) 完成初始化$/, 'Owner setup completed using {provider}.', '管理员通过 {provider} 完成初始化'],
 ['JOINED_VIA', /^(?<user>.+) 通过 (?<provider>.+) 加入团队$/, '{user} joined the team via {provider}.', '{user} 通过 {provider} 加入团队'],
 ['COLLAB_CALL_DISMISSED', /^(?<actor>.+?) 已将未接单呼叫 (?<id>\S+) 标记为已处理$/, '{actor} marked pending mention {id} as dismissed.', '{actor} 已将未接单呼叫 {id} 标记为已处理'],
 ['HARNESS_TRANSFER', /^【执行器故障转 (?<next>[^】]+)】(?<previous>.+) 的模型服务出错，改由 .+ 执行$/, 'The model service for {previous} failed. Switched to {next}.', '【执行器故障转 {next}】{previous} 的模型服务出错，改由 {next} 执行'],
 ['INTERNAL_ERROR', /^操作未完成，请查看运行事件（请求 (?<requestId>[\w.-]+)）$/, 'The operation failed. Check the event log for request {requestId}.', '操作未完成，请查看运行事件（请求 {requestId}）'],
 ['AUTH_SETUP_TOKEN_WRONG', /^初始化令牌不对：在服务器的 (?<path>.+)$/, 'Invalid setup token. Check {path} on the server.', '初始化令牌不对：在服务器的 {path}'],
 ['SPACE_NOT_FOUND', /^空间不存在：(?<spaceId>.+)$/, 'Space {spaceId} was not found.', '空间不存在：{spaceId}'],
 ['CONNECTION_MISSING', /^「(?<space>[^」]+)」没有(?<connector>.+)连接$/, 'The space “{space}” has no {connector} connection.', '「{space}」没有{connector}连接'],
 ['EXECUTION_UNSUPPORTED_PROTOCOL', /^档案 (?<profileId>\S+) 需要支持 (?<protocol>\S+) 协议的执行器$/, 'Profile {profileId} requires a harness that supports {protocol}.', '档案 {profileId} 需要支持 {protocol} 协议的执行器'],
 ['EXECUTION_PROFILE_ROLE', /^档案 (?<profileId>\S+) 包含未知任务类型$/, 'Profile {profileId} contains an unknown task type.', '档案 {profileId} 包含未知任务类型'],
 ['EXECUTION_PROFILE_SPACE', /^档案 (?<profileId>\S+) 包含未知空间$/, 'Profile {profileId} contains an unknown space.', '档案 {profileId} 包含未知空间'],
 ['EXECUTION_INVALID_FIELD', /^请检查 (?<field>.+) 的格式和取值$/, 'Check the format and value of {field}.', '请检查 {field} 的格式和取值'],
 ['HARNESS_ROLE_UNKNOWN', /^没有这个任务类型：(?<role>.*)$/, 'Unknown task type “{role}”.', '没有这个任务类型：{role}'],
 ['HARNESS_ROLES_UNKNOWN', /^没有这种工作类型：(?<roles>[^（]+)（可选 (?<options>.+)）$/, 'Unknown task types “{roles}”. Choose from {options}.', '没有这种工作类型：{roles}（可选 {options}）'],
 ['HARNESS_ROUTE_NOT_FOUND', /^没有这条路由：(?<route>.+)$/, 'Route {route} was not found.', '没有这条路由：{route}'],
 ['HARNESS_EFFORT_INVALID', /^思考强度只能是 (?<options>.+)$/, 'Choose a reasoning effort from {options}.', '思考强度只能是 {options}'],
 ['HARNESS_NOT_FOUND', /^没有这个执行器：(?<harness>.*)$/, 'Unknown harness “{harness}”.', '没有这个执行器：{harness}'],
 ['HARNESS_MODEL_CONNECTION', /^(?<harness>.+) 的模型在它的模型连接里设置$/, 'Set the model in the connection settings for {harness}.', '{harness} 的模型在它的模型连接里设置'],
 ['HARNESS_MODEL_INVALID', /^(?<harness>.{1,100}) 模型名不对：(?<model>.*)$/, 'Invalid model name “{model}” for {harness}.', '{harness} 模型名不对：{model}'],
 ['HARNESS_FIELD_NUMERIC', /^(?<field>.+) 要是数字$/, 'Enter a number for {field}.', '{field} 要是数字'],
 ['HARNESS_FIELD_REQUIRED', /^缺少 (?<field>.+)$/, 'Enter a value for {field}.', '缺少 {field}'],
 ['HARNESS_NOT_CONFIGURED', /^没有配置 (?<harness>[\w .-]+) 模型连接$/, 'Configure a model connection for {harness}.', '没有配置 {harness} 模型连接'],
 ['HARNESS_ENDPOINT_MISSING', /^没有配置 (?<harness>[\w .-]+) 接口地址$/, 'Configure the endpoint for {harness}.', '没有配置 {harness} 接口地址'],
 ['HARNESS_MODEL_MISSING', /^没有配置 (?<harness>[\w .-]+) 模型名称$/, 'Configure the model name for {harness}.', '没有配置 {harness} 模型名称'],
 ['MCP_RESERVED_NAME', /^名称 "(?<name>[\w-]+)" 为系统保留名，不能覆盖$/, 'The name “{name}” is reserved by the system.', '名称 "{name}" 为系统保留名，不能覆盖'],
 ['MCP_FIELD_INVALID', /^(?<field>环境变量|请求头) 键名不合法：(?<key>.*)$/, 'Invalid {field} name “{key}”.', '{field} 键名不合法：{key}'],
 ['MCP_FIELD_TOO_LONG', /^(?<field>环境变量|请求头) 值过长：(?<key>.+)（上限 (?<limit>\d+) 字符）$/, 'The {field} value for {key} exceeds {limit} characters.', '{field} 值过长：{key}（上限 {limit} 字符）'],
 ['MCP_NAME_IN_USE', /^MCP 服务 (?<name>[\w-]+) 已存在，请编辑原服务或使用其他标识$/, 'MCP server {name} already exists. Edit it or choose another ID.', 'MCP 服务 {name} 已存在，请编辑原服务或使用其他标识'],
 ['MCP_NAME_RESERVED', /^标识 (?<name>[\w-]+) 已由文件或扩展使用，请更换服务标识$/, 'A file or extension already uses {name}. Choose another server ID.', '标识 {name} 已由文件或扩展使用，请更换服务标识'],
 ['MCP_LIMIT', /^MCP 服务数量已达上限（(?<limit>\d+)）$/, 'The limit of {limit} MCP servers has been reached.', 'MCP 服务数量已达上限（{limit}）'],
 ['MCP_EDIT_MISSING', /^未找到可编辑的 MCP 服务：(?<name>[\w-]+)$/, 'MCP server {name} was not found or cannot be edited.', '未找到可编辑的 MCP 服务：{name}'],
 ['MCP_DELETE_MISSING', /^未找到可删除的 MCP 服务：(?<name>[\w-]+)$/, 'MCP server {name} was not found or cannot be deleted.', '未找到可删除的 MCP 服务：{name}'],
 ['MCP_PROBE_MISSING', /^未找到可测试的 MCP 服务：(?<name>[\w-]+)$/, 'MCP server {name} was not found or cannot be tested.', '未找到可测试的 MCP 服务：{name}'],
 ['SECRET_KEY_INVALID', /^字段 key 不对：(?<key>.*)（字母开头，字母、数字、下划线）$/, 'Invalid field key “{key}”. Start with a letter and use only letters, digits and underscores.', '字段 key 不对：{key}（字母开头，字母、数字、下划线）'],
 ['SECRET_FIELD_LIMIT', /^字段太多（上限 (?<limit>\d+)）$/, 'Use at most {limit} fields.', '字段太多（上限 {limit}）'],
 ['SECRET_FIELD_UNKNOWN', /^(?<name>[\w-]+) 没有字段 (?<key>.+)（有：(?<options>[\w、]+)）$/, 'Credential {name} has no field “{key}”. Choose from {options}.', '{name} 没有字段 {key}（有：{options}）'],
 ['SECRET_VALUE_TOO_LONG', /^(?<field>.+) 太长（上限 (?<limit>\d+) 字）$/, 'The value for {field} exceeds {limit} characters.', '{field} 太长（上限 {limit} 字）'],
 ['SECRET_NOT_FOUND', /^没有名为 (?<name>.+) 的凭据$/, 'Credential {name} was not found.', '没有名为 {name} 的凭据'],
 ['FILE_PATH_INVALID', /^无效文件路径：(?<path>.*)$/, 'Invalid path “{path}”.', '无效文件路径：{path}'],
 ['TASK_DIRECTORY_MISSING', /^任务目录不存在：(?<path>.+)$/, 'Task directory {path} was not found.', '任务目录不存在：{path}'],
 ['FILE_NOT_FOUND', /^找不到文件：(?<path>.+)$/, 'File {path} was not found.', '找不到文件：{path}'],
 ['FILE_OUTSIDE_ROOT', /^文件路径越界：(?<path>.+)$/, 'Path {path} is outside the permitted directory.', '文件路径越界：{path}'],
 ['SECRET_FILE_INVALID', /^不是普通文件或超过 64 KB 上限：(?<name>.+)$/, 'Choose a regular file up to 64 KB for {name}.', '不是普通文件或超过 64 KB 上限：{name}'],
 ['SECRET_FILE_JSON', /^文件不是合法 JSON：(?<path>.+)$/, 'File {path} contains invalid JSON.', '文件不是合法 JSON：{path}'],
 ['SECRET_JSON_FIELD', /^JSON 中找不到字段：(?<key>.+)$/, 'JSON field {key} was not found.', 'JSON 中找不到字段：{key}'],
];

const exact = new Map(Object.entries(messages).map(([code, [zh, en]]) => [zh, {code, zh, en}]));
// Locale-setting endpoints may render their own response before Fastify serializes it.
for (const code of ['AUTH_ACCOUNT_MISSING', 'TEAM_WORKSPACE_INVALID', 'CHAT_MAIN_LANGUAGE']) {
 const [zh, en] = messages[code];
 exact.set(en, {code, zh, en});
 exact.set(toChineseVariant(zh, 'zh-HK'), {code, zh, en});
 exact.set(toChineseVariant(zh, 'zh-TW'), {code, zh, en});
}
const fieldLabels = new Map([
 ['执行配置', 'execution settings'], ['请求头', 'header'], ['环境变量', 'environment variable'],
 ['输入单价', 'input price'], ['输出单价', 'output price'], ['缓存命中单价', 'cache read price'],
 ['缓存写入单价', 'cache write price'], ['接口地址', 'endpoint URL'], ['模型', 'model'],
 ['智能体命令', 'agent command'], ['上下文窗口', 'context window'], ['单次输出上限', 'output token limit'],
]);
const fallback: Record<number, string> = {
 400: 'Invalid request. Check the submitted values.',
 401: 'Please sign in again.',
 403: 'You do not have permission to do this.',
 404: 'The requested resource was not found.',
 405: 'This request method is not supported.',
 409: 'The request conflicts with the current state. Refresh and try again.',
 413: 'The request is too large.',
 415: 'Unsupported content type.',
 422: 'Check the submitted values.',
 429: 'Too many requests. Try again later.',
 500: 'The server could not complete the request.',
 502: 'The upstream service returned an error.',
 503: 'The service is temporarily unavailable.',
 504: 'The upstream service timed out.',
};

function knownMessage(message: string): ApiError | undefined {
 const locale = getLocale();
 const english = locale === 'en';
 const entry = exact.get(message);
 if (entry) {
  const error = english ? entry.en : locale === 'zh-HK' || locale === 'zh-TW' ? toChineseVariant(entry.zh, locale) : message;
  return {code: entry.code, error};
 }
 if (!/\p{Script=Han}/u.test(message) || message.length > 4096) return;
 for (const [code, pattern, en, zhTemplate] of templates) {
  const matches = pattern.exec(message)?.groups;
  if (!matches) continue;
  const params = {...matches};
  const systemField = params.field && code !== 'SECRET_VALUE_TOO_LONG' && fieldLabels.has(params.field.split('（')[0]);
  if (systemField) {
   params.field = fieldLabels.get(params.field.split('（')[0]) || params.field;
  }
  let error: string;
  if (english) {
   error = en.replace(/\{(\w+)\}/g, (_, key: string) => {
    const value = params[key];
    if (key === 'roles' || key === 'options' || key === 'harness') return value.replaceAll('、', ', ');
    return value;
   });
  } else if (locale === 'zh-HK' || locale === 'zh-TW') {
   const zhParams: Record<string, string> = {...matches};
   if (systemField && zhParams.field) zhParams.field = toChineseVariant(zhParams.field, locale);
   error = interpolate(toChineseVariant(zhTemplate, locale), zhParams);
  } else {
   error = message;
  }
  return {error, code, params};
 }
}

export function localizeError(message: string, statusCode: number): ApiError {
 const known = knownMessage(message) || accessError(message,getLocale());
 if (known) return known;
 const useFallback = !message || (getLocale() === 'en' && /\p{Script=Han}/u.test(message));
 const error = useFallback ? fallback[statusCode] || 'The request failed.' : message;
 return {error, code: 'HTTP_' + statusCode};
}

/** For stored status fields, preserve unrecognized provider text and never touch user-authored content. */
export function systemMessage(message: string) {
 return knownMessage(message)?.error ?? accessError(message,getLocale())?.error ?? message;
}

const zhCNValidation = z.locales.zhCN().localeError;
const zhTWValidation = z.locales.zhTW().localeError;
export function localizeValidationError(issues: readonly {code?:string;path: readonly PropertyKey[]; message: string}[]): ApiError {
 const locale = getLocale();
 const english = locale === 'en';
 const validator = locale === 'zh-CN' ? zhCNValidation : locale === 'zh-TW' || locale === 'zh-HK' ? zhTWValidation : undefined;
 const fields = issues.map(issue => issue.path.map(String).join('.'));
 const errors = issues.map((issue, index) => {
  const localized = validator && issue.code && issue.code !== 'custom' && !/\p{Script=Han}/u.test(issue.message)
   ? validator(issue as Parameters<NonNullable<typeof zhCNValidation>>[0]) : undefined;
  const raw = typeof localized === 'string' ? localized : localized?.message;
  const text = raw
   ? (locale === 'zh-HK' ? toChineseVariant(raw, 'zh-HK') : raw)
   : localizeError(issue.message, 422).error;
  return fields[index] || !english ? fields[index] + ': ' + text : text;
 });
 return {code: 'VALIDATION_ERROR', error: errors.join(english ? ' · ' : '；'), params: {fields}};
}
