// SDK domain: authentication, actor resolution, team RBAC guards, and pluggable auth providers.
export {
 getActor, setActor, requireRole, requireFullOwner, requireSpaceAccess, requireTaskAccess, spacesForUser, readableSpaces, writableSpaces, taskVisibility, normalizeRole, isTeamMode, dashboardInitialized, personalOnboarded, personalOnboardingComplete, completePersonalOnboarding,
 type Actor, type ActorRole,
} from '../auth/guard.ts';
export {isAdminId} from '../access/who.ts';
export {authProviders, publicAuthProviders, pluginAuthorize} from '../extensions.ts';
export {taskAuthorization, type TaskAuthorizationWait} from '../auth/task-authorization.ts';
