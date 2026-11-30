// An oversized subtitle batch is rejected by the real limiter. The window must
// stay out of translatedWindows so that raising the cap and seeking back
// requests and translates the captions. Coverage from a later window must not
// make that seek skip the failed one. A failed displayed window must also
// replace a visible "翻譯中…" indicator and stop its 250ms timer.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { RateLimiter } from '../../shinkansen/lib/rate-limiter.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// Same estimate background.js uses before acquire().
function estimateInputTokens(texts) {
  let total = 0;
  for (const t of texts) total += t?.length || 0;
  return Math.ceil(total / 3.5);
}

function browserMock(sendMessage) {
  return {
    runtime: {
      sendMessage,
      getManifest: () => ({ version: 'test' }),
      onMessage: { addListener() {} },
    },
    storage: {
      sync: {
        get: async () => ({}),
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
}

test('a 4-token subtitle batch rejected at cap 2 is translated after raising the cap and seeking back', async () => {
  const caption = 'hello subtitle';
  const later = 'ok';
  expect(estimateInputTokens([caption])).toBe(4);
  expect(estimateInputTokens([later])).toBe(1);

  globalThis.chrome = browserMock(async () => ({ ok: true }));
  const limiter = new RateLimiter({ rpm: 10, tpm: 2, rpd: 100, safetyMargin: 0 });
  limiter.scheduleRpdPersist = () => {};
  expect(limiter.tpmCap).toBe(2);

  const subtitleCalls = [];
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <div class="html5-video-player">
        <div class="ytp-caption-window-container">
          <span class="ytp-caption-segment">${caption}</span>
        </div>
        <video></video>
      </div>
    </body></html>`,
    {
      url: 'https://www.youtube.com/watch?v=oversized',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
    },
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = msg.payload?.texts || [];
    const est = estimateInputTokens(texts);
    try {
      await limiter.acquire(est);
    } catch (err) {
      subtitleCalls.push({ texts: [...texts], est, ok: false, errorName: err?.name });
      return { ok: false, error: err?.message || String(err) };
    }
    subtitleCalls.push({ texts: [...texts], est, ok: true });
    return {
      ok: true,
      result: texts.map(() => '你好'),
      usage: {
        inputTokens: est,
        outputTokens: 1,
        cachedTokens: 0,
        billedInputTokens: est,
        billedCostUSD: 0,
        cacheHits: 0,
      },
    };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    win.eval(fs.readFileSync(path.join(root, 'shinkansen/content-ns.js'), 'utf8'));
    win.eval(fs.readFileSync(path.join(root, 'shinkansen/content-youtube.js'), 'utf8'));

    const segment = win.document.querySelector('.ytp-caption-segment');
    win.__SK.YT.rawSegments = [
      {
        startMs: 1000,
        endMs: 3000,
        text: caption,
        normText: caption,
        groupId: null,
      },
      {
        startMs: 31_000,
        endMs: 33_000,
        text: later,
        normText: later,
        groupId: null,
      },
    ];

    await win.__SK.translateYouTubeSubtitles();

    expect(win.__SK.YT.firstBatchSize).toBe(1);
    expect(subtitleCalls).toEqual([
      { texts: [caption], est: 4, ok: false, errorName: 'RangeError' },
    ]);
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(false);
    expect(win.__SK.YT.captionMapCoverageUpToMs).toBe(0);
    expect(win.__SK.YT.captionMap.size).toBe(0);
    expect(segment.textContent).toBe(caption);
    expect(win.__SK.YT.translatingWindows.size).toBe(0);
    expect(limiter.rpdCount).toBe(0);

    const video = win.document.querySelector('video');
    video.currentTime = 30;
    video.dispatchEvent(new win.Event('seeked'));

    await expect.poll(() => subtitleCalls.length, { timeout: 1000 }).toBe(2);
    expect(subtitleCalls[1]).toEqual({ texts: [later], est: 1, ok: true });
    expect(win.__SK.YT.captionMapCoverageUpToMs).toBe(60_000);
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(false);
    expect(win.__SK.YT.captionMap.get(later)).toBe('你好');

    // The later window already holds 1 token, so the cap has to fit that plus the 4-token retry.
    limiter.updateLimits({ rpm: 10, tpm: 5, rpd: 100, safetyMargin: 0 });
    expect(limiter.tpmCap).toBe(5);

    video.currentTime = 0;
    video.dispatchEvent(new win.Event('seeked'));

    await expect.poll(() => subtitleCalls.length, { timeout: 1000 }).toBe(3);
    expect(subtitleCalls[2]).toEqual({ texts: [caption], est: 4, ok: true });
    await expect.poll(() => segment.textContent, { timeout: 1000 }).toBe('你好');
    expect(win.__SK.YT.captionMap.get(caption)).toBe('你好');
    expect(Array.from(win.__SK.YT.translatedWindows)).toEqual([30_000, 0]);
    expect(win.__SK.YT.captionMapCoverageUpToMs).toBe(60_000);
    expect(limiter.rpdCount).toBe(2);
    expect(limiter.currentTokenSum()).toBe(5);
  } finally {
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('the displayed window clears the translating indicator when its caption exceeds the cap', async () => {
  const caption = 'hello subtitle';
  globalThis.chrome = browserMock(async () => ({ ok: true }));
  const limiter = new RateLimiter({ rpm: 10, tpm: 2, rpd: 100, safetyMargin: 0 });
  limiter.scheduleRpdPersist = () => {};

  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <div class="html5-video-player">
        <div class="ytp-caption-window-container">
          <span class="ytp-caption-segment">${caption}</span>
        </div>
        <video></video>
      </div>
    </body></html>`,
    {
      url: 'https://www.youtube.com/watch?v=oversized-indicator',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
    },
  );
  const win = dom.window;
  const watched = new Set();
  let started = 0;
  const origSet = win.setInterval.bind(win);
  const origClear = win.clearInterval.bind(win);
  win.setInterval = (fn, ms, ...args) => {
    const id = origSet(fn, ms, ...args);
    if (ms === 250) {
      started += 1;
      watched.add(id);
    }
    return id;
  };
  win.clearInterval = (id) => {
    watched.delete(id);
    return origClear(id);
  };

  let releaseResponse;
  const responseGate = new Promise(resolve => { releaseResponse = resolve; });
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    await responseGate;
    try {
      await limiter.acquire(estimateInputTokens(msg.payload?.texts || []));
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
    return {
      ok: true,
      result: ['你好'],
      usage: {
        inputTokens: 4, outputTokens: 1, cachedTokens: 0,
        billedInputTokens: 4, billedCostUSD: 0, cacheHits: 0,
      },
    };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    win.eval(fs.readFileSync(path.join(root, 'shinkansen/content-ns.js'), 'utf8'));
    win.eval(fs.readFileSync(path.join(root, 'shinkansen/content-youtube.js'), 'utf8'));
    win.__SK.YT.rawSegments = [{
      startMs: 1000,
      endMs: 3000,
      text: caption,
      normText: caption,
      groupId: null,
    }];

    const pending = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => {
      const status = win.document.getElementById('__sk-yt-caption-status');
      return status?.isConnected === true
        && status.textContent === '翻譯中…'
        && watched.size > 0;
    }).toBe(true);
    releaseResponse();
    await pending;

    const status = win.document.getElementById('__sk-yt-caption-status');
    expect(status).toBeTruthy();
    expect(status.isConnected).toBe(true);
    expect(status.textContent).toBe(
      '翻譯失敗：Estimated input tokens exceed the per-minute token limit.',
    );
    expect(started).toBeGreaterThan(0);
    expect(watched.size).toBe(0);
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(false);
  } finally {
    releaseResponse();
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

function deferred() {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
}

async function flushPromises() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

test('a rejected middle batch does not resend a batch that is still in flight', async () => {
  const calls = [];
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <div class="ytp-caption-window-container"></div>
      <video></video>
    </body></html>`,
    {
      url: 'https://www.youtube.com/watch?v=inflight-batch',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
    },
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    if (!outcome.ok) return { ok: false, error: outcome.error };
    return {
      ok: true,
      result: texts.map(text => `譯${text}`),
      usage: {
        inputTokens: 1, outputTokens: 1, cachedTokens: 0,
        billedInputTokens: 1, billedCostUSD: 0, cacheHits: 0,
      },
    };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    win.eval(fs.readFileSync(path.join(root, 'shinkansen/content-ns.js'), 'utf8'));
    win.eval(fs.readFileSync(path.join(root, 'shinkansen/content-youtube.js'), 'utf8'));
    win.__SK.YT.rawSegments = Array.from({ length: 17 }, (_, i) => ({
      startMs: i * 1000,
      endMs: i * 1000 + 800,
      text: `line ${i}`,
      normText: `line ${i}`,
      groupId: null,
    }));
    const video = win.document.querySelector('video');
    video.currentTime = 0;

    const done = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].texts).toEqual(['line 0']);
    calls[0].gate.resolve({ ok: true });

    await expect.poll(() => calls.length).toBe(3);
    expect(calls[1].texts).toEqual(Array.from({ length: 8 }, (_, i) => `line ${i + 1}`));
    expect(calls[2].texts).toEqual(Array.from({ length: 8 }, (_, i) => `line ${i + 9}`));

    calls[1].gate.resolve({ ok: false, error: 'middle batch rejected' });
    await flushPromises();
    video.dispatchEvent(new win.Event('seeked'));
    await flushPromises();

    expect(calls.length).toBe(3);
    expect(win.__SK.YT.translatingWindows.has(0)).toBe(true);

    calls[2].gate.resolve({ ok: true });
    await done;

    expect(win.__SK.YT.translatingWindows.has(0)).toBe(false);
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(false);
    expect(win.__SK.YT.captionMap.has('line 0')).toBe(true);
    expect(win.__SK.YT.captionMap.has('line 9')).toBe(true);
    expect(win.__SK.YT.captionMap.has('line 1')).toBe(false);

    const succeeded = new Set([...calls[0].texts, ...calls[2].texts]);
    const failed = calls[1].texts;
    const retried = [];
    let cursor = calls.length;
    video.dispatchEvent(new win.Event('seeked'));
    while (retried.length < failed.length) {
      await expect.poll(() => calls.length).toBeGreaterThan(cursor);
      while (cursor < calls.length) {
        const batch = calls[cursor];
        cursor += 1;
        for (const text of batch.texts) {
          expect(succeeded.has(text)).toBe(false);
          retried.push(text);
        }
        batch.gate.resolve({ ok: true });
      }
    }

    expect(retried.slice().sort()).toEqual(failed.slice().sort());
    await expect.poll(() => win.__SK.YT.translatedWindows.has(0)).toBe(true);
    const occurrences = text => calls.reduce(
      (n, call) => n + call.texts.filter(item => item === text).length,
      0,
    );
    expect(occurrences('line 0')).toBe(1);
    expect(occurrences('line 9')).toBe(1);
    expect(occurrences('line 1')).toBe(2);
  } finally {
    for (const call of calls) call.gate.resolve({ ok: true });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});
