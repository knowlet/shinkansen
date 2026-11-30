// Failed paragraphs are skipped only while the same node still has the text
// that was sent. After the scheduled rescans finish, changing that text is
// translated. Each page translation keeps its own registry and abort
// controller: cleanup from an aborted translation does not replace them.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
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
const REPLACED = 'A different feed item now occupies this element.';

function loadPage(html) {
  return new JSDOM(html, {
    url: 'https://example.com/article',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
  }).window;
}

function installBrowser(win, sendMessage, extraSettings = {}) {
  const browser = {
    runtime: {
      sendMessage,
      getManifest: () => ({ version: 'test' }),
      onMessage: { addListener() {} },
    },
    storage: {
      sync: {
        get: async () => ({
          skipTraditionalChinesePage: true,
          autoTranslate: false,
          ...extraSettings,
        }),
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
}

function prepareDom(win) {
  for (const file of CONTENT_SCRIPTS) {
    win.eval(fs.readFileSync(path.join(root, 'shinkansen', file), 'utf8'));
  }
  win.__SK.isVisible = () => true;
  Object.defineProperty(win.HTMLElement.prototype, 'innerText', {
    configurable: true,
    get() { return this.textContent; },
    set(value) { this.textContent = value; },
  });
  win.__SK.RESCAN_DELAYS_MS = [40, 60_000];
  win.__SK.SPA_OBSERVER_DEBOUNCE_MS = 60_000;
}

async function flushMicrotasks() {
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
}

async function flushMacrotask() {
  await new Promise(resolve => setTimeout(resolve, 0));
}

test('a failed paragraph is sent again when its text changes after the scheduled rescans', async () => {
  const requests = [];
  const win = loadPage(
    `<!DOCTYPE html><html lang="en"><body><article>
      <p id="item">${SECOND}</p>
    </article></body></html>`,
  );
  installBrowser(win, async (msg) => {
    if (msg?.type !== 'TRANSLATE_BATCH_GOOGLE') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    requests.push(texts);
    if (texts.length === 1 && texts[0] === SECOND) {
      return { ok: false, error: 'Google Translate segment count mismatch: expected 1, received 0' };
    }
    return {
      ok: true,
      result: texts.map(text => `譯:${text}`),
      usage: { engine: 'google', chars: texts.join('').length, cacheHits: 0 },
    };
  });

  try {
    prepareDom(win);
    win.__SK.RESCAN_DELAYS_MS = [0, 0];
    win.__SK.SPA_OBSERVER_DEBOUNCE_MS = 0;
    await win.__SK.translatePageGoogle();
    expect(requests).toEqual([[SECOND]]);

    await flushMacrotask();
    await flushMacrotask();
    expect(requests).toEqual([[SECOND]]);

    win.document.getElementById('item').textContent = REPLACED;
    await expect.poll(() => requests.some(texts => texts.includes(REPLACED))).toBe(true);
    expect(requests.filter(texts => texts.includes(SECOND))).toHaveLength(1);
    expect(requests.filter(texts => texts.includes(REPLACED))).toHaveLength(1);
  } finally {
    win.close();
  }
});

test('an aborted page session does not replace the next session on either engine', async () => {
  const TEXT = 'Hello from the paragraph that stays pending.';
  for (const engine of ['google', 'gemini']) {
    const messageType = engine === 'google' ? 'TRANSLATE_BATCH_GOOGLE' : 'TRANSLATE_BATCH';
    const requests = [];
    let releaseA;
    let releaseB;
    const heldA = new Promise(resolve => { releaseA = resolve; });
    const heldB = new Promise(resolve => { releaseB = resolve; });
    const win = loadPage(
      `<!DOCTYPE html><html lang="en"><body><article><p id="item">${TEXT}</p></article></body></html>`,
    );
    installBrowser(win, async (msg) => {
      if (msg?.type !== messageType) return { ok: true };
      const texts = [...(msg.payload?.texts || [])];
      requests.push(texts);
      const release = requests.length === 1 ? heldA : heldB;
      const outcome = await release;
      if (!outcome.ok) return { ok: false, error: outcome.error };
      return {
        ok: true,
        result: texts.map(text => `譯:${text}`),
        usage: { engine, chars: texts.join('').length, cacheHits: 0, inputTokens: 1, outputTokens: 1 },
      };
    });

    try {
      prepareDom(win);
      win.__SK.RESCAN_DELAYS_MS = [0, 0];
      const translate = engine === 'google'
        ? () => win.__SK.translatePageGoogle()
        : () => win.__SK.translatePage();
      const first = translate();
      await expect.poll(() => requests.length).toBe(1);

      const state = win.__SK.STATE;
      state.abortController.abort();
      state.translating = false;
      state.abortController = null;
      win.__SK.clearSessionFailures();

      const second = translate();
      await expect.poll(() => requests.length).toBe(2);
      const nextFailures = state.sessionFailures;
      const nextController = state.abortController;
      const paragraph = win.document.getElementById('item');

      releaseA({ ok: false, error: 'session A failed after it was aborted' });
      await first;
      expect(state.sessionFailures).toBe(nextFailures);
      expect(state.abortController).toBe(nextController);
      expect(state.translating).toBe(true);

      releaseB({ ok: false, error: 'Google Translate segment count mismatch: expected 1, received 0' });
      await second;
      expect(nextFailures.get(paragraph)).toBe(TEXT);
      await flushMacrotask();
      await flushMacrotask();
      expect(requests.filter(texts => texts.includes(TEXT))).toHaveLength(2);
    } finally {
      releaseA({ ok: false, error: 'cleanup' });
      releaseB({ ok: false, error: 'cleanup' });
      win.close();
    }
  }
});

test('a delayed success from an aborted session does not overwrite the next translation', async () => {
  const TEXT = 'Hello from the reused paragraph.';
  for (const engine of ['google', 'gemini']) {
    const messageType = engine === 'google' ? 'TRANSLATE_BATCH_GOOGLE' : 'TRANSLATE_BATCH';
    const requests = [];
    const toasts = [];
    let releaseA;
    const heldA = new Promise(resolve => { releaseA = resolve; });
    const win = loadPage(
      `<!DOCTYPE html><html lang="en"><body><article><p id="item">${TEXT}</p></article></body></html>`,
    );
    installBrowser(win, async (msg) => {
      if (msg?.type !== messageType) return { ok: true };
      const texts = [...(msg.payload?.texts || [])];
      requests.push(texts);
      if (requests.length === 1) {
        const outcome = await heldA;
        if (!outcome.ok) return { ok: false, error: outcome.error };
        return {
          ok: true,
          result: outcome.result,
          usage: { engine, chars: 4, cacheHits: 0, inputTokens: 1, outputTokens: 1 },
        };
      }
      return {
        ok: true,
        result: texts.map(() => '乙的譯文'),
        usage: { engine, chars: 4, cacheHits: 0, inputTokens: 1, outputTokens: 1 },
      };
    });

    try {
      prepareDom(win);
      win.__SK.RESCAN_DELAYS_MS = [60_000, 60_000];
      const originalToast = win.__SK.showToast;
      win.__SK.showToast = function showToast(kind, msg, opts) {
        toasts.push(String(msg));
        return originalToast.call(this, kind, msg, opts);
      };
      const translate = engine === 'google'
        ? () => win.__SK.translatePageGoogle()
        : () => win.__SK.translatePage();
      const first = translate();
      await expect.poll(() => requests.length).toBe(1);

      const state = win.__SK.STATE;
      state.abortController.abort();
      state.translating = false;
      state.abortController = null;
      win.__SK.clearSessionFailures();

      const second = translate();
      await second;
      const paragraph = win.document.getElementById('item');
      expect(paragraph.textContent).toBe('乙的譯文');
      const toastsAfterB = toasts.length;

      releaseA({ ok: true, result: ['舊的譯文'] });
      await first;
      expect(paragraph.textContent).toBe('乙的譯文');
      expect(state.translated).toBe(true);
      expect(toasts.slice(toastsAfterB).some(msg => /1 \/ 1/.test(msg))).toBe(false);
    } finally {
      releaseA({ ok: true, result: ['舊的譯文'] });
      win.__SK?.cancelRescan?.();
      win.__SK?.stopSpaObserver?.();
      win.close();
    }
  }
});

test('an edit inside a failed fragment is sent after the scheduled rescans', async () => {
  const EM = 'inside the emphasis';
  const EDITED = 'changed emphasis wording';
  const requests = [];
  const win = loadPage(
    `<!DOCTYPE html><html lang="en"><body>
      <div id="host">Hello from the fragment start <em id="em">${EM}</em> and the trailing words.</div>
    </body></html>`,
  );
  installBrowser(win, async (msg) => {
    if (msg?.type !== 'TRANSLATE_BATCH_GOOGLE') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    requests.push(texts);
    if (texts.some(text => text.includes(EM) && !text.includes(EDITED))) {
      return { ok: false, error: 'Google Translate segment count mismatch: expected 1, received 0' };
    }
    return {
      ok: true,
      result: texts.map(text => `譯:${text}`),
      usage: { engine: 'google', chars: texts.join('').length, cacheHits: 0 },
    };
  });

  try {
    prepareDom(win);
    win.__SK.RESCAN_DELAYS_MS = [0, 0];
    win.__SK.SPA_OBSERVER_DEBOUNCE_MS = 0;
    await win.__SK.translatePageGoogle();
    expect(requests.some(texts => texts.some(text => text.includes(EM)))).toBe(true);
    const beforeEdit = requests.length;

    await flushMacrotask();
    await flushMacrotask();
    expect(requests).toHaveLength(beforeEdit);

    win.document.getElementById('em').textContent = EDITED;
    await expect.poll(() => requests.some(texts => texts.some(text => text.includes(EDITED)))).toBe(true);
    expect(requests.filter(texts => texts.some(text => text.includes(EM) && !text.includes(EDITED)))).toHaveLength(1);
  } finally {
    win.__SK?.cancelRescan?.();
    win.__SK?.stopSpaObserver?.();
    win.close();
  }
});

test('a rejected rescan from the previous session does not skip that paragraph after restart', async () => {
  const requests = [];
  let releaseSecond;
  const secondHeld = new Promise(resolve => { releaseSecond = resolve; });
  let holdRestartedFirst = false;
  let releaseRestartedFirst;
  const restartedFirst = new Promise(resolve => { releaseRestartedFirst = resolve; });

  const win = loadPage(
    `<!DOCTYPE html><html lang="en"><body><article>
      <p id="first">${FIRST}</p>
      <p id="second">${SECOND}</p>
    </article></body></html>`,
  );
  installBrowser(win, async (msg) => {
    if (msg?.type !== 'TRANSLATE_BATCH_GOOGLE') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    requests.push(texts);
    if (texts.length === 1 && texts[0] === SECOND) {
      await secondHeld;
      return { ok: false, error: 'Google Translate segment count mismatch: expected 1, received 0' };
    }
    if (holdRestartedFirst && texts.length === 1 && texts[0] === FIRST) {
      holdRestartedFirst = false;
      await restartedFirst;
    }
    return {
      ok: true,
      result: texts.map(text => `譯:${text}`),
      usage: { engine: 'google', chars: texts.join('').length, cacheHits: 0 },
    };
  }, { maxTranslateUnits: 1 });

  try {
    prepareDom(win);
    await win.__SK.translatePageGoogle();
    expect(requests).toEqual([[FIRST]]);

    await expect.poll(() => requests.length).toBe(2);
    expect(requests[1]).toEqual([SECOND]);

    await win.__SK.translatePageGoogle();
    expect(win.__SK.STATE.translated).toBe(false);

    holdRestartedFirst = true;
    const restart = win.__SK.translatePageGoogle();
    await expect.poll(() => requests.length).toBe(3);
    expect(requests[2]).toEqual([FIRST]);

    const second = win.document.getElementById('second');
    const currentSession = win.__SK.STATE.sessionFailures;
    releaseSecond();
    await flushMicrotasks();
    expect(currentSession.get(second)).toBeUndefined();

    releaseRestartedFirst();
    await restart;
    await expect.poll(() => requests.length).toBe(4);
    expect(requests[3]).toEqual([SECOND]);
  } finally {
    releaseSecond();
    releaseRestartedFirst();
    win.__SK?.cancelRescan?.();
    win.__SK?.stopSpaObserver?.();
    win.close();
  }
});

test('detached failed paragraphs are not kept in a strong set across feed replacements', async () => {
  const win = loadPage('<!DOCTYPE html><html lang="en"><body></body></html>');
  installBrowser(win, async () => ({ ok: true }));
  try {
    prepareDom(win);
    expect(win.__SK.STATE.sessionFailures).toBeInstanceOf(win.WeakMap);
    expect(win.__SK.STATE.sessionFailedNodes).toBeUndefined();

    const session = win.__SK.STATE.sessionFailures;
    const nodes = [];
    for (let i = 0; i < 4; i += 1) {
      const paragraph = win.document.createElement('p');
      paragraph.textContent = `Feed item ${i} is long enough to translate.`;
      win.document.body.appendChild(paragraph);
      nodes.push(paragraph);
    }
    win.__SK.STATE.translatedBy = 'google';
    win.__SK.recordSessionFailures(
      nodes.map(el => ({ el })),
      nodes.map(el => win.__SK.unitRequestText({ el })),
      session,
    );
    for (let round = 0; round < 3; round += 1) {
      for (const el of nodes) el.remove();
    }

    expect(nodes.every(el => session.has(el))).toBe(true);
    expect(nodes.every(el => !el.isConnected)).toBe(true);
    win.__SK.clearSessionFailures();
    expect(win.__SK.STATE.sessionFailures).not.toBe(session);
    expect(win.__SK.STATE.sessionFailures).toBeInstanceOf(win.WeakMap);
    expect(typeof win.__SK.STATE.sessionFailures.size).toBe('undefined');

    win.__SK.recordSessionFailures(
      nodes.map(el => ({ el })),
      nodes.map(el => el.textContent),
      session,
    );
    expect(win.__SK.excludeSessionFailures(nodes.map(el => ({ el })))).toHaveLength(4);
  } finally {
    win.close();
  }
});
