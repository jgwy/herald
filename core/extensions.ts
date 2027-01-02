// Extensions: deployment-specific capabilities kept out of the core (docs/en/extensions.md). Each one is a folder
// extensions/<name>/ whose index.ts default-exports a HeraldExtension; the core asks this registry at the points
// where an extension may plug in. Nothing here runs an extension's code at import time: main.ts calls
// loadExtensions() once at startup, and every lookup below is made when it is needed.
export {taskAudience} from './access/who.ts';
export * from './extension-types.ts';
export * from './extension-loader.ts';
export * from './extension-hooks.ts';
export * from './extension-start.ts';
