// An exclusively managed data directory must be claimed before schema migrations.
// A normal local deployment needs no external coordination service.
import type {DatabaseSync} from 'node:sqlite';

type Guard = (db:DatabaseSync) => void;
let guard:Guard|undefined;
export function registerVolumeGuard(fn:Guard){
 if(guard)throw Error('Volume guard already registered');
 guard=fn;
}
export function checkVolume(db:DatabaseSync,managed:boolean){
 if(guard){guard(db);return;}
 if(managed||db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='control_term'").get())
  throw Error('This volume requires its controller supervisor');
}
