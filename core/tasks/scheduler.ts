// Task lifecycle: create, schedule, start (container + executor), stop, recover after restarts.
// Entry points: taskCreate() (new task), spaceInit()/kick() (make work runnable and run a scheduler pass),
// dispatchPass()/pickNext() (the scheduler), startTask() (container + executor for one task), stopTask(),
// recoverTasks() (after a restart: adopt live drivers, requeue or block the rest), driverExited() (an executor ended),
// quiescent() (run something while no task is running, e.g. a backup).
export * from './lifecycle.ts';
export * from './dispatch.ts';
export * from './container-env.ts';
export * from './session-home.ts';
export * from './start.ts';
export * from './runs.ts';
