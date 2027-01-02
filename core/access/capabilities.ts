// Extensions can declare permissions at module scope, including after top-level
// await. Only a registered extension may publish them to the active policy.
import {AsyncLocalStorage} from 'node:async_hooks';

export type Capability = {who: string, check: (task: any, context: Record<string, any>) => string | null};
type Definitions = Record<string, Capability>;
export const CAPABILITIES: Definitions = Object.create(null);
const importing = new AsyncLocalStorage<Definitions>();
const declarations = new WeakMap<object, Definitions>();

export function defineCapabilities(defs: Definitions) {
 const target = importing.getStore() ?? CAPABILITIES;
 for (const name of Object.keys(defs)) {
  if (Object.hasOwn(target, name)) throw Error('权限名已存在：' + name);
  if (typeof defs[name]?.check !== 'function') throw Error('无效的权限检查：' + name);
 }
 Object.assign(target, defs);
}

export async function importWithCapabilities<T extends object>(load: () => Promise<T>): Promise<T> {
 const defs: Definitions = Object.create(null);
 const extension = await importing.run(defs, load);
 // A second import of the same module returns its cached object without
 // evaluating the module again. Preserve its original declarations.
 if (extension && Object.keys(defs).length) declarations.set(extension, Object.freeze(defs));
 return extension;
}

export function checkCapabilities(extension: object, replacing?: object) {
 const old = replacing && declarations.get(replacing);
 for (const name of Object.keys(declarations.get(extension) ?? {})) {
  if (Object.hasOwn(CAPABILITIES, name) && old?.[name] !== CAPABILITIES[name]) {
   throw Error('权限名已存在：' + name);
  }
 }
}

export function registerCapabilities(extension: object) {
 checkCapabilities(extension);
 Object.assign(CAPABILITIES, declarations.get(extension));
}

export function unregisterCapabilities(extension: object) {
 for (const [name, cap] of Object.entries(declarations.get(extension) ?? {})) {
  if (CAPABILITIES[name] === cap) delete CAPABILITIES[name];
 }
}
