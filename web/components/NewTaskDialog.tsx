import { ArrowRight } from 'lucide-react';
import { api } from '../api';
import { useApp } from '../context';
import { Button, Dialog, Field, useBusy } from './ui';

export function NewTaskDialog({ spaceId, onClose }: { spaceId?: string; onClose: () => void }) {
  const { spaces, run, openTask } = useApp();
  const [busy, wrap] = useBusy();
  const runnable = spaces.filter(s => s.kind !== 'shared');
  const initial = runnable.some(s => s.id === spaceId) ? spaceId : runnable[0]?.id;
  return (
    <Dialog title="新建任务" onClose={onClose}>
      <form
        className="form"
        onSubmit={e => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const body = {
            spaceId: String(f.get('spaceId')),
            title: String(f.get('title')),
            prompt: String(f.get('prompt')),
            mode: f.get('mode') === 'qa' ? ('qa' as const) : ('work' as const),
          };
          void wrap(async () => {
            let id = '';
            const ok = await run(async () => {
              id = (await api.createTask(body)).id;
            }, '任务已提交');
            if (ok) {
              onClose();
              if (id) openTask(id);
            }
          });
        }}
      >
        <Field label="场景" hint="任务只能读取该场景、共同知识和你授权的资料。">
          <select name="spaceId" defaultValue={initial}>
            {runnable.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </Field>
        <Field label="标题">
          <input name="title" required maxLength={150} autoFocus />
        </Field>
        <Field label="要做什么" hint="写清目标、背景和交付要求。">
          <textarea name="prompt" rows={7} required maxLength={60000} />
        </Field>
        <Field label="方式" hint="发布上线、扩大权限等操作仍会先请你批准。">
          <select name="mode" defaultValue="work">
            <option value="work">开展工作（可在授权范围内修改）</option>
            <option value="qa">只读问答</option>
          </select>
        </Field>
        <div className="button-row end">
          <Button variant="ghost" onClick={onClose}>取消</Button>
          <Button type="submit" busy={busy}>提交任务<ArrowRight size={15} /></Button>
        </div>
      </form>
    </Dialog>
  );
}
