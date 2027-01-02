// cliRoutes(app): mounts every CLI and login route (called from core/main.ts), the public site, and extensions' CLI
// routes. Part of the CLI server (server.ts).
import {t} from '../../core/i18n/server.ts';
import {event} from '../../core/store.ts';
import {mountCliRoutes} from '../../core/extensions.ts';
import {announceRelease, siteRoutes} from './site.ts';
import {cliUser, ownerOnly, publicUrl} from './accounts.ts';
import {adminRoutes} from './admin.ts';
import {fileRoutes} from './files.ts';
import {installRoutes} from './install.ts';
import {loginRoutes} from './login.ts';
import {accountRoutes, requestRoutes} from './requests.ts';
export function cliRoutes(app: any) {
 // The public page and changelog (site.ts); a new release's changelog goes to the release chat once the service is up.
 siteRoutes(app, publicUrl);
 setTimeout(() => { try { announceRelease(); } catch (e: any) { event('error', t('CLI announcement failed: ','CLI 更新公告失败：') + String(e?.message).slice(0, 200)); } }, 60e3).unref();
 loginRoutes(app);
 accountRoutes(app);
 requestRoutes(app);
 fileRoutes(app);
 adminRoutes(app);
 installRoutes(app);
 // Extensions' CLI API (/api/cli/<their paths>), authenticated with the same keys.
 mountCliRoutes(app, {cliUser, ownerOnly});
}
