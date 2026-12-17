// Intranet watch. When profile.network.intranetProxy and a GitLab host are set, the host is fetched through the proxy a few
// minutes after start and then every network.intranetCheckMinutes (default 15). On a failure the optional repair command
// (network.intranetRepair, an argv array run on the host, e.g. a script that switches a VPN client back on) runs once and
// the host is fetched again. The owner hears once when the intranet goes down and once when it is back, not every round.
import {execFile} from 'node:child_process';
import {profile} from './profile.mjs';
import {event} from './store.ts';
import {notifyOwner} from './conversation/collab.ts';

const FIRST_CHECK_MS = 180000;
const REPAIR_TIMEOUT_MS = 330000;   // a click, then a container restart, each with time to come up

function probe(proxy: string, host: string): Promise<string> {
 const args = ['-sS', '-o', '/dev/null', '-m', '20', '-w', '%{http_code}', '-x', proxy, `https://${host}/`];
 return new Promise((done) => execFile('curl', args, (e, out) => {
  const code = String(out).trim();
  done(!e && /^[23]\d\d$/.test(code) ? '' : String(e?.message || code).slice(0, 120));
 }));
}

function repair(argv: string[]): Promise<string> {
 return new Promise((done) => execFile(argv[0], argv.slice(1), {timeout: REPAIR_TIMEOUT_MS}, (e, out, err) => {
  // The command's own last line says what it did, also when it failed; the error text only when it printed nothing.
  const said = String(out).trim().split('\n').pop() || '';
  done((said || String(e ? err || e.message : '').trim().split('\n').pop() || '').slice(0, 160));
 }));
}

export function watchIntranet() {
 const net = profile.network;
 const proxy = net.intranetProxy;
 const host = String(profile.gitlab?.host || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
 if (!proxy || !host) return;
 const vpn = net.vpnName ? `${net.vpnName}（公司内网）` : '公司内网';
 const where = net.vpnContainer ? ` ${net.vpnContainer} 的 VPN ` : '内网 VPN / 代理';
 const every = Math.max(1, Number(net.intranetCheckMinutes) || 15) * 60000;
 let down = false;

 async function check() {
  let failure = await probe(proxy, host);
  let repaired = '';
  if (failure && Array.isArray(net.intranetRepair) && net.intranetRepair.length) {
   repaired = await repair(net.intranetRepair.map(String));
   failure = await probe(proxy, host);
   if (!failure) event('system', `${vpn}断开后已自动重连：${repaired}`);
  }
  if (failure && !down) {
   down = true;
   const tried = repaired ? `；自动重连没成功（${repaired}）` : '';
   event('error', `${vpn}不通：${failure}${tried}；请检查${where}是否已连接`);
   notifyOwner(`${vpn}连不上（${host}）${tried}，内网的 GitLab 等暂时用不了。请检查${where}，恢复后我会再说一声。`);
  }
  if (!failure && down) {
   down = false;
   event('system', `${vpn}已恢复`);
   notifyOwner(`${vpn}已恢复，${host} 可以访问了。`);
  }
 }

 const run = () => check().catch((e) => event('error', `内网检查出错：${String(e?.message || e).slice(0, 120)}`));
 setTimeout(() => { run(); setInterval(run, every).unref(); }, FIRST_CHECK_MS).unref();
}
