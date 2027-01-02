// HTTP authenticates its actor on every request. An extension can retain its
// actor longer, so recheck membership and preserve any narrowed space list.
import {refreshActor} from '../../auth/actor.ts';
import {requireRole, type Actor} from '../../auth/guard.ts';
import {listThreads, createThread, updateThread, deleteThread, messages} from './threads.ts';
import {sendMessage} from './messages.ts';

function current<T extends unknown[], R>(action: (actor: Actor, ...args: T) => R) {
 return (actor: Actor, ...args: T): R => {
  const live = refreshActor(actor);
  requireRole({actor: live}, ['owner','admin','member','guest']);
  return action(live, ...args);
 };
}

export const webChat = Object.freeze({
 listThreads: current(listThreads),
 createThread: current(createThread),
 updateThread: current(updateThread),
 deleteThread: current(deleteThread),
 messages: current(messages),
 sendMessage: current(sendMessage),
});

export type {WebChatThread, WebChatMessage} from './threads.ts';
export type {WebChatDelivery, WebChatInput} from './messages.ts';
