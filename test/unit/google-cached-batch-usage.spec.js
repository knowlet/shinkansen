// A usage-log write is not part of the translation result. IndexedDB can
// reject the write for a Google batch that was served entirely from cache.
// The handler still returns those translations, on the first call and on retry.
import { test, expect } from '@playwright/test';
import { getLogs } from '../../shinkansen/lib/logger.js';

function storageArea(store) {
  return {
    get: async (keys) => {
      if (keys == null) return { ...store };
      if (typeof keys === 'string') return keys in store ? { [keys]: store[keys] } : {};
      if (Array.isArray(keys)) {
        const result = {};
        for (const key of keys) if (key in store) result[key] = store[key];
        return result;
      }
      const result = {};
      for (const key of Object.keys(keys)) result[key] = key in store ? store[key] : keys[key];
      return result;
    },
    set: async (items) => { Object.assign(store, items); },
    remove: async (keys) => {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const key of list) delete store[key];
    },
  };
}

async function sha1(text) {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

test('a failed usage write still returns a cached Google batch', async () => {
  const previousChrome = globalThis.chrome;
  const previousBrowser = globalThis.browser;
  const previousIndexedDB = globalThis.indexedDB;
  const previousFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const timers = new Set();
  globalThis.setTimeout = (fn, ms, ...args) => {
    const id = realSetTimeout((...fired) => {
      timers.delete(id);
      fn(...fired);
    }, ms, ...args);
    timers.add(id);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
    realClearTimeout(id);
  };

  const local = { __cacheVersion: '1.4.22' };
  const sync = {};
  const listeners = [];
  globalThis.indexedDB = {
    open() {
      throw new Error('IndexedDB write failed');
    },
  };
  const listen = () => ({ addListener() {} });
  globalThis.chrome = {
    runtime: {
      getManifest: () => ({ version: '1.4.22' }),
      onMessage: { addListener(fn) { listeners.push(fn); } },
      onInstalled: listen(),
      sendMessage: async () => ({}),
    },
    storage: {
      local: storageArea(local),
      sync: storageArea(sync),
      session: storageArea({}),
      onChanged: listen(),
    },
    tabs: {
      onCreated: listen(),
      onUpdated: listen(),
      onRemoved: listen(),
    },
    commands: { onCommand: listen() },
    action: {
      setBadgeBackgroundColor: async () => {},
      setBadgeTextColor: async () => {},
      setBadgeText: async () => {},
    },
  };
  globalThis.browser = globalThis.chrome;
  globalThis.fetch = async () => {
    throw new Error('cached batch must not call Google');
  };

  try {
    for (const text of ['Hello', 'World']) {
      const hash = await sha1(text);
      local[`tc_${hash}_gt`] = { v: text === 'Hello' ? '你好' : '世界', t: 1 };
    }
    await import('../../shinkansen/background.js');
    await new Promise(resolve => realSetTimeout(resolve, 0));
    expect(listeners).toHaveLength(1);

    const send = () => new Promise(resolve => {
      listeners[0](
        { type: 'TRANSLATE_BATCH_GOOGLE', payload: { texts: ['Hello', 'World'] } },
        { tab: { url: 'https://example.com/article' } },
        resolve,
      );
    });

    const first = await send();
    const second = await send();
    expect(first).toMatchObject({
      ok: true,
      result: ['你好', '世界'],
      usage: { engine: 'google', chars: 0, cacheHits: 2 },
    });
    expect(second).toMatchObject({
      ok: true,
      result: ['你好', '世界'],
      usage: { engine: 'google', chars: 0, cacheHits: 2 },
    });
    const logged = getLogs().logs.filter(entry => entry.message === 'google usage log failed');
    expect(logged.length).toBeGreaterThanOrEqual(2);
    expect(logged[0].data.error).toContain('IndexedDB write failed');
  } finally {
    for (const id of timers) realClearTimeout(id);
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    globalThis.chrome = previousChrome;
    globalThis.browser = previousBrowser;
    if (previousIndexedDB === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = previousIndexedDB;
    if (previousFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = previousFetch;
  }
});
