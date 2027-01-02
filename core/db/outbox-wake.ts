// Wake the local sender after the transaction that queued a message has ended.
// A burst of inserts shares one callback. Only an earlier deadline replaces it.
let send: (()=>void) | undefined;
let immediate: NodeJS.Immediate | undefined;
let timer: NodeJS.Timeout | undefined;
let deadline = Infinity;

export function onEnqueue(callback?:()=>void) {
 clearImmediate(immediate);
 clearTimeout(timer);
 immediate=timer=undefined;
 deadline=Infinity;
 send=callback;
}

function fire() {
 immediate=timer=undefined;
 deadline=Infinity;
 send?.();
}

export function wakeOutbox(at=0) {
 if (!send || immediate || at>=deadline) return;
 clearTimeout(timer);
 const delay=at-Date.now();
 if (delay<=0) {
  immediate=setImmediate(fire);
 } else {
  deadline=at;
  timer=setTimeout(fire,Math.min(delay,2_147_483_647)).unref();
 }
}
