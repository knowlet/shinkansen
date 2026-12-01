// A Google SPA rescan whose only batch loses its separator finishes with
// done=0 and a failure. The loading toast must stop instead of staying at
// "0 / N" with its timer running.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { translateGoogleBatch } from '../../shinkansen/lib/google-translate.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SEP = '\n\u2063\u2063\u2063\n';
const CONTENT_SCRIPTS = [
  'content-ns.js',
  'content-toast.js',
  'content-detect.js',
  'content-serialize.js',
  'content-inject.js',
  'content-spa.js',
  'content.js',
];
const FIRST = 'Hello from the first paragraph.';
const LEFT = 'A late paragraph arrived on the left.';
const RIGHT = 'A late paragraph arrived on the right.';

test('a failed SPA rescan with no completed paragraphs stops the loading toast', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const source = new URL(String(url)).searchParams.get('q') || '';
    const parts = source.split(SEP);
    if (parts.length !== 1) {
      return { ok: true, json: async () => [[[parts.join('')]]] };
    }
    return { ok: true, json: async () => [[[`譯:${parts[0]}`]]] };
  };

  const dom = new JSDOM(
    `<!DOCTYPE html><html lang="en"><body><article>
      <p id="first">${FIRST}</p>
    </article></body></html>`,
    { url: 'https://example.com/article', runScripts: 'dangerously', pretendToBeVisual: true },
  );
  const win = dom.window;
  const sendMessage = async (msg) => {
    if (msg?.type !== 'TRANSLATE_BATCH_GOOGLE') return { ok: true };
    try {
      const res = await translateGoogleBatch(msg.payload?.texts || []);
      return { ok: true, result: res.translations, usage: { engine: 'google', chars: res.chars, cacheHits: 0 } };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  };
  const browser = {
    runtime: {
      sendMessage,
      getManifest: () => ({ version: 'test' }),
      onMessage: { addListener() {} },
    },
    storage: {
      sync: {
        get: async () => ({ skipTraditionalChinesePage: true, autoTranslate: false }),
        set: async () => {},
        remove: async () => {},
      },
      local: {
        get: async () => ({}),
        set: async () => {},
        remove: async () => {},
      },
      onChanged: { addListener() {} },
    },
  };
  win.chrome = browser;
  win.browser = browser;

  const liveTimers = new Set();
  const origSet = win.setInterval.bind(win);
  const origClear = win.clearInterval.bind(win);
  win.setInterval = (fn, ms, ...args) => {
    const id = origSet(fn, ms, ...args);
    if (ms === 500) liveTimers.add(id);
    return id;
  };
  win.clearInterval = (id) => {
    liveTimers.delete(id);
    return origClear(id);
  };

  try {
    for (const file of CONTENT_SCRIPTS) {
      win.eval(fs.readFileSync(path.join(root, 'shinkansen', file), 'utf8'));
    }
    win.__SK.isVisible = () => true;
    Object.defineProperty(win.HTMLElement.prototype, 'innerText', {
      configurable: true,
      get() { return this.textContent; },
      set(value) { this.textContent = value; },
    });
    win.__SK.RESCAN_DELAYS_MS = [60_000];
    win.__SK.SPA_OBSERVER_DEBOUNCE_MS = 30;

    await win.__SK.translatePageGoogle();
    expect(win.__SK.STATE.translatedBy).toBe('google');
    expect(win.document.getElementById('first').textContent).toBe(`譯:${FIRST}`);

    const toasts = [];
    const origToast = win.__SK.showToast.bind(win.__SK);
    win.__SK.showToast = (kind, msg, opts = {}) => {
      toasts.push({ kind, msg, stopTimer: !!opts.stopTimer });
      return origToast(kind, msg, opts);
    };
    liveTimers.clear();

    const article = win.document.querySelector('article');
    for (const text of [LEFT, RIGHT]) {
      const paragraph = win.document.createElement('p');
      paragraph.textContent = text;
      article.appendChild(paragraph);
    }

    await expect.poll(() => toasts.length, { timeout: 2000 }).toBeGreaterThan(0);
    const last = toasts[toasts.length - 1];
    expect(last.kind).toBe('error');
    expect(last.stopTimer).toBe(true);
    expect(last.msg).toContain('新內容翻譯失敗');
    expect(last.msg).not.toContain('0 /');
    expect(liveTimers.size).toBe(0);
  } finally {
    win.__SK?.cancelRescan?.();
    win.__SK?.stopSpaObserver?.();
    win.close();
    globalThis.fetch = originalFetch;
  }
});
