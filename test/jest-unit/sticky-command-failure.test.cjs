'use strict';

/**
 * STICKY_SET / STICKY_CLEAR 的回應必須進到畫面。
 * 背景回 ok:false 或 sendMessage reject 時，不能再顯示成功，並收回樂觀更新的狀態。
 */

const { JSDOM } = require('jsdom');
const { createEnv, waitForCondition, contentScriptCodes } = require('./helpers/create-env.cjs');

function watchToasts(win) {
  const calls = [];
  const orig = win.__SK.showToast;
  win.__SK.showToast = function showToast(kind, msg, opts) {
    calls.push({ kind, msg, opts });
    return orig.apply(this, arguments);
  };
  return calls;
}

function addParagraph(env) {
  const p = env.document.createElement('p');
  p.textContent = 'Hello world this is a long paragraph for testing purposes only.';
  env.document.body.appendChild(p);
  return p;
}

const pageUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
  billedInputTokens: 0,
  billedCostUSD: 0,
  costUSD: 0,
  cacheHits: 0,
};

function stubGemini(env, p) {
  env.window.__SK.collectParagraphs = () => [{ kind: 'element', el: p }];
  env.window.__SK.translateUnits = async () => ({
    done: 1, failures: [], pageUsage, rpdWarning: false,
  });
}

function stubGoogle(env, p) {
  env.window.__SK.collectParagraphs = () => [{ kind: 'element', el: p }];
  env.window.__SK.translateUnitsGoogle = async () => ({ done: 1, failures: [], chars: 12 });
}

function restoreViaDebug(env) {
  env.window.dispatchEvent(new env.window.CustomEvent('shinkansen-debug-request', {
    detail: { action: 'RESTORE' },
  }));
}

describe('sticky command failure is shown and reverted', () => {
  let env;

  afterEach(() => {
    if (!env) return;
    env.window.__SK.cancelRescan?.();
    env.cleanup();
    env = null;
  });

  test('STICKY_CLEAR ok:false restores the translated page and shows an error', async () => {
    env = createEnv();
    const p = addParagraph(env);
    env.shinkansen.testInject(p, '你好世界，這是一段僅用於測試的長段落。');
    env.shinkansen.setTestState({ translated: true, stickyTranslate: true, stickySlot: 2 });
    const translatedHTML = p.innerHTML;

    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_CLEAR') {
        return Promise.resolve({ ok: false, error: 'temporary storage failure' });
      }
      return Promise.resolve({ ok: true });
    });
    const toasts = watchToasts(env.window);
    restoreViaDebug(env);

    const shown = await waitForCondition(() => toasts.some(
      t => t.kind === 'error' && t.msg.includes('已恢復翻譯內容') && t.opts?.detail === 'temporary storage failure',
    ));
    expect(shown).toBe(true);
    expect(toasts.some(t => t.kind === 'success' && t.msg.includes('已還原原文'))).toBe(false);

    const state = env.shinkansen.getState();
    expect(state.translated).toBe(true);
    expect(state.stickyTranslate).toBe(true);
    expect(state.stickySlot).toBe(2);
    expect(p.innerHTML).toBe(translatedHTML);
    expect(p.getAttribute('data-shinkansen-translated')).toBe('1');
  });

  test('STICKY_CLEAR rejection restores the translated page and shows an error', async () => {
    env = createEnv();
    const p = addParagraph(env);
    env.shinkansen.testInject(p, '你好世界，這是一段僅用於測試的長段落。');
    env.shinkansen.setTestState({ translated: true, stickyTranslate: true, stickySlot: 1 });

    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_CLEAR') return Promise.reject(new Error('port closed'));
      return Promise.resolve({ ok: true });
    });
    const toasts = watchToasts(env.window);
    restoreViaDebug(env);

    const shown = await waitForCondition(() => toasts.some(
      t => t.kind === 'error' && t.opts?.detail === 'port closed',
    ));
    expect(shown).toBe(true);
    expect(env.shinkansen.getState()).toMatchObject({
      translated: true, stickyTranslate: true, stickySlot: 1,
    });
    expect(toasts.some(t => t.kind === 'success')).toBe(false);
  });

  test('STICKY_CLEAR ok:true keeps the page restored and shows success', async () => {
    env = createEnv();
    const p = addParagraph(env);
    env.shinkansen.testInject(p, '你好世界，這是一段僅用於測試的長段落。');
    env.shinkansen.setTestState({ translated: true, stickyTranslate: true, stickySlot: 2 });

    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_CLEAR') return Promise.resolve({ ok: true });
      return Promise.resolve({ ok: true });
    });
    const toasts = watchToasts(env.window);
    restoreViaDebug(env);

    const shown = await waitForCondition(() => toasts.some(
      t => t.kind === 'success' && t.msg === '已還原原文',
    ));
    expect(shown).toBe(true);
    expect(toasts.some(t => t.kind === 'error')).toBe(false);
    expect(env.shinkansen.getState()).toMatchObject({
      translated: false, stickyTranslate: false, stickySlot: null,
    });
    expect(p.getAttribute('data-shinkansen-translated')).toBeNull();
    expect(p.textContent).toContain('Hello world');
  });

  test('STICKY_SET ok:false keeps the translation, clears sticky, and does not show success', async () => {
    env = createEnv();
    const p = addParagraph(env);
    stubGemini(env, p);
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_SET') {
        return Promise.resolve({ ok: false, error: 'temporary storage failure' });
      }
      return Promise.resolve({ ok: true });
    });
    const toasts = watchToasts(env.window);

    await env.window.__SK.translatePage({ slot: 1 });

    expect(env.shinkansen.getState()).toMatchObject({
      translated: true, stickyTranslate: false, stickySlot: null,
    });
    expect(toasts.some(t => t.kind === 'error' && t.msg.includes('未能儲存') && t.opts?.detail === 'temporary storage failure')).toBe(true);
    expect(toasts.some(t => t.kind === 'success' && String(t.msg).includes('翻譯完成'))).toBe(false);
  });

  test('STICKY_SET rejection on the Google path reverts sticky and shows an error', async () => {
    env = createEnv();
    const p = addParagraph(env);
    stubGoogle(env, p);
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_SET') return Promise.reject(new Error('port closed'));
      return Promise.resolve({ ok: true });
    });
    const toasts = watchToasts(env.window);

    await env.window.__SK.translatePageGoogle({ slot: 3 });

    expect(env.shinkansen.getState()).toMatchObject({
      translated: true, stickyTranslate: false, stickySlot: null,
    });
    expect(toasts.some(t => t.kind === 'error' && t.opts?.detail === 'port closed')).toBe(true);
    expect(toasts.some(t => t.kind === 'success' && String(t.msg).includes('翻譯完成'))).toBe(false);
  });

  test('STICKY_SET ok:true shows translation success and keeps the slot', async () => {
    env = createEnv();
    const p = addParagraph(env);
    stubGemini(env, p);
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_SET') return Promise.resolve({ ok: true });
      return Promise.resolve({ ok: true });
    });
    const toasts = watchToasts(env.window);

    await env.window.__SK.translatePage({ slot: 1 });

    expect(env.shinkansen.getState()).toMatchObject({
      translated: true, stickyTranslate: true, stickySlot: 1,
    });
    expect(toasts.some(t => t.kind === 'success' && String(t.msg).includes('翻譯完成'))).toBe(true);
    expect(toasts.some(t => t.kind === 'error' && t.msg.includes('未能儲存'))).toBe(false);
  });

  test('failed STICKY_CLEAR restarts the SPA observer and late-content rescan it stopped', async () => {
    env = createEnv();
    const p = addParagraph(env);
    env.shinkansen.testInject(p, '你好世界，這是一段僅用於測試的長段落。');
    env.shinkansen.setTestState({ translated: true, stickyTranslate: true, stickySlot: 2 });
    env.window.__SK.startSpaObserver();
    expect(env.window.__SK.isSpaObserverActive()).toBe(true);

    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_CLEAR') {
        return Promise.resolve({ ok: false, error: 'temporary storage failure' });
      }
      return Promise.resolve({ ok: true });
    });
    const toasts = watchToasts(env.window);
    restoreViaDebug(env);

    const shown = await waitForCondition(() => toasts.some(t => t.kind === 'error'));
    expect(shown).toBe(true);
    expect(env.shinkansen.getState().translated).toBe(true);
    expect(env.window.__SK.isSpaObserverActive()).toBe(true);
    env.window.__SK.stopSpaObserver();
  });

  test('RESTORE debug command reports a failed STICKY_CLEAR instead of success', async () => {
    env = createEnv();
    const p = addParagraph(env);
    env.shinkansen.testInject(p, '你好世界，這是一段僅用於測試的長段落。');
    env.shinkansen.setTestState({ translated: true, stickyTranslate: true, stickySlot: 2 });
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_CLEAR') {
        return Promise.resolve({ ok: false, error: 'temporary storage failure' });
      }
      return Promise.resolve({ ok: true });
    });
    const responses = [];
    env.window.addEventListener('shinkansen-debug-response', (e) => responses.push(e.detail));
    restoreViaDebug(env);

    const answered = await waitForCondition(() => responses.length > 0);
    expect(answered).toBe(true);
    expect(responses[0]).toMatchObject({ ok: false, error: 'temporary storage failure' });
    expect(env.shinkansen.getState().translated).toBe(true);
  });

  test('failed clear during a pending STICKY_SET starts the rescan and SPA observer', async () => {
    env = createEnv();
    const p = addParagraph(env);
    stubGemini(env, p);
    env.window.__SK.RESCAN_DELAYS_MS = [0, 60_000];
    let calls = 0;
    env.window.__SK.translateUnits = async () => {
      calls += 1;
      return { done: calls === 1 ? 1 : 0, failures: [], pageUsage, rpdWarning: false };
    };
    let finishSet;
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_SET') {
        return new Promise((resolve) => { finishSet = () => resolve({ ok: true }); });
      }
      if (msg?.type === 'STICKY_CLEAR') {
        return Promise.resolve({ ok: false, error: 'temporary storage failure' });
      }
      return Promise.resolve({ ok: true });
    });
    const toasts = watchToasts(env.window);

    const translating = env.window.__SK.translatePage({ slot: 1 });
    const pending = await waitForCondition(() => typeof finishSet === 'function');
    expect(pending).toBe(true);
    expect(env.window.__SK.isSpaObserverActive()).toBe(false);

    restoreViaDebug(env);
    const shown = await waitForCondition(() => toasts.some(
      t => t.kind === 'error' && t.msg.includes('已恢復翻譯內容'),
    ));
    expect(shown).toBe(true);
    expect(env.window.__SK.isSpaObserverActive()).toBe(true);
    const rescanned = await waitForCondition(() => calls >= 2);
    expect(rescanned).toBe(true);
    expect(env.shinkansen.getState().translated).toBe(true);

    finishSet();
    await translating;
    expect(env.shinkansen.getState().translated).toBe(true);
    expect(env.window.__SK.isSpaObserverActive()).toBe(true);
    env.window.__SK.stopSpaObserver();
    env.window.__SK.cancelRescan();
  });

  test('restore during a pending STICKY_SET does not restart the SPA observer', async () => {
    env = createEnv();
    const p = addParagraph(env);
    stubGemini(env, p);
    let finishSet;
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_SET') {
        return new Promise((resolve) => { finishSet = () => resolve({ ok: true }); });
      }
      return Promise.resolve({ ok: true });
    });
    const toasts = watchToasts(env.window);

    const translating = env.window.__SK.translatePage({ slot: 1 });
    const pending = await waitForCondition(() => typeof finishSet === 'function');
    expect(pending).toBe(true);
    restoreViaDebug(env);
    const restored = await waitForCondition(() => toasts.some(
      t => t.kind === 'success' && t.msg === '已還原原文',
    ));
    expect(restored).toBe(true);

    finishSet();
    await translating;
    expect(env.shinkansen.getState().translated).toBe(false);
    expect(env.window.__SK.isSpaObserverActive()).toBe(false);
  });

  test('a second Google translate waits for the in-flight restore and does not start if clear fails', async () => {
    env = createEnv();
    const p = addParagraph(env);
    env.shinkansen.testInject(p, '你好世界，這是一段僅用於測試的長段落。');
    env.shinkansen.setTestState({
      translated: true, translatedBy: 'gemini', stickyTranslate: true, stickySlot: 1,
    });
    const translatedHTML = p.innerHTML;
    let googleCalls = 0;
    env.window.__SK.translateUnitsGoogle = async () => {
      googleCalls += 1;
      return { done: 1, failures: [], chars: 4 };
    };
    let finishClear;
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_CLEAR') {
        return new Promise((resolve) => {
          finishClear = () => resolve({ ok: false, error: 'temporary storage failure' });
        });
      }
      return Promise.resolve({ ok: true });
    });

    const first = env.window.__SK.translatePageGoogle({ slot: 3 });
    const clearPending = await waitForCondition(() => typeof finishClear === 'function');
    expect(clearPending).toBe(true);
    expect(env.shinkansen.getState().translated).toBe(false);

    const second = env.window.__SK.translatePageGoogle({ slot: 3 });
    await new Promise(r => setImmediate(r));
    expect(googleCalls).toBe(0);

    finishClear();
    await Promise.all([first, second]);
    expect(googleCalls).toBe(0);
    expect(env.shinkansen.getState().translated).toBe(true);
    expect(env.shinkansen.getState().stickySlot).toBe(1);
    expect(p.innerHTML).toBe(translatedHTML);
  });

  test('failed SET and CLEAR restore the last saved sticky slot, not the unsaved one', async () => {
    env = createEnv();
    const p = addParagraph(env);
    stubGemini(env, p);
    let finishSet;
    let finishClear;
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_SET') {
        return new Promise((resolve) => {
          finishSet = () => resolve({ ok: false, error: 'quota exceeded' });
        });
      }
      if (msg?.type === 'STICKY_CLEAR') {
        return new Promise((resolve) => {
          finishClear = () => resolve({ ok: false, error: 'quota exceeded' });
        });
      }
      return Promise.resolve({ ok: true });
    });
    const toasts = watchToasts(env.window);

    const translating = env.window.__SK.translatePage({ slot: 3 });
    const setPending = await waitForCondition(() => typeof finishSet === 'function');
    expect(setPending).toBe(true);
    expect(env.shinkansen.getState().stickySlot).toBe(3);

    restoreViaDebug(env);
    const clearPending = await waitForCondition(() => typeof finishClear === 'function');
    expect(clearPending).toBe(true);

    finishSet();
    finishClear();
    const shown = await waitForCondition(() => toasts.some(
      t => t.kind === 'error' && t.msg.includes('已恢復翻譯內容'),
    ));
    expect(shown).toBe(true);
    await translating;
    expect(env.shinkansen.getState()).toMatchObject({
      translated: true, stickyTranslate: false, stickySlot: null,
    });
  });

  test('switching to Google waits for sticky clear and keeps the page when it fails', async () => {
    env = createEnv();
    const p = addParagraph(env);
    env.shinkansen.testInject(p, '你好世界，這是一段僅用於測試的長段落。');
    env.shinkansen.setTestState({ translated: true, stickyTranslate: true, stickySlot: 1 });
    const translatedHTML = p.innerHTML;
    let googleCalls = 0;
    env.window.__SK.translateUnitsGoogle = async () => {
      googleCalls += 1;
      return { done: 1, failures: [], chars: 4 };
    };
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_CLEAR') {
        return Promise.resolve({ ok: false, error: 'temporary storage failure' });
      }
      return Promise.resolve({ ok: true });
    });
    const toasts = watchToasts(env.window);

    await env.window.__SK.translatePageGoogle({ slot: 3 });

    expect(googleCalls).toBe(0);
    expect(env.shinkansen.getState().translated).toBe(true);
    expect(p.innerHTML).toBe(translatedHTML);
    expect(toasts.some(t => t.kind === 'error' && t.msg.includes('已恢復翻譯內容'))).toBe(true);
    expect(toasts.some(t => t.kind === 'success' && String(t.msg).includes('Google 翻譯完成'))).toBe(false);
  });

  test('failed clear during an in-flight rescan schedules the rescan again', async () => {
    env = createEnv();
    const p = addParagraph(env);
    stubGemini(env, p);
    env.window.__SK.RESCAN_DELAYS_MS = [0, 60_000];
    let calls = 0;
    let releaseRescan;
    env.window.__SK.translateUnits = async () => {
      calls += 1;
      if (calls === 1) {
        return { done: 1, failures: [], pageUsage, rpdWarning: false };
      }
      if (calls === 2) {
        return new Promise((resolve) => {
          releaseRescan = () => resolve({ done: 0, failures: [] });
        });
      }
      return { done: 0, failures: [] };
    };
    let finishClear;
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_SET') return Promise.resolve({ ok: true });
      if (msg?.type === 'STICKY_CLEAR') {
        return new Promise((resolve) => {
          finishClear = () => resolve({ ok: false, error: 'temporary storage failure' });
        });
      }
      return Promise.resolve({ ok: true });
    });
    const toasts = watchToasts(env.window);

    await env.window.__SK.translatePage({ slot: 1 });
    const rescanStarted = await waitForCondition(() => calls === 2 && typeof releaseRescan === 'function');
    expect(rescanStarted).toBe(true);

    restoreViaDebug(env);
    const clearPending = await waitForCondition(() => typeof finishClear === 'function');
    expect(clearPending).toBe(true);
    releaseRescan();
    await new Promise(r => setImmediate(r));
    const callsAfterBail = calls;

    finishClear();
    const shown = await waitForCondition(() => toasts.some(
      t => t.kind === 'error' && t.msg.includes('已恢復翻譯內容'),
    ));
    expect(shown).toBe(true);
    const restarted = await waitForCondition(() => calls > callsAfterBail);
    expect(restarted).toBe(true);
    expect(env.shinkansen.getState().translated).toBe(true);
  });

  test('two Google translates waiting on settings send one batch', async () => {
    env = createEnv();
    const p = addParagraph(env);
    env.window.__SK.collectParagraphs = () => [{ kind: 'element', el: p }];
    const pendingGets = [];
    env.chrome.storage.sync.get.mockImplementation((keys) => {
      if (keys === null) {
        return new Promise((resolve) => { pendingGets.push(resolve); });
      }
      return Promise.resolve({});
    });
    let batches = 0;
    env.window.__SK.translateUnitsGoogle = async () => {
      batches += 1;
      return { done: 1, failures: [], chars: 4 };
    };
    env.chrome.runtime.sendMessage.mockImplementation(() => Promise.resolve({ ok: true }));

    const first = env.window.__SK.translatePageGoogle({ slot: 3 });
    const second = env.window.__SK.translatePageGoogle({ slot: 3 });
    const waiting = await waitForCondition(() => pendingGets.length >= 2);
    expect(waiting).toBe(true);
    expect(batches).toBe(0);
    pendingGets.splice(0).forEach((release) => release({}));
    await Promise.all([first, second]);
    expect(batches).toBe(1);
    expect(env.shinkansen.getState().translating).toBe(false);
  });

  test('a cancelled rescan does not inject into the restored page', async () => {
    env = createEnv();
    const p = addParagraph(env);
    if (p.innerText == null) {
      Object.defineProperty(p, 'innerText', { configurable: true, get() { return this.textContent; } });
    }
    env.window.__SK.collectParagraphs = () => [{ kind: 'element', el: p }];
    env.window.__SK.RESCAN_DELAYS_MS = [0, 60_000];
    let batches = 0;
    let finishRescan;
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'TRANSLATE_BATCH') {
        batches += 1;
        if (batches === 1) {
          return Promise.resolve({ ok: true, result: ['第一譯'], usage: {} });
        }
        return new Promise((resolve) => {
          finishRescan = () => resolve({ ok: true, result: ['不該注入'], usage: {} });
        });
      }
      return Promise.resolve({ ok: true });
    });
    env.chrome.storage.sync.get.mockImplementation(() => Promise.resolve({}));

    await env.window.__SK.translatePage({ slot: 1 });
    expect(p.textContent).toContain('第一譯');
    const pending = await waitForCondition(() => typeof finishRescan === 'function');
    expect(pending).toBe(true);

    const toasts = watchToasts(env.window);
    restoreViaDebug(env);
    const restored = await waitForCondition(() => toasts.some(
      t => t.kind === 'success' && t.msg === '已還原原文',
    ));
    expect(restored).toBe(true);
    expect(p.textContent).toContain('Hello world');

    finishRescan();
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    expect(p.textContent).not.toContain('不該注入');
    expect(p.textContent).toContain('Hello world');
    expect(env.shinkansen.getState().replacedCount).toBe(0);
    env.window.__SK.cancelRescan();
  });

  test('an inherited STICKY_QUERY seeds the saved slot before a failed SET or CLEAR', async () => {
    const dom = new (require('jsdom').JSDOM)(
      '<!DOCTYPE html><html><body><p>Hello world this is a long paragraph for testing purposes only.</p></body></html>',
      { url: 'https://example.com/child', runScripts: 'dangerously', pretendToBeVisual: true },
    );
    const win = dom.window;
    let finishQuery;
    win.chrome = {
      runtime: {
        sendMessage: jest.fn().mockImplementation((msg) => {
          if (msg?.type === 'STICKY_QUERY') {
            return new Promise((resolve) => {
              finishQuery = () => resolve({ ok: true, shouldTranslate: true, slot: 2 });
            });
          }
          if (msg?.type === 'STICKY_SET' || msg?.type === 'STICKY_CLEAR') {
            return Promise.resolve({ ok: false, error: 'quota exceeded' });
          }
          return Promise.resolve({ ok: true });
        }),
        getManifest: jest.fn().mockReturnValue({ version: 'test' }),
        onMessage: { addListener: jest.fn() },
      },
      storage: {
        sync: { get: jest.fn().mockImplementation(() => Promise.resolve({})) },
        onChanged: { addListener: jest.fn() },
      },
    };
    const { contentScriptCodes } = require('./helpers/create-env.cjs');
    for (const code of contentScriptCodes) win.eval(code);
    const paragraph = win.document.querySelector('p');
    win.__SK.collectParagraphs = () => [{ kind: 'element', el: paragraph }];
    win.__SK.translateUnits = async () => ({
      done: 1, failures: [], pageUsage, rpdWarning: false,
    });

    finishQuery();
    const seeded = await waitForCondition(() => {
      const state = win.__shinkansen.getState();
      return state.translated === true && state.translating === false;
    });
    expect(seeded).toBe(true);
    expect(win.__shinkansen.getState()).toMatchObject({
      stickyTranslate: true, stickySlot: 2,
    });

    const toasts = watchToasts(win);
    win.dispatchEvent(new win.CustomEvent('shinkansen-debug-request', { detail: { action: 'RESTORE' } }));
    const shown = await waitForCondition(() => toasts.some(
      t => t.kind === 'error' && t.msg.includes('已恢復翻譯內容'),
    ));
    expect(shown).toBe(true);
    expect(win.__shinkansen.getState()).toMatchObject({
      translated: true, stickyTranslate: true, stickySlot: 2,
    });
    win.close();
  });

  test('reload STICKY_CLEAR ok:false shows an error instead of a cleared log', async () => {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
      url: 'https://example.com/reloaded',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
    });
    const win = dom.window;
    const origGet = win.performance.getEntriesByType?.bind(win.performance);
    win.performance.getEntriesByType = (type) => {
      if (type === 'navigation') return [{ type: 'reload' }];
      return origGet ? origGet(type) : [];
    };
    let finishClear;
    const logs = [];
    win.chrome = {
      runtime: {
        sendMessage: jest.fn().mockImplementation((msg) => {
          if (msg?.type === 'LOG') logs.push(msg.payload?.message);
          if (msg?.type === 'STICKY_CLEAR') {
            return new Promise((resolve) => {
              finishClear = () => resolve({ ok: false, error: 'temporary storage failure' });
            });
          }
          return Promise.resolve({ ok: true });
        }),
        getManifest: jest.fn().mockReturnValue({ version: 'test' }),
        onMessage: { addListener: jest.fn() },
      },
      storage: {
        sync: { get: jest.fn().mockImplementation(() => Promise.resolve({})) },
        onChanged: { addListener: jest.fn() },
      },
    };
    for (const code of contentScriptCodes) win.eval(code);

    const toasts = watchToasts(win);
    finishClear();
    const shown = await waitForCondition(() => toasts.some(
      t => t.kind === 'error' && t.msg.includes('重新載入後未能清除'),
    ));
    expect(shown).toBe(true);
    expect(logs).toContain('page reload, sticky clear failed');
    expect(logs).not.toContain('page reload, sticky cleared');
    win.close();
  });

  test('SPA observer rescan does not inject after restore stops it', async () => {
    env = createEnv();
    const p = addParagraph(env);
    const ensureInnerText = (el) => {
      if (el.innerText == null) {
        Object.defineProperty(el, 'innerText', {
          configurable: true,
          get() { return this.textContent; },
        });
      }
    };
    ensureInnerText(p);
    const extra = env.document.createElement('p');
    extra.textContent = 'A newly inserted paragraph that the observer should translate.';
    ensureInnerText(extra);
    let phase = 'page';
    env.window.__SK.collectParagraphs = () => (
      phase === 'page' ? [{ kind: 'element', el: p }] : [{ kind: 'element', el: extra }]
    );
    env.window.__SK.RESCAN_DELAYS_MS = [60_000, 60_000];
    env.window.__SK.SPA_OBSERVER_DEBOUNCE_MS = 0;
    let batches = 0;
    let finishRescan;
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'TRANSLATE_BATCH') {
        batches += 1;
        if (batches === 1) return Promise.resolve({ ok: true, result: ['第一譯'], usage: {} });
        return new Promise((resolve) => {
          finishRescan = () => resolve({ ok: true, result: ['不該注入'], usage: {} });
        });
      }
      return Promise.resolve({ ok: true });
    });
    env.chrome.storage.sync.get.mockImplementation(() => Promise.resolve({}));

    await env.window.__SK.translatePage({ slot: 1 });
    expect(p.textContent).toContain('第一譯');
    expect(env.window.__SK.isSpaObserverActive()).toBe(true);

    phase = 'spa';
    env.document.body.appendChild(extra);
    const pending = await waitForCondition(() => typeof finishRescan === 'function');
    expect(pending).toBe(true);

    const toasts = watchToasts(env.window);
    restoreViaDebug(env);
    const restored = await waitForCondition(() => toasts.some(
      t => t.kind === 'success' && t.msg === '已還原原文',
    ));
    expect(restored).toBe(true);
    expect(p.textContent).toContain('Hello world');

    finishRescan();
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    expect(extra.textContent).not.toContain('不該注入');
    expect(p.textContent).toContain('Hello world');
    expect(toasts.some(t => t.kind === 'success' && String(t.msg).includes('已翻譯'))).toBe(false);
    expect(toasts.some(t => t.kind === 'loading' && String(t.msg).includes('翻譯新內容'))).toBe(false);
    env.window.__SK.cancelRescan();
  });

  test('SPA navigation during a pending clear does not restore the old page', async () => {
    env = createEnv();
    const p = addParagraph(env);
    env.shinkansen.testInject(p, '舊路由的譯文');
    env.shinkansen.setTestState({
      translated: true, stickyTranslate: true, stickySlot: 2,
    });
    let finishClear;
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_CLEAR') {
        return new Promise((resolve) => {
          finishClear = () => resolve({ ok: false, error: 'quota exceeded' });
        });
      }
      return Promise.resolve({ ok: true });
    });
    const presetCalls = [];
    env.window.__SK.handleTranslatePreset = (slot) => { presetCalls.push(slot); };
    env.window.__SK.SPA_NAV_SETTLE_MS = 0;

    restoreViaDebug(env);
    const clearPending = await waitForCondition(() => typeof finishClear === 'function');
    expect(clearPending).toBe(true);

    p.textContent = 'new route content';
    env.window.history.pushState({}, '', 'https://example.com/next');
    finishClear();
    const followed = await waitForCondition(() => presetCalls.length > 0);
    expect(followed).toBe(true);
    expect(presetCalls).toEqual([2]);
    expect(p.textContent).toBe('new route content');
    expect(env.shinkansen.getState().translated).toBe(false);
    expect(env.shinkansen.getState()).toMatchObject({
      stickyTranslate: true, stickySlot: 2,
    });
  });

  test('SPA navigation during a successful clear does not reapply the old preset', async () => {
    env = createEnv();
    const p = addParagraph(env);
    env.shinkansen.testInject(p, '舊路由的譯文');
    env.shinkansen.setTestState({
      translated: true, stickyTranslate: true, stickySlot: 2,
    });
    let finishClear;
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_CLEAR') {
        return new Promise((resolve) => {
          finishClear = () => resolve({ ok: true });
        });
      }
      return Promise.resolve({ ok: true });
    });
    const presetCalls = [];
    env.window.__SK.handleTranslatePreset = (slot) => { presetCalls.push(slot); };
    env.window.__SK.SPA_NAV_SETTLE_MS = 0;
    let autoChecked = false;
    env.chrome.storage.sync.get.mockImplementation((key) => {
      if (key === 'autoTranslate') autoChecked = true;
      return Promise.resolve({});
    });

    restoreViaDebug(env);
    const clearPending = await waitForCondition(() => typeof finishClear === 'function');
    expect(clearPending).toBe(true);

    env.window.history.pushState({}, '', 'https://example.com/cleared');
    finishClear();
    const decided = await waitForCondition(() => autoChecked || presetCalls.length > 0);
    expect(decided).toBe(true);
    expect(presetCalls).toEqual([]);
    expect(env.shinkansen.getState()).toMatchObject({
      stickyTranslate: false, stickySlot: null,
    });
    expect(p.textContent).toContain('Hello world');
  });

  test('a failed clear does not restore the old translation after the URL changes', async () => {
    env = createEnv();
    const p = addParagraph(env);
    env.shinkansen.testInject(p, '舊路由的譯文');
    env.shinkansen.setTestState({
      translated: true, stickyTranslate: true, stickySlot: 2,
    });
    const routeA = p.innerHTML;
    let finishClear;
    let restoreResult;
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_CLEAR') {
        return new Promise((resolve) => {
          finishClear = () => resolve({ ok: false, error: 'quota exceeded' });
        });
      }
      return Promise.resolve({ ok: true });
    });
    env.window.addEventListener('shinkansen-debug-response', (e) => {
      restoreResult = e.detail;
    });

    restoreViaDebug(env);
    const clearPending = await waitForCondition(() => typeof finishClear === 'function');
    expect(clearPending).toBe(true);

    p.textContent = 'route B text';
    env.setUrl('https://example.com/route-b');
    finishClear();
    const settled = await waitForCondition(() => restoreResult != null);
    expect(settled).toBe(true);
    expect(p.textContent).toBe('route B text');
    expect(p.innerHTML).not.toBe(routeA);
    expect(env.shinkansen.getState().translated).toBe(false);
    expect(env.shinkansen.getState()).toMatchObject({
      stickyTranslate: true, stickySlot: 2,
    });
  });

  test('a manual preset finished during navigation is not restored by the timer', async () => {
    env = createEnv();
    const p = addParagraph(env);
    let clears = 0;
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_CLEAR') clears += 1;
      return Promise.resolve({ ok: true });
    });
    env.window.__SK.SPA_NAV_SETTLE_MS = 0;
    const presetCalls = [];
    const origPreset = env.window.__SK.handleTranslatePreset;
    env.window.__SK.handleTranslatePreset = (slot) => {
      presetCalls.push(slot);
      return origPreset(slot);
    };

    env.window.history.pushState({}, '', 'https://example.com/manual');
    env.shinkansen.testInject(p, '手動譯文');
    env.shinkansen.setTestState({
      translated: true, stickyTranslate: true, stickySlot: 3,
    });
    await new Promise(r => setTimeout(r, 0));
    expect(presetCalls).toEqual([]);
    expect(clears).toBe(0);
    expect(p.textContent).toContain('手動譯文');
    expect(env.shinkansen.getState()).toMatchObject({
      translated: true, stickyTranslate: true, stickySlot: 3,
    });
  });

  test('a failed preset save after navigation does not translate the rejected slot', async () => {
    env = createEnv();
    const p = addParagraph(env);
    stubGemini(env, p);
    env.shinkansen.setTestState({
      translated: false, stickyTranslate: true, stickySlot: 2,
    });
    let finishSet;
    const sets = [];
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_SET') {
        sets.push(msg.payload?.slot);
        return new Promise((resolve) => {
          finishSet = () => resolve({ ok: false, error: 'quota exceeded' });
        });
      }
      return Promise.resolve({ ok: true });
    });
    env.chrome.storage.sync.get.mockImplementation(() => Promise.resolve({}));
    env.window.__SK.SPA_NAV_SETTLE_MS = 0;
    env.window.__SK.RESCAN_DELAYS_MS = [60_000, 60_000];
    const presetCalls = [];
    env.window.__SK.handleTranslatePreset = (slot) => { presetCalls.push(slot); };

    const translating = env.window.__SK.translatePage({ slot: 3 });
    const setPending = await waitForCondition(() => typeof finishSet === 'function');
    expect(setPending).toBe(true);
    expect(env.shinkansen.getState().stickySlot).toBe(3);

    env.window.history.pushState({}, '', 'https://example.com/after-set');
    finishSet();
    await translating;
    await new Promise(r => setTimeout(r, 0));
    expect(presetCalls).toEqual([2]);
    expect(sets).toEqual([3]);
    expect(env.shinkansen.getState()).toMatchObject({
      stickyTranslate: true, stickySlot: 2,
    });
  });

  test('a finished Gemini translation does not clear a translation the next route started', async () => {
    env = createEnv();
    const p = addParagraph(env);
    let translateCalls = 0;
    let releaseSet;
    let releaseSecond;
    env.window.__SK.collectParagraphs = () => [{ kind: 'element', el: p }];
    env.window.__SK.translateUnits = () => {
      translateCalls += 1;
      if (translateCalls === 1) {
        return Promise.resolve({ done: 1, failures: [], pageUsage, rpdWarning: false });
      }
      return new Promise((resolve) => {
        releaseSecond = () => resolve({ done: 1, failures: [], pageUsage, rpdWarning: false });
      });
    };
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_SET') {
        return new Promise((resolve) => {
          releaseSet = () => resolve({ ok: true });
        });
      }
      return Promise.resolve({ ok: true });
    });
    env.chrome.storage.sync.get.mockImplementation(() => Promise.resolve({}));
    env.window.__SK.SPA_NAV_SETTLE_MS = 0;
    env.window.__SK.RESCAN_DELAYS_MS = [60_000, 60_000];

    const first = env.window.__SK.translatePage({ slot: 1 });
    const setPending = await waitForCondition(() => typeof releaseSet === 'function');
    expect(setPending).toBe(true);
    expect(env.window.__SK.STATE.translating).toBe(true);

    env.window.history.pushState({}, '', 'https://example.com/next');
    // The route reset releases the old controller. A manual translation can
    // start while the old STICKY_SET is still in flight.
    env.window.__SK.translatePage({ slot: 1 });
    const restarted = await waitForCondition(() => (
      translateCalls === 2 && env.window.__SK.STATE.translating
    ));
    expect(restarted).toBe(true);
    const active = env.window.__SK.STATE.abortController;
    expect(active).toBeTruthy();

    releaseSet();
    await first;
    expect(env.window.__SK.STATE.translating).toBe(true);
    expect(env.window.__SK.STATE.abortController).toBe(active);

    const callsAtShortcut = translateCalls;
    env.window.__SK.handleTranslatePreset(1);
    const aborted = await waitForCondition(() => active.signal.aborted);
    expect(aborted).toBe(true);
    expect(translateCalls).toBe(callsAtShortcut);
    releaseSecond();
  });

  test('a finished Google translation does not clear a translation the next route started', async () => {
    env = createEnv();
    const p = addParagraph(env);
    let translateCalls = 0;
    let releaseSet;
    let releaseSecond;
    env.window.__SK.collectParagraphs = () => [{ kind: 'element', el: p }];
    env.window.__SK.translateUnitsGoogle = () => {
      translateCalls += 1;
      if (translateCalls === 1) {
        return Promise.resolve({ done: 1, failures: [], chars: 12 });
      }
      return new Promise((resolve) => {
        releaseSecond = () => resolve({ done: 1, failures: [], chars: 12 });
      });
    };
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_SET') {
        return new Promise((resolve) => {
          releaseSet = () => resolve({ ok: true });
        });
      }
      return Promise.resolve({ ok: true });
    });
    env.chrome.storage.sync.get.mockImplementation(() => Promise.resolve({}));
    env.window.__SK.SPA_NAV_SETTLE_MS = 0;
    env.window.__SK.RESCAN_DELAYS_MS = [60_000, 60_000];

    const first = env.window.__SK.translatePageGoogle({ slot: 3 });
    const setPending = await waitForCondition(() => typeof releaseSet === 'function');
    expect(setPending).toBe(true);
    expect(env.window.__SK.STATE.translating).toBe(true);

    env.window.history.pushState({}, '', 'https://example.com/google-next');
    env.window.__SK.translatePageGoogle({ slot: 3 });
    const restarted = await waitForCondition(() => (
      translateCalls === 2 && env.window.__SK.STATE.translating
    ));
    expect(restarted).toBe(true);
    const active = env.window.__SK.STATE.abortController;
    expect(active).toBeTruthy();

    releaseSet();
    await first;
    expect(env.window.__SK.STATE.translating).toBe(true);
    expect(env.window.__SK.STATE.abortController).toBe(active);

    const callsAtShortcut = translateCalls;
    env.window.__SK.handleTranslatePreset(3);
    const aborted = await waitForCondition(() => active.signal.aborted);
    expect(aborted).toBe(true);
    expect(translateCalls).toBe(callsAtShortcut);
    releaseSecond();
  });

  test('a late aborted Gemini batch does not restore the next route', async () => {
    env = createEnv();
    const p = addParagraph(env);
    let releaseA;
    env.window.__SK.collectParagraphs = () => [{ kind: 'element', el: p }];
    env.window.__SK.translateUnits = () => new Promise((resolve) => {
      releaseA = () => resolve({ done: 1, failures: [], pageUsage, rpdWarning: false });
    });
    env.chrome.runtime.sendMessage.mockImplementation(() => Promise.resolve({ ok: true }));
    env.chrome.storage.sync.get.mockImplementation(() => Promise.resolve({}));
    env.window.__SK.SPA_NAV_SETTLE_MS = 60_000;
    env.window.__SK.RESCAN_DELAYS_MS = [60_000, 60_000];

    const first = env.window.__SK.translatePage({ slot: 1 });
    const started = await waitForCondition(() => typeof releaseA === 'function');
    expect(started).toBe(true);

    env.window.history.pushState({}, '', 'https://example.com/route-b');
    env.shinkansen.testInject(p, 'B 的譯文');
    env.shinkansen.setTestState({ translated: true, translatedBy: 'gemini' });
    const routeB = p.innerHTML;

    releaseA();
    await first;
    expect(p.innerHTML).toBe(routeB);
    expect(p.textContent).toContain('B 的譯文');
    expect(env.shinkansen.getState().translated).toBe(true);
    expect(env.shinkansen.getState().replacedCount).toBe(1);
  });

  test('a late aborted Google batch does not inject into or restore the next route', async () => {
    env = createEnv();
    const p = addParagraph(env);
    let releaseA;
    env.window.__SK.collectParagraphs = () => [{ kind: 'element', el: p }];
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'TRANSLATE_BATCH_GOOGLE') {
        return new Promise((resolve) => {
          releaseA = () => resolve({ ok: true, result: ['A 的遲到譯文'], usage: { chars: 4 } });
        });
      }
      return Promise.resolve({ ok: true });
    });
    env.chrome.storage.sync.get.mockImplementation(() => Promise.resolve({}));
    env.window.__SK.SPA_NAV_SETTLE_MS = 60_000;
    env.window.__SK.RESCAN_DELAYS_MS = [60_000, 60_000];

    const first = env.window.__SK.translatePageGoogle({ slot: 3 });
    const started = await waitForCondition(() => typeof releaseA === 'function');
    expect(started).toBe(true);

    env.window.history.pushState({}, '', 'https://example.com/route-b-google');
    env.shinkansen.testInject(p, 'B 的譯文');
    env.shinkansen.setTestState({ translated: true, translatedBy: 'google' });
    const routeB = p.innerHTML;

    releaseA();
    await first;
    expect(p.innerHTML).toBe(routeB);
    expect(p.textContent).toContain('B 的譯文');
    expect(p.textContent).not.toContain('A 的遲到譯文');
    expect(env.shinkansen.getState().translated).toBe(true);
    expect(env.shinkansen.getState().replacedCount).toBe(1);
  });

  test('two navigations waiting on one sticky save translate the latest route once', async () => {
    env = createEnv();
    const p = addParagraph(env);
    let batches = 0;
    let finishSet;
    env.window.__SK.collectParagraphs = () => [{ kind: 'element', el: p }];
    env.window.__SK.translateUnits = async () => {
      batches += 1;
      return { done: 1, failures: [], pageUsage, rpdWarning: false };
    };
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_SET' && batches === 1) {
        return new Promise((resolve) => {
          finishSet = () => resolve({ ok: true });
        });
      }
      return Promise.resolve({ ok: true });
    });
    env.chrome.storage.sync.get.mockImplementation(() => Promise.resolve({}));
    env.window.__SK.SPA_NAV_SETTLE_MS = 0;
    env.window.__SK.RESCAN_DELAYS_MS = [60_000, 60_000];

    const first = env.window.__SK.translatePage({ slot: 1 });
    const setPending = await waitForCondition(() => typeof finishSet === 'function');
    expect(setPending).toBe(true);
    expect(batches).toBe(1);

    env.window.history.pushState({}, '', 'https://example.com/route-b');
    env.window.history.pushState({}, '', 'https://example.com/route-c');
    await new Promise(r => setTimeout(r, 0));
    await new Promise(r => setTimeout(r, 0));
    finishSet();
    await first;
    const followed = await waitForCondition(() => batches >= 2);
    expect(followed).toBe(true);
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    expect(batches).toBe(2);
  });

  function exposeInnerText(el) {
    if (el.innerText == null) {
      Object.defineProperty(el, 'innerText', {
        configurable: true,
        get() { return this.textContent; },
      });
    }
  }

  test('a Gemini batch does not translate a paragraph reused before navigation is detected', async () => {
    env = createEnv();
    const p = addParagraph(env);
    exposeInnerText(p);
    let releaseBatch;
    env.window.__SK.collectParagraphs = () => [{ kind: 'element', el: p }];
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'TRANSLATE_BATCH') {
        return new Promise((resolve) => {
          releaseBatch = () => resolve({ ok: true, result: ['A 的譯文'], usage: {} });
        });
      }
      return Promise.resolve({ ok: true });
    });
    env.chrome.storage.sync.get.mockImplementation(() => Promise.resolve({}));
    env.window.__SK.RESCAN_DELAYS_MS = [60_000, 60_000];

    const first = env.window.__SK.translatePage({ slot: 1 });
    const started = await waitForCondition(() => typeof releaseBatch === 'function');
    expect(started).toBe(true);

    env.setUrl('https://example.com/route-b');
    p.textContent = 'route B paragraph';
    exposeInnerText(p);
    releaseBatch();
    await first;
    expect(p.textContent).toBe('route B paragraph');
    expect(p.hasAttribute('data-shinkansen-translated')).toBe(false);
    expect(env.shinkansen.getState().translated).toBe(false);
  });

  test('a Google batch does not translate a paragraph reused before navigation is detected', async () => {
    env = createEnv();
    const p = addParagraph(env);
    let releaseBatch;
    env.window.__SK.collectParagraphs = () => [{ kind: 'element', el: p }];
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'TRANSLATE_BATCH_GOOGLE') {
        return new Promise((resolve) => {
          releaseBatch = () => resolve({ ok: true, result: ['A 的譯文'], usage: { chars: 4 } });
        });
      }
      return Promise.resolve({ ok: true });
    });
    env.chrome.storage.sync.get.mockImplementation(() => Promise.resolve({}));
    env.window.__SK.RESCAN_DELAYS_MS = [60_000, 60_000];

    const first = env.window.__SK.translatePageGoogle({ slot: 3 });
    const started = await waitForCondition(() => typeof releaseBatch === 'function');
    expect(started).toBe(true);

    env.setUrl('https://example.com/route-b-google');
    p.textContent = 'route B paragraph';
    releaseBatch();
    await first;
    expect(p.textContent).toBe('route B paragraph');
    expect(p.hasAttribute('data-shinkansen-translated')).toBe(false);
    expect(env.shinkansen.getState().translated).toBe(false);
  });

  test('a preset requested during a successful clear still translates the new route', async () => {
    env = createEnv();
    const p = addParagraph(env);
    env.shinkansen.testInject(p, '舊路由的譯文');
    env.shinkansen.setTestState({
      translated: true, stickyTranslate: true, stickySlot: 2,
    });
    let finishClear;
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_CLEAR') {
        return new Promise((resolve) => {
          finishClear = () => resolve({ ok: true });
        });
      }
      return Promise.resolve({ ok: true });
    });
    env.chrome.storage.sync.get.mockImplementation(() => Promise.resolve({}));
    let googleCalls = 0;
    env.window.__SK.translatePageGoogle = () => { googleCalls += 1; };

    restoreViaDebug(env);
    const clearPending = await waitForCondition(() => typeof finishClear === 'function');
    expect(clearPending).toBe(true);

    env.setUrl('https://example.com/route-b');
    p.textContent = 'route B paragraph';
    const preset = env.window.__SK.handleTranslatePreset(3);
    finishClear();
    await preset;
    expect(googleCalls).toBe(1);
  });

  test('a failed clear keeps the nested paragraph in the content guard map', async () => {
    env = createEnv();
    const div = env.document.createElement('div');
    const p = env.document.createElement('p');
    p.textContent = 'Nested original paragraph text that is long enough.';
    div.appendChild(env.document.createTextNode('Container intro that is also long enough. '));
    div.appendChild(p);
    env.document.body.appendChild(div);
    env.window.__SK.snapshotOnce(div);
    env.window.__SK.snapshotOnce(p);
    p.textContent = '巢狀譯文';
    p.setAttribute('data-shinkansen-translated', '1');
    env.window.__SK.STATE.translatedHTML.set(p, p.innerHTML);
    env.shinkansen.setTestState({
      translated: true, stickyTranslate: true, stickySlot: 1,
    });

    p.textContent = 'site overwrite';
    expect(env.shinkansen.testRunContentGuard()).toBe(1);
    expect(p.textContent).toBe('巢狀譯文');

    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_CLEAR') return Promise.resolve({ ok: false, error: 'quota exceeded' });
      return Promise.resolve({ ok: true });
    });
    let restoreResult;
    env.window.addEventListener('shinkansen-debug-response', (e) => {
      restoreResult = e.detail;
    });
    restoreViaDebug(env);
    const settled = await waitForCondition(() => restoreResult != null);
    expect(settled).toBe(true);

    const visible = div.querySelector('p');
    expect(visible).toBeTruthy();
    expect(env.window.__SK.STATE.translatedHTML.has(visible)).toBe(true);
    visible.textContent = 'next overwrite';
    expect(env.shinkansen.testRunContentGuard()).toBe(1);
    expect(div.querySelector('p').textContent).toBe('巢狀譯文');
  });

  test('Gemini usage is recorded for the translated page before sticky save', async () => {
    env = createEnv();
    const p = addParagraph(env);
    env.document.title = 'Page A';
    env.window.__SK.collectParagraphs = () => [{ kind: 'element', el: p }];
    env.window.__SK.translateUnits = async () => ({
      done: 1,
      failures: [],
      rpdWarning: false,
      pageUsage: {
        inputTokens: 17,
        outputTokens: 2,
        cachedTokens: 0,
        billedInputTokens: 17,
        billedCostUSD: 0.01,
        costUSD: 0.01,
        cacheHits: 0,
      },
    });
    const logs = [];
    let finishSet;
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'LOG_USAGE') logs.push(msg.payload);
      if (msg?.type === 'STICKY_SET') {
        return new Promise((resolve) => {
          finishSet = () => resolve({ ok: true });
        });
      }
      return Promise.resolve({ ok: true });
    });
    env.chrome.storage.sync.get.mockImplementation(() => Promise.resolve({}));
    env.window.__SK.RESCAN_DELAYS_MS = [60_000, 60_000];

    const first = env.window.__SK.translatePage({ slot: 1 });
    const setPending = await waitForCondition(() => typeof finishSet === 'function');
    expect(setPending).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      url: 'https://example.com/',
      title: 'Page A',
      inputTokens: 17,
    });

    env.setUrl('https://example.com/route-b');
    env.document.title = 'Page B';
    finishSet();
    await first;
    expect(logs).toHaveLength(1);
    expect(logs[0].url).toBe('https://example.com/');
    expect(logs[0].title).toBe('Page A');
  });

  function plainParagraph(env, text) {
    const p = env.document.createElement('p');
    p.textContent = text;
    if (p.innerText == null) {
      Object.defineProperty(p, 'innerText', {
        configurable: true,
        get() { return this.textContent; },
      });
    }
    env.document.body.appendChild(p);
    return p;
  }

  function batchSettings(env) {
    env.chrome.storage.sync.get.mockImplementation(() => Promise.resolve({
      maxUnitsPerBatch: 1,
      maxConcurrentBatches: 1,
      maxCharsPerBatch: 100000,
      glossary: { enabled: false },
    }));
  }

  test('replaceState between batches still finishes the page translation', async () => {
    env = createEnv();
    const first = plainParagraph(env, 'Paragraph one is long enough to translate.');
    const second = plainParagraph(env, 'Paragraph two is long enough to translate.');
    const pending = [];
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'TRANSLATE_BATCH' || msg?.type === 'TRANSLATE_BATCH_GOOGLE') {
        return new Promise((resolve) => {
          pending.push((text) => resolve({
            ok: true,
            result: msg.payload.texts.map(() => text),
            usage: { inputTokens: 1, outputTokens: 1, billedInputTokens: 1, billedCostUSD: 0 },
          }));
        });
      }
      return Promise.resolve({ ok: true });
    });
    batchSettings(env);
    env.window.__SK.RESCAN_DELAYS_MS = [60_000, 60_000];

    let active = [first, second];
    env.window.__SK.collectParagraphs = () => active.map((el) => ({ kind: 'element', el }));

    const gemini = env.window.__SK.translatePage({ slot: 1 });
    const firstSent = await waitForCondition(() => pending.length === 1);
    expect(firstSent).toBe(true);
    env.window.history.replaceState({}, '', 'https://example.com/?page=2');
    pending[0]('譯一');
    const secondSent = await waitForCondition(() => pending.length === 2);
    expect(secondSent).toBe(true);
    pending[1]('譯二');
    await gemini;
    expect(first.textContent).toBe('譯一');
    expect(second.textContent).toBe('譯二');
    expect(env.shinkansen.getState().translated).toBe(true);

    const googleFirst = plainParagraph(env, 'Google paragraph one is long enough.');
    const googleSecond = plainParagraph(env, 'Google paragraph two is long enough.');
    env.shinkansen.setTestState({ translated: false, stickyTranslate: false, stickySlot: null });
    active = [googleFirst, googleSecond];
    pending.length = 0;
    const google = env.window.__SK.translatePageGoogle({ slot: 3 });
    const googleStarted = await waitForCondition(() => pending.length >= 1);
    expect(googleStarted).toBe(true);
    env.window.history.replaceState({}, '', 'https://example.com/?page=3');
    pending.splice(0).forEach((release) => release('G譯'));
    await google;
    expect(googleFirst.textContent).toContain('G譯');
    expect(googleSecond.textContent).toContain('G譯');
    expect(env.shinkansen.getState().translated).toBe(true);
  });

  test('an observer rescan does not translate a paragraph reused before the URL poll', async () => {
    env = createEnv();
    const p = plainParagraph(env, 'Hello world this is a long paragraph for testing purposes only.');
    const extra = plainParagraph(env, 'A newly inserted paragraph that the observer should translate.');
    extra.remove();
    let phase = 'page';
    let releaseRescan;
    env.window.__SK.collectParagraphs = () => (
      phase === 'page' ? [{ kind: 'element', el: p }] : [{ kind: 'element', el: extra }]
    );
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'TRANSLATE_BATCH') {
        if (phase === 'page') return Promise.resolve({ ok: true, result: ['第一譯'], usage: {} });
        return new Promise((resolve) => {
          releaseRescan = () => resolve({ ok: true, result: ['不該注入'], usage: {} });
        });
      }
      return Promise.resolve({ ok: true });
    });
    env.chrome.storage.sync.get.mockImplementation(() => Promise.resolve({}));
    env.window.__SK.RESCAN_DELAYS_MS = [60_000, 60_000];
    env.window.__SK.SPA_OBSERVER_DEBOUNCE_MS = 0;

    await env.window.__SK.translatePage({ slot: 1 });
    phase = 'rescan';
    env.document.body.appendChild(extra);
    const pending = await waitForCondition(() => typeof releaseRescan === 'function');
    expect(pending).toBe(true);
    env.setUrl('https://example.com/route-b');
    extra.textContent = 'route B paragraph';
    releaseRescan();
    await new Promise(r => setImmediate(r));
    expect(extra.textContent).toBe('route B paragraph');
    expect(extra.hasAttribute('data-shinkansen-translated')).toBe(false);
    env.window.__SK.cancelRescan();
  });

  test('a late-content rescan does not translate a paragraph reused before the URL poll', async () => {
    env = createEnv();
    const p = plainParagraph(env, 'Hello world this is a long paragraph for testing purposes only.');
    const late = plainParagraph(env, 'Late content that the timer should translate.');
    let phase = 'page';
    let releaseRescan;
    env.window.__SK.collectParagraphs = () => (
      phase === 'page' ? [{ kind: 'element', el: p }] : [{ kind: 'element', el: late }]
    );
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'TRANSLATE_BATCH') {
        if (phase === 'page') return Promise.resolve({ ok: true, result: ['第一譯'], usage: {} });
        return new Promise((resolve) => {
          releaseRescan = () => resolve({ ok: true, result: ['不該注入'], usage: {} });
        });
      }
      return Promise.resolve({ ok: true });
    });
    env.chrome.storage.sync.get.mockImplementation(() => Promise.resolve({}));
    env.window.__SK.RESCAN_DELAYS_MS = [0, 60_000];
    env.window.__SK.SPA_OBSERVER_DEBOUNCE_MS = 60_000;

    await env.window.__SK.translatePage({ slot: 1 });
    phase = 'timer';
    const pending = await waitForCondition(() => typeof releaseRescan === 'function');
    expect(pending).toBe(true);
    env.setUrl('https://example.com/route-c');
    late.textContent = 'route C paragraph';
    releaseRescan();
    await new Promise(r => setImmediate(r));
    expect(late.textContent).toBe('route C paragraph');
    expect(late.hasAttribute('data-shinkansen-translated')).toBe(false);
    env.window.__SK.cancelRescan();
  });

  test('rollback keeps a nested paragraph distinct from an earlier copy', async () => {
    env = createEnv();
    const earlier = plainParagraph(env, 'Same translated');
    const div = env.document.createElement('div');
    const nested = env.document.createElement('p');
    nested.textContent = 'Nested English source';
    div.appendChild(nested);
    env.document.body.appendChild(div);
    env.window.__SK.snapshotOnce(div);
    env.window.__SK.snapshotOnce(nested);
    nested.textContent = 'Same translated';
    nested.setAttribute('data-shinkansen-translated', '1');
    env.window.__SK.STATE.translatedHTML.set(nested, nested.innerHTML);
    env.shinkansen.setTestState({ translated: true, stickyTranslate: true, stickySlot: 1 });

    let clears = 0;
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'STICKY_CLEAR') {
        clears += 1;
        return Promise.resolve(clears === 1
          ? { ok: false, error: 'quota exceeded' }
          : { ok: true });
      }
      return Promise.resolve({ ok: true });
    });
    const restore = () => new Promise((resolve) => {
      env.window.addEventListener('shinkansen-debug-response', (e) => resolve(e.detail), { once: true });
      restoreViaDebug(env);
    });
    await restore();
    await restore();
    expect(earlier.textContent).toBe('Same translated');
    expect(div.querySelector('p').textContent).toBe('Nested English source');
  });

  test('discarded Gemini batches are still recorded against the translated page', async () => {
    env = createEnv();
    const first = plainParagraph(env, 'Paragraph one is long enough to translate.');
    const second = plainParagraph(env, 'Paragraph two is long enough to translate.');
    const logs = [];
    const pending = [];
    env.chrome.runtime.sendMessage.mockImplementation((msg) => {
      if (msg?.type === 'LOG_USAGE') logs.push(msg.payload);
      if (msg?.type === 'TRANSLATE_BATCH') {
        return new Promise((resolve) => {
          pending.push((tokens) => resolve({
            ok: true,
            result: ['譯文'],
            usage: {
              inputTokens: tokens,
              outputTokens: 1,
              billedInputTokens: tokens,
              billedCostUSD: 0.01,
            },
          }));
        });
      }
      return Promise.resolve({ ok: true });
    });
    batchSettings(env);
    env.window.__SK.collectParagraphs = () => [first, second].map((el) => ({ kind: 'element', el }));
    env.window.__SK.RESCAN_DELAYS_MS = [60_000, 60_000];
    env.document.title = 'Page A';

    const translating = env.window.__SK.translatePage({ slot: 1 });
    const started = await waitForCondition(() => pending.length === 1);
    expect(started).toBe(true);
    pending[0](17);
    const next = await waitForCondition(() => pending.length === 2);
    expect(next).toBe(true);
    env.setUrl('https://example.com/route-b');
    second.textContent = 'route B paragraph';
    pending[1](17);
    await translating;
    expect(second.textContent).toBe('route B paragraph');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      url: 'https://example.com/',
      title: 'Page A',
      inputTokens: 34,
      billedInputTokens: 34,
    });
  });
});
