// Configuration shared by deployment scripts, the control service, and host-side workers.
// A named instance gets independent storage, Docker objects and unit names. Explicit
// subnets, addresses and ports allow operators to fit an existing host network.
export function instanceConfig(env: NodeJS.ProcessEnv) {
 const tag = env.HERALD_INSTANCE || '';
 const prefix = tag || 'herald';
 const service = env.HERALD_SERVICE || env.HERALD_SERVICE || prefix;
 if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(prefix) || !/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$/.test(service)) {
  throw new Error('Invalid instance or service name');
 }
 // Local worker names append a hyphen and a task ID. Reserve the routing prefix even across that join.
 if (/^hw-[a-z0-9]{1,48}--/.test(prefix + '-')) throw new Error('Reserved worker routing prefix');
 const etcDir = env.HERALD_ETC_DIR || '/etc/' + prefix;
 const internal = env.HERALD_SUBNET_INTERNAL || '172.30.77.0/24';
 const guest = env.HERALD_SUBNET_GUEST || '172.30.78.0/24';
 const gateway = env.HERALD_GW_INTERNAL || internal.split('/')[0].replace(/\.\d+$/, '.1');
 const guestGateway = env.HERALD_GW_GUEST || guest.split('/')[0].replace(/\.\d+$/, '.1');
 const brokerPort = Number(env.HERALD_BROKER_PORT || env.HERALD_BROKER_PORT || 18761);
 if (!Number.isInteger(brokerPort) || brokerPort < 1 || brokerPort > 65535) throw new Error('Invalid broker port');
 const brokerHost = env.HERALD_BROKER_HOST || env.HERALD_BROKER_HOST || gateway;
 return {
  tag, prefix, service, etcDir,
  data: env.HERALD_DATA || env.HERALD_DATA || '/srv/' + prefix,
  key: env.HERALD_KEY || env.HERALD_KEY || etcDir + '/master.key',
  app: env.HERALD_APP_DIR || env.HERALD_APP || '/opt/' + prefix + '/app',
  internal, guest, gateway, guestGateway,
  netInternal: env.HERALD_NET_INTERNAL || prefix + '-internal',
  netGuest: env.HERALD_NET_GUEST || prefix + '-guest',
  brokerHost, brokerPort,
  brokerURL: `http://${brokerHost}:${brokerPort}`,
  guestBrokerURL: `http://${guestGateway}:${brokerPort}`,
  proxy: env.HERALD_EGRESS_IP || gateway.replace(/\.\d+$/, '.60'),
  proxyRW: env.HERALD_EGRESS_RW_IP || gateway.replace(/\.\d+$/, '.61'),
  proxyOwner: env.HERALD_EGRESS_OWNER_IP || gateway.replace(/\.\d+$/, '.62'),
  proxyGuest: env.HERALD_EGRESS_GUEST_IP || guestGateway.replace(/\.\d+$/, '.60'),
 };
}

export const instance = instanceConfig(process.env);
