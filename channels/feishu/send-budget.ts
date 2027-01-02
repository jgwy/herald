// Feishu shares a five-send rolling budget across bots in a group.
// Reserve at the actual call time, including direct sends after a rejected reply.
import {setTimeout as wait} from 'node:timers/promises';

const windows = new Map<string, number[]>();
let cleanup: NodeJS.Timeout | undefined;
function sweep() {
 cleanup = undefined;
 const cutoff = performance.now() - 1000;
 for (const [key, times] of windows) if (times.at(-1)! <= cutoff) windows.delete(key);
 if (windows.size) cleanup = setTimeout(sweep, 1000).unref();
}

export async function sendSlot(target: string) {
 for (;;) {
  const now = performance.now();
  const times = windows.get(target) ?? [];
  while (times.length && times[0] <= now - 1000) times.shift();
  if (times.length < 5) {
   times.push(now);
   windows.set(target, times);
   cleanup ??= setTimeout(sweep, 1000).unref();
   return;
  }
  await wait(Math.ceil(times[0] + 1000 - now));
 }
}
