// Reference team portal extension (opt-in via profile.extensions or HERALD_EXTENSIONS).
// Demonstrates plugin migrations, runtime facts, inbound slash commands, and outbound policy checks.
import {db, defineExtension, localTime, now, TZ_LABEL} from '../../core/sdk.ts';

function portalCount(): number {
 try {
  const row: any = db.prepare('SELECT COUNT(*) AS n FROM portal_announcements').get();
  return Number(row?.n || 0);
 } catch {
  return 0;
 }
}

export default defineExtension({
 name: 'example-team-portal',
 optIn: true,
 migrations: [
  {
   version: 1,
   name: 'create_portal_announcements',
   up: (conn) => {
    conn.exec(`
     CREATE TABLE IF NOT EXISTS portal_announcements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL
     )
    `);
   },
  },
 ],
 inbound: {
  commands: {
   '/portal': {
    description: 'Show team portal status or record a short announcement.',
    run: (arg) => {
     const text = arg.trim();
     if (!text) {
      return `Team portal is active (${portalCount()} announcement(s) saved, ${TZ_LABEL} ${localTime()}).`;
     }
     db.prepare('INSERT INTO portal_announcements(title,created_at) VALUES(?,?)').run(text.slice(0, 120), now());
     return `Saved portal announcement (#${portalCount()}): ${text.slice(0, 120)}`;
    },
   },
  },
 },
 outboundChecks: (_origin, body) => {
  if (/\[INTERNAL-DRAFT\]/i.test(body)) return ['Contains internal draft marker ([INTERNAL-DRAFT])'];
  return [];
 },
 runtimeFacts: () => ({
  portalAnnouncements: portalCount(),
  portalMode: 'reference',
 }),
 stateForActor: () => ({
  announcements: portalCount(),
 }),
 status: () => [`Team portal: ${portalCount()} announcement(s)`],
});
