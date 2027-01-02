import {taskOrigin} from '../access/authority.ts';
import {db} from '../store.ts';

// The reference can be copied into a retry's origin. Only the designated turn can
// inject the private answer; a copied origin alone never grants another task access.
export function ownerAnswer(task: any) {
 const o = taskOrigin(task);
 if (!o.ownerAnswerId || !o.ownerAnswerSource || !task?.id) return null;
 return db.prepare(`SELECT q.body,q.answer FROM questions q JOIN tasks t ON t.id=?
  WHERE q.id=? AND q.task_id=? AND q.answer IS NOT NULL
   AND json_extract(t.origin,'$.ownerAnswerTurn')=t.id
   AND json_extract(t.origin,'$.ownerAnswerId')=q.id`)
  .get(task.id,o.ownerAnswerId,o.ownerAnswerSource) as {body:string;answer:string} | undefined;
}

/** Guard against quoting private answers verbatim when delivering a public result. */
export function quotesOwnerAnswer(task: any, body: string) {
 const reply = ownerAnswer(task);
 if (!reply) return false;
 const normalize = (value:string) => value.normalize('NFKC').replace(/\s/g,'').toLowerCase();
 const text = normalize(body);
 return [reply.answer, ...reply.answer.split('\n')].some(line => {
  const part = normalize(line);
  return !!part && (part.length >= 4 ? text.includes(part) : text === part);
 });
}
