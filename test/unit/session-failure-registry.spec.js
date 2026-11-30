// Failed paragraphs are skipped only while the same node still has the text
// that was sent. A feed that reuses the element for a new item is translated.
// Each session has its own weak registry: a response from the previous
// session does not mark paragraphs in the session that replaced it.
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

test('a reused paragraph is skipped only while its text still matches the failed request', async () => {
  const win = loadPage('<!DOCTYPE html><html lang="en"><body><article></article></body></html>');
  installBrowser(win, async () => ({ ok: true }));
  try {
    prepareDom(win);
    const paragraph = win.document.createElement('p');
    paragraph.textContent = SECOND;
    win.document.querySelector('article').appendChild(paragraph);
    win.__SK.STATE.translatedBy = 'google';
    const session = win.__SK.STATE.sessionFailures;
    const unit = { el: paragraph };
    win.__SK.recordSessionFailures([unit], [win.__SK.unitRequestText(unit)], session);

    expect(win.__SK.excludeSessionFailures([unit])).toEqual([]);
    paragraph.textContent = REPLACED;
    expect(win.__SK.excludeSessionFailures([{ el: paragraph }]).map(item => item.el)).toEqual([paragraph]);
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
