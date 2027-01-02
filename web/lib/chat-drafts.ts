export interface PendingImage {
  name: string;
  mime: string;
  dataUrl: string;
}

export interface ChatDraft {
  text: string;
  images: PendingImage[];
  mode: 'work' | 'qa';
  newSession: boolean;
  sending: boolean;
  reading: boolean;
  error: string;
}

const empty: ChatDraft = {
  text: '', images: [], mode: 'work', newSession: false, sending: false, reading: false, error: '',
};

export function messagePayload(draft: ChatDraft, spaceId: string) {
  const text = draft.text.trim();
  if (draft.sending || draft.reading || (!text && !draft.images.length)) return null;
  return { text, spaceId, mode: draft.mode, newSession: draft.newSession, images: draft.images };
}

// One instance per signed-in console. File reads and requests may finish after a route change.
// Each callback updates only its original thread, without rendering the rest of the dashboard.
export function createChatDrafts() {
  const drafts = new Map<string, ChatDraft>();
  const listeners = new Set<() => void>();
  let revision = 0;
  function notify() {
    revision++;
    listeners.forEach(listener => listener());
  }
  const read = (id: string) => drafts.get(id) || empty;
  function update(id: string, patch: Partial<ChatDraft>) {
    drafts.set(id, { ...read(id), ...patch });
    notify();
  }
  return {
    activeId: '',
    snapshot: () => revision,
    read,
    update,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    remove(id: string) {
      drafts.delete(id);
      notify();
    },
    finishSend(id: string, error = '') {
      if (!read(id).sending) return;
      update(id, error ? { sending: false, error } : { ...empty, mode: read(id).mode });
    },
  };
}

export type ChatDrafts = ReturnType<typeof createChatDrafts>;
