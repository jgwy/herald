import { createRef, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isDismissKey } from './ui';
import { PanelRight, X } from 'lucide-react';
import type { ChatAsideContext } from '../extensions';
import { ExtensionSlot, visibleSlots } from './ExtensionSlot';
import { createTranslator, getLocale } from '../i18n';
import catalog from '../locales/work';
import type { AppState } from '../types';

const tr = createTranslator(catalog);
// Measure the chat area after the dashboard navigation takes its share.
const DOCK_WIDTH = 244 + 480 + 288;

export function useChatAside(state: AppState, thread: ChatAsideContext | undefined) {
  const shellRef = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const drawer = useRef<HTMLDialogElement>(null);
  const locale = getLocale();
  const slots = useMemo(() => thread ? visibleSlots(state, 'chatAside', thread) : [], [state, thread, locale]);
  const storageKey = 'herald.web.chatAsideOpen.' + (state.actor?.userId || 'owner');
  const [docked, setDocked] = useState(false);
  const [expanded, setExpanded] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const enabled = slots.length > 0;
  const visible = enabled && !!thread && (docked ? expanded : drawerOpen);
  // A delayed callback from an unmounted slot must not close the next chat's panel.
  const closeButton = useMemo(() => createRef<HTMLButtonElement>(), [visible, thread?.threadId, docked]);

  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!enabled || !shell) return;
    try { setExpanded(localStorage.getItem(storageKey) !== '0'); }
    catch { setExpanded(true); }
    const resize = new ResizeObserver(([entry]) => setDocked(entry.contentRect.width >= DOCK_WIDTH));
    resize.observe(shell);
    return () => resize.disconnect();
  }, [enabled, storageKey]);

  // Compact layouts always start closed. Opening a drawer never changes the desktop preference.
  useLayoutEffect(() => { setDrawerOpen(false); }, [docked, enabled, storageKey, thread?.threadId]);
  useLayoutEffect(() => {
    const dialog = drawer.current;
    if (docked && document.activeElement === toggle.current) closeButton.current?.focus();
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, [closeButton, docked]);

  const setOpen = useCallback((open: boolean) => {
    if (!docked) setDrawerOpen(open);
    else {
      setExpanded(open);
      try { localStorage.setItem(storageKey, open ? '1' : '0'); } catch {}
    }
    if (!open) {
      drawer.current?.close();
      toggle.current?.focus();
    }
  }, [docked, storageKey]);
  const close = useCallback(() => {
    if (closeButton.current) setOpen(false);
  }, [closeButton, setOpen]);
  const count = useMemo(() => {
    if (!thread || visible) return 0;
    let total = 0;
    for (const slot of slots) {
      try {
        const value = slot.badge?.(state, thread) ?? 0;
        if (Number.isSafeInteger(value) && value > 0) total = Math.min(100, total + value);
      } catch { /* An invalid counter cannot hide a panel. */ }
    }
    return total;
  }, [slots, thread, state, visible]);
  const content = useMemo(() => visible && thread && (
    <div className="chat-aside" key={thread.threadId}>
      <header className="chat-rail-head">
        <span className="chat-rail-title">{tr('chatAside')}</span>
        <button type="button" className="icon-btn" ref={closeButton} aria-label={tr('closeChatAside')} onClick={close}>
          <X size={16} />
        </button>
      </header>
      <div className="chat-aside-body">
        {slots.map(({name, component: Slot}) => (
          <ExtensionSlot key={name} name={name}><Slot {...thread} onClose={close} /></ExtensionSlot>
        ))}
      </div>
    </div>
  ), [visible, thread, slots, close, locale]);
  const badge = count > 99 ? '99+' : String(count);
  const label = visible ? tr('closeChatAside') : tr('openChatAside');
  return {
    shellRef,
    docked: visible && docked,
    button: enabled && thread && (
      <button type="button" className="icon-btn chat-aside-toggle" ref={toggle} title={label} aria-label={label}
        aria-description={count ? tr('chatAsideCount', { count: badge }) : undefined}
        aria-expanded={visible} aria-controls={visible ? 'chat-aside' : undefined} onClick={() => setOpen(!visible)}>
        <PanelRight size={16} />
        {count > 0 && <span aria-hidden="true" className="chat-aside-count">{badge}</span>}
      </button>
    ),
    panel: visible && (docked ? (
      <aside id="chat-aside" aria-label={tr('chatAside')} onKeyDown={e => {
        if (isDismissKey(e.nativeEvent) && !(e.target as Element).closest('[role=dialog],dialog')) close();
      }}>{content}</aside>
    ) : (
      <dialog id="chat-aside" ref={drawer} aria-label={tr('chatAside')} onCancel={e => { e.preventDefault(); close(); }}
        onClick={e => { if (e.target === e.currentTarget) close(); }}>{content}</dialog>
    )),
  };
}
