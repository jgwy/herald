import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import type { AppState } from './types';

// ---------------------------------------------------------------- routing
// Hash routes keep reload/back working without server changes:
//   #/overview  #/tasks  #/tasks/<id>  #/knowledge  #/collab  #/usage  #/system  #/scene/<id>

export interface Route {
  page: string;
  id?: string;
}

function parseHash(): Route {
  // A '?key=value' tail (e.g. #/tasks?space=guest) is for the page to read; it is not part of the page name or id.
  const [page, ...rest] = window.location.hash.replace(/^#\/?/, '').split('?')[0].split('/');
  return { page: page || 'overview', id: rest.length ? decodeURIComponent(rest.join('/')) : undefined };
}

export function useRoute(): [Route, (path: string) => void] {
  const [route, setRoute] = useState(parseHash);
  useEffect(() => {
    const onChange = () => setRoute(parseHash());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  const navigate = useCallback((path: string) => {
    window.location.hash = '#/' + path.replace(/^\//, '');
  }, []);
  return [route, navigate];
}

// ---------------------------------------------------------------- live state
// One /api/state fetch, then refetch when the server pushes an `update` on /api/events.
// Bursts of updates are coalesced, and nothing is fetched while the tab is hidden.

export function useAppState(enabled: boolean) {
  const [state, setState] = useState<AppState | null>(null);
  const [error, setError] = useState('');
  const [online, setOnline] = useState(true);
  const timer = useRef<number | undefined>(undefined);
  const inFlight = useRef(false);
  const again = useRef(false);
  const stale = useRef(false);

  const load = useCallback(async () => {
    if (inFlight.current) {
      again.current = true;
      return;
    }
    inFlight.current = true;
    try {
      setState(await api.state());
      setError('');
    } catch (e: any) {
      setError(e.message);
    } finally {
      inFlight.current = false;
      if (again.current) {
        again.current = false;
        void load();
      }
    }
  }, []);

  const schedule = useCallback(() => {
    if (document.hidden) {
      stale.current = true;
      return;
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(load, 300);
  }, [load]);

  useEffect(() => {
    if (!enabled) return;
    void load();
    // EventSource gives up for good on a non-200 answer (502 while the service restarts, 401 once the session expired),
    // which left an open dashboard frozen until a manual reload. Reconnect ourselves; reloading the state also sends an
    // expired session back to the login page.
    let source: EventSource | null = null;
    let retry = 0, closed = false, opened = false;
    const connect = () => {
      if (closed) return;
      source = new EventSource('/api/events');
      source.addEventListener('update', schedule);
      source.onopen = () => { setOnline(true); if (opened) void load(); opened = true; };
      source.onerror = () => {
        setOnline(false);
        if (source?.readyState === EventSource.CLOSED) {
          source.close();
          window.clearTimeout(retry);
          retry = window.setTimeout(() => { void load(); connect(); }, 3000);
        }
      };
    };
    connect();
    const onVisible = () => {
      if (!document.hidden && stale.current) {
        stale.current = false;
        void load();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      closed = true;
      window.clearTimeout(retry);
      source?.close();
      window.clearTimeout(timer.current);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled, load, schedule]);

  return { state, error, online, refresh: load };
}

// ---------------------------------------------------------------- async data for lazy views

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let current = true;
    setLoading(true);
    fn()
      .then(value => {
        if (current) {
          setData(value);
          setError('');
        }
      })
      .catch(e => current && setError(e.message))
      .finally(() => current && setLoading(false));
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  const reload = useCallback(() => setTick(t => t + 1), []);
  return { data, setData, error, loading, reload };
}
