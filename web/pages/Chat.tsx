// Responsive warm-paper Web Chat workspace: collapsible thread list, Markdown replies,
// IME-safe composer, drag/paste image upload, presence heartbeats, and per-thread SSE updates.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type DragEvent } from 'react';
import {
  ArrowUp, ImagePlus, Loader2, MessageSquare, PanelLeft, PanelLeftClose,
  Pin, PinOff, Plus, RotateCcw, Settings2, Trash2, Users, X,
} from 'lucide-react';
import { request } from '../api';
import { brand } from '../brand';
import { canWrite as canWriteSpace, useApp } from '../context';
import { AgentAvatar } from '../components/Logo';
import { useChatAside } from '../components/ChatAside';
import { Markdown } from '../components/Markdown';
import { QuestionCard } from '../components/TaskRow';
import { formatTime, taskStatus } from '../format';
import { messagePayload, type ChatDrafts, type PendingImage } from '../lib/chat-drafts';
import { Badge, Button, Dialog, ErrorNote, Field, useBusy, Select } from '../components/ui';
import { useImeGuard } from '../lib/ime';
import { createTranslator, getLocale, isLocale, type Locale } from '../i18n';
import catalog from '../locales/work';

const tr = createTranslator(catalog);

interface ChatThread {
  id: string;
  isMain: boolean;
  canWrite: boolean;
  canManage: boolean;
  pinned: boolean;
  shared: boolean;
  replyLocale: Locale | null;
  spaceId: string;
  title: string;
  running: number;
  pendingApprovals: number;
  preview: string;
  updated: string;
}

interface ChatImage {
  url: string;
  name: string;
}

interface UserMessagePart {
  text: string;
  images: ChatImage[];
  created: string;
  kind?: string;
}

interface ChatMessage {
  id: string;
  taskId: string | null;
  userId?: string;
  senderName?: string;
  proactive: boolean;
  spaceId: string;
  source: 'web' | 'chat';
  title: string;
  mode: string;
  status: string;
  userText: string;
  userMessages: UserMessagePart[];
  debouncing: boolean;
  images: ChatImage[];
  assistantText: string;
  progress: string;
  error: string;
  created: string;
  updated: string;
  questions?: { id: string; question: string; answer: string | null; created: string }[];
}

const MAX_IMAGES = 6;
// The route accepts a 26 MiB JSON body, including text and the attachment metadata.
const MAX_IMAGE_DATA = 26 * 1024 * 1024 - 256 * 1024;
const CLIENT_ID_KEY = 'herald.web.clientId';

function getClientId(): string {
  try {
    let id = localStorage.getItem(CLIENT_ID_KEY);
    if (!id) {
      id = 'web-' + Math.random().toString(36).slice(2, 12);
      localStorage.setItem(CLIENT_ID_KEY, id);
    }
    return id;
  } catch {
    return 'web-default';
  }
}

// API results are JSON. Include nested edits, even when the number of attachments or replies is unchanged.
function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameData(item, b[i]));
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key =>
    Object.hasOwn(b, key) && sameData((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

function ChatSettings({ thread, onClose, onSaved }: {
  thread: ChatThread;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [replyLocale, setReplyLocale] = useState(thread.replyLocale);
  const [busy, wrap] = useBusy();
  const [error, setError] = useState('');
  return (
    <Dialog title={tr('chatSettings')} onClose={onClose} hasDraft={() => replyLocale !== thread.replyLocale}>
      <form className="form" onSubmit={e => {
        e.preventDefault();
        void wrap(async () => {
          try {
            await request(`/chat/threads/${encodeURIComponent(thread.id)}`, 'PATCH', { replyLocale });
            await onSaved();
            onClose();
          } catch (err: any) {
            setError(err.message || tr('settingsFailed'));
          }
        });
      }}>
        <Field label={tr('replyLanguage')} hint={thread.shared ? tr('sharedLanguageHint') : tr('languageHint')}>
          <Select name="replyLocale" value={replyLocale || ''} disabled={busy}
            onChange={e => setReplyLocale(isLocale(e.target.value) ? e.target.value : null)}>
            <option value="">{tr('useDefault')}</option>
            <option value="en" lang="en">English</option>
            <option value="zh-CN" lang="zh-CN">简体中文</option>
            <option value="zh-HK" lang="zh-HK">繁體中文（香港）</option>
            <option value="zh-TW" lang="zh-TW">正體中文（台灣）</option>
          </Select>
        </Field>
        {error && <ErrorNote>{error}</ErrorNote>}
        <div className="button-row end">
          <Button variant="ghost" disabled={busy} onClick={onClose}>{tr('cancel')}</Button>
          <Button type="submit" busy={busy} disabled={replyLocale === thread.replyLocale}>{tr('save')}</Button>
        </div>
      </form>
    </Dialog>
  );
}

export function Chat({ drafts, defaultSpaceId }: { drafts: ChatDrafts; defaultSpaceId: string }) {
  const locale = getLocale();
  const [settingsId, setSettingsId] = useState('');
  const [threads, setThreads] = useState<ChatThread[]>([]);
  const { state, spaces, spaceName, openTask } = useApp();
  const writable = spaces.filter(s => s.id !== 'shared' && s.id !== 'guest' && canWriteSpace(state, s.id));
  const [sharedSpaces, setSharedSpaces] = useState<string[]>([]);
  const [chosenSpace, setChosenSpace] = useState(defaultSpaceId);
  const newSpaceId = writable.find(s => s.id === chosenSpace)?.id || writable[0]?.id;
  const canShare = !!newSpaceId && sharedSpaces.includes(newSpaceId);
  const [creating, setCreating] = useState(false);
  const [activeId, setActiveId] = useState('');
  const selection = useRef(drafts.activeId);
  const activeThread = threads.find(t => t.id === activeId);
  const listRequest = useRef<{ again: boolean } | null>(null);
  const messageRequest = useRef<{ again: boolean } | null>(null);
  const currentThread = useRef('');
  const [page, setPage] = useState<{ threadId: string; messages: ChatMessage[] } | null>(null);
  const messagesReady = !!activeThread && page?.threadId === activeId;
  const messages = messagesReady ? page.messages : [];
  const canWrite = messagesReady && activeThread.canWrite && writable.some(s => s.id === activeThread.spaceId);
  useSyncExternalStore(drafts.subscribe, drafts.snapshot);
  const draft = drafts.read(activeId);
  const { text, mode, images: pendingImages, sending, reading, newSession } = draft;
  const owner = !state.actor || state.actor.role === 'owner';
  const tasks = useMemo(() => new Map(state.tasks.map(task => [task.id, task])), [state.tasks]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [mobileRailOpen, setMobileRailOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const streamRef = useRef<HTMLDivElement | null>(null);
  const followLatest = useRef(true);
  const justSwitched = useRef(true);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const clientId = useMemo(() => getClientId(), []);
  const { onCompositionEnd, isImeConfirming } = useImeGuard();

  const loadThreads = useCallback(async (background = false) => {
    if (background && listRequest.current) {
      listRequest.current.again = true;
      return;
    }
    const id = listRequest.current = { again: false };
    try {
      const res = await request<{ threads: ChatThread[]; sharedSpaces: string[] }>('/chat/threads');
      if (listRequest.current !== id) return;
      const list = res.threads || [];
      setThreads(prev => sameData(prev, list) ? prev : list);
      setSharedSpaces(prev => sameData(prev, res.sharedSpaces || []) ? prev : res.sharedSpaces || []);
      const next = selection.current;
      selection.current = '';
      const fallback = list.find(t => !t.shared)?.id || '';
      setActiveId(current => list.some(t => t.id === (next || current)) ? next || current : fallback);
      if (!fallback && !next && !currentThread.current) setLoading(false);
    } catch (e: any) {
      if (listRequest.current !== id) return;
      if ([401, 403, 404].includes(e.status)) {
        setThreads([]);
        setActiveId('');
        setPage(null);
      }
      setError(e.message || tr('loadChatsFailed'));
      setLoading(false);
    } finally {
      if (listRequest.current === id) {
        listRequest.current = null;
        if (id.again) void loadThreads(true);
      }
    }
  }, []);

  const loadMessages = useCallback(async (threadId: string) => {
    if (!threadId || threadId !== currentThread.current) return;
    // Collapse bursts of updates into one trailing refresh. An earlier visit to the same
    // thread cannot finish a newer request or consume its pending refresh.
    if (messageRequest.current) {
      messageRequest.current.again = true;
      return;
    }
    const id = messageRequest.current = { again: false };
    try {
      const res = await request<{ threadId: string; messages: ChatMessage[] }>(`/chat/threads/${encodeURIComponent(threadId)}/messages`);
      if (messageRequest.current !== id) return;
      if (res.threadId !== threadId) throw new Error(tr('loadMessagesFailed'));
      setPage(prev => sameData(prev, res) ? prev : res);
      setError('');
    } catch (e: any) {
      if (messageRequest.current !== id) return;
      setPage(null);
      setSettingsId('');
      setError(e.message || tr('loadMessagesFailed'));
    } finally {
      if (messageRequest.current === id) {
        messageRequest.current = null;
        setLoading(false);
        if (id.again) void loadMessages(threadId);
      }
    }
  }, []);

  useEffect(() => {
    void loadThreads();
    const refresh = () => void loadThreads(true);
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      listRequest.current = null;
    };
  }, [loadThreads, locale]);

  useLayoutEffect(() => {
    currentThread.current = activeId;
    justSwitched.current = true;
    followLatest.current = true;
    setPage(null);
    setError('');
    setDragOver(false);
    setSettingsId('');
    if (!activeId) {
      setLoading(false);
      return;
    }
    drafts.activeId = activeId;
    setLoading(true);
    void loadMessages(activeId);
    return () => {
      currentThread.current = '';
      messageRequest.current = null;
    };
  }, [activeId, loadMessages, drafts]);

  // Refresh translated metadata without resetting the draft or scroll position.
  const previousLocale = useRef(locale);
  useLayoutEffect(() => {
    if (locale !== previousLocale.current && activeId) {
      messageRequest.current = null;
      void loadMessages(activeId);
    }
    previousLocale.current = locale;
  }, [locale, activeId, loadMessages]);

  // Scoped SSE stream for the active thread.
  useEffect(() => {
    if (!activeId) return;
    const es = new EventSource(`/api/chat/threads/${encodeURIComponent(activeId)}/stream`);
    let first = true;
    const onUpdate = (event: Event) => {
      // Skip the first confirmation only. A reconnect needs to catch up on missed events.
      const initial = first;
      first = false;
      if (initial && !(JSON.parse((event as MessageEvent).data).kinds || []).length) return;
      void loadMessages(activeId);
      void loadThreads(true);
    };
    es.addEventListener('update', onUpdate);
    es.onerror = () => void loadThreads(true);
    return () => {
      es.removeEventListener('update', onUpdate);
      es.close();
    };
  }, [activeId, loadMessages, loadThreads]);

  // Foreground presence heartbeat.
  useEffect(() => {
    if (!activeId || (state.actor && state.actor.role !== 'owner')) return;
    const beat = (active: boolean) => {
      void request('/chat/presence', 'POST', {
        clientId,
        active,
        view: 'chat',
        threadId: activeId,
      }).catch(() => {});
    };
    beat(!document.hidden);
    const timer = window.setInterval(() => beat(!document.hidden), 45_000);
    const onVis = () => beat(!document.hidden);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
      beat(false);
    };
  }, [activeId, clientId, state.actor?.role]);

  useLayoutEffect(() => {
    const stream = streamRef.current;
    if (!stream || !messagesReady || loading) return;
    if (followLatest.current) {
      stream.scrollTo({ top: stream.scrollHeight, behavior: justSwitched.current ? 'instant' : 'smooth' });
    }
    justSwitched.current = false;
  }, [page, messagesReady, loading]);

  // Auto-grow composer textarea.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [activeId, text, canWrite]);

  async function addFiles(fileList: FileList | File[] | null) {
    if (!fileList || !canWrite || draft.sending || draft.reading) return;
    const items = Array.from(fileList).filter(file => /^image\/(png|jpeg|webp|gif)$/.test(file.type));
    if (!items.length) return;
    if (pendingImages.length + items.length > MAX_IMAGES || items.some(file => file.size > 8 * 1024 * 1024)) {
      drafts.update(activeId, { error: tr('imageLimits') });
      return;
    }
    drafts.update(activeId, { reading: true, error: '' });
    try {
      const next = await Promise.all(items.map(file => new Promise<PendingImage>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve({ name: file.name || 'image.png', mime: file.type, dataUrl: String(reader.result) });
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      })));
      const current = drafts.read(activeId);
      if (!current.reading) return;
      const images = [...current.images, ...next];
      if (images.reduce((sum, img) => sum + img.dataUrl.length, 0) > MAX_IMAGE_DATA) {
        drafts.update(activeId, { reading: false, error: tr('combinedSize') });
        return;
      }
      drafts.update(activeId, { reading: false, images });
    } catch {
      if (drafts.read(activeId).reading) drafts.update(activeId, { reading: false, error: tr('readFailed') });
    }
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files: File[] = [];
    for (const item of Array.from(e.clipboardData?.items || [])) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length) {
      e.preventDefault();
      void addFiles(files);
    }
  }

  function handleDragOver(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    if (!dragOver) setDragOver(true);
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer?.files?.length) void addFiles(e.dataTransfer.files);
  }

  async function createThread(shared = false) {
    if (!newSpaceId || creating) return;
    setCreating(true);
    setError('');
    try {
      const res = await request<{ id: string }>('/chat/threads', 'POST', { spaceId: newSpaceId, shared });
      if (currentThread.current === activeId) {
        selection.current = res.id;
        setMobileRailOpen(false);
      }
      await loadThreads();
    } catch (e: any) {
      setError(e.message || tr('createFailed'));
    } finally {
      setCreating(false);
    }
  }

  async function togglePin(thread: ChatThread) {
    try {
      await request(`/chat/threads/${encodeURIComponent(thread.id)}`, 'PATCH', { pinned: !thread.pinned });
      await loadThreads();
    } catch (e: any) {
      setError(e.message || tr('pinFailed'));
    }
  }

  async function deleteThread(thread: ChatThread) {
    const id = thread.id;
    if (!confirm(thread.shared ? tr('confirmDeleteShared') : tr('confirmDelete'))) return;
    try {
      await request(`/chat/threads/${encodeURIComponent(id)}`, 'DELETE');
      drafts.remove(id);
      if (currentThread.current === id) setActiveId('');
      await loadThreads();
    } catch (e: any) {
      setError(e.message || tr('deleteFailed'));
    }
  }

  function selectThread(id: string) {
    selection.current = '';
    setActiveId(id);
    setMobileRailOpen(false);
  }

  async function send() {
    if (!canWrite || !activeThread) return;
    const payload = messagePayload(drafts.read(activeId), activeThread.spaceId);
    if (!payload) return;
    drafts.update(activeId, { sending: true, error: '' });
    try {
      await request(`/chat/threads/${encodeURIComponent(activeId)}/messages`, 'POST', payload);
    } catch (e: any) {
      drafts.finishSend(activeId, e.message || tr('sendFailed'));
      return;
    }
    drafts.finishSend(activeId);
    if (currentThread.current === activeId) {
      followLatest.current = true;
      textareaRef.current?.focus();
      void loadMessages(activeId);
    }
    if (currentThread.current) void loadThreads();
  }

  const canSend = canWrite && !!activeThread && !!messagePayload(draft, activeThread.spaceId);
  const spacePicker = writable.length > 1 && (
    <Select aria-label={tr('chatSpace')} value={newSpaceId} onChange={e => setChosenSpace(e.target.value)} disabled={creating}>
      {writable.map(space => <option key={space.id} value={space.id}>{space.name}</option>)}
    </Select>
  );
  const asideThread = useMemo(() => messagesReady
    ? { threadId: activeId, spaceId: activeThread.spaceId, shared: activeThread.shared, canWrite } : undefined,
    [messagesReady, activeId, activeThread?.spaceId, activeThread?.shared, canWrite]);
  const aside = useChatAside(state, asideThread);
  const shellClass = `chat-shell${railCollapsed ? ' is-rail-collapsed' : ''}${aside.docked ? ' has-aside' : ''}`;
  const railClass = `chat-rail${mobileRailOpen ? ' is-mobile-open' : ''}`;

  const toggleRail = () => {
    if (window.matchMedia('(max-width: 900px)').matches) {
      setRailCollapsed(false);
      setMobileRailOpen(v => !v);
    } else {
      setRailCollapsed(v => !v);
    }
  };

  return (
    <div className={shellClass} ref={aside.shellRef}>
      {mobileRailOpen && <div className="chat-rail-scrim" onClick={() => setMobileRailOpen(false)} />}

      {!railCollapsed && (
        <aside className={railClass} aria-label={tr('chatList')}>
          <div className="chat-rail-head">
            <span className="chat-rail-title">
              <MessageSquare size={15} />{tr('chat')}
            </span>
            <div className="chat-rail-actions">
              <button
                type="button"
                className="icon-btn"
                disabled={!newSpaceId || creating}
                title={tr('newPrivate')}
                aria-label={tr('newPrivate')}
                onClick={() => void createThread()}
              >
                <Plus size={16} />
              </button>
              <button
                type="button"
                className="icon-btn"
                title={tr('collapseChats')}
                aria-label={tr('collapseChats')}
                onClick={toggleRail}
              >
                <PanelLeftClose size={16} />
              </button>
            </div>
          </div>

          {spacePicker && (
            <label className="chat-space-picker">
              {tr('newChatSpace')}
              {spacePicker}
            </label>
          )}

          {canShare && (
            <button className="chat-rail-action" type="button" disabled={creating} onClick={() => void createThread(true)}>
              <Users size={14} />{tr('newShared')}
            </button>
          )}
          <div className="chat-thread-list">
            {threads.map(t => {
              const active = t.id === activeId;
              const saved = drafts.read(t.id);
              const hasDraft = saved.text || saved.images.length || saved.newSession;
              return (
                <div
                  key={t.id}
                  role="button"
                  tabIndex={0}
                  className={active ? 'chat-thread-item active' : 'chat-thread-item'}
                  onClick={() => selectThread(t.id)}
                  onKeyDown={e => {
                    if (e.currentTarget === e.target && (e.key === 'Enter' || e.key === ' ')) {
                      e.preventDefault();
                      selectThread(t.id);
                    }
                  }}
                >
                  <div className="chat-thread-body">
                    <div className="chat-thread-top">
                      {t.shared && <Users size={13} aria-label={tr('shared')} />}
                      <span className="chat-thread-name">{t.title}</span>
                      {hasDraft && !saved.sending && t.canWrite && <small className="chat-draft-mark">{tr('draft')}</small>}
                      {t.running > 0 && <span className="chat-thread-dot" title={tr('running', { count: t.running })} />}
                    </div>
                    <div className="chat-thread-preview">{spaceName(t.spaceId)} · {t.preview || tr('noMessages')}</div>
                  </div>
                  {t.canManage && (
                    <button type="button" className="chat-thread-pin" aria-pressed={t.pinned}
                      title={t.pinned ? tr('unpin') : tr('pin')} aria-label={t.pinned ? tr('unpin') : tr('pin')}
                      onClick={e => { e.stopPropagation(); void togglePin(t); }}>
                      {t.pinned ? <PinOff size={13} /> : <Pin size={13} />}
                    </button>
                  )}
                  {t.pinned && !t.canManage && <Pin size={13} aria-label={tr('pinned')} />}
                  {t.canManage && (
                    <button
                      type="button"
                      className="chat-thread-del"
                      disabled={saved.sending || saved.reading}
                      title={tr('deleteChat')}
                      aria-label={tr('deleteChat')}
                      onClick={e => { e.stopPropagation(); void deleteThread(t); }}
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </aside>
      )}

      <section className="chat-main">
        <header className="chat-header">
          <div className="chat-header-left">
            <button
              type="button"
              className="icon-btn"
              aria-label={tr('toggleChats')}
              title={tr('toggleChats')}
              onClick={toggleRail}
            >
              <PanelLeft size={16} />
            </button>
            <strong className="chat-header-title">{activeThread?.title || tr('chat')}</strong>
            {activeThread && <span className="badge">{spaceName(activeThread.spaceId)}</span>}
          </div>
          {(canWrite || aside.button) && <div className="chat-header-right">
            {canWrite && activeThread?.canManage && <button
              type="button"
              className="icon-btn"
              title={tr('chatSettings')}
              aria-label={tr('chatSettings')}
              onClick={() => setSettingsId(activeId)}
            >
              <Settings2 size={16} />
            </button>}
            {canWrite && <Select value={mode} disabled={sending} onChange={e => drafts.update(activeId, { mode: e.target.value as 'work' | 'qa' })} aria-label={tr('chatMode')}>
              <option value="work">{tr('workMode')}</option>
              <option value="qa">{tr('qaMode')}</option>
            </Select>}
            {canWrite && (!activeThread?.shared || activeThread.canManage) && <button
              type="button"
              className="btn btn-secondary btn-small"
              aria-pressed={newSession}
              disabled={sending}
              onClick={() => {
                drafts.update(activeId, { newSession: !newSession });
                textareaRef.current?.focus();
              }}
              title={tr('resetHint')}
            >
              <RotateCcw size={13} />{newSession ? tr('undoReset') : tr('resetContext')}
            </button>}
            {aside.button}
          </div>}
        </header>
        {activeThread?.shared && (
          <div className="chat-shared-note">
            <Users size={14} />{tr('sharedHint')}
          </div>
        )}

        {error && (
          <div className="chat-error-wrap">
            <ErrorNote>{error}</ErrorNote>
          </div>
        )}

        <div className="chat-stream" ref={streamRef} onScroll={({ currentTarget: el }) => {
          followLatest.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
        }}>
          {loading ? (
            <div className="chat-progress"><Loader2 size={15} className="spin" />{tr('loadingMessages')}</div>
          ) : !activeThread ? (
            <div className="chat-empty">
              <h3>{threads.length ? tr('chooseShared') : newSpaceId ? tr('startChat') : tr('noChats')}</h3>
              {threads.filter(t => t.shared).slice(0, 5).map(t => (
                <button key={t.id} className="chat-rail-action" type="button" onClick={() => selectThread(t.id)}>
                  <Users size={14} />{spaceName(t.spaceId)} · {t.title}
                </button>
              ))}
              {newSpaceId && <div className="chat-new-thread">
                {spacePicker}
                <Button busy={creating} onClick={() => void createThread()}>{tr('newPrivate')}</Button>
                {canShare && <Button busy={creating} onClick={() => void createThread(true)}>{tr('newShared')}</Button>}
              </div>}
            </div>
          ) : !messagesReady ? (
            <div className="chat-empty">
              <Button onClick={() => {
                setLoading(true);
                void loadMessages(activeId);
              }}>{tr('retry')}</Button>
            </div>
          ) : messages.length === 0 ? (
            <div className="chat-empty">
              <AgentAvatar size={46} name={brand.agent} online />
              <h3>{tr('startWith', { name: brand.agent })}</h3>
              <p>{tr('composerHint')}</p>
            </div>
          ) : (
            messages.map(m => {
              const userParts = m.userMessages?.length
                ? m.userMessages
                : (m.userText || m.images?.length ? [{ text: m.userText, images: m.images, created: m.created }] : []);
              const mine = m.userId === (state.actor?.userId || 'owner');
              const taskId = !activeThread.shared || owner || (mine && m.taskId && tasks.has(m.taskId)) ? m.taskId : null;
              const task = taskId ? tasks.get(taskId) : undefined;
              const waiting = owner && taskId && canWriteSpace(state, m.spaceId)
                ? m.questions?.filter(q => q.answer === null) || []
                : [];
              const live = ['queued', 'running'].includes(m.status);
              const showAgent = Boolean(m.assistantText || m.error || m.status !== 'complete' || waiting.length || (!activeThread.shared && userParts.length));
              const status = taskStatus(m.status);
              const label = m.status === 'awaiting_approval' ? tr('pendingOwner')
                : m.status === 'scheduled' && task?.next_wake ? tr('wakeAt', { time: formatTime(task.next_wake) })
                : status.label;

              return (
                <div key={m.id} className="chat-turn">
                  {userParts.map((part, idx) => (
                    <div key={idx} className={activeThread.shared && !mine ? 'chat-msg-row is-peer' : 'chat-msg-row is-user'}>
                      <div className="chat-bubble is-user">
                        {activeThread.shared && <div className="chat-sender">{m.senderName} · {mine ? tr('me') : m.userId}</div>}
                        {part.text && <div className="chat-user-text">{part.text}</div>}
                        {part.images?.length > 0 && (
                          <div className="chat-images">
                            {part.images.map((img, i) => (
                              <a key={i} href={img.url} target="_blank" rel="noopener noreferrer" className="chat-img-link">
                                <img src={img.url} alt={img.name} className="chat-img" loading="lazy" />
                              </a>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                  {showAgent && (
                    <div className="chat-msg-row is-agent">
                      <AgentAvatar size={28} name={brand.agent} />
                      <div className="chat-bubble is-agent">
                        {m.assistantText && <Markdown compact content={m.assistantText} />}
                        {!m.assistantText && !waiting.length && live && (
                          <div className="chat-progress">
                            <Loader2 size={14} className="spin" />
                            <span>
                              {m.debouncing
                                ? tr('merging')
                                : (m.progress || (m.status === 'queued' ? tr('queued') : tr('working')))}
                            </span>
                          </div>
                        )}
                        {m.error && <div className="chat-error-text">{m.error}</div>}
                        {taskId && waiting.map(q => (
                          <QuestionCard
                            key={q.id}
                            inDetail
                            question={{ ...q, task_id: taskId, body: q.question }}
                            onAnswered={() => void loadMessages(activeId)}
                          />
                        ))}
                        {(taskId || (!live && m.status !== 'complete')) && (
                          <div className="chat-turn-meta">
                            {!live && m.status !== 'complete' && <Badge tone={status.tone}>{label}</Badge>}
                            {live && m.assistantText && <Badge tone={status.tone}>{status.label}</Badge>}
                            {taskId && <button type="button" className="link" onClick={() => openTask(taskId)}>{tr('taskDetails')}</button>}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {canWrite ? <footer className="chat-composer-wrap">
          {draft.error && <ErrorNote>{draft.error}</ErrorNote>}
          {newSession && (
            <div className="chat-new-session" role="status">
              <RotateCcw size={14} />
              <span>{activeThread?.shared ? tr('sharedReset') : tr('privateReset')}</span>
              <button type="button" className="link" disabled={sending} onClick={() => drafts.update(activeId, { newSession: false })}>{tr('undo')}</button>
            </div>
          )}
          <div
            className={`chat-composer${dragOver ? ' is-dragover' : ''}`}
            onDragOver={handleDragOver}
            onDragLeave={() => setDragOver(false)}
            onDrop={handleDrop}
          >
            {pendingImages.length > 0 && (
              <div className="chat-attach-strip">
                {pendingImages.map((img, idx) => (
                  <div key={idx} className="chat-attach-thumb">
                    <img src={img.dataUrl} alt={img.name} />
                    <button
                      type="button"
                      className="chat-attach-remove"
                      aria-label={tr('removeImage')}
                      disabled={sending}
                      onClick={() => drafts.update(activeId, { images: pendingImages.filter((_, i) => i !== idx) })}
                    >
                      <X size={11} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <textarea
              ref={textareaRef}
              aria-label={tr('message')}
              value={text}
              readOnly={sending}
              maxLength={40000}
              onChange={e => drafts.update(activeId, { text: e.target.value, error: '' })}
              onCompositionEnd={onCompositionEnd}
              onPaste={handlePaste}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  if (isImeConfirming(e)) return;
                  e.preventDefault();
                  void send();
                }
              }}
              placeholder={activeThread?.shared ? tr('sharedPlaceholder', { space: spaceName(activeThread.spaceId) }) : tr('privatePlaceholder', { name: brand.agent })}
              rows={1}
            />
            <div className="chat-composer-bar">
              <div className="chat-composer-left">
                <input
                  key={activeId}
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  multiple
                  hidden
                  onChange={e => { void addFiles(e.target.files); e.target.value = ''; }}
                />
                <button
                  type="button"
                  disabled={sending || reading}
                  className="chat-attach-btn"
                  title={tr('attachImage')}
                  aria-label={tr('attachImage')}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <ImagePlus size={16} />
                </button>
                <span className="chat-composer-hint">{tr('keyboardHint')}</span>
              </div>
              <button
                type="button"
                className="chat-send-btn"
                aria-label={tr('send')}
                disabled={!canSend}
                onClick={() => void send()}
              >
                {sending || reading ? <Loader2 size={15} className="spin" /> : <ArrowUp size={16} strokeWidth={2.4} />}
              </button>
            </div>
          </div>
        </footer> : messagesReady && <footer className="chat-composer-wrap">{tr('chatReadOnly')}</footer>}
      </section>
      {aside.panel}
      {messagesReady && activeThread.canManage && settingsId === activeThread.id && (
        <ChatSettings key={settingsId} thread={activeThread} onClose={() => setSettingsId('')} onSaved={loadThreads} />
      )}
    </div>
  );
}

export default Chat;
