// Herald CLI over HTTPS (/api/cli/*) and Feishu login (dashboard + CLI).
// The owner and approved friends use the `herald` command with a key, obtained through Feishu login
// (a friend's first login waits for the owner's approval) or issued by the owner. Friends' requests run in the
// isolated "guest" scene (see guest.ts): one-shot, time-limited, own workspace; what else a friend may use comes from extensions.
//
// Entry points: cliRoutes(app) mounts every route (called from core/main.ts); issueKey, cliUser and ownerOnly are
// also handed to extensions' CLI routes. The parts: accounts.ts (keys, accounts, workspaces, limits), login.ts (Feishu
// login), requests.ts (whoami, ask, status, cancel), files.ts (the requester's files), admin.ts (owner administration),
// install.ts (installer and update check), routes.ts (mounts them all).
export * from './accounts.ts';
export * from './login.ts';
export * from './requests.ts';
export * from './files.ts';
export * from './admin.ts';
export * from './install.ts';
export * from './routes.ts';
