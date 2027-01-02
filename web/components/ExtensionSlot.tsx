import { Component, Suspense, type ReactNode } from 'react';
import { loadedExtensions, type SlotProps, type SlotDescriptor } from '../extensions';
import { tr } from '../lib/shell-text';
import type { AppState } from '../types';

/** The shell and other extensions stay mounted while one slot loads or fails. */
export class ExtensionSlot extends Component<{ name: string; children: ReactNode }> {
  state = { failed: false, reload: false };
  static getDerivedStateFromError(error: unknown) {
    // React.lazy caches rejected imports. Offer an explicit reload for a stale chunk.
    const reload = error instanceof Error && /dynamically imported module|module script|loading chunk|importing a module/i.test(error.message);
    return { failed: true, reload };
  }

  render() {
    if (this.state.failed) {
      return (
        <span role="alert" className="small">
          {tr('slotError', { name: this.props.name })}{' '}
          {this.state.reload
            ? <button type="button" className="link" onClick={() => {
                if (window.confirm(tr('slotReloadConfirm'))) window.location.reload();
              }}>{tr('slotReload')}</button>
            : <button type="button" className="link" onClick={() => this.setState({ failed: false })}>{tr('retry')}</button>}
        </span>
      );
    }
    return (
      <Suspense fallback={<span className="small muted" role="status">{tr('slotLoading')}</span>}>
        {this.props.children}
      </Suspense>
    );
  }
}

function isDescriptor<K extends keyof SlotProps>(slot: unknown): slot is SlotDescriptor<K> {
  return !!slot && typeof slot === 'object' && 'component' in slot;
}

export function visibleSlots<K extends keyof SlotProps>(state: AppState, key: K, context: Omit<SlotProps[K], 'onClose'>) {
  return loadedExtensions(state).flatMap(([name, web]) => {
    try {
      const slot = web.slots?.[key];
      if (!slot) return [];
      const spec: SlotDescriptor<K> = isDescriptor<K>(slot) ? slot : { component: slot };
      if (!spec.component || (spec.visible !== undefined && spec.visible(state, context) !== true)) return [];
      return [{ name, component: spec.component, badge: spec.badge }];
    } catch {
      return [];
    }
  });
}

export function renderSlots<K extends Exclude<keyof SlotProps, 'chatAside'>>(state: AppState, key: K, props: SlotProps[K]) {
  return visibleSlots(state, key, props).map(({ name, component: Slot }) => (
    <ExtensionSlot key={`${state.actor?.userId}:${name}`} name={name}><Slot {...props} /></ExtensionSlot>
  ));
}
