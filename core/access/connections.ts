// A binding is one authenticated peer in one receiver and one conversation.
// Replacing a binding creates a new ID, session and workspace. Its ID is not a credential.
import {db} from '../store.ts';
import {actorForUserId} from '../auth/actor.ts';
import {requireRole, requireSpaceAccess} from '../auth/guard.ts';
import {t} from '../i18n/context.ts';
import {validHookOrigin} from './who.ts';
import {taskOrigin} from './authority.ts';

export type ConnectionRef = {
 bindingId: string;
 extension: string;
 connection: string;
 senderId: string;
 conversation: string;
};
export type ConnectionGrant = Omit<ConnectionRef, 'bindingId'> & {
 spaceId: string;
 expiresAt: number;
 mode?: 'qa' | 'work';
 knowledge?: 'none' | 'shared';
 tools?: string[];
};
export type Binding = ConnectionRef & Required<ConnectionGrant> & {issuer: string};

export function unavailable(): never {
 throw Object.assign(new Error(t('Connection unavailable or no longer authorized.', '连接不可用或授权已失效。')),
  {statusCode:403, code:'CONNECTION_UNAVAILABLE'});
}

export function liveBinding(ref: ConnectionRef): Binding {
 const row = db.prepare('SELECT policy FROM connection_bindings WHERE id=? AND expires>?').get(ref.bindingId,Date.now());
 if (!row) unavailable();
 const binding: Binding = JSON.parse(String(row.policy));
 if (binding.bindingId !== ref.bindingId || binding.extension !== ref.extension || binding.connection !== ref.connection ||
     binding.senderId !== ref.senderId || binding.conversation !== ref.conversation) unavailable();
 const actor = actorForUserId(binding.issuer);
 if (!actor?.isOwner) unavailable();
 try {
  requireRole({actor},['owner']);
  requireSpaceAccess({actor},binding.spaceId,'write');
 } catch { unavailable(); }
 return binding;
}

/** Check again before every dispatch, broker request and release of a result. */
export function requireConnection(task: any, origin = taskOrigin(task)): Binding | undefined {
 if (origin.connectionGrantId === undefined) return;
 if (!validHookOrigin(origin) || typeof origin.connectionGrantId !== 'string') unavailable();
 const grant = liveBinding({bindingId:origin.connectionGrantId, extension:origin.hook, connection:origin.hookConnection,
  senderId:origin.senderId, conversation:origin.conversation});
 if (task.space_id !== grant.spaceId || task.mode !== grant.mode || task.session_key !== 'conn-'+grant.bindingId ||
     origin.knowledge !== grant.knowledge || JSON.stringify(origin.connectionTools) !== JSON.stringify(grant.tools)) unavailable();
 return grant;
}
