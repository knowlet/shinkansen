// Synthetic storage and manual 5-second timers: no browser or translation API.
import { test, expect } from '@playwright/test';

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

let cache, store, timers, deadlines, hooks, writes, originalChrome, originalSetTimeout, originalClearTimeout;
let moduleId = 0;

test.beforeEach(async () => {
  store = { settings: { preserved: true } };
  timers = new Map();
  deadlines = new Map();
  hooks = {};
  writes = [];
  originalChrome = globalThis.chrome;
  originalSetTimeout = globalThis.setTimeout;
  originalClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay !== 5000 && delay !== 10000) return originalSetTimeout(callback, delay, ...args);
    const id = {};
    (delay === 5000 ? timers : deadlines).set(id, () => callback(...args));
    return id;
  };
  globalThis.clearTimeout = id => {
    if (!timers.delete(id) && !deadlines.delete(id)) originalClearTimeout(id);
  };
  globalThis.chrome = { storage: {
    sync: { get: async () => ({}), remove: async () => {} },
    local: {
      get: async keys => {
        const snapshot = structuredClone(keys === null ? store : Object.fromEntries(
          (Array.isArray(keys) ? keys : [keys]).filter(k => k in store).map(k => [k, store[k]]),
        ));
        if (hooks.get) await hooks.get(keys);
        return snapshot;
      },
      set: async items => {
        writes.push(structuredClone(items));
        if (hooks.set) await hooks.set(items);
        Object.assign(store, structuredClone(items));
      },
      remove: async keys => {
        if (hooks.remove) await hooks.remove(keys);
        for (const key of (Array.isArray(keys) ? keys : [keys])) delete store[key];
      },
    },
  } };
  // Each test gets its own pending-touch buffer and lifecycle state.
  cache = await import(`../../shinkansen/lib/cache.js?clear-test=${++moduleId}`);
});

test.afterEach(() => {
  timers.clear();
  deadlines.clear();
  globalThis.chrome = originalChrome;
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
});

async function seed() {
  const key = 'tc_' + await cache.hashText('hello');
  store[key] = { v: 'old translation', t: 1 };
  return key;
}

function flushTimers() {
  for (const [id, callback] of [...timers]) {
    timers.delete(id);
    callback();
  }
}

function expectEmpty() {
  expect(Object.keys(store).filter(k => k.startsWith('tc_') || k.startsWith('gloss_'))).toEqual([]);
  expect(store.settings).toEqual({ preserved: true });
}

test('clear cancels queued touches and does not resurrect deleted translations', async () => {
  await seed();
  expect(await cache.getBatch(['hello'])).toEqual(['old translation']);
  expect(timers.size).toBe(1);
  expect(await cache.clearAll()).toBe(1);
  expect(timers.size).toBe(0);
  flushTimers();
  await Promise.resolve();
  expectEmpty();
  expect(timers.size).toBe(0);
});

for (const kind of ['translation', 'glossary']) {
  test(`clear waits for an already-running ${kind} touch write`, async () => {
    const entered = deferred(), release = deferred();
    hooks.set = async () => { entered.resolve(); await release.promise; };
    if (kind === 'translation') {
      await seed();
      await cache.getBatch(['hello']);
      flushTimers();
    } else {
      store.gloss_example = { v: [{ source: 'hello', target: 'old' }], t: 1 };
      await cache.getGlossary('example');
    }
    await entered.promise;
    let clearSettled = false;
    const clearing = cache.clearAll().then(value => { clearSettled = true; return value; });
    // Drain microtasks while the storage write remains explicitly blocked.
    for (let i = 0; i < 12; i++) await Promise.resolve();
    const settledBeforeWrite = clearSettled;
    release.resolve();
    await clearing;
    await Promise.resolve();
    expect(settledBeforeWrite).toBe(false);
    expectEmpty();
  });

  for (const timing of ['before clear', 'during clear']) {
    test(`${kind} read started ${timing} cannot queue a stale touch after clear`, async () => {
      await seed();
      store.gloss_example = { v: [{ source: 'hello', target: 'old' }], t: 1 };
      const readEntered = deferred(), releaseRead = deferred();
      const removeEntered = deferred(), releaseRemove = deferred();
      hooks.get = async keys => {
        if (Array.isArray(keys) || keys === 'gloss_example') {
          readEntered.resolve();
          await releaseRead.promise;
        }
      };
      hooks.remove = async () => { removeEntered.resolve(); await releaseRemove.promise; };
      const read = () => kind === 'translation' ? cache.getBatch(['hello']) : cache.getGlossary('example');
      let reading, clearing;
      if (timing === 'before clear') {
        reading = read();
        await readEntered.promise;
        clearing = cache.clearAll();
        await removeEntered.promise;
      } else {
        clearing = cache.clearAll();
        await removeEntered.promise;
        reading = read();
        await readEntered.promise;
      }
      releaseRemove.resolve();
      await clearing;
      releaseRead.resolve();
      expect(await reading).toEqual(kind === 'translation' ? ['old translation'] : [{ source: 'hello', target: 'old' }]);
      flushTimers();
      await Promise.resolve();
      expectEmpty();
      expect(writes).toEqual([]);
    });
  }
}

test('concurrent clears serialize removals and suppress touches until both finish', async () => {
  const key = await seed();
  await cache.getBatch(['hello']);
  const firstEntered = deferred(), releaseFirst = deferred();
  let removes = 0;
  hooks.remove = async () => {
    removes++;
    firstEntered.resolve();
    await releaseFirst.promise;
  };
  const first = cache.clearAll();
  await firstEntered.promise;
  const second = cache.clearAll();
  expect(await cache.getBatch(['hello'])).toEqual(['old translation']);
  expect(timers.size).toBe(0);
  expect(removes).toBe(1);
  releaseFirst.resolve();
  expect(await first).toBe(1);
  expect(await second).toBe(0);
  expect(removes).toBe(1);
  expectEmpty();
  expect(writes).toEqual([]);
  hooks.remove = null;
  await cache.setBatch(['hello'], ['fresh']);
  expect(await cache.getBatch(['hello'])).toEqual(['fresh']);
  expect(timers.size).toBe(1);
  flushTimers();
  await new Promise(resolve => setImmediate(resolve));
  expect(store[key].v).toBe('fresh');
  expect(await cache.clearAll()).toBe(1);
  expect(await cache.clearAll()).toBe(0);
  expectEmpty();
});

for (const operation of ['get', 'remove']) {
  test(`clear ${operation} failure releases touch suppression for subsequent reads`, async () => {
    const key = await seed();
    const failure = new Error(`synthetic ${operation} failure`);
    hooks[operation] = async () => { throw failure; };
    await expect(cache.clearAll()).rejects.toThrow(failure.message);
    hooks[operation] = null;
    expect(await cache.getBatch(['hello'])).toEqual(['old translation']);
    expect(timers.size).toBe(1);
    flushTimers();
    await new Promise(resolve => setImmediate(resolve));
    expect(store[key].t).toBeGreaterThan(1);
    expect(await cache.clearAll()).toBe(1);
    expectEmpty();
  });
}

test('a rejected in-flight touch does not reject or strand clear', async () => {
  await seed();
  const entered = deferred(), release = deferred();
  hooks.set = async () => { entered.resolve(); await release.promise; };
  await cache.getBatch(['hello']);
  flushTimers();
  await entered.promise;
  const clearing = cache.clearAll();
  release.reject(new Error('synthetic touch failure'));
  await expect(clearing).resolves.toBe(1);
  expectEmpty();
  hooks.set = null;
  await cache.setBatch(['hello'], ['fresh']);
  expect(await cache.getBatch(['hello'])).toEqual(['fresh']);
  flushTimers();
  await Promise.resolve();
  expect(Object.values(store).some(v => v?.v === 'fresh')).toBe(true);
});

test('version-triggered clearing cannot be undone by a queued touch', async () => {
  await seed();
  store.__cacheVersion = 'old';
  await cache.getBatch(['hello']);
  expect(await cache.checkVersionAndClear('new')).toEqual({ cleared: true, removed: 1, oldVersion: 'old' });
  flushTimers();
  await Promise.resolve();
  expectEmpty();
  expect(store.__cacheVersion).toBe('new');
});

for (const kind of ['translation', 'glossary']) {
  const put = (cache, value) => kind === 'translation'
    ? cache.setBatch(['hello'], [value])
    : cache.setGlossary('example', [{ source: 'hello', target: value }]);
  const read = cache => kind === 'translation'
    ? cache.getBatch(['hello'])
    : cache.getGlossary('example');
  const result = value => kind === 'translation'
    ? [value]
    : [{ source: 'hello', target: value }];

  test(`clear runs after earlier ${kind} write and before later write`, async () => {
    const entered = deferred(), release = deferred();
    let blocked = false;
    hooks.set = async () => {
      if (blocked) return;
      blocked = true;
      entered.resolve();
      await release.promise;
    };
    const earlier = put(cache, 'before');
    await entered.promise;
    const clearing = cache.clearAll();
    const later = put(cache, 'after');
    await new Promise(resolve => setImmediate(resolve));
    expect(writes.length).toBe(1);
    release.resolve();
    await earlier;
    expect(await clearing).toBe(1);
    await later;
    expect(await read(cache)).toEqual(result('after'));
    expect(await cache.clearAll()).toBe(1);
    expectEmpty();
  });

  test(`hung ${kind} touch causes clear failure, not false success or deferred deletion`, async () => {
    await put(cache, 'before');
    const entered = deferred(), release = deferred();
    hooks.set = async () => { entered.resolve(); await release.promise; };
    expect(await read(cache)).toEqual(result('before'));
    flushTimers();
    await entered.promise;
    const clearing = cache.clearAll();
    const failure = expect(clearing).rejects.toThrow('快取儲存仍在忙碌');
    expect(deadlines.size).toBe(1);
    for (const [id, callback] of [...deadlines]) {
      deadlines.delete(id);
      callback();
    }
    await failure;
    expect(await read(cache)).toEqual(result('before'));
    hooks.set = null;
    release.resolve();
    await put(cache, 'after');
    expect(await read(cache)).toEqual(result('after'));
    expect(await cache.clearAll()).toBe(1);
    expectEmpty();
    expect(deadlines.size).toBe(0);
  });
}

test('a queued touch cannot overwrite a freshly cached translation', async () => {
  const key = await seed();
  await cache.getBatch(['hello']);
  await cache.setBatch(['hello'], ['new translation']);
  flushTimers();
  await new Promise(resolve => setImmediate(resolve));
  expect(store[key].v).toBe('new translation');
});

test('a queued touch cannot resurrect a translation removed by quota eviction', async () => {
  const key = await seed();
  await cache.getBatch(['hello']);
  let fail = true;
  hooks.set = async items => {
    if (fail && Object.keys(items).some(k => k.startsWith('tc_') && k !== key)) {
      fail = false;
      throw new Error('QUOTA_BYTES');
    }
  };
  await cache.setBatch(['other'], ['fresh']);
  expect(key in store).toBe(false);
  flushTimers();
  await new Promise(resolve => setImmediate(resolve));
  expect(key in store).toBe(false);
  expect(await cache.getBatch(['other'])).toEqual(['fresh']);
});

test('an in-flight glossary touch cannot overwrite the next glossary value', async () => {
  const entered = deferred(), release = deferred();
  store.gloss_example = { v: [{ source: 'hello', target: 'old' }], t: 1 };
  hooks.set = async items => {
    if (items.gloss_example?.v?.[0]?.target === 'old') {
      entered.resolve();
      await release.promise;
    }
  };
  await cache.getGlossary('example');
  await entered.promise;
  const next = cache.setGlossary('example', [{ source: 'hello', target: 'new' }]);
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  await next;
  await new Promise(resolve => setImmediate(resolve));
  expect(store.gloss_example.v).toEqual([{ source: 'hello', target: 'new' }]);
});
