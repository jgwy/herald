// Privileged operations installed by the deployment before extensions load.
// Only explicitly listed operations can be proposed by owner-approved requests.
import type {OwnerAction} from './extension-types.ts';

export const deskActions = ['pending', 'task', 'answer', 'friend', 'executor', 'secret', 'mcp', 'op', 'grant', 'settings', 'wakes'];
export const builtInActions = ['rule_add', 'rule_remove', 'list', 'approve', ...deskActions];
type HostAction = Pick<OwnerAction, 'description' | 'params' | 'run'> & {
 approvedOps?: readonly string[];
 ready?: () => unknown;
 retain?: () => Promise<void>;
};
const actions = new Map<string, HostAction>();
export function registerHostAction(name: string, action: HostAction) {
 if (actions.get(name) === action) return;
 if (builtInActions.includes(name) || actions.has(name)) throw Error('Duplicate host action: ' + name);
 actions.set(name, action);
}
export const hostAction = (name: string) => actions.get(name);
export function hostActionList(approvedOnly=false) {
 return [...actions].filter(([, action])=>!approvedOnly || action.approvedOps?.length)
  .map(([name,a])=>({name,description:a.description,params:a.params ?? {}}));
}

// Optional operator-provided commands run in the existing task sandbox.
type TaskCommands = {
 mounts(task:any): {source:string;target:string}[];
 list(task:any): {name:string;description:string;inputSchema:object}[];
 resolve(task:any, body:any): {command:string;timeoutSeconds:number}|null;
};
export let taskCommands: TaskCommands | undefined;
export function registerTaskCommands(commands: TaskCommands) {
 if (taskCommands && taskCommands!==commands) throw Error('Task commands already registered');
 taskCommands=commands;
}
export async function runHostActions(phase: 'ready' | 'retain') {
 for (const action of actions.values()) await action[phase]?.();
}
