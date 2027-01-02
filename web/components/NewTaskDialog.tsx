import { useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { api } from '../api';
import { useApp, canWrite } from '../context';
import { Button, Checkbox, Dialog, Field, useBusy, Select } from './ui';
import { createTranslator } from '../i18n';
import catalog from '../locales/work';

const tr = createTranslator(catalog);

export function NewTaskDialog({ spaceId, onClose }: { spaceId?: string; onClose: () => void }) {
  const { state, spaces, run, openTask } = useApp();
  const [busy, wrap] = useBusy();
  const runnable = spaces.filter(s => s.kind !== 'shared' && canWrite(state, s.id));
  const initial = runnable.some(s => s.id === spaceId) ? spaceId : runnable[0]?.id;
  const [selected, setSelected] = useState(initial);
  const canMute = state.actor?.role === 'owner' && state.actor.adminView && state.preferences?.dashboardCompleteNotice !== false;
  const waiting = state.actor && state.actor.role !== 'owner' && runnable.find(s => s.id === selected)?.webAdmission !== 'delegated';
  return (
    <Dialog title={tr('newTask')} onClose={onClose}>
      <form
        className="form"
        onSubmit={e => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const body = {
            spaceId: String(f.get('spaceId')),
            title: String(f.get('title')),
            prompt: String(f.get('prompt')),
            ...(canMute && f.has('silent') ? { silent: true } : {}),
            mode: f.get('mode') === 'qa' ? ('qa' as const) : ('work' as const),
          };
          void wrap(async () => {
            let id = '';
            const ok = await run(async () => {
              id = (await api.createTask(body)).id;
            }, tr('taskSubmitted'));
            if (ok) {
              onClose();
              if (id) openTask(id);
            }
          });
        }}
      >
        {waiting && (
          <p className="muted small">{tr('approvalHint')}</p>
        )}
        <Field label={tr('space')} hint={tr('spaceHint')}>
          <Select name="spaceId" value={selected} onChange={e => setSelected(e.target.value)}>
            {runnable.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </Select>
        </Field>
        <Field label={tr('title')}>
          <input name="title" required maxLength={150} autoFocus />
        </Field>
        <Field label={tr('taskPrompt')} hint={tr('promptHint')}>
          <textarea name="prompt" rows={7} required maxLength={60000} />
        </Field>
        <Field label={tr('mode')} hint={tr('modeHint')}>
          <Select name="mode" defaultValue="work">
            <option value="work">{tr('workOption')}</option>
            <option value="qa">{tr('readOnly')}</option>
          </Select>
        </Field>
        {canMute && <Checkbox name="silent" label={tr('muteCompletion')} hint={tr('muteCompletionHint')} />}
        <div className="button-row end">
          <Button variant="ghost" onClick={onClose}>{tr('cancel')}</Button>
          <Button type="submit" busy={busy}>{tr('submitTask')}<ArrowRight size={15} /></Button>
        </div>
      </form>
    </Dialog>
  );
}
