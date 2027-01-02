// Resolve the same non-secret settings for installation, egress, and restarts.
// Only these fields are persisted. Do not copy the process environment to disk.
import {existsSync, readFileSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {instance, instanceConfig} from '../core/instance.ts';

const file = instance.etcDir + '/instance.env';
const saved = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {};
const env = {...saved, ...process.env};
// Explicit legacy HERALD_* overrides from the caller take precedence over saved HERALD_* in instance.env.
for (const [legacy, canon] of [
 ['HERALD_DATA', 'HERALD_DATA'],
 ['HERALD_APP', 'HERALD_APP_DIR'],
 ['HERALD_SERVICE', 'HERALD_SERVICE'],
 ['HERALD_KEY', 'HERALD_KEY'],
 ['HERALD_PORT', 'HERALD_PORT'],
 ['HERALD_BROKER_HOST', 'HERALD_BROKER_HOST'],
 ['HERALD_BROKER_PORT', 'HERALD_BROKER_PORT'],
]) {
 if (process.env[legacy] !== undefined && process.env[canon] === undefined) {
  env[canon] = process.env[legacy];
 }
}
const c = instanceConfig(env);
if (saved.HERALD_INSTANCE !== undefined && saved.HERALD_INSTANCE !== c.tag) {
 throw new Error('Instance directory is already in use by a different instance');
}
const appProfile = c.app + '/config/profile.json';
const dataProfile = c.data + '/config/profile.json';
// Match core/profile.mjs when an instance was initialized outside the application tree.
const profile = env.HERALD_CONFIG || (!existsSync(appProfile) && existsSync(dataProfile) ? dataProfile : appProfile);
const config = env.HERALD_PORT || env.HERALD_PORT || !existsSync(profile) ? {} : JSON.parse(readFileSync(profile, 'utf8'));
const port = Number(env.HERALD_PORT || env.HERALD_PORT || config.port || 18760);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid dashboard port');
const fields = {
 HERALD_INSTANCE: c.tag, HERALD_SERVICE: c.service, HERALD_PORT: port,
 HERALD_ETC_DIR: c.etcDir, HERALD_DATA: c.data, HERALD_APP_DIR: c.app, HERALD_KEY: c.key,
 HERALD_CONFIG: profile, HERALD_NET_INTERNAL: c.netInternal, HERALD_NET_GUEST: c.netGuest,
 HERALD_SUBNET_INTERNAL: c.internal, HERALD_SUBNET_GUEST: c.guest,
 HERALD_GW_INTERNAL: c.gateway, HERALD_GW_GUEST: c.guestGateway,
 HERALD_BROKER_HOST: c.brokerHost, HERALD_BROKER_PORT: c.brokerPort,
 HERALD_EGRESS_IP: c.proxy, HERALD_EGRESS_RW_IP: c.proxyRW,
 HERALD_EGRESS_OWNER_IP: c.proxyOwner, HERALD_EGRESS_GUEST_IP: c.proxyGuest,
};
if (env.HERALD_LOW_MEMORY && !['0','1'].includes(env.HERALD_LOW_MEMORY)) throw Error('HERALD_LOW_MEMORY must be 0 or 1');
for (const key of ['HERALD_LOW_MEMORY','HERALD_SKILLS','HERALD_NET_EGRESS', 'HERALD_CA_VOL', 'HERALD_EGRESS_IMAGE', 'HERALD_EGRESS_AUTH_USER']) {
 if (env[key]) fields[key] = env[key];
}
for (const [name, value] of Object.entries(fields)) {
 if (!/^[a-zA-Z0-9./_:@+-]*$/.test(String(value))) throw new Error('Invalid instance setting ' + name);
}
for (const path of [c.app, c.etcDir, c.data, c.key, profile, ...(env.HERALD_SKILLS ? [env.HERALD_SKILLS] : [])]) {
 if (!path.startsWith('/') || path === '/' || path.split('/').includes('..')) throw new Error('Expected an absolute installation path');
}
if (process.argv[2] === 'unit') {
 const template = readFileSync(new URL('./herald.service', import.meta.url), 'utf8');
 const paths = {'/opt/herald/app': c.app, '/srv/herald': c.data, '/etc/herald/master.key': c.key, '/etc/herald': c.etcDir};
 const unit=env.HERALD_LOW_MEMORY==='1'
  ? template.replace('ExecStart=/usr/local/bin/node ', 'ExecStart=/usr/local/bin/node --optimize-for-size --max-semi-space-size=2 --import ./deploy/compile-cache.mjs ')
  : template;
 process.stdout.write(unit.replace(/\/opt\/herald\/app|\/srv\/herald|\/etc\/herald\/master\.key|\/etc\/herald/g, path => paths[path]));
} else {
 for (const [name, value] of Object.entries(fields)) console.log(name + '=' + value);
}
