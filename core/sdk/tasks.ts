// Task operations keep the same actor and connection checks as the host.
export {teamTasks, type TeamTaskSummary, type TaskQuery, type WebTaskRequest} from '../team/tasks.ts';
export {decisions, type DecisionRef, type DecisionInput, type DecisionItem, type DecisionReceipt, type DecisionQuery} from './decisions.ts';
export {taskEvents, type TaskActivity, type TaskFact, type TaskEventQuery, type TaskEventPage} from './task-events.ts';
export {externalConnections, type ConnectionRef, type ConnectionGrant, type ConnectionRequest} from './connections.ts';
export type {TaskEvent, TaskStatus} from '../extension-types.ts';

// Operator-selected placement for trusted container workers.
export type {WorkerPlacementProvider,WorkerPlacement,WorkerMount,WorkerNodeHealth} from '../tasks/placement-provider.ts';
export type {StartLease} from '../tasks/start-pool.ts';
export {startPool as createWorkerPool,WORKER_SLOT} from '../tasks/start-pool.ts';
