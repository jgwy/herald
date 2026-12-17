// The hand-over record a task resumes from (any harness), and its checkpoints. Which harness runs a task: harness.ts.
import {db, now, root} from '../store.ts';
import {existsSync, readFileSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {continuityExtras} from '../extensions.ts';
import {disclosable, ownerSeat} from '../access/index.ts';

export function sessionKey(t: any) {
 const origin = JSON.parse(t.origin);
 return origin.chatId
  ? JSON.stringify([t.space_id, origin.platform, origin.appId, origin.chatId, origin.isPrivate, origin.globalGroup, t.mode])
  : t.id;
}

export function saveCheckpoint(taskId: string, executor: string, kind: string, text: string) {
 if (!text) return;
 db.prepare('INSERT INTO checkpoints(task_id,executor,kind,text,created) VALUES(?,?,?,?,?)').run(taskId, executor, kind, text.slice(0, 30000), now());
}

/** What a (re)started task needs to continue: its own records, operations, earlier turns of the conversation and what
 *  extensions add (e.g. its cloud jobs). */
export function continuity(t: any, sessionKey: string) {
 const records = db.prepare('SELECT id,executor,kind,substr(text,1,500) preview,created FROM checkpoints WHERE task_id=? ORDER BY id DESC LIMIT 40').all(t.id).reverse();
 const operations = db.prepare('SELECT id,tool,status FROM operations WHERE task_id=?').all(t.id);
 const base = String(t.session_key || '').replace(/-r\d+$/, '').replace(/-g\d+$/, '');
 const origin = JSON.parse(t.origin || '{}');
 // Earlier turns in the same conversation; for groups only those whose content was fit for the group.
 const earlier = base
  ? db.prepare(`SELECT title,substr(result,1,1500) result,status,executor,taint,origin,created FROM tasks
     WHERE space_id=? AND session_key LIKE ? AND id!=? AND mode!='distill'
       AND (? OR coalesce(json_extract(origin,'$.test'),0)=0) ORDER BY created DESC LIMIT 8`).all(t.space_id, base + '%', t.id, origin.test ? 1 : 0) as any[]
  : [];
 const previous = earlier.filter(p => ownerSeat(origin) || disclosable(p, origin)).map(({taint, origin, ...p}: any) => p);

 const file = join(root, 'spaces', t.space_id, 'sessions', sessionKey, 'continuity.json');
 mkdirSync(join(file, '..'), {recursive: true, mode: 0o750});
 let recent: any = {};
 if (existsSync(file)) {
  try { recent = JSON.parse(readFileSync(file, 'utf8')); } catch { recent = {notice: '旧交接文件无法解析，使用数据库记录恢复'}; }
 }
 return {
  taskId: t.id,
  goal: t.prompt,
  previousExecutor: previous[0]?.executor || null,
  lastResult: t.result?.slice(0, 2000),
  records,
  operations,
  conversation: previous,
  latestHandoff: {
   goal: recent.goal,
   lastResult: recent.lastResult,
   records: recent.records?.slice(-12).map((r: any) => ({id: r.id, kind: r.kind, preview: r.preview || r.text?.slice(0, 500)})),
  },
  rule: '先检查已有产物、已完成工具操作和已提交的作业 ID。不要重复提交结果不明的操作。不同执行器的原生会话不互相导入，以本记录接续。',
  ...continuityExtras(t),
 };
}
