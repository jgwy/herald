// Agent tool: read scenes, documents, tasks and archived messages. A company task sees only its own company and shared.
import {db, root} from '../store.ts';
import {sectionOf} from '../extensions.ts';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';

export function companyContext(w: any, body: any) {
 const section = String(body?.section || 'spaces');
 const company = String(body?.spaceId || w.space_id);
 const limit = Math.max(1, Math.min(50, Number(body?.limit) || 20));

 if (section === 'spaces') {
  return w.space_id === 'private'
   ? db.prepare('SELECT id,name,kind,platform FROM spaces ORDER BY position, created').all()
   : db.prepare("SELECT id,name,kind,platform FROM spaces WHERE id IN (?, 'shared') ORDER BY position").all(w.space_id);
 }
 // Sections an extension serves (e.g. friends' jobs); each checks who may read it.
 const extra = sectionOf('context', section);
 if (extra) return extra.run(w, body);
 if (w.space_id !== 'private' && company !== w.space_id && company !== 'shared') {
  throw Object.assign(new Error('不能读取其他公司的资料'), {statusCode: 403});
 }
 if (!db.prepare('SELECT id FROM spaces WHERE id=?').get(company)) throw Object.assign(new Error('空间不存在'), {statusCode: 404});

 if (section === 'documents') {
  return db.prepare("SELECT id,title,body,source,version,updated FROM documents WHERE space_id=? AND kind='page' ORDER BY updated DESC LIMIT ?").all(company, limit);
 }
 if (section === 'tasks') {
  // Guest prompts start with a long fixed preamble; what the friend asked is at the end.
  if (company === 'guest') return (db.prepare("SELECT id,title,prompt,status,result,error,executor,updated,json_extract(origin,'$.cliName') friend,json_extract(origin,'$.note') note FROM tasks WHERE space_id='guest' AND mode!='distill' ORDER BY updated DESC LIMIT ?").all(limit) as any[])
   .map(t => ({...t, prompt: String(t.prompt).slice(-1500)}));
  return db.prepare('SELECT id,title,prompt,status,result,error,executor,updated FROM tasks WHERE space_id=? ORDER BY updated DESC LIMIT ?').all(company, limit);
 }
 if (section === 'messages') {
  // Daily JSONL archives, newest first, newest line first.
  const folder = join(root, 'spaces', company, 'archive');
  if (!existsSync(folder)) return [];
  const files = readdirSync(folder).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().reverse();
  const messages: any[] = [];
  for (const file of files) {
   const lines = readFileSync(join(folder, file), 'utf8').trim().split('\n').reverse();
   for (const line of lines) {
    try { messages.push(JSON.parse(line)); } catch {}
    if (messages.length >= limit) return messages;
   }
  }
  return messages;
 }
 throw Object.assign(new Error('可读取 spaces、documents、tasks、messages、jobs'), {statusCode: 400});
}
