// Explicit recall, episode recording, and basic automatic memory attachment are always available.
import {attachScopes} from './episodes.ts';
import {relatedMemory} from './attach.ts';
export {episodeScope, recallScopes, spokenResult, recordEpisode, backfillEpisodes} from './episodes.ts';
export {keywords, recall} from './recall.ts';

// Internal host service. Only the distribution bootstrap selects a provider (e.g. agent notes or custom composer).
// Keep the service out of the extension SDK and the broker's tool catalogue.
type HostMemory = {
 compose: (task: any, fresh: boolean, scopes: string[]) => string;
 memoryDirFor(task: any): string | null;
 memoryIndex(dir: string | null): string;
 snapshotMemory(dir: string | null, taskId: string): void;
 settleMemory(dir: string | null, taskId: string, tainted: boolean): void;
};
let host: HostMemory | undefined;
export function registerHostMemory(service: HostMemory) {
 if (host && host !== service) throw Error('A memory service is already active');
 host = service;
}

export function memoryFor(task: any, fresh: boolean) {
 const scopes = attachScopes(task);
 if (!scopes.length) return '';
 return host ? host.compose(task, fresh, scopes) : relatedMemory(task, scopes).text;
}
export const memoryDirFor = (task: any) => host?.memoryDirFor(task) ?? null;
export const memoryIndex = (dir: string | null) => host?.memoryIndex(dir) ?? '';
export function snapshotMemory(dir: string | null, taskId: string) { host?.snapshotMemory(dir, taskId); }
export function settleMemory(dir: string | null, taskId: string, tainted: boolean) { host?.settleMemory(dir, taskId, tainted); }
