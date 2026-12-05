// Thin client for the control service. Every call goes through `request`, which turns
// server errors into readable Error messages and reports an expired session once.

import type {
  AppState, CollabData, CollabSettings, ConfigView, DocumentFull, DocumentRow,
  DocumentVersion, FileEntry, TaskFull, TaskTimeline, Preferences, ClaudeLogin,
} from './types';

let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

/** Any dashboard API call (extensions use it for their own /api routes). */
export async function request<T = any>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch('/api' + path, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data: any = null;
  try {
    data = await response.json();
  } catch {
    // Non-JSON body (proxy error page, empty reply).
  }
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith('/auth/')) onUnauthorized?.();
    throw new Error(data?.error || `请求失败（${response.status}）`);
  }
  return data as T;
}

const enc = encodeURIComponent;

export const api = {
  // Session
  authStatus: () => request<{
    initialized: boolean; authenticated: boolean; feishu?: boolean; agent?: string; owner?: string; timeZone?: string;
    /** Only for a signed-in session. */
    feishuLogin?: { configured: boolean; owner: string | null };
  }>('/auth/status'),
  feishuUnbind: () => request('/auth/feishu/unbind', 'POST', {}),
  login: (p: { username: string; password: string; code: string }) => request('/auth/login', 'POST', p),
  setup: (p: { username: string; password: string; setupToken: string }) => request<{ qr: string; secret: string }>('/auth/setup', 'POST', p),
  setupFinish: (code: string) => request<{ recovery: string[] }>('/auth/setup/finish', 'POST', { code }),
  logout: () => request('/auth/logout', 'POST'),

  // State
  state: () => request<AppState>('/state'),

  // Scenes
  createSpace: (name: string, platform: string) => request<{ id: string }>('/spaces', 'POST', { name, platform }),

  // Tasks
  createTask: (p: { spaceId: string; title: string; prompt: string; mode: 'work' | 'qa' }) =>
    request<{ id: string }>('/tasks', 'POST', p),
  taskAction: (id: string, action: 'pause' | 'cancel' | 'approve' | 'resume') => request(`/tasks/${enc(id)}/${action}`, 'POST'),
  task: (id: string) => request<TaskFull>(`/tasks/${enc(id)}`),
  taskTimeline: (id: string) => request<TaskTimeline>(`/tasks/${enc(id)}/timeline`),
  answerQuestion: (id: string, answer: string) => request(`/questions/${enc(id)}/answer`, 'POST', { answer }),

  // Scene files
  files: (space: string, path: string) => request<FileEntry[]>(`/files/${enc(space)}?path=${enc(path)}`),
  fileUrl: (space: string, path: string) => `/api/files/${enc(space)}/download?path=${enc(path)}`,

  // Knowledge
  document: (id: string) => request<DocumentFull>(`/documents/${enc(id)}`),
  documentHistory: (id: string) => request<DocumentVersion[]>(`/documents/${enc(id)}/history`),
  saveDocument: (p: { spaceId: string; title: string; body: string; source: string }, id?: string) =>
    id ? request(`/documents/${enc(id)}`, 'PUT', p) : request('/documents', 'POST', p),
  rollbackDocument: (id: string, version: number) => request(`/documents/${enc(id)}/rollback/${version}`, 'POST'),

  // Connectors (platform bots, GitLab)
  config: (space: string, kind: string) => request<ConfigView>(`/config/${enc(space)}/${kind}`),
  saveConfig: (space: string, kind: string, body: Record<string, unknown>) => request(`/config/${enc(space)}/${kind}`, 'PUT', body),
  revokeConfig: (space: string, kind: string) => request(`/config/${enc(space)}/${kind}`, 'DELETE'),
  weixinLogin: (space: string) => request<WeixinLogin>(`/weixin/${enc(space)}/login`, 'POST', {}),
  weixinLoginState: (space: string) => request<WeixinLogin>(`/weixin/${enc(space)}/login`),
  weixinVerify: (space: string, code: string) => request<WeixinLogin>(`/weixin/${enc(space)}/login/verify`, 'POST', { code }),
  qqBind: (space: string) => request<{ code: string; expiresInMinutes: number }>(`/qq/${enc(space)}/bind`, 'POST', {}),
  larkAuthStart: (space: string) => request<{ url: string; qr?: string }>(`/lark/${enc(space)}/auth/start`, 'POST'),
  larkAuthFinish: (space: string) => request(`/lark/${enc(space)}/auth/finish`, 'POST'),
  larkAuthStatus: (space: string) =>
    request<{ ok: boolean; identity?: string; verified?: boolean; user?: string }>(`/lark/${enc(space)}/auth/status`, 'POST'),

  // Claude Code account
  claudeLogin: () => request<ClaudeLogin>('/execution/claude/login', 'POST'),
  claudeLoginCode: (code: string) => request('/execution/claude/login-code', 'POST', { code }),

  // Settings
  savePreferences: (p: Preferences) => request('/preferences', 'PUT', p),

  // Group collaboration
  collab: () => request<CollabData>('/collab'),
  saveCollab: (p: Partial<CollabSettings>) => request('/collab/settings', 'PUT', p),
  pollNow: () => request('/collab/poll', 'POST'),

  // Backups
  snapshot: () => request('/backup/snapshot', 'POST'),
  async exportBackup(passphrase: string) {
    const response = await fetch('/api/backup/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase }),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(data?.error || '导出失败');
    }
    return response.blob();
  },
};

export interface WeixinLogin { phase: 'idle' | 'waiting' | 'scanned' | 'need_verify' | 'confirmed' | 'failed'; qrUrl?: string; qrImage?: string; error?: string; started?: string }
