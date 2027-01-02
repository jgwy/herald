// Lightweight, zero-dependency synchronous domain event bus for decoupling core/db persistence
// from upper-layer notifications, extension hooks, and owner alerts.

export interface EventWritePayload {
 kind: string;
 message: string;
 spaceId: string | null;
 taskId: string | null;
 ts: string;
 announced?: boolean;
}

export interface TaskStatePayload {
 taskId: string;
 kind: string;
 ts: string;
}

export type OwnerAlertKind = 'question' | 'blocked' | 'complete';

export interface OwnerAlertPayload {
 kind: OwnerAlertKind;
 message: string;
 spaceId: string | null;
 taskId: string;
 ts: string;
}

export interface TaskNoticePayload {
 taskId: string;
 origin: Record<string, unknown>;
 body: string;
 message: string;
 title: string;
}

export interface DomainEventMap {
 eventWrite: EventWritePayload;
 taskState: TaskStatePayload;
 ownerAlert: OwnerAlertPayload;
 taskNotice: TaskNoticePayload;
}

export type DomainEventName = keyof DomainEventMap;
export type DomainEventHandler<K extends DomainEventName> = (payload: DomainEventMap[K]) => void | Promise<void>;
export type DomainEventErrorHandler = (event: DomainEventName, error: unknown) => void;

export class DomainEventBus {
 private readonly handlers = new Map<DomainEventName, Set<DomainEventHandler<any>>>();
 private defaultInitialized = false;
 private errorHandler: DomainEventErrorHandler | null = null;

 /** Subscribes to a typed domain event. Returns an idempotent unsubscribe function. */
 on<K extends DomainEventName>(event: K, handler: DomainEventHandler<K>): () => void {
  let set = this.handlers.get(event);
  if (!set) {
   set = new Set();
   this.handlers.set(event, set);
  }
  set.add(handler);
  return () => { set.delete(handler); };
 }

 onEventWrite(handler: DomainEventHandler<'eventWrite'>): () => void {
  return this.on('eventWrite', handler);
 }

 onTaskState(handler: DomainEventHandler<'taskState'>): () => void {
  return this.on('taskState', handler);
 }

 onOwnerAlert(handler: DomainEventHandler<'ownerAlert'>): () => void {
  return this.on('ownerAlert', handler);
 }

 onTaskNotice(handler: DomainEventHandler<'taskNotice'>): () => void {
  return this.on('taskNotice', handler);
 }

 /** Registers an optional error observer for subscriber failures (default: isolated no-op). */
 setErrorHandler(handler: DomainEventErrorHandler | null): void {
  this.errorHandler = handler;
 }

 /** Synchronously dispatches an event to all subscribers with full per-subscriber exception isolation. */
 emit<K extends DomainEventName>(event: K, payload: DomainEventMap[K]): void {
  const set = this.handlers.get(event);
  if (!set || set.size === 0) return;
  for (const handler of [...set]) {
   try {
    const result = handler(payload);
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
     void Promise.resolve(result).catch(err => this.reportError(event, err));
    }
   } catch (err) {
    this.reportError(event, err);
   }
  }
 }

 listenerCount(event?: DomainEventName): number {
  if (event) return this.handlers.get(event)?.size ?? 0;
  let total = 0;
  for (const set of this.handlers.values()) total += set.size;
  return total;
 }

 hasDefaultSubscribers(): boolean {
  return this.defaultInitialized;
 }

 markDefaultInitialized(value = true): void {
  this.defaultInitialized = value;
 }

 clear(): void {
  this.handlers.clear();
  this.defaultInitialized = false;
 }

 private reportError(event: DomainEventName, error: unknown): void {
  if (!this.errorHandler) return;
  try {
   this.errorHandler(event, error);
  } catch {
   // Never let an error reporter break the event emitter or DB write caller.
  }
 }
}

/** Shared singleton domain event bus for the core runtime. */
export const domainEvents = new DomainEventBus();
