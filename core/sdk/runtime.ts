// SDK domain: task execution, broker helpers, secrets, prompts, CLI helpers, and kernel events.
export {recorded} from '../tasks/operations.ts';
export {taskCreate, kick, brokerURL} from '../tasks/scheduler.ts';
export {ownerInbox, changedBy} from '../broker/desk.ts';
export {secret} from '../broker/secrets.ts';
export {redact} from '../broker/ops.ts';
export {runExtensionTool, emitCoreEvent, runtimeFacts, extensionRouteTask, extensionSelectHarness, runPluginMigrations} from '../extensions.ts';
export {registerTaskRole, taskRoleMeta, taskRoles} from '../harness-registry.ts';
export {sceneWith} from '../api/connections.ts';
export {systemFor, sessionSystem, lineDiff, updateNote} from '../../prompts/index.mjs';
export {cliUserOf, guestForwards} from '../../channels/cli/guest.ts';
export {HERALD_VERSION, satisfies} from '../version.ts';

import {workerArgs} from '../tasks/placement-provider.ts';

/** Build docker exec arguments for a task's own unprivileged worker. Pass the
 * container from the live task record, never a name supplied in tool input. */
export function workerExecArgs(container:string,argv:string[]){
 if(!/^[A-Za-z0-9][A-Za-z0-9_.-]+$/.test(container))throw Error('Invalid worker container');
 return workerArgs(container,['exec','-u','10001:10001',container,...argv]);
}
