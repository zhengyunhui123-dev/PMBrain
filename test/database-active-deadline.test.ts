import { expect, test } from 'bun:test';
import { databaseDeadline, windowsAwakeMs } from '../src/product/database/active-deadline.ts';

test('seed 28811: standby during a live query does not consume its deadline or reset elapsed execution', () => {
  let seed = 28811;
  for (let i = 0; i < 128; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    let awake = i ? seed % 60000 : 11000;
    let callback = () => {};
    let delay = 0, expired = 0, cleared = 0;
    const initial = awake;
    awake = 0;
    const dispose = databaseDeadline(60000, () => expired++, () => awake, (fn, ms) => {
      callback = fn;
      delay = ms;
      return () => { cleared++; };
    });
    expect(delay).toBe(60000);
    awake = initial;
    callback();
    expect(expired).toBe(0);
    expect(delay).toBe(60000 - initial);
    if (i % 2) dispose();
    awake = 60000 + (seed % 100);
    callback();
    expect(expired).toBe(i % 2 ? 0 : 1);
    if (i % 2) expect(cleared).toBe(1);
  }
});

test('missing clock keeps the original bounded timeout', () => {
  for (const start of [null, 1]) {
    let callback = () => {}, expired = false, now = start;
    databaseDeadline(100, () => { expired = true; }, () => now, fn => { callback = fn; return () => {}; });
    now = null;
    callback();
    expect(expired).toBe(true);
  }
  if (process.platform === 'win32') expect(windowsAwakeMs()).toBeGreaterThan(0);
});
