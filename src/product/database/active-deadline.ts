type Clock = () => number | null;
let clock: Clock | undefined;

export function windowsAwakeMs(): number | null {
  if (process.platform !== 'win32' || typeof Bun === 'undefined') return null;
  try {
    if (!clock) {
      const { dlopen, ptr } = require('bun:ffi') as typeof import('bun:ffi');
      const kernel = dlopen('kernel32.dll', { QueryUnbiasedInterruptTime: { args: ['ptr'], returns: 'i32' } });
      const ticks = new BigUint64Array(1);
      clock = () => kernel.symbols.QueryUnbiasedInterruptTime(ptr(ticks)) ? Number(ticks[0]) / 10000 : null;
    }
    return clock();
  } catch {
    clock = () => null;
    return null;
  }
}

function schedule(fn: () => void, delay: number) {
  const timer = setTimeout(fn, delay);
  timer.unref();
  return () => clearTimeout(timer);
}

export function databaseDeadline(ms: number, expire: () => void, now: Clock = windowsAwakeMs, scheduleTimer = schedule) {
  const start = now();
  let closed = false;
  function check() {
    if (closed) return;
    const end = now();
    if (start !== null && end !== null && end >= start && end - start < ms) {
      cancel = scheduleTimer(check, Math.ceil(ms - (end - start)));
      return;
    }
    closed = true;
    expire();
  }
  let cancel = scheduleTimer(check, ms);
  return () => { closed = true; cancel(); };
}
