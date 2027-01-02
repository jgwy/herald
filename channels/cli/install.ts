// The installer, the CLI file itself and its update check (public, no secrets inside). Part of the CLI server
// (server.ts).
import {getLocale,t} from '../../core/i18n/server.ts';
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
  // Always authenticate first so revoked/disabled keys immediately get 401/403 even with If-None-Match.
  const user = cliUser(req);
  const role = tierOf(user);
  const payload = {id: user.id, role, name: user.name, scripts: cliScripts(role)};
  const etag = '"' + createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16) + '"';
  reply.header('Cache-Control', 'private, no-store').header('Vary', 'Authorization').header('ETag', etag);
  if (String(req.headers['if-none-match'] || '').trim() === etag) return reply.code(304).send();
  return reply.send(payload);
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
   note: t('Update check complete: Herald CLI is up to date','已完成更新检查，Herald CLI 为最新版本'),
  };
  return {latest: true, version, released, stamp};
 });
 app.get('/cli/herald', async (_req: any, reply: any) => reply.type('text/javascript; charset=utf-8').send(cliText(publicUrl())));
 app.get('/cli/install.sh', async (_req: any, reply: any) => {
  const url = new URL(publicUrl() || 'http://127.0.0.1:18760');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))) {
   throw fail(t('Use HTTPS or localhost HTTP for the CLI installer.','CLI 安装地址需要 HTTPS，或本机 HTTP'), 400);
  }
  const base = url.href.replace(/\/+$/, '');
  const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
  return reply.header('Vary','Accept-Language').header('Content-Language',getLocale()).type('text/x-shellscript; charset=utf-8').send(`#!/bin/sh
# Herald CLI installer (needs Node.js 26.15.1+)
set -eu
umask 077
command -v node >/dev/null 2>&1 && node -e 'const [m,n,p]=process.versions.node.split(".").map(Number);process.exit(m>26 || (m===26 && (n>15 || (n===15 && p>=1))) ? 0 : 1)' || { echo "${t('Node.js 26.15.1 or newer is required: https://nodejs.org','需要 Node.js 26.15.1 或更新版本，下载地址 https://nodejs.org')}" >&2; exit 1; }
mkdir -p "$HOME/.local/bin"
tmp=$(mktemp "$HOME/.local/bin/.herald.XXXXXX")
trap 'rm -f "$tmp"' EXIT
status=$(curl -fsS -w '%{http_code}' ${quote(base + '/cli/herald')} -o "$tmp")
[ "$status" = 200 ] || { echo "${t('Unexpected CLI download status $status','CLI 下载返回异常状态 $status')}" >&2; exit 1; }
chmod 755 "$tmp"
mv -f "$tmp" "$HOME/.local/bin/herald"
CFG="\${XDG_CONFIG_HOME:-$HOME/.config}/herald"; [ -f "$CFG/config.json" ] || { mkdir -p "$CFG"; printf '%s\\n' ${quote(JSON.stringify({server: base}))} > "$CFG/config.json"; }
echo "${t('Installed to $HOME/.local/bin/herald','已安装到 $HOME/.local/bin/herald')}"
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "${t('Note: add $HOME/.local/bin to your PATH','请将 $HOME/.local/bin 加入 PATH')}";; esac
echo "${t('Next: herald login (Feishu) or herald login --key <key>','下一步运行 herald login（飞书）或 herald login --key <密钥>')}"
`);
 });
}
