import { Component, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import { AlertCircle, CheckCircle2, Menu, X } from 'lucide-react';
import {initializeLanguage,useLocale} from './i18n';
import {tr} from './lib/shell-text';
import { api, setUnauthorizedHandler } from './api';
import { brand, initSavedTheme, setBrand } from './brand';
import { AppContext, useApp, hasAdminView, type AppContextValue } from './context';
import { useAppState, useRoute } from './hooks';
import { readTaskView, taskSearch } from './lib/task-view';
import { createChatDrafts, type ChatDrafts } from './lib/chat-drafts';
import { connectionSummary, normalizeSpaces } from './scenes';
import { GLOBAL_PAGES, Sidebar } from './components/Sidebar';
import { NewTaskDialog } from './components/NewTaskDialog';
import { TaskDetail } from './components/TaskDetail';
import { Button, Dialog, Field, Loading, useBusy, Select } from './components/ui';
import { Login } from './pages/Login';
import { Overview } from './pages/Overview';
import { Tasks } from './pages/Tasks';
import { Scene } from './pages/Scene';
import { Usage } from './pages/Usage';
import { applyExtensionTheme, extensionAuth, extensionNavOverrides, extensionPages, extensionShell, type ShellRoute } from './extensions';
import { renderSlots } from './components/ExtensionSlot';

// Lazy-loaded heavy pages.
const Chat = lazy(() => import('./pages/Chat'));
const Knowledge = lazy(() => import('./pages/Knowledge'));
const Collab = lazy(() => import('./pages/Collab'));
const System = lazy(() => import('./pages/System'));
const Users = lazy(() => import('./pages/Users'));
const SettingsShell = lazy(() => import('./pages/SettingsShell'));

type AuthState = Awaited<ReturnType<typeof api.authStatus>>;

interface Toast {
  id: number;
  text: string;
  error?: boolean;
}

export function App() {
  const locale = useLocale();
  useEffect(()=>{ document.documentElement.lang=locale; document.title=brand.agent+' · '+tr('dashboard'); },[locale]);
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [authError, setAuthError] = useState('');
  const authAttempt = useRef(0);

  const refreshAuth = useCallback(() => {
    const attempt = ++authAttempt.current;
    setAuthError('');
    setAuth(null);
    api.authStatus()
      .then(a => {
        if (attempt !== authAttempt.current) return;
        if (!a || typeof a.authenticated !== 'boolean' || typeof a.initialized !== 'boolean') {
          throw new Error(tr('badAuth'));
        }
        initializeLanguage(a);
        setBrand(a);
        setAuth(a);
      })
      .catch(e => {
        if (attempt === authAttempt.current) setAuthError(e.message || tr('unreachable'));
      });
  }, []);

  useEffect(() => {
    initSavedTheme();
    setUnauthorizedHandler(refreshAuth);
    refreshAuth();
  }, [refreshAuth]);

  if (authError) {
    return (
      <div className="login">
        <div className="login-card">
          <h1>{tr('loginFailed')}</h1>
          <p className="muted" role="alert">{authError}</p>
          <Button onClick={refreshAuth}>{tr('reconnect')}</Button>
        </div>
      </div>
    );
  }
  if (!auth) return <div className="splash" role="status">{tr('connecting',{agent:brand.agent})}</div>;
  if (!auth.authenticated) {
    const CustomLogin = auth.initialized && !auth.pendingClaim && extensionAuth(null, auth.loginExtensions).loginPage;
    if (CustomLogin) {
      return (
        <CustomLogin
          initialized={auth.initialized}
          feishu={!!auth.feishu}
          onDone={refreshAuth}
        />
      );
    }
    return (
      <Login
        initialized={auth.initialized}
        feishu={!!auth.feishu}
        mode={auth.mode || 'personal'}
        providers={auth.providers || []}
        pendingClaim={auth.pendingClaim}
        passwordlessOwner={auth.passwordlessOwner}
        loginExtensions={auth.loginExtensions}
        onDone={refreshAuth}
      />
    );
  }
  return <Console auth={auth} onLogout={refreshAuth} />;
}

function Console({ auth, onLogout }: { auth: AuthState; onLogout: () => void }) {
  const locale=useLocale();
  const { state, error, online, refresh } = useAppState(true);
  const [route, go] = useRoute();
  const lastTaskSearch = useRef('');
  const navigate = useCallback((path: string) => {
    if (route.page === 'tasks') lastTaskSearch.current = taskSearch(readTaskView(window.location.hash));
    go(path === 'tasks' ? path + lastTaskSearch.current : path);
  }, [go, route.page]);
  const [menuOpen, setMenuOpen] = useState(false);
  const chatDrafts = useMemo(createChatDrafts, [state?.actor?.userId]);
  const [overlayTask, setOverlayTask] = useState<string | null>(null);
  const taskId = route.page === 'tasks' ? route.id : overlayTask;
  const openedFromList = useRef(false);
  const [newTaskFor, setNewTaskFor] = useState<string | null | undefined>(undefined);
  const [newScene, setNewScene] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastId = useRef(0);

  useEffect(() => {
    setOverlayTask(null);
    if (route.page !== 'tasks' || !route.id) openedFromList.current = false;
  }, [route.page, route.id]);

  useEffect(() => setMenuOpen(false), [route.page, route.id, route.query]);

  useEffect(() => {
    if (!state) return;
    return applyExtensionTheme(state);
  }, [state,locale]);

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
      toast(e.message || tr('failed'), true);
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
      openTask: id => {
        if (route.page !== 'tasks') return setOverlayTask(id);
        openedFromList.current = !route.id;
        navigate('tasks/' + encodeURIComponent(id) + taskSearch(readTaskView(window.location.hash)));
      },
      newTask: spaceId => setNewTaskFor(spaceId ?? null),
    };
  }, [state, refresh, navigate, run, route.page, route.id,locale]);

  if (!context) {
    return <div className="splash">{error || tr('reading')}</div>;
  }

  const closeTask = () => {
    if (route.page !== 'tasks') return setOverlayTask(null);
    if (openedFromList.current) window.history.back();
    else navigate('tasks');
  };

  const canManageUsers = Boolean(
    hasAdminView(context.state) && auth.mode === 'team'
    && (auth.actor?.isOwner || auth.actor?.role === 'owner' || auth.actor?.role === 'admin'),
  );

  const navOverrides = extensionNavOverrides(context.state);
  const extPages = extensionPages(context.state);
  const requested = route.page || navOverrides.defaultPage || 'overview';
  const known = requested === 'scene' || GLOBAL_PAGES.some(p => p.id === requested);
  const restricted = (requested === 'users' && !canManageUsers)
    || (!hasAdminView(context.state) && ['settings', 'system', 'usage', 'collab'].includes(requested));
  const extPage = restricted ? undefined : extPages.find(p => p.id === requested)
    ?? (!known ? extPages.find(p => p.id === navOverrides.defaultPage) : undefined);
  const activePage = extPage?.id ?? (known && !restricted ? requested : 'overview');
  const isFallbackRoute = restricted || activePage !== requested;
  const activeRouteId = isFallbackRoute ? undefined : route.id;
  const activeQuery = isFallbackRoute || !route.page ? undefined : route.query;
  const topbarRight = renderSlots(context.state, 'topbarRight', {});
  const isBleed = extPage?.fullBleed ?? (activePage === 'chat' || activePage === 'settings');
  const pageTitle = activePage === 'scene'
    ? context.spaceName(route.id)
    : navOverrides.rename[activePage]
      || extPage?.label
      || GLOBAL_PAGES.find(p => p.id === activePage)?.label
      || tr('overview');

  const handleLogout = async () => {
    try {
      await api.logout();
      onLogout();
    } catch (e: any) {
      toast(e.message || tr('logoutFailed'), true);
    }
  };

  const pageContent = (
    <PageErrorBoundary key={activePage === 'tasks' ? activePage : `${activePage}:${activeRouteId || ''}`} page={activePage}>
      <Suspense fallback={<div style={{ padding: 24 }}><Loading /></div>}>
        {extPage ? <extPage.component id={activeRouteId} /> : <Page
          chatDrafts={chatDrafts}
          page={activePage}
          id={activeRouteId}
          online={online}
          canManageUsers={canManageUsers}
          onLogout={handleLogout}
        />}
      </Suspense>
    </PageErrorBoundary>
  );

  const renderDefaultShell = () => (
    <div className="layout">
      <Sidebar
        current={activePage}
        sceneId={activeRouteId}
        open={menuOpen}
        online={online}
        canManageUsers={canManageUsers}
        onNavigate={(path: string) => { setMenuOpen(false); navigate(path); }}
        onNewScene={() => setNewScene(true)}
        onLogout={handleLogout}
      />
      {menuOpen && <div className="scrim" onClick={() => setMenuOpen(false)} />}
      <main className={isBleed ? 'main main-locked' : 'main'}>
        <header className="topbar">
          <button type="button" className="icon-btn" aria-label={tr('menu')} aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}>
            {menuOpen ? <X size={20} /> : <Menu size={20} />}
          </button>
          <strong>{pageTitle}</strong>
          {topbarRight.length > 0 && <div className="topbar-right">{topbarRight}</div>}
          <span className={online ? 'live live-on' : 'live'} />
        </header>
        {error && <div className="note note-bad page-note"><AlertCircle size={16} />{error}</div>}
        <div className={isBleed ? 'content content-bleed' : 'content'}>
          {pageContent}
        </div>
      </main>
    </div>
  );

  const CustomShell = extensionShell(context.state);
  const shellRoute: ShellRoute = { page: activePage, id: activeRouteId, query: activeQuery };

  return (
    <AppContext.Provider value={context}>
      {CustomShell ? (
        <ShellErrorBoundary fallback={renderDefaultShell}>
          <CustomShell
            state={context.state}
            route={shellRoute}
            navigate={navigate}
            content={pageContent}
            defaultShell={renderDefaultShell}
          />
        </ShellErrorBoundary>
      ) : renderDefaultShell()}

      {taskId && <TaskDetail key={taskId} taskId={taskId} onClose={closeTask} />}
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

class ShellErrorBoundary extends Component<{ fallback: () => ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    fetch('/api/client-log', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        page: 'extension-shell',
        message: String(error?.message || error),
        stack: String(info?.componentStack || error?.stack || ''),
      }),
    }).catch(() => {});
  }

  render() {
    if (this.state.failed) return this.props.fallback();
    return this.props.children;
  }
}

class PageErrorBoundary extends Component<{ page: string; children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    fetch('/api/client-log', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        page: this.props.page,
        message: String(error?.message || error),
        stack: String(info?.componentStack || error?.stack || ''),
      }),
    }).catch(() => {});
  }

  render() {
    if (this.state.error) {
      return (
        <div className="card" role="alert" style={{ margin: 20 }}>
          <div className="card-body">
            <h3>{tr('renderError')}</h3>
            <p className="muted small">{String(this.state.error.message || this.state.error)}</p>
            <div className="button-row">
              <Button variant="secondary" onClick={() => this.setState({ error: null })}>{tr('retry')}</Button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function Page({
  chatDrafts,
  page,
  id,
  online,
  canManageUsers,
  onLogout,
}: {
  page: string;
  chatDrafts: ChatDrafts;
  id?: string;
  online: boolean;
  canManageUsers: boolean;
  onLogout: () => void;
}) {
  const { spaces, navigate, state } = useApp();
  switch (page) {
    case 'chat': {
      const { actor } = state;
      const scope = JSON.stringify([actor?.userId, actor?.role, spaces.map(s => s.id).sort(), actor?.writableSpaces.slice().sort()]);
      return <Chat key={scope} drafts={chatDrafts} defaultSpaceId={spaces[0]?.id || 'private'} />;
    }
    case 'settings':
      return (
        <SettingsShell
          activeKey={id || 'appearance'}
          online={online}
          canManageUsers={canManageUsers}
          onSelect={k => navigate(`settings/${encodeURIComponent(k)}`)}
          onBack={() => navigate('chat')}
          onLogout={onLogout}
        />
      );
    case 'users':
      return <Users spaces={spaces} />;
    case 'tasks':
      return <Tasks />;
    case 'knowledge':
      return <Knowledge key={id || 'all'} initialSpace={id} />;
    case 'collab':
      return <Collab />;
    case 'usage':
      return <Usage />;
    case 'system':
      return <System section={id as any} />;
    case 'scene':
      return <Scene id={id} />;
    case 'overview':
    default:
      return <Overview />;
  }
}

function NewSceneDialog({ onClose }: { onClose: () => void }) {
  const { state, run, navigate } = useApp();
  const platforms = state?.platforms ?? [];
  const [busy, wrap] = useBusy();
  return (
    <Dialog title={tr('newSpace')} onClose={onClose}>
      <form
        className="form"
        onSubmit={e => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const platform = String(f.get('platform') || '');
          void wrap(async () => {
            let id = '';
            const ok = await run(async () => { id = (await api.createSpace(String(f.get('name')), platform)).id; }, tr('created'));
            if (ok) {
              onClose();
              if (id) navigate('scene/' + id);
            }
          });
        }}
      >
        <p className="muted">{tr('newHint')}</p>
        <Field label={tr('name')}><input name="name" required maxLength={60} autoFocus /></Field>
        {platforms.length ? (
          <Field label={tr('platform')} hint={tr('platformHint')}>
            <Select name="platform" defaultValue={platforms[0].id}>
              {platforms.map(p => <option key={p.id} value={p.id} title={p.description}>{p.label}</option>)}
            </Select>
          </Field>
        ) : (
          <p className="muted">{tr('none')}</p>
        )}
        <div className="button-row end">
          <Button variant="ghost" onClick={onClose}>{tr('cancel')}</Button>
          <Button type="submit" busy={busy} disabled={!platforms.length}>{tr('create')}</Button>
        </div>
      </form>
    </Dialog>
  );
}
