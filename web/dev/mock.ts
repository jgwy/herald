// Dev-only fake backend so the UI can be exercised without the server.
// Enabled with `VITE_MOCK=1 npx vite`; never imported by production builds.

const now = Date.now();
const ago = (minutes: number) => new Date(now - minutes * 60000).toISOString();

const spaces = [
  { id: 'private', name: '个人全局记忆', kind: 'private', platform: null, position: 1, connectors: ['claude'] },
  { id: 'shared', name: '共同知识', kind: 'shared', platform: null, position: 2, connectors: [] },
  { id: 'co-example', name: '主公司 Example', kind: 'company', platform: 'feishu', position: 3, connectors: ['feishu'] },
  { id: 'co-side', name: '合作公司', kind: 'company', platform: 'feishu', position: 4, connectors: ['feishu'] },
  { id: 'co-eng', name: '研发公司', kind: 'company', platform: 'feishu', position: 5, connectors: ['feishu', 'gitlab'] },
  { id: 'co-qq', name: '个人 QQ', kind: 'company', platform: 'qq', position: 6, connectors: ['qq'] },
];

const statuses = ['running', 'queued', 'awaiting_approval', 'complete', 'complete', 'blocked', 'paused', 'cancelled'];
const tasks = Array.from({ length: 24 }, (_, i) => ({
  id: 'task-' + i,
  space_id: spaces[[0, 2, 3, 4, 5][i % 5]].id,
  title: ['整理本周例会纪要', '回复合作群里的报价问题', '检索相关论文', '修复 GitLab 流水线', '每日私人简报'][i % 5] + ` #${i}`,
  status: statuses[i % statuses.length],
  mode: i % 3 ? 'work' : 'qa',
  executor: 'claude-code',
  result: i % 4 === 3 ? '已完成。\n\n- 要点一\n- 要点二' : '',
  error: statuses[i % statuses.length] === 'blocked' ? '需要你确认是否推送到 main 分支' : '',
  created: ago(60 * i + 30),
  updated: ago(20 * i + 2),
  next_wake: null,
  origin: JSON.stringify(i % 2 ? { platform: 'feishu', isPrivate: false, senderName: '李雷' } : { platform: 'dashboard' }),
  taint: JSON.stringify(i % 3 === 0 ? ['shared'] : []),
  usage: JSON.stringify({ contextTokens: 42000 + i * 1000, turns: 3 }),
}));

const tokenStats = { runs: 18, input: 120000, cacheWrite: 30000, cacheRead: 2400000, output: 56000, total: 2606000, apiEquivalentUsd: 4.12, maxContext: 98000 };

const state = {
  spaces,
  platforms: [{ id: 'feishu', label: '飞书' }, { id: 'qq', label: 'QQ' }],
  tasks,
  events: Array.from({ length: 30 }, (_, i) => ({
    id: 100 - i, space_id: i % 3 ? 'co-eng' : null, task_id: null,
    kind: i === 4 ? 'error' : ['task', 'config', 'connection'][i % 3],
    message: ['任务已完成：整理纪要', 'feishu 配置已保存', '长连接已启动，等待平台事件'][i % 3], created: ago(i * 13),
  })),
  questions: [{ id: 'q1', task_id: 'task-0', body: JSON.stringify({ question: '报告要发到哪个群？' }), answer: null, created: ago(5) }],
  credentials: [],
  connections: {
    private: {
      claude: { configured: true, enabled: true, detail: '已登录 · 2.1.312' },
    },
    'co-example': { feishu: { configured: true, enabled: true, status: 'ok', detail: '长连接已启动，等待平台事件', updated: ago(30) } },
    'co-side': { feishu: { configured: true, enabled: true, status: 'ok', detail: '长连接已启动', updated: ago(40) } },
    'co-eng': {
      feishu: { configured: true, enabled: true, status: 'error', detail: '长连接断开，正在重试', updated: ago(3) },
      gitlab: { configured: true, enabled: true },
    },
    'co-qq': { qq: { configured: true, enabled: true, status: 'ok', detail: '长连接已就绪' } },
  },
  documents: Array.from({ length: 12 }, (_, i) => ({
    id: 'doc-' + i, space_id: spaces[i % 6].id, title: `资料 ${i}：${['技术栈', '客户偏好', '例会纪要'][i % 3]}`,
    source: '手动记录', version: 1 + (i % 3), updated: ago(i * 90), path: `notes/doc-${i}.md`, summary: '一段简短的摘要，说明这篇资料讲什么。',
  })),
  usage: [],
  claudeTokens: { day: tokenStats, month: { ...tokenStats, runs: 220, total: 31000000, apiEquivalentUsd: 51.3 } },
  collab: { settings: { pollSeconds: 90 }, pending: 2, chats: 7 },
  skills: [{ id: 'herald-work', name: 'herald-work', description: 'Herald 的工作方式。', source: 'Herald' }],
  execution: { provider: 'claude-code', login: { phase: 'not_started' }, claudeInstalled: true, claudeVersion: '2.1.312', claudeAuthenticated: true },
  supervisor: { spaceId: 'co-example', kind: 'feishu', appId: 'cli_x' },
  preferences: { briefTime: '20:00' },
  snapshots: ['herald-2026-10-31.sqlite'],
  runtime: { node: 'v26.13.0', started: ago(600), workerReady: true, timezone: 'Asia/Shanghai' },
};

const collab = {
  settings: {
    pollSeconds: 90, maxParallel: 3, botRepliesPerHour: 6, contextMessages: 30, rotateTokens: 400000, ackEmoji: 'GLANCE',
    qaEffort: 'medium', workEffort: 'high', maxOutputTokens: 8000, compactMinutes: 50, compactMinTokens: 60000,
    episodeMinutes: 120, aliases: ['herald', '小 t'], implicitReplies: true,
  },
  chats: [{ app_id: 'a', chat_id: 'oc_1', space_id: 'co-eng', name: '研发群', kind: 'group', member: 1, polled: ago(1), poll_error: '', last_message: ago(4), messages: 812 }],
  calls: [{ space_id: 'co-eng', chat_id: 'oc_1', chat_name: '研发群', sender_name: '韩梅梅', sender_type: 'user', text: '@Herald 帮我看下这个 MR', created: ago(6), addressed: 1, for_owner: 0, implicit: 0, task_id: null, handled: null, task_status: null, task_result: null }],
  agents: [{ app_id: 'a', open_id: 'ou_1', name: '另一个 agent', kind: 'agent', seen: ago(30), messages: 40 }],
};

function reply(body: unknown, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
}

export function installMock() {
  const realFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith('/api/')) return realFetch(input, init);
    const path = url.slice(4).split('?')[0];
    const method = init?.method || 'GET';
    if (path === '/auth/status') return reply({ initialized: true, authenticated: true, feishu: true, feishuLogin: { configured: true, owner: 'Alex' } });
    if (path === '/auth/feishu/unbind') return reply({ ok: true });
    if (path === '/state') return reply(state);
    if (path === '/collab') return reply(collab);
    if (path === '/models') {
      return reply({ main: 'claude-code', mainChosen: 'claude-code', fallback: 'codex', fallbackChosen: 'codex', claude: { work: 'claude-opus-5-5', qa: 'claude-opus-5-5', light: 'claude-sonnet-5-5', cli: 'claude-opus-5-5', quiet: 'claude-haiku-5-5', workEffort: 'medium', qaEffort: 'low', lightEffort: 'low', cliEffort: 'medium', quietEffort: 'medium', suggestions: ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'] }, codex: { model: 'example-model', endpoint: 'https://gw.example.com' }, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], recent7d: [{ executor: 'claude-code', n: 620 }, { executor: 'codex', n: 12 }], changes: method === 'PUT' ? ['示例改动'] : undefined });
    }
    if (path === '/usage/scenes') {
      const mk = (key: string, label: string, tasks: number, tokens: number, fresh: number, usd: number, cny = 0) => ({ key, label, tasks, tokens, fresh, cacheRead: tokens - fresh * 1.1, output: fresh * 0.1, usd, billed: cny ? { CNY: cny } : {}, cny, avg: Math.round(tokens / tasks) });
      const scenes = [mk('owner-group', '本人在群里', 160, 217e6, 8.7e6, 94, 22), mk('owner-dm', '本人私聊', 135, 95e6, 14.7e6, 33, 37), mk('cli', '朋友命令行', 72, 52e6, 2.3e6, 30, 7), mk('distill', '知识整理', 173, 32e6, 2.4e6, 94, 2), mk('agent', '其他 agent 呼叫', 149, 15e6, 0.9e6, 106, 1), mk('group', '群友请求', 166, 11.5e6, 1.2e6, 90), mk('dashboard', '看板', 10, 8.4e6, 4.3e6, 2, 10), mk('listen', '旁听（提到 Herald/本人）', 113, 4.1e6, 0.8e6, 40), mk('test', '测试', 71, 3.3e6, 0.55e6, 5)];
      const sum = (k: 'tasks' | 'tokens' | 'fresh' | 'cacheRead' | 'output' | 'usd' | 'cny') => scenes.reduce((s, x) => s + x[k], 0);
      const byDay = Array.from({ length: 14 }, (_, i) => ({ day: new Date(now - (13 - i) * 864e5).toISOString().slice(0, 10), 'owner-group': (i % 5) * 4e6 + 2e6, 'owner-dm': (i % 3) * 3e6 + 1e6, cli: i > 8 ? 6e6 : 0, distill: 2e6, agent: i > 9 ? 5e6 : 0.5e6, group: 1e6, listen: 0.6e6 }));
      return reply({ days: 30, executors: null, total: { key: 'total', label: '合计', tasks: sum('tasks'), tokens: sum('tokens'), fresh: sum('fresh'), cacheRead: sum('cacheRead'), output: sum('output'), usd: sum('usd'), billed: { CNY: sum('cny') }, avg: 0 }, scenes, bySpace: [mk('co-example', 'co-example', 400, 245e6, 9e6, 120, 40), mk('private', 'private', 300, 88e6, 12e6, 200)], byExecutor: [mk('claude-code', 'claude-code', 984, 183e6, 14.5e6, 500), mk('codex', 'codex', 20, 17e6, 9e6, 0, 28)], byChat: [{ ...mk('研发群', '研发群', 54, 129e6, 3e6, 42), mainScene: '本人在群里' }, { ...mk('私聊', '私聊', 133, 95e6, 14e6, 34), mainScene: '本人私聊' }, { ...mk('命令行 · 朋友', '命令行 · 朋友', 62, 49e6, 2e6, 30), mainScene: '朋友命令行' }], byDay, top: [{ id: 't1', title: '接手现在没人做的 issue', sceneLabel: '本人在群里', chat: '研发群', executor: 'codex', tokens: 56e6, fresh: 2e6, output: 0.2e6, usd: 0, cny: 12, created: ago(3000) }], labels: {} });
    }
    if (path.startsWith('/tasks/') && path.endsWith('/timeline')) {
      return reply({
        checkpoints: [{ id: 1, executor: 'claude-code', kind: 'tool/call', text: 'git status', created: ago(3) }],
        outbox: [{ id: 'o1', kind: 'result', status: 'sent', error: '', body: '已完成', created: ago(2) }],
        operations: [],
      });
    }
    if (path.startsWith('/files/')) return reply([{ name: 'reports', directory: true, size: 0 }, { name: 'summary.md', directory: false, size: 2048 }]);
    if (path.startsWith('/documents/') && path.endsWith('/history')) return reply([{ id: 'doc-0', version: 1, title: 'x', body: '旧版本内容', source: '手动记录', created: ago(500) }]);
    if (path.startsWith('/documents/') && method === 'GET') {
      const d = state.documents.find(x => x.id === path.split('/')[2]);
      return reply({ ...d, body: '# 标题\n\n正文内容，可以很长。\n\n- 一\n- 二' });
    }
    if (path.startsWith('/config/')) {
      const kind = path.split('/')[3];
      if (kind === 'feishu') return reply({ configured: true, enabled: true, appId: 'cli_x', ownerId: 'ou_owner', privateChatId: 'oc_p', listenChats: [], supervisor: true });
      if (kind === 'qq') return reply({ configured: true, enabled: true, appId: '1024', ownerId: '' });
      if (kind === 'gitlab') return reply({ configured: true, enabled: true, baseUrl: 'https://gitlab.example.com', proxy: '' });
      if (kind === 'feishu_login') return reply({ configured: true, appId: 'cli_login', saved: ['appSecret'], ownerName: 'Alex', callbackUrl: 'https://agent.example.com/api/auth/feishu/callback' });
      return reply({});
    }
    if (method !== 'GET') return reply({ ok: true, id: 'new' });
    return reply({ error: '接口不存在（mock）' }, 404);
  };
  // No live server: a stub EventSource that never fires.
  (window as any).EventSource = class {
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    addEventListener() {}
    close() {}
  };
}
