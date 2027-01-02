import {t as tr} from '../i18n/server.ts';
// Background upkeep orchestrator: re-exports all decomposed maintenance modules.
// Modules: snapshot.ts (DB snapshots & file archives), upkeep.ts (sweeps, retention, rules, brief, watch).
import {expireApprovals} from '../access/approvals.ts';
import {event, getSetting, setSetting} from '../store.ts';
import {hasActiveWorkers, isDraining, quiescent} from './scheduler.ts';
import {sweepRequests} from '../broker/desk.ts';
import {pruneTempDownloads} from '../api/artifacts.ts';
import {runHostActions} from '../host-actions.ts';
import {localTime} from '../profile.mjs';
import {snapshot} from './snapshot.ts';
import {dailyBrief, diskWatch, runRetention, sweepAgyHomes, sweepGuestInbox, sweepSessionScratch, trimDepCaches, watchRules} from './upkeep.ts';

// Document saver supplied by the main process at startup (used for the morning brief and by broker tools).
export let saveDoc: (p: any, id?: string) => any;
export function useSaveDoc(fn: (p: any, id?: string) => any) { saveDoc = fn; }

export {snapshot, sweepSessionScratch, sweepGuestInbox, sweepAgyHomes, runRetention};

// Optional deployment maintenance never replaces snapshots, retention or approval expiry.
type MaintenanceJob = () => Promise<void>;
const jobs = new Set<MaintenanceJob>();
export function registerMaintenanceJob(job: MaintenanceJob) { jobs.add(job); }

// Runs every 30 s; a pass that takes longer (a snapshot, a slow spaceInit) is not started twice.
let maintaining = false;
export async function scheduledMaintenance() {
 if (maintaining || isDraining()) return;
 maintaining = true;
 try { await maintenancePass(); } finally { maintaining = false; }
}

async function maintenancePass() {
 diskWatch();
 try { watchRules(); } catch (e: any) { event('error', tr("Task health check failed: ", "任务巡检失败：") + String(e?.message).slice(0, 200)); }
 try { sweepRequests(); } catch (e: any) { event('error', tr("Could not process pending request reminders or expiry: ", "待批准请求的提醒/过期处理失败：") + String(e?.message).slice(0, 200)); }
 try { expireApprovals(); } catch (e: any) { event('error', tr("Could not expire operation approvals: ", "操作审批过期处理失败：") + String(e?.message).slice(0, 200)); }
 for (const job of jobs) {
  if(isDraining())return;
  try { await job(); }
  catch { event('error', tr('A background maintenance job failed.', '后台维护任务执行失败。')); }
 }
 const stamp = localTime(new Date(), 16), day = stamp.slice(0, 10), time = stamp.slice(11);
 if (time >= getSetting('preferences').briefTime && getSetting('lastBrief') !== day) dailyBrief(day, saveDoc);
 if (time >= '03:00' && getSetting('lastSnapshot') !== day && !hasActiveWorkers()) {
  await quiescent(() => snapshot('daily-' + day));
  setSetting('lastSnapshot', day);
 }
 // After the night's snapshot: scratch of sessions idle for two weeks, superseded generations after a day, and retention.
 if (time >= '04:00' && getSetting('lastSessionSweep') !== day) {
  setSetting('lastSessionSweep', day);
  await sweepSessionScratch().catch(e => event('error', tr("Session cleanup failed: ", "会话临时文件清理失败：") + String(e?.message).slice(0, 200)));
  await sweepGuestInbox().catch(e => event('error', tr("Guest inbox cleanup failed: ", "访客 inbox 临时文件清理失败：") + String(e?.message).slice(0, 200)));
  await sweepAgyHomes().catch(e => event('error', tr("Antigravity session cache cleanup failed: ", "Antigravity 会话缓存清理失败：") + String(e?.message).slice(0, 200)));
  try { pruneTempDownloads(); } catch (e: any) { event('error', tr("Temporary link cleanup failed: ", "过期临时下载链接清理失败：") + String(e?.message).slice(0, 200)); }
  await trimDepCaches().catch(e => event('error', tr("Dependency cache cleanup failed: ", "共享依赖缓存清理失败：") + String(e?.message).slice(0, 200)));
  await runHostActions('retain').catch(() => event('error', tr('A host cleanup action failed.','宿主清理操作失败。')));
  await runRetention().catch(e => event('error', tr("Overnight retention cleanup failed: ", "夜间数据保留清理失败：") + String(e?.message).slice(0, 200)));
 }
}
