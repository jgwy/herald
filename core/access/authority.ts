// Origin describes the input, approval describes a grant, and a role selects an executor.
// Keep this module pure: it is also used when resuming records created by older services.
export type RequestSource = 'overheard' | 'chat' | 'cli' | 'web' | 'dashboard' | 'hook' | 'system';
export type TaskAuthority = 'owner' | 'approved' | 'delegated' | 'service' | 'read';

export function taskOrigin(task: any): any {
 try {
  const value = typeof task?.origin === 'string' ? JSON.parse(task.origin) : task?.origin;
  return value && typeof value === 'object' ? value : {};
 } catch { return {}; }
}

export function sourceOf(origin: any): RequestSource {
 // Old handovers cleared implicit but retained escalated. They must stay read-only.
 if (origin.implicit || origin.ambient || origin.escalated) return 'overheard';
 if (origin.platform === 'hook') return 'hook';
 if (origin.cli) return 'cli';
 if (origin.platform === 'web' || origin.platform === 'dashboard') return origin.platform;
 return origin.chatId || origin.senderId || origin.isOwner ? 'chat' : 'system';
}

function provenance(task: any, origin: any): RequestSource {
 // Older question replies cleared implicit on a listen session while copying isOwner.
 if (task?.session_key?.startsWith('listen-') && origin.answeredByOwner && !origin.approvedBy) return 'overheard';
 return sourceOf(origin);
}
export const requestSource = (task: any) => provenance(task, taskOrigin(task));

export function isDashboardOwner(o: any): boolean {
 return o?.platform === 'dashboard' && o.isOwner !== false && (!o.userId || o.userId === 'owner');
}

function directlyFromOwner(o: any, source: RequestSource) {
 if (o.delegated || o.requestedFromListen || o.senderType === 'app') return false;
 switch (source) {
  case 'dashboard': return isDashboardOwner(o) || o.isOwner === true;
  case 'cli': return o.cliUser === 'owner';
  case 'chat': return o.isOwner === true;
  default: return false;
 }
}

/** Identity alone cannot authorize a write. An explicitly approved applicant remains the applicant. */
export function ownerSpoke(task: any): boolean {
 const o = taskOrigin(task);
 return task.mode !== 'distill' && directlyFromOwner(o, provenance(task, o));
}

function hasOwnerDecision(o: any) {
 return o.ownerApproved === true && (!o.answeredByOwner || o.approvedBy || o.previousApproval === true);
}

/** Keep an unambiguous pre-upgrade approval without inventing an approver identity. */
export function answeredOrigin(task: any) {
 const o = taskOrigin(task);
 if (ownerApproved(task) && !o.approvedBy) return {...o, previousApproval: true, answeredByOwner: true};
 return {...o, answeredByOwner: true};
}

/** Delegated requests require an explicit approval transition and an identified approver. */
export function taskAuthority(task: any): TaskAuthority {
 if (task?.mode !== 'work' || !task.approved) return 'read';
 const o = taskOrigin(task);
 const source = provenance(task, o);
 if (source === 'overheard') return 'read';
 if (source === 'web' && o.sharedThread) return 'delegated';
 if (o.requestedFromListen && !o.approvedBy) return 'read';
 if (source === 'hook' || task.space_id === 'guest') return 'service';
 if (directlyFromOwner(o, source)) return 'owner';
 if (hasOwnerDecision(o) && !o.delegated) return 'approved';
 if (o.delegated) return 'delegated';
 // Legacy internal work, grants and CLI jobs retain their ordinary, separately fenced tools.
 return 'service';
}

export const ownerApproved = (task: any) => taskAuthority(task) === 'approved';
export const authorizedWork = (task: any) => taskAuthority(task) !== 'read';
export function ownerReleased(task: any) {
 const auth = taskAuthority(task);
 return auth === 'owner' || auth === 'approved';
}

/** Model handover preserves the original message. No authorization flag is minted. */
export function handoverOrigin(origin: any) {
 const {ownerApproved, approvedBy, previousApproval, delegated, grant, ...input} = origin;
 return {...input, implicit: true, escalated: true};
}

/** A new approval request has its own identity and must not inherit the parent's grant.
 * A passive observation can prompt the owner to decide, but is never itself an instruction. */
export function workRequestOrigin(parent: any) {
 const o = taskOrigin(parent);
 const {ownerApproved, approvedBy, previousApproval, answeredByOwner, grant, ...input} = o;
 if (provenance(parent, o) !== 'overheard') return input;
 const {implicit, ambient, escalated, implicitThread, ...context} = input;
 return {...context, isOwner: false, delegated: false, requestedFromListen: parent.id};
}

/** Compatibility for saved 0.2.0 tasks, including queued handovers and live workers.
 * Normalize the view without rewriting the stored message or changing the grant ledger. */
export function effectiveTask(task: any) {
 const o = taskOrigin(task);
 if (task.mode !== 'distill' && provenance(task, o) === 'overheard') {
  if (task.mode !== 'qa' || !o.implicit || o.delegated || o.ownerApproved) {
   return {...task, mode: 'qa', origin: JSON.stringify({...o, implicit: true, delegated: false, ownerApproved: false})};
  }
 }
 if (o.ownerApproved && !hasOwnerDecision(o)) {
  return {...task, origin: JSON.stringify({...o, ownerApproved: false})};
 }
 return task;
}
