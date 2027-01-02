// Workspace membership limits task admission. It never changes the identity of the
// channel owner or grants elevated capabilities to a dashboard administrator.
import {z} from 'zod';
import {credential, db, event, getSetting, setSetting} from '../store.ts';
import {IS_TEAM, profile} from '../profile.mjs';
import {actorForUserId, refreshActor} from '../auth/actor.ts';
import {requireRole, requireSpaceAccess, writableSpaces, type Actor} from '../auth/guard.ts';
import {taskOrigin} from '../access/authority.ts';

export const teamPolicySchema = z.object({
 web: z.enum(['review','delegated']),
 chat: z.enum(['delegated','review','members']),
 memberConfig: z.boolean(),
}).strict();
export type TeamPolicy = z.infer<typeof teamPolicySchema>;
const channelSchema = z.object({
 platform: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/),
 appId: z.string().trim().min(1).max(256), senderId: z.string().trim().min(1).max(256),
});
export type ChannelIdentity = z.infer<typeof channelSchema>;

const deny = (message:string, statusCode=403) => Object.assign(new Error(message),{statusCode});
const special = new Set(['private','shared','guest']);
const defaults: TeamPolicy = Object.freeze({web:'review',chat:'delegated',memberConfig:false});
const policyKey = (space:string) => 'teamPolicy:' + space;
export function webAdmissions(spaces: {id: string}[]) {
 const stored = new Map<string, TeamPolicy>();
 if (IS_TEAM && spaces.length) {
  for (const row of db.prepare("SELECT key,value FROM settings WHERE key GLOB 'teamPolicy:*'").all()) {
   stored.set(String(row.key), JSON.parse(String(row.value)));
  }
 }
 return new Map(spaces.map(({id}) => [id, resolvePolicy(id, stored).web]));
}

export function teamPolicy(space: string): TeamPolicy {
 return resolvePolicy(space);
}

function configuredPolicy(space: string) {
 const config=profile.team?.spaces?.[space];
 if (!config) return;
 const {locale: _locale, ...policy}=config;
 return Object.keys(policy).length ? policy : undefined;
}

function resolvePolicy(space: string, stored?: Map<string, TeamPolicy>): TeamPolicy {
 if (!IS_TEAM) return {...defaults,memberConfig:true};
 if (special.has(space)) return defaults;
 const input = configuredPolicy(space) ?? (stored ? stored.get(policyKey(space)) : getSetting(policyKey(space), {}));
 return teamPolicySchema.parse({...defaults,...input});
}

export function saveTeamPolicy(actor: Actor, space: string, input: TeamPolicy) {
 if (!IS_TEAM) throw deny('请启用团队模式');
 actor=refreshActor(actor);
 requireRole({actor},['owner']);
 requireSpaceAccess({actor},space,'write');
 if (special.has(space) || !db.prepare("SELECT 1 FROM spaces WHERE id=? AND kind='company'").get(space)) {
  throw deny('仅工作空间可设置成员策略',400);
 }
 if (configuredPolicy(space)) throw deny('此策略由部署配置管理',409);
 const policy = teamPolicySchema.parse(input);
 setSetting(policyKey(space),policy);
 event('config','工作空间成员策略已更新',space);
 return policy;
}

// A channel binding links identities for membership and attribution. It is not an
// SSO login. The channel app is part of the namespace even for identical subjects.
function channelKey(id:ChannelIdentity) {
 const {platform,appId,senderId} = channelSchema.parse(id);
 return ['channel:'+platform,appId,senderId] as const;
}

/** Called after a trusted extension has checked the channel's authenticated subject.
 * Use a different namespace from sign-in identities, and require a full owner scope. */
function bindingOwner(actor: Actor) {
 if (!IS_TEAM) throw deny('请启用团队模式');
 const live = requireRole({actor:refreshActor(actor)},['owner']);
 const allowed = new Set(writableSpaces(live));
 if (db.prepare('SELECT id FROM spaces').all().some(r => !allowed.has(String(r.id)))) throw deny('需要完整的成员管理权限');
}
export function bindChannelMember(owner: Actor, id: ChannelIdentity, userId: string) {
 bindingOwner(owner);
 const member = actorForUserId(userId);
 if (!member || member.role === 'guest') throw deny('需要已启用的非访客账号',400);
 const params=channelKey(id);
 const result=db.prepare(`INSERT INTO user_identities(provider,tenant,external_id,user_id,created)
  VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING`).run(...params,member.userId,new Date().toISOString());
 if (!result.changes) {
  if (channelMember(id)?.userId === userId) return;
  throw deny('该渠道身份已有绑定，请先解除原绑定',409);
 }
 event('auth','已绑定成员的渠道身份');
}
export function unbindChannelMember(owner: Actor, id: ChannelIdentity, userId: string) {
 bindingOwner(owner);
 const result=db.prepare('DELETE FROM user_identities WHERE provider=? AND tenant=? AND external_id=? AND user_id=?')
  .run(...channelKey(id),userId);
 if (result.changes) event('auth','已解除成员的渠道身份绑定');
 return !!result.changes;
}

export function channelMember(id: ChannelIdentity) {
 if (!id.platform || !id.appId || !id.senderId) return null;
 const linked = db.prepare('SELECT user_id FROM user_identities WHERE provider=? AND tenant=? AND external_id=?').get(...channelKey(id));
 if (typeof linked?.user_id !== 'string' || !linked.user_id) return null;
 const user = actorForUserId(linked.user_id);
 if (!user) throw deny('绑定的账号已停用，请联系空间所有者。');
 return user;
}

export function chatAdmission(space:string, id:ChannelIdentity) {
 if (!IS_TEAM) return {delegated:true,userId:null};
 const policy = teamPolicy(space);
 const member = channelMember(id);
 if (member) requireSpaceAccess({actor:member}, space, 'write');
 if (policy.chat === 'members' && !member) throw deny('此空间仅限已绑定账号的成员发起任务，请联系空间所有者。');
 return {delegated:policy.chat !== 'review',userId:member?.userId ?? null};
}

// A bound message can outlive its sender's permission or be replayed after relinking.
export function currentChannelRecipient(origin: any): boolean {
 if (!origin?.teamUserId && !origin?.teamAdmission) return true;
 if (!IS_TEAM || !origin.configSpace) return false;
 try {
  const decision = chatAdmission(origin.configSpace, origin);
  return decision.userId === (origin.teamUserId || null);
 } catch { return false; }
}

/** Revalidate a queued, resumed or running request against the current membership.
 * A stale binding can never silently become an anonymous delegated task. */
export function requireCurrentMembership(task: any, o=taskOrigin(task)) {
 if (!IS_TEAM) {
  if (o.teamUserId || o.teamAdmission || o.memberWorkspace || o.sharedThread) throw deny('团队模式已关闭');
  return;
 }
 if (o.platform === 'web') {
  if (o.delegated && !o.ownerSubmitted && !o.approvedBy && teamPolicy(task.space_id).web !== 'delegated') {
   throw deny('空间已改为逐项审批，请重新提交任务');
  }
  return;
 }
 if (o.globalGroup) throw deny('群聊工作空间已变更，请重新提交任务');
 if (!o.teamUserId && !o.teamAdmission) return;
 if (o.configSpace && o.configSpace !== task.space_id) throw deny('成员工作空间已变更');
 const connection = credential(task.space_id,o.platform);
 if (!connection?.enabled || !o.appId || connection.appId !== o.appId || connection.ownerId === o.senderId) {
  throw deny('渠道连接或发起人身份已变更，请重新提交任务');
 }
 const id={platform:o.platform,appId:o.appId,senderId:o.senderId};
 const decision = chatAdmission(task.space_id,id);
 if ((o.teamUserId || null) !== decision.userId || (o.delegated && !decision.delegated && !o.approvedBy)) {
  throw deny('成员权限或账号绑定已变更，请重新提交任务');
 }
}
