// Every permission rule of Herald, in one place.
//  who.ts         who is asking: the owner, his own seat, primary workspace members, delegated members, CLI tiers, audiences
//  disclosure.ts  where data may flow: taint, disclosable, knowledge library read/write scopes
//  policy.ts      what a task may do: the capability table (can / must)
//  guest.ts       the fence around CLI members' and visitors' tasks
//  hook.ts        the fence around tasks an outside agent pushed through a webhook
//  approvals.ts   single operations that wait for the owner's yes
//  grants.ts      the owner's standing grants: kinds of operation that go ahead without asking each time
// Components with their own tools keep argument checks next to the tool and ask `can()` for the who-may part.
export {taskAuthority, requestSource, type TaskAuthority, type RequestSource} from './authority.ts';
export * from './who.ts';
export * from './disclosure.ts';
export * from './policy.ts';
export * from './guest.ts';
export * from './hook.ts';
export * from './approvals.ts';
export * from './grants.ts';
