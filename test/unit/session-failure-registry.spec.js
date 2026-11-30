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
      expect(nextFailures.get(paragraph).get(paragraph)).toBe(TEXT);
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

test('a glossary wait does not let the first engine adopt the next session', async () => {
  const TEXT = 'Hello from the paragraph both engines try to translate.';
  let releaseSettings;
  const settingsGate = new Promise(resolve => { releaseSettings = resolve; });
  let releaseGlossary;
  const glossaryGate = new Promise(resolve => { releaseGlossary = resolve; });
  const requests = [];
  let sawGlossary = false;
  const win = loadPage(
    `<!DOCTYPE html><html lang="en"><body><article><p id="item">${TEXT}</p></article></body></html>`,
  );
  installBrowser(win, async (msg) => {
    if (msg?.type === 'EXTRACT_GLOSSARY') {
      sawGlossary = true;
      await glossaryGate;
      return { ok: true, glossary: [] };
    }
    if (msg?.type === 'TRANSLATE_BATCH_GOOGLE' || msg?.type === 'TRANSLATE_BATCH') {
      const texts = [...(msg.payload?.texts || [])];
      requests.push({ type: msg.type, texts });
      const result = msg.type === 'TRANSLATE_BATCH_GOOGLE' ? '谷歌譯文' : '舊的譯文';
      return {
        ok: true,
        result: [result],
        usage: { engine: msg.type === 'TRANSLATE_BATCH_GOOGLE' ? 'google' : 'gemini', chars: 4, cacheHits: 0, inputTokens: 1, outputTokens: 1 },
      };
    }
    return { ok: true };
  });

  try {
    prepareDom(win);
    win.__SK.sha1 = async () => 'abc123';
    win.browser.storage.sync.get = async () => {
      await settingsGate;
      return {
        skipTraditionalChinesePage: true,
        glossary: { enabled: true, skipThreshold: 0, blockingThreshold: 0, timeoutMs: 60000 },
      };
    };
    win.__SK.RESCAN_DELAYS_MS = [60000, 60000];
    const gemini = win.__SK.translatePage();
    const google = win.__SK.translatePageGoogle();
    await flushMicrotasks();
    expect(requests).toEqual([]);

    releaseSettings();
    await expect.poll(() => sawGlossary).toBe(true);
    const paragraph = win.document.getElementById('item');
    await expect.poll(() => paragraph.textContent).toBe('谷歌譯文');

    releaseGlossary();
    await gemini;
    await google;
    expect(paragraph.textContent).toBe('谷歌譯文');
    expect(requests.map(call => call.type)).toEqual(['TRANSLATE_BATCH_GOOGLE']);
    expect(win.__SK.STATE.translatedBy).toBe('google');
  } finally {
    releaseSettings();
    releaseGlossary();
    win.__SK?.cancelRescan?.();
    win.__SK?.stopSpaObserver?.();
    win.close();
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
    const host = win.document.getElementById('host');
    const records = win.__SK.STATE.sessionFailures.get(host);
    const stillFailed = win.__SK.collectParagraphs(host, null, { scoped: true }).filter(unit =>
      records && records.get(win.__SK.failureKey(unit)) !== undefined
    );
    expect(stillFailed).toHaveLength(0);
  } finally {
    win.__SK?.cancelRescan?.();
    win.__SK?.stopSpaObserver?.();
    win.close();
  }
});

test('replacing the trailing text node of a failed fragment is sent after the scheduled rescans', async () => {
  const ENDING = 'and the trailing words.';
  const EDITED = 'and the edited ending.';
  const requests = [];
  const win = loadPage(
    `<!DOCTYPE html><html lang="en"><body>
      <div id="host">Hello from the fragment start <em id="em">inside the emphasis</em> ${ENDING}</div>
    </body></html>`,
  );
  installBrowser(win, async (msg) => {
    if (msg?.type !== 'TRANSLATE_BATCH_GOOGLE') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    requests.push(texts);
    if (texts.some(text => text.includes(ENDING))) {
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
    expect(requests.some(texts => texts.some(text => text.includes(ENDING)))).toBe(true);
    const beforeEdit = requests.length;

    await flushMacrotask();
    await flushMacrotask();
    expect(requests).toHaveLength(beforeEdit);

    const host = win.document.getElementById('host');
    const trailing = host.lastChild;
    expect(trailing.nodeType).toBe(win.Node.TEXT_NODE);
    host.replaceChild(win.document.createTextNode(` ${EDITED}`), trailing);
    await expect.poll(() => requests.some(texts => texts.some(text => text.includes(EDITED)))).toBe(true);
    expect(requests.filter(texts => texts.some(text => text.includes(ENDING)))).toHaveLength(1);
    const records = win.__SK.STATE.sessionFailures.get(host);
    const stillFailed = win.__SK.collectParagraphs(host, null, { scoped: true }).filter(unit =>
      records && records.get(win.__SK.failureKey(unit)) !== undefined
    );
    expect(stillFailed).toHaveLength(0);
  } finally {
    win.__SK?.cancelRescan?.();
    win.__SK?.stopSpaObserver?.();
    win.close();
  }
});

test('a failed block keeps the latest text and drops it after success', async () => {
  const win = loadPage('<!DOCTYPE html><html lang="en"><body></body></html>');
  installBrowser(win, async () => ({ ok: true }));
  try {
    prepareDom(win);
    win.__SK.STATE.translatedBy = 'google';
    const session = win.__SK.STATE.sessionFailures;
    const host = win.document.createElement('div');
    win.document.body.appendChild(host);
    const detached = [];
    let latest = '';
    for (let i = 0; i < 5; i += 1) {
      latest = `Hello from fragment attempt ${i} with enough words.`;
      host.textContent = latest;
      detached.push(host.firstChild);
      const unit = {
        kind: 'fragment',
        el: host,
        startNode: host.firstChild,
        endNode: host.firstChild,
      };
      win.__SK.recordSessionFailures([unit], [win.__SK.unitRequestText(unit)], session);
    }
    const records = session.get(host);
    expect(records).toBeInstanceOf(win.WeakMap);
    expect(records.get(host.firstChild)).toContain('attempt 4');
    expect(Array.isArray(records)).toBe(false);
    expect(win.__SK.STATE.sessionFailureRanges).toBeUndefined();
    expect(detached.slice(0, 4).every(node => !node.isConnected)).toBe(true);
    win.__SK.forgetSessionFailures([{
      kind: 'fragment',
      el: host,
      startNode: host.firstChild,
      endNode: host.firstChild,
    }], session);
    expect(records.get(host.firstChild)).toBeUndefined();
  } finally {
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

test('a restore retires the page session so a late rescan does not translate the page again', async () => {
  for (const engine of ['google', 'gemini']) {
    const messageType = engine === 'google' ? 'TRANSLATE_BATCH_GOOGLE' : 'TRANSLATE_BATCH';
    const translate = (sk) => engine === 'google' ? sk.translatePageGoogle() : sk.translatePage();
    let releaseRescan;
    const rescanHeld = new Promise(resolve => { releaseRescan = resolve; });
    const requests = [];
    const win = loadPage(
      `<!DOCTYPE html><html lang="en"><body><article>
        <p id="first">${FIRST}</p>
        <p id="second">${SECOND}</p>
      </article></body></html>`,
    );
    installBrowser(win, async (msg) => {
      if (msg?.type !== messageType) return { ok: true };
      const texts = [...(msg.payload?.texts || [])];
      requests.push(texts);
      if (texts.length === 1 && texts[0] === SECOND) {
        await rescanHeld;
        return {
          ok: true,
          result: ['晚到的譯文'],
          usage: { engine, chars: 4, cacheHits: 0, inputTokens: 1, outputTokens: 1 },
        };
      }
      return {
        ok: true,
        result: texts.map(text => `譯:${text}`),
        usage: { engine, chars: texts.join('').length, cacheHits: 0, inputTokens: 1, outputTokens: 1 },
      };
    }, { maxTranslateUnits: 1 });

    try {
      prepareDom(win);
      win.__SK.RESCAN_DELAYS_MS = [0, 60000];
      win.__SK.SPA_OBSERVER_DEBOUNCE_MS = 60000;
      await translate(win.__SK);
      await expect.poll(() => requests.length).toBe(2);
      expect(requests[1]).toEqual([SECOND]);

      await translate(win.__SK);
      expect(win.__SK.STATE.translated).toBe(false);
      expect(win.__SK.STATE.pageTranslation).toBeNull();
      expect(win.document.getElementById('first').textContent).toBe(FIRST);

      releaseRescan();
      await flushMicrotasks();
      expect(win.document.getElementById('first').textContent).toBe(FIRST);
      expect(win.document.getElementById('second').textContent).toBe(SECOND);
    } finally {
      releaseRescan();
      win.__SK?.cancelRescan?.();
      win.__SK?.stopSpaObserver?.();
      win.close();
    }
  }
});

test('SPA navigation retires the page session so a late rescan does not rewrite a paragraph', async () => {
  let releaseRescan;
  const rescanHeld = new Promise(resolve => { releaseRescan = resolve; });
  const requests = [];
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
      await rescanHeld;
      return {
        ok: true,
        result: ['晚到的譯文'],
        usage: { engine: 'google', chars: 4, cacheHits: 0 },
      };
    }
    return {
      ok: true,
      result: texts.map(text => `譯:${text}`),
      usage: { engine: 'google', chars: texts.join('').length, cacheHits: 0 },
    };
  }, { maxTranslateUnits: 1 });

  try {
    prepareDom(win);
    win.__SK.RESCAN_DELAYS_MS = [0, 60000];
    win.__SK.SPA_OBSERVER_DEBOUNCE_MS = 60000;
    win.__SK.SPA_NAV_SETTLE_MS = 60000;
    await win.__SK.translatePageGoogle();
    await expect.poll(() => requests.length).toBe(2);

    win.__SK.STATE.stickyTranslate = false;
    win.history.pushState({}, '', '/article/next');
    expect(win.__SK.STATE.pageTranslation).toBeNull();

    releaseRescan();
    await flushMicrotasks();
    expect(win.document.getElementById('second').textContent).toBe(SECOND);
  } finally {
    releaseRescan();
    win.__SK?.cancelRescan?.();
    win.__SK?.stopSpaObserver?.();
    win.close();
  }
});

test('a successful fragment does not clear a sibling fragment in the same container', async () => {
  const ALPHA = 'Alpha fragment is long enough to translate here.';
  const BETA = 'Beta fragment is long enough to translate here.';
  const EDITED = 'Alpha fragment was edited and is still long enough.';
  const requests = [];
  const win = loadPage(
    `<!DOCTYPE html><html lang="en"><body>
      <div id="host">${ALPHA} <p id="mid">Middle block is long enough to stand alone.</p> ${BETA}</div>
    </body></html>`,
  );
  installBrowser(win, async (msg) => {
    if (msg?.type !== 'TRANSLATE_BATCH_GOOGLE') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    requests.push(texts);
    const failedOriginal = texts.some(text => text.includes(BETA) || (text.includes(ALPHA) && !text.includes(EDITED)));
    if (failedOriginal) {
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
    const host = win.document.getElementById('host');
    const before = win.__SK.collectParagraphs(host, null, { scoped: true }).filter(unit => unit.kind === 'fragment');
    expect(before.map(unit => unit.startNode.textContent.trim())).toEqual([ALPHA, BETA]);

    await win.__SK.translatePageGoogle();
    const failedFirst = requests.filter(texts => texts.some(text => text.includes(ALPHA) || text.includes(BETA)));
    expect(failedFirst.length).toBeGreaterThan(0);
    const beforeEdit = requests.length;
    await flushMacrotask();
    await flushMacrotask();
    expect(requests).toHaveLength(beforeEdit);

    host.firstChild.textContent = `${EDITED} `;
    await expect.poll(() => requests.some(texts => texts.some(text => text.includes(EDITED)))).toBe(true);
    expect(requests.filter(texts => texts.some(text => text.includes(BETA)))).toHaveLength(1);
    const records = win.__SK.STATE.sessionFailures.get(host);
    const beta = win.__SK.collectParagraphs(host, null, { scoped: true }).find(unit =>
      unit.kind === 'fragment' && (unit.startNode.textContent || '').includes(BETA)
    );
    expect(beta).toBeTruthy();
    expect(records.get(beta.startNode)).toBeTruthy();
    expect(win.__SK.excludeSessionFailures([beta])).toHaveLength(0);
  } finally {
    win.__SK?.cancelRescan?.();
    win.__SK?.stopSpaObserver?.();
    win.close();
  }
});

test('one failed sibling does not collect the whole parent or run document-wide queries', async () => {
  const paragraphs = Array.from({ length: 12 }, (_, i) =>
    `<p id="p${i}">Sibling paragraph ${i} is long enough to translate.</p>`
  ).join('');
  const win = loadPage(`<!DOCTYPE html><html lang="en"><body><article id="feed">${paragraphs}</article></body></html>`);
  installBrowser(win, async (msg) => {
    if (msg?.type !== 'TRANSLATE_BATCH_GOOGLE') return { ok: true };
    return { ok: false, error: 'Google Translate segment count mismatch: expected 1, received 0' };
  });

  try {
    prepareDom(win);
    win.__SK.RESCAN_DELAYS_MS = [60000, 60000];
    win.__SK.SPA_OBSERVER_DEBOUNCE_MS = 60000;
    await win.__SK.translatePageGoogle();
    await flushMicrotasks();

    let scopedUnits = 0;
    let documentQueries = 0;
    const originalCollect = win.__SK.collectParagraphs;
    const originalQuery = win.document.querySelectorAll;
    win.__SK.collectParagraphs = function collectParagraphs(root, stats, options) {
      const units = originalCollect.call(this, root, stats, options);
      if (options && options.scoped) scopedUnits += units.length;
      return units;
    };
    win.document.querySelectorAll = function querySelectorAll(...args) {
      documentQueries += 1;
      return originalQuery.apply(this, args);
    };

    win.document.getElementById('p0').firstChild.textContent += ' edited';
    await flushMicrotasks();
    expect(scopedUnits).toBe(1);
    expect(documentQueries).toBe(0);
  } finally {
    win.__SK?.cancelRescan?.();
    win.__SK?.stopSpaObserver?.();
    win.close();
  }
});

test('restore retires the controller of the translation that is still running', async () => {
  const TEXT = 'Hello from the paragraph the second command retries.';
  let releaseSecondSettings;
  const secondSettings = new Promise(resolve => { releaseSecondSettings = resolve; });
  let settingsCalls = 0;
  let releaseRetry;
  const retryHeld = new Promise(resolve => { releaseRetry = resolve; });
  const requests = [];
  const win = loadPage(
    `<!DOCTYPE html><html lang="en"><body><article><p id="item">${TEXT}</p></article></body></html>`,
  );
  installBrowser(win, async (msg) => {
    if (msg?.type !== 'TRANSLATE_BATCH_GOOGLE') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    requests.push(texts);
    if (requests.length === 1) {
      return { ok: false, error: 'Google Translate segment count mismatch: expected 1, received 0' };
    }
    if (requests.length === 2) {
      await retryHeld;
      return {
        ok: true,
        result: ['晚到的譯文'],
        usage: { engine: 'google', chars: 4, cacheHits: 0 },
      };
    }
    return {
      ok: true,
      result: texts.map(text => `譯:${text}`),
      usage: { engine: 'google', chars: texts.join('').length, cacheHits: 0 },
    };
  });

  try {
    prepareDom(win);
    win.__SK.RESCAN_DELAYS_MS = [60000, 60000];
    win.__SK.SPA_OBSERVER_DEBOUNCE_MS = 60000;
    win.browser.storage.sync.get = async () => {
      settingsCalls += 1;
      if (settingsCalls === 2) await secondSettings;
      return { skipTraditionalChinesePage: true, autoTranslate: false };
    };

    const first = win.__SK.translatePageGoogle();
    const second = win.__SK.translatePageGoogle();
    await expect.poll(() => requests.length).toBe(1);
    await first;
    expect(win.__SK.STATE.translated).toBe(true);
    expect(win.__SK.STATE.translating).toBe(false);

    releaseSecondSettings();
    await expect.poll(() => requests.length).toBe(2);
    expect(win.__SK.STATE.translating).toBe(true);

    await win.__SK.translatePageGoogle();
    expect(win.__SK.STATE.translating).toBe(false);
    expect(win.__SK.STATE.abortController).toBeNull();
    expect(win.__SK.STATE.pageTranslation).toBeNull();
    expect(win.document.getElementById('item').textContent).toBe(TEXT);

    releaseRetry();
    await second;
    await flushMicrotasks();
    expect(win.document.getElementById('item').textContent).toBe(TEXT);
    expect(win.__SK.STATE.translating).toBe(false);

    const third = win.__SK.translatePageGoogle();
    await expect.poll(() => requests.length).toBe(3);
    expect(requests[2]).toEqual([TEXT]);
    await third;
    expect(win.document.getElementById('item').textContent).toBe(`譯:${TEXT}`);
    expect(win.__SK.STATE.translating).toBe(false);
  } finally {
    releaseSecondSettings();
    releaseRetry();
    win.__SK?.cancelRescan?.();
    win.__SK?.stopSpaObserver?.();
    win.close();
  }
});

test('a failed leaf span or anchor is sent again after its text changes', async () => {
  const SPAN = 'This leaf span is long enough to translate.';
  const EDITED = 'This leaf span was edited and is still long enough.';
  const LINK = 'This leaf anchor is long enough to translate.';
  const requests = [];
  const win = loadPage(
    `<!DOCTYPE html><html lang="en"><body>
      <span id="leaf">${SPAN}</span>
      <a id="link" href="https://example.com/item">${LINK}</a>
    </body></html>`,
  );
  installBrowser(win, async (msg) => {
    if (msg?.type !== 'TRANSLATE_BATCH_GOOGLE') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    requests.push(texts);
    const stillOriginal = texts.some(text => text.includes(LINK) || (text.includes(SPAN) && !text.includes(EDITED)));
    if (stillOriginal) {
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
    const before = win.__SK.collectParagraphs().map(unit => unit.el?.id).sort();
    expect(before).toEqual(['leaf', 'link']);

    await win.__SK.translatePageGoogle();
    expect(requests.some(texts => texts.some(text => text.includes(SPAN)))).toBe(true);
    expect(requests.some(texts => texts.some(text => text.includes(LINK)))).toBe(true);
    const linkRequests = () => requests.filter(texts => texts.some(text => text.includes(LINK))).length;
    const beforeEdit = requests.length;
    const linksBefore = linkRequests();
    await flushMacrotask();
    await flushMacrotask();
    expect(requests).toHaveLength(beforeEdit);

    win.document.getElementById('leaf').textContent = EDITED;
    await expect.poll(() => requests.some(texts => texts.some(text => text.includes(EDITED)))).toBe(true);
    expect(linkRequests()).toBe(linksBefore);
    expect(requests.filter(texts => texts.some(text => text.includes(SPAN) && !text.includes(EDITED)))).toHaveLength(1);
  } finally {
    win.__SK?.cancelRescan?.();
    win.__SK?.stopSpaObserver?.();
    win.close();
  }
});

test('a failed leaf that becomes a numeric counter does not hold a new paragraph', async () => {
  const SPAN = 'This leaf span is long enough to translate.';
  const LATE = 'A paragraph that arrived while the counter kept moving.';
  const requests = [];
  const win = loadPage(
    `<!DOCTYPE html><html lang="en"><body>
      <span id="leaf">${SPAN}</span>
      <article id="feed"></article>
    </body></html>`,
  );
  installBrowser(win, async (msg) => {
    if (msg?.type !== 'TRANSLATE_BATCH_GOOGLE') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    requests.push(texts);
    if (texts.some(text => text.includes(SPAN) || /^\d+$/.test(text.trim()))) {
      return { ok: false, error: 'Google Translate segment count mismatch: expected 1, received 0' };
    }
    return {
      ok: true,
      result: texts.map(text => `譯:${text}`),
      usage: { engine: 'google', chars: texts.join('').length, cacheHits: 0 },
    };
  });

  let ticker = null;
  try {
    prepareDom(win);
    win.__SK.RESCAN_DELAYS_MS = [60000, 60000];
    win.__SK.SPA_OBSERVER_DEBOUNCE_MS = 40;
    await win.__SK.translatePageGoogle();
    expect(requests.some(texts => texts.some(text => text.includes(SPAN)))).toBe(true);
    const before = requests.length;

    const feed = win.document.getElementById('feed');
    const paragraph = win.document.createElement('p');
    paragraph.id = 'late';
    paragraph.textContent = LATE;
    feed.appendChild(paragraph);
    const leaf = win.document.getElementById('leaf');
    let n = 0;
    ticker = win.setInterval(() => {
      n += 1;
      leaf.textContent = String(n);
    }, 10);

    await expect.poll(
      () => requests.some(texts => texts.some(text => text.includes(LATE))),
      { timeout: 300 },
    ).toBe(true);
    expect(win.document.getElementById('late').textContent).toBe(`譯:${LATE}`);
    expect(requests.slice(before).some(texts => texts.some(text => /^\d+$/.test(text.trim())))).toBe(false);
    expect(ticker).not.toBeNull();
  } finally {
    if (ticker != null) win.clearInterval(ticker);
    win.__SK?.cancelRescan?.();
    win.__SK?.stopSpaObserver?.();
    win.close();
  }
});

test('a failed short note is sent again after its text changes', async () => {
  const NOTE = 'New note.';
  const EDITED = 'Newer note.';
  const requests = [];
  const win = loadPage(
    `<!DOCTYPE html><html lang="en"><body>
      <span id="note" role="note">${NOTE}</span>
    </body></html>`,
  );
  installBrowser(win, async (msg) => {
    if (msg?.type !== 'TRANSLATE_BATCH_GOOGLE') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    requests.push(texts);
    if (texts.some(text => text.includes(NOTE) && !text.includes(EDITED))) {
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
    const before = win.__SK.collectParagraphs().map(unit => unit.el?.id);
    expect(before).toEqual(['note']);

    await win.__SK.translatePageGoogle();
    expect(requests.some(texts => texts.some(text => text.includes(NOTE)))).toBe(true);
    const beforeEdit = requests.length;
    await flushMacrotask();
    await flushMacrotask();
    expect(requests).toHaveLength(beforeEdit);

    win.document.getElementById('note').textContent = EDITED;
    await expect.poll(() => requests.some(texts => texts.some(text => text.includes(EDITED)))).toBe(true);
    expect(requests.filter(texts => texts.some(text => text.includes(NOTE) && !text.includes(EDITED)))).toHaveLength(1);
  } finally {
    win.__SK?.cancelRescan?.();
    win.__SK?.stopSpaObserver?.();
    win.close();
  }
});
