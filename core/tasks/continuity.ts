import {t as tr} from '../i18n/server.ts';
// The hand-over record a task resumes from (any harness), and its checkpoints. Which harness runs a task: harness.ts.
import {db, now, root} from '../store.ts';
import {existsSync, readFileSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {continuityExtras} from '../extensions.ts';
import {disclosable} from '../access/index.ts';
import {taskOrigin} from '../access/authority.ts';

// Only generated suffixes identify a fork or rotation. A literal prefix may
// name a different conversation, especially after an explicit Web reset.
export const sessionRoot = (value: unknown) => String(value || '')
 .replace(/(?:~p[a-f0-9]+)+$/, '').replace(/-r\d+$/, '').replace(/-g\d+$/, '');

// Handoff and explicit history must both respect the original recipient.
// A successful progress receipt does not authorize a later restricted result.
export function visibleTurn(row: any, base: string, origin: any) {
 if (sessionRoot(row.session_key) !== base) return false;
 const previous = taskOrigin(row);
 if (previous.platform !== origin.platform || previous.cliUser !== origin.cliUser ||
     previous.userId !== origin.userId || previous.connectionGrantId !== origin.connectionGrantId) return false;
 if (previous.chatId !== origin.chatId || previous.appId !== origin.appId || !!previous.isPrivate !== !!origin.isPrivate) return false;
 if (origin.isPrivate && (previous.senderId !== origin.senderId || previous.teamUserId !== origin.teamUserId)) return false;
 if (origin.platform === 'hook' && (previous.hook !== origin.hook || previous.hookConnection !== origin.hookConnection ||
     previous.senderId !== origin.senderId)) return false;
 return disclosable(row, origin);
}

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
 *  extensions add (e.g. its external actions). */
export function continuity(t: any, sessionKey: string) {
 const records = db.prepare('SELECT id,executor,kind,substr(text,1,500) preview,created FROM checkpoints WHERE task_id=? ORDER BY id DESC LIMIT 40').all(t.id).reverse();
 const operations = db.prepare('SELECT id,tool,status FROM operations WHERE task_id=?').all(t.id);
 const base = sessionRoot(t.session_key);
 const origin = JSON.parse(t.origin || '{}');
 // Earlier turns in the same conversation; for groups only those whose content was fit for the group.
 const earlier = base
  ? db.prepare(`SELECT session_key,title,substr(result,1,1500) result,status,executor,taint,origin,created FROM tasks
     WHERE space_id=? AND session_key>=? AND session_key<? AND id!=? AND mode!='distill'
       AND (? OR coalesce(json_extract(origin,'$.test'),0)=0) ORDER BY created DESC LIMIT 32`).all(t.space_id, base, base+'\x7f', t.id, origin.test ? 1 : 0) as any[]
  : [];
 const previous = earlier.filter(p => visibleTurn(p,base,origin))
  .slice(0,8).map(({taint, origin, session_key, ...p}: any) => p);

 const file = join(root, 'spaces', t.space_id, 'sessions', sessionKey, 'continuity.json');
 mkdirSync(join(file, '..'), {recursive: true, mode: 0o750});
 let recent: any = {};
 if (existsSync(file)) {
  try { recent = JSON.parse(readFileSync(file, 'utf8')); } catch { recent = {notice: tr("Could not read the handoff file. Recovering from the database.", "旧交接文件无法解析，使用数据库记录恢复")}; }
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
  rule: tr("Check existing files, completed operations and external operation references first. Do not repeat any operation with an unknown result. Native sessions stay separate across harnesses. Continue from this record.", "先检查已有产物、已完成工具操作和外部操作记录。不要重复提交结果不明的操作。不同执行器的原生会话不互相导入，以本记录接续。"),
  ...(origin.connectionGrantId ? {} : continuityExtras(t)),
 };
}
