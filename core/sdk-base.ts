// The light part of the Herald SDK, for code that runs in its own process (a harness's host driver, a login helper):
// data, profile and prompts only — importing core/sdk.ts there would load the whole control service.
export {db, root, instanceShmDir, seal, unseal, hash, getSetting, setSetting, credential, saveCredential, event, now} from './store.ts';
export {AGENT, OWNER, OWNER_FULL, TZ, TZ_LABEL, profile, profileEnv, localTime, tzOffset, formatMoney} from './profile.mjs';
export {systemFor, sessionSystem, lineDiff, updateNote} from '../prompts/index.mjs';
export {kbWrite} from './knowledge/kb.ts';
export {depCacheHostEnv} from './tasks/dep-cache.ts';

import {instance} from './instance.ts';

/** Login helpers run in a fresh systemd unit, outside the parent service environment. */
export function loginUnitArgs(name: string): string[] {
 return [
  `--unit=${instance.prefix}-${name}-login`,
  `--setenv=HERALD_INSTANCE=${instance.tag}`,
  `--setenv=HERALD_DATA=${instance.data}`,
  `--setenv=HERALD_KEY=${instance.key}`,
 ];
}

/** Host drivers use Docker's name-only -e syntax. The worker restores each field;
 * neither secrets nor Docker settings supplied by an MCP server become host arguments. */
export function containerMcpCommand(container: string, server: {
 command: string; args?: string[]; env?: Record<string, string>;
}) {
 const args = ['exec', '-i'];
 const env: Record<string, string> = {};
 for (const [name, value] of Object.entries(server.env || {})) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('Invalid MCP environment key');
  const key = 'HERALD_STDIO_' + name;
  args.push('-e', key);
  // Preserve multiline and literal dollar-prefixed values across both driver config parsers.
  env[key] = Buffer.from(String(value)).toString('base64');
 }
 args.push(container, '/usr/local/bin/node', '/opt/worker/core/protocols/container-mcp.mjs', server.command, ...(server.args || []));
 return {command: 'docker', args, env};
}
