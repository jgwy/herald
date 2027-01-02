// The replies a message offers its reader, and whether they still count. An approval request to the owner (outbox kind
// 'opapproval': one operation, ref = its 6-hex code; 'approval': a task waiting for approval, ref = the task id) can be
// answered with buttons on platforms that have them. A button sends exactly the text the owner would type, through the
// normal inbound pipeline (inbound.ts), so every check of a typed reply applies to a tap too.
// Entry points: choicesOf (the buttons of one outbox row), choiceState (open, or how it ended).
import {t as tr} from '../i18n/server.ts';
import {db} from '../store.ts';

export type Choice = {id: string, label: string, text: string};
export type ChoiceState = 'open' | 'approved' | 'rejected' | 'void';

// A task request is answered "批准 <first 8 of the task id>" (DECIDE_TASK in inbound.ts).
const TASK_CODE_CHARS = 8;
const DECISIONS = (code: string): Choice[] => [
 {id: 'yes', label: tr('Approve','批准'), text: `批准 ${code}`},
 {id: 'no', label: tr('Reject','拒绝'), text: `拒绝 ${code}`},
];

/** A kind of owner message an extension adds, answered with its own buttons (e.g. 确认无异常 on a job alert): what it
 *  offers, whether it is still open, the words for its settled card, and the owner's typed answer (its code, or plain
 *  words in a reply quoting the message), handled with no model run (inbound.ts). */
export type ChoiceKind = {
 choices(ref: string): Choice[],
 state(ref: string): ChoiceState,
 labels?: Partial<Record<ChoiceState, string>>,
 answer?: {pattern: RegExp, quoted: RegExp, handle(ref: string): string},
};
const kinds = new Map<string, ChoiceKind>();
/** Registers a choice kind (outbox.kind); the name of a core kind or one already taken is an error. */
export function defineChoiceKind(kind: string, def: ChoiceKind) {
 if (['opapproval', 'approval'].includes(kind) || kinds.has(kind)) throw new Error(tr('Choice kind already registered:','选项类型已存在：') + kind);
 kinds.set(kind, def);
}
export const choiceKind = (kind: string | null | undefined) => (kind && kinds.get(kind)) || null;
export const choiceKinds = () => [...kinds.entries()];

/** The replies one outbox row offers (none for an ordinary message). */
export function choicesOf(o: any): Choice[] {
 if (!o?.ref) return [];
 const k = choiceKind(o.kind);
 if (k) return k.choices(String(o.ref));
 if (o.kind === 'opapproval') return DECISIONS(String(o.ref));
 if (o.kind === 'approval') return DECISIONS(String(o.ref).slice(0, TASK_CODE_CHARS));
 return [];
}

// op_approvals: pending → approved → used, or rejected → closed; expireApprovals closes stale ones with a note.
const OP_STATE_SQL = 'SELECT status,note FROM op_approvals WHERE id=?';
const EXPIRED_NOTE = /作废|expired|voided/i;
function opState(id: string): ChoiceState {
 const row: any = db.prepare(OP_STATE_SQL).get(id);
 if (!row) return 'void';
 if (row.status === 'pending') return 'open';
 if (row.status === 'approved' || row.status === 'used') return 'approved';
 if (row.status === 'closed' && EXPIRED_NOTE.test(String(row.note || ''))) return 'void';
 return 'rejected';
}

// tasks: awaiting_approval until decided; approved is set when the owner approves; sweepRequests cancels after three days.
const TASK_STATE_SQL = 'SELECT status,approved,error FROM tasks WHERE id=?';
const EXPIRED_ERROR = /自动关闭|closed automatically|automatically closed|expired/i;
function taskState(id: string): ChoiceState {
 const row: any = db.prepare(TASK_STATE_SQL).get(id);
 if (!row) return 'void';
 if (row.status === 'awaiting_approval') return 'open';
 if (row.approved) return 'approved';
 if (row.status === 'cancelled' && !EXPIRED_ERROR.test(String(row.error || ''))) return 'rejected';
 return 'void';
}

/** Whether the request behind an outbox row is still waiting for its answer, or how it ended. */
export function choiceState(o: any): ChoiceState {
 const k = choiceKind(o?.kind);
 if (k) return k.state(String(o.ref));
 if (o?.kind === 'opapproval') return opState(String(o.ref));
 if (o?.kind === 'approval') return taskState(String(o.ref));
 return 'void';
}
