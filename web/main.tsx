import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './style.css';

// Errors in the dashboard reach the service's events (POST /api/client-log; at most a few per page load), so a broken
// page is visible without the owner's browser console.
let reported = 0;
function report(message: string, stack = '') {
  if (reported++ >= 5) return;
  void fetch('/api/client-log', { method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
    body: JSON.stringify({ message: message.slice(0, 500), stack: stack.slice(0, 2000), page: location.hash.slice(0, 200) }) }).catch(() => {});
}
window.addEventListener('error', e => report(String(e.message || 'error'), String(e.error?.stack || '')));
window.addEventListener('unhandledrejection', e => report('unhandled: ' + String(e.reason?.message || e.reason), String(e.reason?.stack || '')));

async function start() {
  // Dev-only fake backend: `VITE_MOCK=1 npx vite`. Dropped from production builds.
  if (import.meta.env.DEV && import.meta.env.VITE_MOCK === '1') {
    const { installMock } = await import('./dev/mock');
    installMock();
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void start();
