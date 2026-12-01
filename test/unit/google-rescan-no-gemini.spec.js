// A dropped Google separator rejects the batch and leaves the paragraphs
// unmarked. The scheduled rescan must not send those paragraphs to Gemini,
// even when a key is configured and the translation cache is empty.
// New text that shows up before the rescan goes through Google.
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
const SECOND = 'Hello from the second paragraph.';
const LATE = 'A late paragraph arrived after the Google batch failed.';

test('dropped separator does not call Gemini on rescan when the key is set and the cache is empty', async () => {
  const apiKey = 'mock-key';
  const translationCache = new Map();
  const geminiRequests = [];
  const googleRequests = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.includes('generativelanguage.googleapis.com')) {
      geminiRequests.push({ url: href, billed: true });
      throw new Error('unexpected Gemini request');
    }
    const source = new URL(href).searchParams.get('q') || '';
    const parts = source.split(SEP);
    if (parts.length !== 1) {
      return { ok: true, json: async () => [[[parts.join('')]]] };
    }
    return { ok: true, json: async () => [[[`譯:${parts[0]}`]]] };
  };

  const dom = new JSDOM(
    `<!DOCTYPE html><html lang="en"><body><article>
      <p id="first">${FIRST}</p>
      <p id="second">${SECOND}</p>
    </article></body></html>`,
    { url: 'https://example.com/article', runScripts: 'dangerously', pretendToBeVisual: true },
  );
  const win = dom.window;

  const sendMessage = async (msg) => {
    if (msg?.type === 'TRANSLATE_BATCH') {
      const texts = msg.payload?.texts || [];
      const misses = texts.filter(text => !translationCache.has(text));
      if (apiKey && misses.length > 0) geminiRequests.push({ misses });
      return {
        ok: true,
        result: texts.map(text => translationCache.get(text) || 'GEMINI'),
        usage: {
          inputTokens: misses.length ? 10 : 0,
          outputTokens: misses.length ? 1 : 0,
          cachedTokens: 0,
          billedInputTokens: misses.length ? 10 : 0,
          billedCostUSD: misses.length ? 0.01 : 0,
          costUSD: misses.length ? 0.01 : 0,
          cacheHits: texts.length - misses.length,
        },
      };
    }
    if (msg?.type === 'TRANSLATE_BATCH_GOOGLE') {
      const texts = msg.payload?.texts || [];
      googleRequests.push([...texts]);
      try {
        const res = await translateGoogleBatch(texts);
        return { ok: true, result: res.translations, usage: { engine: 'google', chars: res.chars, cacheHits: 0 } };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }
    return { ok: true };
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

  try {
    for (const file of CONTENT_SCRIPTS) {
      win.eval(fs.readFileSync(path.join(root, 'shinkansen', file), 'utf8'));
    }
    // jsdom has no layout, so visibility and innerText are absent. Plain paragraphs
    // use the same string for both in a real document.
    win.__SK.isVisible = () => true;
    Object.defineProperty(win.HTMLElement.prototype, 'innerText', {
      configurable: true,
      get() { return this.textContent; },
      set(value) { this.textContent = value; },
    });
    win.__SK.RESCAN_DELAYS_MS = [50, 60_000];
    win.__SK.SPA_OBSERVER_DEBOUNCE_MS = 60_000;

    expect(win.__SK.collectParagraphs().map(unit => unit.el.id)).toEqual(['first', 'second']);
    expect(translationCache.size).toBe(0);

    await win.__SK.translatePageGoogle();

    const first = win.document.getElementById('first');
    const second = win.document.getElementById('second');
    expect(win.__SK.STATE.translated).toBe(true);
    expect(win.__SK.STATE.translatedBy).toBe('google');
    expect(googleRequests).toEqual([[FIRST, SECOND]]);
    expect(first.getAttribute('data-shinkansen-translated')).toBeNull();
    expect(second.getAttribute('data-shinkansen-translated')).toBeNull();
    expect(first.textContent).toBe(FIRST);
    expect(second.textContent).toBe(SECOND);

    const late = win.document.createElement('p');
    late.id = 'late';
    late.textContent = LATE;
    win.document.querySelector('article').appendChild(late);

    await expect.poll(() => googleRequests.length + geminiRequests.length, { timeout: 2000 }).toBeGreaterThan(1);

    expect(geminiRequests).toEqual([]);
    const rescanned = googleRequests.slice(1).flat();
    expect(rescanned).toContain(LATE);
    expect(rescanned).not.toContain(FIRST);
    expect(rescanned).not.toContain(SECOND);
    expect(late.textContent).toBe(`譯:${LATE}`);
    expect(first.textContent).toBe(FIRST);
    expect(second.textContent).toBe(SECOND);
  } finally {
    win.__SK?.cancelRescan?.();
    win.__SK?.stopSpaObserver?.();
    win.close();
    globalThis.fetch = originalFetch;
  }
});
