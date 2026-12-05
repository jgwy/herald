import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Menu, X } from 'lucide-react';
import { api, setUnauthorizedHandler } from './api';
import { AppContext, useApp, type AppContextValue } from './context';
import { useAppState, useRoute } from './hooks';
import { connectionSummary, normalizeSpaces } from './scenes';
import { GLOBAL_PAGES, Sidebar } from './components/Sidebar';
import { NewTaskDialog } from './components/NewTaskDialog';
import { TaskDetail } from './components/TaskDetail';
import { Button, Dialog, Field, Loading, useBusy } from './components/ui';
import { Login } from './pages/Login';
import { setBrand } from './brand';
import { Overview } from './pages/Overview';
import { Tasks } from './pages/Tasks';
import { Scene } from './pages/Scene';
import { Usage } from './pages/Usage';
import { brand } from './brand';

// Pages that fetch their own data load as separate chunks.
const Knowledge = lazy(() => import('./pages/Knowledge'));
const Collab = lazy(() => import('./pages/Collab'));
const System = lazy(() => import('./pages/System'));

interface Toast {
  id: number;
  text: string;
  error?: boolean;
}

export function App() {
  const [auth, setAuth] = useState<{ initialized: boolean; authenticated: boolean; feishu?: boolean } | null>(null);
  const [authError, setAuthError] = useState('');

  useEffect(() => {
    setUnauthorizedHandler(() => setAuth(a => ({ initialized: true, authenticated: false, feishu: a?.feishu })));
    api.authStatus().then(a => { setBrand(a); setAuth(a); }).catch(e => setAuthError(e.message));
  }, []);

  if (!auth) return <div className="splash">{authError || `正在连接 ${brand.agent}…`}</div>;
  if (!auth.authenticated) {
    return <Login initialized={auth.initialized} feishu={!!auth.feishu} onDone={() => setAuth({ initialized: true, authenticated: true })} />;
  }
  return <Console onLogout={() => setAuth(a => ({ initialized: true, authenticated: false, feishu: a?.feishu }))} />;
}

function Console({ onLogout }: { onLogout: () => void }) {
  const { state, error, online, refresh } = useAppState(true);
  const [route, navigate] = useRoute();
  const [menuOpen, setMenuOpen] = useState(false);
  const [taskId, setTaskId] = useState<string | null>(null);
  const [newTaskFor, setNewTaskFor] = useState<string | null | undefined>(undefined);
  const [newScene, setNewScene] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastId = useRef(0);

  // Deep link: #/tasks/<id> opens that task.
  useEffect(() => {
    if (route.page === 'tasks' && route.id) setTaskId(route.id);
  }, [route.page, route.id]);

  useEffect(() => setMenuOpen(false), [route.page, route.id]);

  const toast = useCallback((text: string, isError = false) => {
    const id = ++toastId.current;
    setToasts(list => [...list, { id, text, error: isError }]);
    window.setTimeout(() => setToasts(list => list.filter(t => t.id !== id)), isError ? 8000 : 3500);
  }, []);

  const run = useCallback(async (action: () => Promise<unknown>, success?: string) => {
    try {
      await action();
      if (success) toast(success);
      void refresh();
      return true;
    } catch (e: any) {
      toast(e.message || '操作失败', true);
      return false;
    }
  }, [refresh, toast]);

  const context = useMemo<AppContextValue | null>(() => {
    if (!state) return null;
    const spaces = normalizeSpaces(state);
    const names = new Map(spaces.map(s => [s.id, s.name]));
    return {
      state,
      spaces,
      connections: connectionSummary(state, spaces),
      spaceName: id => (id ? names.get(id) || id : '—'),
      refresh,
      navigate,
      run,
      openTask: id => setTaskId(id),
      newTask: spaceId => setNewTaskFor(spaceId ?? null),
    };
  }, [state, refresh, navigate, run]);

  if (!context) {
    return <div className="splash">{error || '正在读取工作空间…'}</div>;
  }

  const closeTask = () => {
    setTaskId(null);
    if (route.page === 'tasks' && route.id) navigate('tasks');
  };

  const pageTitle = route.page === 'scene'
    ? context.spaceName(route.id)
    : GLOBAL_PAGES.find(p => p.id === route.page)?.label || '总览';

  return (
    <AppContext.Provider value={context}>
      <div className="layout">
        <Sidebar
          current={route.page}
          sceneId={route.id}
          open={menuOpen}
          online={online}
          onNavigate={(path: string) => { setMenuOpen(false); navigate(path); }}
          onNewScene={() => setNewScene(true)}
          onLogout={() => run(async () => { await api.logout(); onLogout(); })}
        />
        {menuOpen && <div className="scrim" onClick={() => setMenuOpen(false)} />}
        <main className="main">
          <header className="topbar">
            <button type="button" className="icon-btn" aria-label="菜单" onClick={() => setMenuOpen(!menuOpen)}>
              {menuOpen ? <X size={20} /> : <Menu size={20} />}
            </button>
            <strong>{pageTitle}</strong>
            <span className={online ? 'live live-on' : 'live'} />
          </header>
          {error && <div className="note note-bad page-note"><AlertCircle size={16} />{error}</div>}
          <div className="content">
            <Suspense fallback={<Loading />}>
              <Page page={route.page} id={route.id} />
            </Suspense>
          </div>
        </main>
      </div>

      {taskId && <TaskDetail taskId={taskId} onClose={closeTask} />}
      {newTaskFor !== undefined && <NewTaskDialog spaceId={newTaskFor ?? undefined} onClose={() => setNewTaskFor(undefined)} />}
      {newScene && <NewSceneDialog onClose={() => setNewScene(false)} />}

      <div className="toasts" aria-live="polite">
        {toasts.map(t => (
          <div key={t.id} className={t.error ? 'toast toast-error' : 'toast'}>
            {t.error ? <AlertCircle size={16} /> : <CheckCircle2 size={16} />}
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </AppContext.Provider>
  );
}

function Page({ page, id }: { page: string; id?: string }) {
  switch (page) {
    case 'tasks': return <Tasks />;
    case 'knowledge': return <Knowledge key={id || 'all'} initialSpace={id} />;
    case 'collab': return <Collab />;
    case 'usage': return <Usage />;
    case 'system': return <System />;
    case 'scene': return <Scene id={id} />;
    default: return <Overview />;
  }
}

function NewSceneDialog({ onClose }: { onClose: () => void }) {
  const { state, run, navigate } = useApp();
  // The server lists the chat platforms a scene can be built on (every loaded channel with scenes.primary).
  const platforms = state?.platforms ?? [];
  const [busy, wrap] = useBusy();
  return (
    <Dialog title="新建公司场景" onClose={onClose}>
      <form
        className="form"
        onSubmit={e => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const platform = String(f.get('platform') || '');
          void wrap(async () => {
            let id = '';
            const ok = await run(async () => { id = (await api.createSpace(String(f.get('name')), platform)).id; }, '场景已创建');
            if (ok) {
              onClose();
              if (id) navigate('scene/' + id);
            }
          });
        }}
      >
        <p className="muted">公司场景有独立的资料、上下文和执行环境。创建后在场景页配置机器人。</p>
        <Field label="名称"><input name="name" required maxLength={60} autoFocus /></Field>
        {platforms.length ? (
          <Field label="聊天平台" hint="决定这个场景用哪种机器人，创建后不可更改。">
            <select name="platform" defaultValue={platforms[0].id}>
              {platforms.map(p => <option key={p.id} value={p.id} title={p.description}>{p.label}</option>)}
            </select>
          </Field>
        ) : (
          <p className="muted">服务端没有加载可以建场景的聊天通道（channels/ 下 scenes.primary 的通道）。</p>
        )}
        <div className="button-row end">
          <Button variant="ghost" onClick={onClose}>取消</Button>
          <Button type="submit" busy={busy} disabled={!platforms.length}>创建</Button>
        </div>
      </form>
    </Dialog>
  );
}
