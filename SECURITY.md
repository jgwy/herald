# Security Policy / 安全策略

[English](#english) | [中文](#中文)

## English

### Supported versions

Herald is in early development. Security fixes are made on `main` and released in the latest minor version only.

| Version | Supported |
|---|---|
| 0.1.x | Yes |
| < 0.1 | No (never publicly released) |

### Reporting a vulnerability

Please **do not** open a public issue, discussion or pull request for a security problem.

Report it privately through GitHub's private vulnerability reporting: open <https://github.com/jgwy/herald/security/advisories/new> (or the repository's **Security** tab → **Report a vulnerability**). This creates a private security advisory visible only to you and the maintainers.

If you cannot use GitHub's private reporting, email the maintainer at <zmzhang@astrollect.com> with "Herald security" in the subject.

Please include:

- the affected version or commit, and how Herald was deployed (systemd, local, which harnesses and channels are enabled);
- the component involved (for example the broker, access checks, a channel, a harness, the CLI, the dashboard, an extension);
- steps to reproduce, or a proof of concept, and the impact you expect (who can do what they should not);
- any suggested fix, and whether you want to be credited.

Do not include real credentials, personal data or production logs of other people.

### What to expect

- Acknowledgement within 7 days.
- An initial assessment (accepted or not, severity) within 14 days.
- A fix or mitigation as soon as practical, coordinated with you; we aim for within 90 days. We publish an advisory with credit (if you want it) once a fixed release is available.

Herald is maintained by volunteers; these are goals, not guarantees.

### Security model in brief

- **Broker**: task containers hold no credentials. Every outside action (sending messages, knowledge base, Git, extension tools) is an HTTP call with a per-task token to the control service's broker, which allows or refuses it by identity, space and grant.
- **Container isolation**: each task runs in its own container on an internal Docker network with no route out; web reads go through a read-only egress proxy (`deploy/egress`). Material a task has read marks it with its source space, and outbound messages to other spaces are checked against those marks.
- **Approvals**: irreversible or high-impact operations, and work requested by people other than the owner where configured, wait for the owner's approval.
- **Dashboard login**: the first admin account can only be created with a one-time setup token written to `<HERALD_DATA>/control/setup-token` (readable by root only) and printed to the service log; logins use a password plus TOTP, with recovery codes. Set `HERALD_HTTPS=1` behind HTTPS so cookies are `Secure`.
- **Secrets at rest**: credentials are encrypted in the database with a master key (`HERALD_KEY`) stored apart from the data.

Reports that show a way around any of these are especially welcome.

## 中文

### 支持的版本

Herald 仍处于早期开发阶段。安全修复只在 `main` 上进行，并只发布在最新的小版本里。

| 版本 | 是否支持 |
|---|---|
| 0.1.x | 支持 |
| < 0.1 | 不支持（从未公开发布） |

### 报告漏洞

**请不要**为安全问题开公开的 issue、讨论或 pull request。

请通过 GitHub 的私密漏洞报告提交：打开 <https://github.com/jgwy/herald/security/advisories/new>（或仓库的 **Security** 页 → **Report a vulnerability**）。这会创建一个只有你和维护者能看到的私密安全公告。

如果无法使用 GitHub 的私密报告，可以发邮件给维护者 <zmzhang@astrollect.com>，标题注明“Herald security”。

请写明：

- 受影响的版本或提交，以及部署方式（systemd、本地运行、启用了哪些执行器和渠道）；
- 涉及的组件（例如 broker、权限检查、某个渠道、执行器、命令行、看板、扩展）；
- 复现步骤或概念验证，以及你预期的影响（谁能做到本不该做到的事）；
- 修复建议（如有），以及是否希望署名致谢。

不要附上真实凭据、个人数据或他人的生产日志。

### 处理时限

- 7 天内确认收到。
- 14 天内给出初步评估（是否接受、严重程度）。
- 尽快修复或缓解，并与你协调；目标是 90 天内。修复版本发布后，我们会发布安全公告并致谢（如你希望）。

Herald 由志愿者维护，以上是目标而非承诺。

### 安全模型简述

- **broker**：任务容器不持有凭据。所有对外动作（发消息、知识库、Git、扩展工具）都以每个任务独有的令牌经 HTTP 交给控制服务的 broker，按身份、场景和授权放行或拒绝。
- **容器隔离**：每个任务在独立容器里运行，所在的 Docker 内部网络没有外网路由；读网页经只读的出口代理（`deploy/egress`）。任务读过的资料会给它打上来源场景的标记，发往其他场景的消息据此检查。
- **审批**：不可逆或影响大的操作，以及（按配置）非主人发起的工作，需要主人批准。
- **看板登录**：第一个管理员账号只能凭一次性初始化令牌创建；令牌写在 `<HERALD_DATA>/control/setup-token`（仅 root 可读）并打印到服务日志。登录使用密码加动态验证码（TOTP），并提供恢复码。经 HTTPS 访问时设置 `HERALD_HTTPS=1`，让 Cookie 带 `Secure`。
- **静态加密**：凭据用与数据分开存放的主密钥（`HERALD_KEY`）加密后存入数据库。

特别欢迎能绕过上述任何一项的报告。
