// Only translate refusals at the response boundary. Grant matching, audit keys,
// approval fingerprints and Git commands use the original identifiers and values.
import {interpolate, type Locale} from './shared.ts';
import {toChineseVariant} from './zh-convert.ts';

const entries: [string, string, string][] = [
 ['ACCESS_CONFIG_WORK', '只有已授权工作可以修改设置', 'Only authorized tasks can change settings.'],
 ['ACCESS_DISTILL_SEND', '整理知识轮不发消息', 'Knowledge distillation cannot send messages.'],
 ['ACCESS_OTHER_CHAT', '只有本人授权的工作可以向其他群发消息', 'Sending a message to another group requires work authorized by the owner.'],
 ['ACCESS_DISCLOSURE', '本任务读过该群受众以外的资料（其他公司或私人信息），不能发到这个群；可以发给本人（to=owner）', 'This task read private information or data from another organization. This group cannot receive it. You can send it to the owner with to=owner.'],
 ['ACCESS_WAKE', '只读问答不能安排后续唤醒；请对方提交工作请求', 'Read-only questions cannot schedule follow-ups. Ask the requester to submit a work request.'],
 ['ACCESS_USAGE', '用量统计只在本人发起或主工作区群中提供', 'Usage statistics are available to the owner and in the primary workspace’s group.'],
 ['ACCESS_KNOWLEDGE_LISTEN', '旁听轮不直接改知识库；要点写到 /session/notes.md，会话结束后会自动整理进知识库', 'Listening tasks cannot edit the library directly. Write notes to /session/notes.md for automatic processing when the session ends.'],
 ['ACCESS_KNOWLEDGE_TEST', '此会话含功能测试，测试内容不写进知识库', 'This session contains tests. Test content cannot be written to the library.'],
 ['ACCESS_KNOWLEDGE_DELETE', '只有整理知识轮或本人授权的工作可以删除页面', 'Only knowledge distillation or work authorized by the owner can delete pages.'],
 ['ACCESS_EXTENSION_DENIED', '扩展授权策略拒绝了此操作', 'An extension policy denied this operation.'],
 ['ACCESS_GUEST_IDENTITY', '访客任务缺少身份', 'The guest task has no account identity.'],
 ['ACCESS_CLI_DISABLED', '命令行账号已停用', 'This CLI account is disabled.'],
 ['ACCESS_VISITOR_ONLY', '访客账号只能问问题，不能使用这个功能', 'Visitor accounts can only ask questions. This feature is unavailable.'],
 ['ACCESS_WEBHOOK_DENIED', '外部推送（webhook）建的任务不能使用这个功能：它只能查共享知识、公开网页，在自己的会话里做事；要本人的资料、聊天或权限，用 request_work 登记给本人', 'Webhook tasks can only read shared knowledge, browse public pages and work in their own session. Use request_work to ask the owner for access to private data, chats or permissions.'],

 ['GRANT_AMOUNT_INVALID', '授权用量必须是非负有限数', 'Grant usage must be a finite number greater than or equal to zero.'],
 ['GRANT_SUBJECT_INVALID', '具名授权须提供发起者的 platform、appId、senderId，可从已确认的来源消息查到', 'For a named grant, provide platform, appId and senderId from a verified source message.'],
 ['GRANT_EXPIRY_INVALID', 'expires 要是将来的时间（ISO）', 'Set expires to a future ISO timestamp.'],
 ['GRANT_NAME_REQUIRED', 'name 为空：给这条授权起个名字', 'Provide a name for this standing grant.'],
 ['GRANT_SCOPE_REQUIRED', 'what 为空：request、<闸门>:<操作>（如 github:merge）或 write:<工具>（如 write:gitlab）', 'Set what to request, <gate>:<operation> such as github:merge, or write:<tool> such as write:gitlab.'],
 ['GRANT_GITHUB_WRITE_DENIED', 'GitHub 写入只在本人自己的任务里做，不能授权给别人；要免批的是本人任务里的某类操作，用 github:<操作>（如 github:merge）', 'GitHub writes cannot be delegated. For a specific action in the owner’s tasks, use github:<operation> such as github:merge.'],
 ['GRANT_LOCATION_REQUIRED', 'who 不只是本人时要给 where（场景 id 或群 id）', 'If who includes anyone besides the owner, specify a space or group ID in where.'],
 ['GRANT_OWNER_REQUIRED', '预先授权只有本人亲自发起的任务能设置', 'Only tasks initiated directly by the owner can manage standing grants.'],
 ['GRANT_OPERATION_INVALID', 'grant 的 op 只能是 add / list / remove / uses', 'Set the grant operation to add, list, remove or uses.'],

 ['GIT_HOST_INVALID', 'host 只能是 gitlab 或 github', 'Set host to gitlab or github.'],
 ['GITLAB_HOST_MISSING', '未配置 GitLab 主机（profile.gitlab.host）', 'Configure the GitLab host in profile.gitlab.host.'],
 ['GIT_ACTION_INVALID', 'action 只能是 clone、sync、fetch、push、ls-remote', 'Set action to clone, sync, fetch, push or ls-remote.'],
 ['GIT_REPO_INVALID', 'repo 形如 group/project 或 group/sub/project', 'Set repo to group/project or group/sub/project.'],
 ['GIT_DIRECTORY_INVALID', 'dir 必须在 /session 或 /workspace 下', 'Choose a directory under /session or /workspace.'],
 ['GIT_DIRECTORY_READ_ONLY', '问答任务的 /workspace 只读，请用 /session 下的目录', 'For read-only questions, choose a directory under /session. The workspace is read-only.'],
 ['GIT_REF_INVALID', 'ref 不合法', 'Invalid Git ref.'],
 ['GIT_FILTER_INVALID', 'filter 只支持 blob:none、blob:limit=<大小>、tree:0', 'Set filter to blob:none, blob:limit=<size> or tree:0.'],
 ['GIT_PATHS_INVALID', 'paths 为仓库内的相对目录列表', 'Set paths to a list of directories relative to the repository root.'],
 ['GIT_PUSH_BRANCH_REQUIRED', 'push 需要指定目标分支（ref）', 'Specify the target branch in ref for a push.'],
 ['GIT_PUSH_PROTECTED', '不能推送到 main/master/release/prod 等受保护分支；请推功能分支并走 MR/PR（本人 GitHub 任务在开启 ownerDirectGithub 时可直推）', 'This branch is protected. Push a feature branch and open a merge or pull request. Direct GitHub pushes require an owner task with ownerDirectGithub enabled.'],
 ['GIT_PATH_ENCODING', 'path URL 编码无效', 'Invalid URL encoding in path.'],
 ['GIT_PATH_SEGMENT', 'path 包含非法路径段', 'The API path contains an invalid segment.'],
 ['GIT_PATH_NORMALIZATION', 'path 规范化后非法', 'The normalized API path is invalid.'],

 ['GITLAB_PATH_INVALID', 'path 应为 /projects/... 形式的 API 路径，禁止编码绕过或路径穿越', 'Use an API path under /projects/. Encoded separators and traversal outside the project are restricted.'],
 ['GITLAB_PATH_SEPARATOR', 'path 仅允许在 /projects/<id> 段内使用 %2F', 'Use %2F only within the project ID in /projects/<id>.'],
 ['GITLAB_PROJECT_INVALID', 'path 项目标识包含非法字符', 'The GitLab project ID contains invalid characters.'],
 ['GITLAB_PROJECT_SEGMENT', 'path 项目标识段无效', 'Invalid project ID segment in the GitLab API path.'],
 ['GITLAB_ARCHIVE_NAME_REQUIRED', 'archive name 无效（禁止空、.、.. 或路径分隔符）', 'Provide a nonempty archive name without path separators. The names . and .. are reserved.'],
 ['GITLAB_ARCHIVE_NAME_INVALID', 'archive name 无效', 'Invalid archive name.'],
 ['GITLAB_ARCHIVE_DIRECTORY', '目标目录不是普通目录', 'Choose a regular directory for extraction.'],
 ['GITLAB_NOT_CONFIGURED', '该空间尚未在看板配置 GitLab（地址、个人访问令牌和可选代理）', 'Configure GitLab for this space in the dashboard. Enter the URL, personal access token and optional proxy.'],
 ['GITLAB_WRITE_DENIED', 'GitLab 写操作只在已授权工作中执行', 'GitLab writes require authorized work.'],
 ['GITLAB_WRITE_PATH', '该写入路径未开放：可评论、开分支、提交、创建或更新 MR/Issue（含标签、状态），触发/重跑/取消流水线与作业', 'This GitLab path is read-only. Supported writes include comments, branches, commits, creating or updating merge requests and issues, and starting, retrying or cancelling pipelines and jobs.'],
 ['GITLAB_ARCHIVE_DENIED', '下载仓库到工作目录需要已授权工作', 'Downloading a repository into the workspace requires authorized work.'],

 ['GITHUB_PATH_INVALID', 'path 为 /repos/<owner>/<仓库>/... 形式的 API 路径，禁止编码绕过或路径穿越，查询参数放 query', 'Use an API path such as /repos/<owner>/<repo>/... without encoded separators or traversal. Put query parameters in query.'],
 ['GITHUB_GIST_DELETE_DENIED', '不能删除 gist 里的文件', 'Deleting files from a gist is not allowed.'],
 ['GITHUB_TOKEN_MISSING', 'GitHub 令牌未配置', 'Configure a GitHub token first.'],
 ['GITHUB_ACTION_INVALID', 'action 只能是 get、post、patch、put', 'Set action to get, post, patch or put.'],
 ['GITHUB_WRITE_DENIED', 'GitHub 写操作只在已授权工作中执行', 'GitHub writes require authorized work.'],
];

const templates: [string, RegExp, string, string][] = [
 ['ACCESS_CONFIG_MEMBER', /^主工作区成员只能改设置数值（(?<settings>.+)）；规则、批准、账号、凭据只有(?<owner>.+)本人能改$/, 'Members of the primary workspace may only change values for {settings}. Only the owner may change rules, approvals, accounts or credentials.', '主工作区成员只能改设置数值（{settings}）；规则、批准、账号、凭据只有{owner}本人能改'],
 ['ACCESS_CONFIG_EXTENSION', /^(?<owner>.+)批准过的请求只能用 extension 的 (?<operations>.+)；其余由他本人发起$/, 'Approved requests can use these extension operations only — {operations}. Other operations require a direct request from the owner.', '{owner}批准过的请求只能用 extension 的 {operations}；其余由他本人发起'],
 ['ACCESS_CONFIG_SECRET', /^(?<owner>.+)批准过的请求只能用 secret 的 (?<operations>.+)；删除仍由他本人发起$/, 'Approved requests can use these credential operations only — {operations}. Deletion requires a direct request from the owner.', '{owner}批准过的请求只能用 secret 的 {operations}；删除仍由他本人发起'],
 ['ACCESS_CONFIG_OWNER', /^只有(?<owner>.+)本人发起的任务能修改 (?<agent>.+) 的设置；别人转述的不算$/, 'Only the owner can request settings changes directly. Forwarded requests do not qualify.', '只有{owner}本人发起的任务能修改 {agent} 的设置；别人转述的不算'],
 ['ACCESS_TOOL_WRITE', /^写操作只在已授权工作中执行；用 request_work 提交给(?<owner>.+)$/, 'Writes require authorized work. Submit a request to the owner with request_work.', '写操作只在已授权工作中执行；用 request_work 提交给{owner}'],
 ['ACCESS_CAPABILITY_CONFLICT', /^权限名已存在：(?<capability>.+)$/, 'Capability {capability} is already registered.', '权限名已存在：{capability}'],
 ['ACCESS_CAPABILITY_UNKNOWN', /^未知权限：(?<capability>.+)$/, 'Unknown capability “{capability}”.', '未知权限：{capability}'],
 ['ACCESS_CLI_PRIVATE', /^命令行短请求不能使用这个功能（知识库、聊天、群消息只对(?<owner>.+)本人开放）$/, 'Short CLI requests cannot use this feature. Only the owner can access the library, chats and group messages.', '命令行短请求不能使用这个功能（知识库、聊天、群消息只对{owner}本人开放）'],
 ['ACCESS_VISITOR_TOOL', /^访客账号不能使用 (?<tool>.+) 工具（扩展工具只对成员开放）$/, 'Visitors cannot use {tool}. Extension tools require a member account.', '访客账号不能使用 {tool} 工具（扩展工具只对成员开放）'],
 ['ACCESS_CLI_TOOL', /^命令行短请求不能使用 (?<tool>.+) 工具$/, 'Short CLI requests cannot use {tool}.', '命令行短请求不能使用 {tool} 工具'],

 ['GRANT_DAILY_LIMIT', /^今天已用满 (?<limit>\S+) 次$/, 'The daily limit of {limit} operations has been reached.', '今天已用满 {limit} 次'],
 ['GRANT_DAILY_AMOUNT', /^今天的额度 (?<limit>\S+) 已用 (?<used>\S+)，这次 (?<amount>\S+) 会超出$/, 'Used {used} of {limit} today. Another {amount} would exceed the daily allowance.', '今天的额度 {limit} 已用 {used}，这次 {amount} 会超出'],
 ['GRANT_WRITE_UNCOVERED', /^没有预先授权覆盖 (?<tool>.+) 写入$/, 'No standing grant covers writes with {tool}.', '没有预先授权覆盖 {tool} 写入'],
 ['GRANT_WRITE_LIMIT', /^预先授权「(?<grant>.+)」今天的额度 (?<limit>\S+) 已用 (?<used>\S+)，这次 (?<amount>\S+) 会超出；这次要本人批准，用 request_work 登记$/, 'Standing grant “{grant}” has used {used} of {limit} today. Another {amount} requires owner approval. Submit it with request_work.', '预先授权「{grant}」今天的额度 {limit} 已用 {used}，这次 {amount} 会超出；这次要本人批准，用 request_work 登记'],
 ['GRANT_SENDER_UNKNOWN', /^找不到「(?<sender>.+)」发起过的请求：具名授权按来源消息里的 platform、appId、senderId 记，请给这三项，或等他先发一条$/, 'No prior request from “{sender}” was found. Supply platform, appId and senderId from a verified message, or wait for their first request.', '找不到「{sender}」发起过的请求：具名授权按来源消息里的 platform、appId、senderId 记，请给这三项，或等他先发一条'],
 ['GRANT_SENDER_AMBIGUOUS', /^「(?<sender>.+)」对应多个人，请改给 \{platform,appId,senderId\}$/, 'Several senders match “{sender}”. Supply platform, appId and senderId.', '「{sender}」对应多个人，请改给 {platform,appId,senderId}'],
 ['GRANT_POSITIVE_REQUIRED', /^(?<field>perDay|amountPerDay|days) 要是正数$/, 'Set {field} to a positive number.', '{field} 要是正数'],
 ['GRANT_SCOPE_INVALID', /^what 里的 (?<scope>\S+) 不认识：只能是 request、<闸门>:<操作> 或 write:<工具>$/, 'Unrecognized grant scope “{scope}”. Use request, <gate>:<operation> or write:<tool>.', 'what 里的 {scope} 不认识：只能是 request、<闸门>:<操作> 或 write:<工具>'],
 ['GRANT_SCOPE_FORBIDDEN', /^(?<scope>\S+) 不能预先授权：删除、强推、公开、加人、装扩展和凭据每次都要本人批准$/, 'Standing grants cannot cover {scope}. Deletions, force pushes, publication, invitations, extension installs and credential operations cannot receive blanket approval.', '{scope} 不能预先授权：删除、强推、公开、加人、装扩展和凭据每次都要本人批准'],
 ['GRANT_SUBJECT_REQUIRED', /^who 为空：(?<options>.+)，或 \{platform,appId,senderId\}$/, 'Set who to one of {options} or provide platform, appId and senderId.', 'who 为空：{options}，或 {platform,appId,senderId}'],

 ['GIT_SSH_MISSING', /^(?<host>GitHub|GitLab) SSH 密钥未配置$/, 'Configure the {host} SSH key first.', '{host} SSH 密钥未配置'],
 ['GIT_PUSH_DENIED', /^push 只在(?<owner>.+)授权的工作中执行$/, 'Pushing requires work authorized by the owner.', 'push 只在{owner}授权的工作中执行'],
 ['GITLAB_ARCHIVE_PATH', /^压缩包包含不安全路径：(?<path>.*)$/, 'Unsafe archive path “{path}”.', '压缩包包含不安全路径：{path}'],
 ['GITLAB_ARCHIVE_ENTRY', /^压缩包包含不允许的条目类型（(?<type>.)）：(?<entry>.*)$/, 'Unsupported archive entry type “{type}” in “{entry}”.', '压缩包包含不允许的条目类型（{type}）：{entry}'],
 ['GITLAB_ARCHIVE_SYMLINK', /^压缩包解压后出现符号链接：(?<path>.+)$/, 'The extracted archive contains a symbolic link at {path}.', '压缩包解压后出现符号链接：{path}'],
 ['GITLAB_ARCHIVE_FILE', /^不是普通文件：(?<path>.+)$/, 'Expected a regular file at {path}.', '不是普通文件：{path}'],
 ['GITLAB_ARCHIVE_TARGET', /^目标不是普通文件：(?<path>.+)$/, 'The target {path} is not a regular file.', '目标不是普通文件：{path}'],
 ['GITLAB_MANUAL_ONLY', /^合并、审批与仓库设置由人决定，(?<agent>.+) 不执行$/, 'Merges, approvals and repository settings require manual action in GitLab.', '合并、审批与仓库设置由人决定，{agent} 不执行'],
 ['GITLAB_PROXY_UNREACHABLE', /^GitLab 网络不可达（经代理）：(?<detail>.*)$/s, 'GitLab could not be reached through the proxy. {detail}', 'GitLab 网络不可达（经代理）：{detail}'],
 ['GITLAB_UNREACHABLE', /^GitLab 网络不可达（直连）：(?<detail>.*)$/s, 'Could not connect directly to GitLab. {detail}', 'GitLab 网络不可达（直连）：{detail}'],
 ['GITLAB_UPSTREAM', /^GitLab 返回错误：(?<detail>.*)$/s, 'GitLab returned an error. {detail}', 'GitLab 返回错误：{detail}'],

 ['GITHUB_ADMIN_DENIED', /^不能授予管理员、维护者或账单权限，由(?<owner>.+)自己操作$/, 'The owner must grant administrator, maintainer or billing permissions directly.', '不能授予管理员、维护者或账单权限，由{owner}自己操作'],
 ['GITHUB_MANUAL_ONLY', /^协作者、成员、团队、组织设置、webhook、密钥、变量、分支保护、仓库转移等由(?<owner>.+)自己操作，(?<agent>.+) 不执行$/, 'The owner must manage collaborators, members, teams, organization settings, webhooks, keys, variables, branch protection and repository transfers directly.', '协作者、成员、团队、组织设置、webhook、密钥、变量、分支保护、仓库转移等由{owner}自己操作，{agent} 不执行'],
 ['GITHUB_ARCHIVE_DENIED', /^归档仓库由(?<owner>.+)自己操作$/, 'Only the owner can archive repositories directly.', '归档仓库由{owner}自己操作'],
 ['GITHUB_PUBLIC_DENIED', /^修改仓库可见性（变成公开）由(?<owner>.+)自己操作；只有 (?<agent>.+) 自己建的仓库可以在他批准后公开$/, 'The owner must change repository visibility directly. The agent can publish a repository it created after the owner approves.', '修改仓库可见性（变成公开）由{owner}自己操作；只有 {agent} 自己建的仓库可以在他批准后公开'],
 ['GITHUB_FORCE_DENIED', /^不能强制移动分支（会改写历史），(?<agent>.+) 不执行$/, 'Force-moving a branch would rewrite history and is prohibited.', '不能强制移动分支（会改写历史），{agent} 不执行'],
 ['GITHUB_DELETE_DENIED', /^(?<agent>.+) 不做任何 GitHub 删除操作（代码里写死），需要删除请(?<owner>.+)自己操作$/, 'GitHub deletions are blocked. Ask the owner to perform the deletion directly.', '{agent} 不做任何 GitHub 删除操作（代码里写死），需要删除请{owner}自己操作'],
 ['GITHUB_OWNER_REQUIRED', /^GitHub 写操作（(?<owner>.+)的账号）只接受\k<owner>本人或亲自批准的请求$/, 'Writes using the owner’s GitHub account require a request from the owner or their explicit approval.', 'GitHub 写操作（{owner}的账号）只接受{owner}本人或亲自批准的请求'],
 ['GITHUB_WRITE_PATH', /^该写入路径未开放：可建\/改 issue、PR、评论、review、标签、里程碑，开分支、在功能分支上改文件，发 release，触发\/重跑\/取消 Actions，新建仓库或 gist；邀请成员进组织\/团队\/仓库、合并 PR、改已有仓库的默认分支或设置、配置 Pages 等需要(?<owner>.+)逐项批准；(?<agent>.+) 自己建的仓库可直接改设置、默认分支和 Pages，设为公开需批准$/, 'This GitHub write path is unavailable. Supported writes include issues, pull requests, reviews, labels, milestones, comments, branches, files on feature branches, releases, Actions runs, repositories and gists. Invitations and publication require approval. Merges, protected branches, repository settings and Pages follow the owner’s approval policy.', '该写入路径未开放：可建/改 issue、PR、评论、review、标签、里程碑，开分支、在功能分支上改文件，发 release，触发/重跑/取消 Actions，新建仓库或 gist；邀请成员进组织/团队/仓库、合并 PR、改已有仓库的默认分支或设置、配置 Pages 等需要{owner}逐项批准；{agent} 自己建的仓库可直接改设置、默认分支和 Pages，设为公开需批准'],
 ['GITHUB_PUBLIC_ONLY', /^非(?<owner>.+)本人的请求只能读公开仓库（\/repos\/<owner>\/<repo>\/\.\.\.）$/, 'This request can only read public repositories under /repos/<owner>/<repo>/.', '非{owner}本人的请求只能读公开仓库（/repos/<owner>/<repo>/...）'],
 ['GITHUB_PRIVATE_DENIED', /^该仓库不公开：私有仓库只在(?<owner>.+)本人的请求、或该公司自己组织的仓库中可读$/, 'This repository is private. Only the owner or a member of the corresponding organization can access it.', '该仓库不公开：私有仓库只在{owner}本人的请求、或该公司自己组织的仓库中可读'],
 ['GITHUB_UPSTREAM', /^GitHub 返回 (?<status>\d{3})：(?<detail>.*)$/s, 'GitHub returned HTTP {status}. {detail}', 'GitHub 返回 {status}：{detail}'],
 ['GITHUB_NETWORK', /^GitHub 网络错误：(?<detail>.*)$/s, 'Could not connect to GitHub. {detail}', 'GitHub 网络错误：{detail}'],
];

const fixed = new Map(entries.map(([code, zh, en]) => [zh, {code, en}]));

export function accessError(message: string, locale: Locale): {error:string, code:string, params?:Record<string,unknown>} | undefined {
 const match = fixed.get(message);
 if (match) {
  const error = locale === 'en' ? match.en : locale === 'zh-HK' || locale === 'zh-TW' ? toChineseVariant(message, locale) : message;
  return {code:match.code, error};
 }
 if (message.length > 4096 || !/\p{Script=Han}/u.test(message)) return;
 for (const [code, pattern, english, zhTemplate] of templates) {
  const parts = pattern.exec(message)?.groups;
  if (!parts) continue;
  const params = {...parts};
  // Provider diagnostics can contain user data. Keep them in the original error field only.
  let error: string;
  if (locale === 'en') {
   error = interpolate(english, {
    ...params, settings: params.settings?.replaceAll('、', ', '),
    tool: params.tool === '该' ? 'this tool' : params.tool,
   });
  } else if (locale === 'zh-HK' || locale === 'zh-TW') {
   error = interpolate(toChineseVariant(zhTemplate, locale), {
    ...params,
    tool: params.tool === '该' ? '該' : params.tool,
   });
  } else {
   error = message;
  }
  delete params.detail;
  return {code, error, ...(Object.keys(params).length ? {params} : {})};
 }
}
