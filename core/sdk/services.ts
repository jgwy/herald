// In-process contracts between trusted extensions. A provider owns its namespace.
// Look up services on demand so replacement and unload cannot leave stale registry entries.
import {extensions} from '../extension-loader.ts';
import {extensionReady} from '../extension-start.ts';
import {satisfies} from '../version.ts';

export interface ExtensionService<T extends object = object> {
 version: string;
 api: T;
}

export function defineService<T extends object>(version: string, api: T): ExtensionService<T> {
 if (satisfies(version, '*') !== true) throw new Error('Invalid service version: ' + version);
 return Object.freeze({version, api});
}

export function listServices() {
 return extensions.filter(extensionReady).flatMap(ext => Object.entries(ext.services || {}).map(([name, service]) =>
  ({provider: ext.name, name, version: service.version})));
}

export function getService<T extends object>(provider: string, name: string, range: string): T | undefined {
 const services = extensions.find(e => e.name === provider && extensionReady(e))?.services;
 if (!services || !Object.hasOwn(services, name)) return undefined;
 const service = services[name];
 return satisfies(service.version, range) === true ? service.api as T : undefined;
}

export function requireService<T extends object>(provider: string, name: string, range: string): T {
 const service = getService<T>(provider, name, range);
 if (!service) throw Object.assign(new Error(`Unavailable service: ${provider}/${name} (${range})`), {statusCode: 503});
 return service;
}
