// Store observations in the same transaction as their source. A custom event
// string (even "task.completed") is never an input to this journal.
import {db} from './connection.ts';

export const FACT_WINDOW = 4096;
const columns = 'space_id,seq,task_id,status,type,tool,outcome,skill,revision,feedback';
const source = `t.space_id,coalesce((SELECT seq FROM task_fact_heads WHERE space_id=t.space_id),0)+1,t.id,t.status`;
const state = `INSERT INTO task_facts(${columns})
 SELECT ${source},CASE WHEN t.status='complete' THEN 'task.completed' ELSE 'task.'||t.status END,
 NULL,NULL,NULL,NULL,NULL FROM tasks t WHERE t.id=NEW.id`;

export function installTaskFacts() {
 db.exec(`
 CREATE TABLE IF NOT EXISTS task_fact_heads(
  space_id TEXT PRIMARY KEY REFERENCES spaces(id) ON DELETE CASCADE, seq INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS task_facts(
  space_id TEXT NOT NULL, seq INTEGER NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  id TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  ts TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  status TEXT NOT NULL, type TEXT NOT NULL, tool TEXT, outcome TEXT, skill TEXT, revision TEXT, feedback TEXT,
  PRIMARY KEY(space_id,seq)) WITHOUT ROWID;
 CREATE INDEX IF NOT EXISTS task_facts_task ON task_facts(task_id,seq);
 CREATE TRIGGER IF NOT EXISTS advance_task_facts AFTER INSERT ON task_facts BEGIN
  INSERT INTO task_fact_heads VALUES(NEW.space_id,NEW.seq)
    ON CONFLICT(space_id) DO UPDATE SET seq=excluded.seq;
  DELETE FROM task_facts WHERE space_id=NEW.space_id AND seq=NEW.seq-${FACT_WINDOW};
 END;
 CREATE TRIGGER IF NOT EXISTS initial_task_fact AFTER INSERT ON tasks BEGIN ${state}; END;
 CREATE TRIGGER IF NOT EXISTS transition_task_fact AFTER UPDATE OF status,space_id ON tasks
 WHEN NEW.status<>OLD.status OR NEW.space_id<>OLD.space_id BEGIN
  DELETE FROM task_facts WHERE NEW.space_id<>OLD.space_id AND task_id=NEW.id;
  ${state};
 END;
 CREATE TRIGGER IF NOT EXISTS operation_task_fact AFTER UPDATE OF status ON operations
 WHEN OLD.status IN ('pending','awaiting_approval') AND NEW.status IN ('done','failed','unknown') BEGIN
  INSERT INTO task_facts(${columns})
   SELECT ${source},'operation.finished',
    CASE WHEN length(NEW.tool) BETWEEN 1 AND 96 AND NEW.tool NOT GLOB '*[^a-zA-Z0-9_.-]*' THEN NEW.tool END,
    NEW.status,NULL,NULL,NULL FROM tasks t WHERE t.id=NEW.task_id;
 END;
 `);
}

export function noteSkillRead(taskId:string, skill:string, revision:string) {
 db.prepare(`INSERT INTO task_facts(${columns})
  SELECT ${source},'skill.read',NULL,NULL,?,?,NULL FROM tasks t WHERE t.id=? AND t.status='running'`)
  .run(skill,revision,taskId);
}

export function noteOwnerFeedback(taskId:string, space:string, feedback:string) {
 return db.prepare(`INSERT INTO task_facts(${columns})
  SELECT ${source},'task.feedback',NULL,NULL,NULL,NULL,?
   FROM tasks t WHERE t.id=? AND t.space_id=? AND t.status='complete'
   AND (SELECT feedback FROM task_facts WHERE task_id=t.id AND feedback IS NOT NULL ORDER BY seq DESC LIMIT 1) IS NOT ?`)
  .run(feedback,taskId,space,feedback).changes;
}
