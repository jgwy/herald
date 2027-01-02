// Harnesses: the agent programs that run a task (Claude Code, Codex, Antigravity, …). Each one is a folder
// harnesses/<id>/ whose harness.ts default-exports a Harness. The core names none of them: it picks one per task from
// the owner's order, starts it, gives it the same tools (Herald's MCP server), rules and container, and hands the task to
// the next one when it hits its usage limit, its model service fails or its safeguards refuse a turn.
// Entry points: loadHarnesses (startup), pickHarness (which one runs a task), handleFailure (after a failed run: a
// takeover or a later retry), keyRefused (a relay saw the key refused), harnessView / saveHarnessConnection and the
// order / model / effort setters (dashboard and owner_config).
export * from './harness-registry.ts';
export * from './harness-state.ts';
export * from './harness-failover.ts';
export * from './harness-view.ts';
