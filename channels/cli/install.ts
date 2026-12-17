// The installer, the CLI file itself and its update check (public, no secrets inside). Part of the CLI server
// (server.ts).
import {createHash} from 'node:crypto';
import {cliScripts, cliText} from '../../core/extensions.ts';
import {tierOf} from '../../core/access/index.ts';
import {cliUser, fail, perMinute, publicUrl} from './accounts.ts';
/** Installer, the CLI itself and its update check. */
export function installRoutes(app: any) {
 // Installer and the CLI itself (public, no secrets inside).
 // Update check: the CLI sends the sha256 of its own file. Only when it is the latest does the server hand out a
 // "checked, up to date" stamp, valid 1 hour (new versions reach everyone within the hour); otherwise it answers with the latest sha to download.
 app.get('/api/cli/client', async (req: any, reply: any) => {
  const user = cliUser(req);
  const role = tierOf(user);
  return reply.header('Cache-Control', 'private, no-store').header('Vary', 'Authorization')
   .send({id: user.id, role, name: user.name, scripts: cliScripts(role)});
 });
 const STAMP_TTL_MS = 36e5;
 app.get('/cli/version', perMinute(120), async (req: any) => {
  // The anonymous installer and version check use the same public executable.
  const src = cliText(publicUrl());
  const latest = createHash('sha256').update(src).digest('hex');
  const version = /const VERSION = '([^']+)'/.exec(src)?.[1] || '', released = /RELEASED = '([^']+)'/.exec(src)?.[1] || '';
  if (String(req.query?.sha || '') !== latest) return {latest: false, sha: latest, version, released};
  const stamp = {
   sha: latest, version, released, checked: new Date().toISOString(), expires: new Date(Date.now() + STAMP_TTL_MS).toISOString(),
   note: 'Update check complete: Herald CLI is up to date',
  };
  return {latest: true, version, released, stamp};
 });
 app.get('/cli/herald', async (_req: any, reply: any) => reply.type('text/javascript; charset=utf-8').send(cliText(publicUrl())));
 app.get('/cli/install.sh', async (_req: any, reply: any) => {
  const url = new URL(publicUrl() || 'http://127.0.0.1:18760');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))) {
   throw fail('CLI 安装地址需要 HTTPS，或本机 HTTP', 400);
  }
  const base = url.href.replace(/\/+$/, '');
  const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
  return reply.type('text/x-shellscript; charset=utf-8').send(`#!/bin/sh
# Herald CLI installer (needs Node.js 18+)
set -eu
umask 077
command -v node >/dev/null 2>&1 || { echo "Node.js 18 or newer is required: https://nodejs.org" >&2; exit 1; }
mkdir -p "$HOME/.local/bin"
tmp=$(mktemp "$HOME/.local/bin/.herald.XXXXXX")
trap 'rm -f "$tmp"' EXIT
status=$(curl -fsS -w '%{http_code}' ${quote(base + '/cli/herald')} -o "$tmp")
[ "$status" = 200 ] || { echo "Unexpected CLI download status $status" >&2; exit 1; }
chmod 755 "$tmp"
mv -f "$tmp" "$HOME/.local/bin/herald"
CFG="\${XDG_CONFIG_HOME:-$HOME/.config}/herald"; [ -f "$CFG/config.json" ] || { mkdir -p "$CFG"; printf '%s\\n' ${quote(JSON.stringify({server: base}))} > "$CFG/config.json"; }
echo "Installed to $HOME/.local/bin/herald"
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "Note: add $HOME/.local/bin to your PATH";; esac
echo "Next: herald login (Feishu) or herald login --key <key>"
`);
 });
}
