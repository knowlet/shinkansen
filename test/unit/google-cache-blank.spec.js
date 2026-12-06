import { test, expect } from '@playwright/test';

const store = {};
globalThis.chrome = {
  storage: {
    local: {
      get: async keys => keys === null ? { ...store } :
        Object.fromEntries(keys.filter(k => k in store).map(k => [k, store[k]])),
      set: async items => { Object.assign(store, items); },
    },
  },
};

const { getBatch, hashText, setBatch } = await import('../../shinkansen/lib/cache.js?google-cache-blank');
const key = async (text, suffix) => `tc_${await hashText(text)}${suffix}`;

test('stale Google entries miss without queuing a touch over their replacement', async () => {
  const bad = 'nonblank source';
  const good = 'usable source';
  const blank = ' \t ';
  const suffixes = ['_gt', '_gt_yt'];
  const [pageKey, subtitleKey, goodKey, blankKey, geminiKey] = await Promise.all([
    key(bad, '_gt'), key(bad, '_gt_yt'), key(good, '_gt'), key(blank, '_gt'), key(bad, ''),
  ]);
  store[pageKey] = ' \t '; // old unwrapped value
  store[subtitleKey] = { v: ' \t ', t: 1 };
  store[goodKey] = { v: '正常', t: 1 };
  store[blankKey] = { v: ' \t ', t: 1 };
  store[geminiKey] = { v: ' \t ', t: 1 };

  const timers = [];
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, delay, ...args) => {
    if (delay !== 5000) return originalSetTimeout(fn, delay, ...args);
    timers.push(fn);
    return timers.length;
  };
  try {
    const hits = await Promise.all(suffixes.map(suffix => getBatch([bad], suffix)));
    expect(await getBatch([good, blank], '_gt')).toEqual(['正常', ' \t ']);
    expect(await getBatch([bad])).toEqual([' \t ']);

    for (const suffix of suffixes) await setBatch([bad], ['新譯文'], suffix);
    expect(timers).toHaveLength(1);
    timers.shift()();
    expect(store[goodKey].t).toBeGreaterThan(1); // deferred touch actually ran
    expect(store[pageKey].v).toBe('新譯文');
    expect(store[subtitleKey].v).toBe('新譯文');
    expect(hits).toEqual([[null], [null]]);
    for (const suffix of suffixes) expect(await getBatch([bad], suffix)).toEqual(['新譯文']);
    timers.shift()();
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});
