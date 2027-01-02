// SDK domain: capability policy, identity predicates, taint/disclosure, approvals, and standing grants.
export {
 can, must, authorizedWork, taskAuthority, requestSource, ownerSpoke, ownerApproved, ownerSeat, ownerPrivateSeat, ownerReleased,
 disclosable, taint, delegatedTask, memberConfig, ownerOverview, taskAudience, tierOf,
 hookOrigin, fromHook, readableScopes, writableScopes, requireApproval, fingerprint, grantCovers,
 grantWrite, defineCapabilities, ownerAsked, ownerAlias, taskOrigin,
} from '../access/index.ts';
export type {Audience, CliTier, RequestSource, TaskAuthority} from '../access/index.ts';
export type {Capability} from '../access/policy.ts';
