import type {Actor} from '../core/sdk.js';
export function fixtureActor(options?: Partial<Pick<Actor,'userId'|'role'|'spaces'|'locale'>>): Actor;
export function withTestInstance<T>(run: (env: NodeJS.ProcessEnv) => T | Promise<T>, locale?: 'en'|'zh-CN'): Promise<T>;
