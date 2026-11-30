// An oversized subtitle batch is rejected by the real limiter. The window must
// stay out of translatedWindows so that raising the cap and seeking back
// requests and translates the captions.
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
  expect(estimateInputTokens([caption])).toBe(4);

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
    win.__SK.YT.rawSegments = [{
      startMs: 1000,
      endMs: 3000,
      text: caption,
      normText: caption,
      groupId: null,
    }];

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

    limiter.updateLimits({ rpm: 10, tpm: 4, rpd: 100, safetyMargin: 0 });
    expect(limiter.tpmCap).toBe(4);

    const video = win.document.querySelector('video');
    video.currentTime = 0;
    video.dispatchEvent(new win.Event('seeked'));

    await expect.poll(() => subtitleCalls.length, { timeout: 1000 }).toBe(2);
    expect(subtitleCalls[1]).toEqual({ texts: [caption], est: 4, ok: true });
    await expect.poll(() => segment.textContent, { timeout: 1000 }).toBe('你好');
    expect(win.__SK.YT.captionMap.get(caption)).toBe('你好');
    expect(Array.from(win.__SK.YT.translatedWindows)).toEqual([0]);
    expect(win.__SK.YT.captionMapCoverageUpToMs).toBe(30_000);
    expect(limiter.rpdCount).toBe(1);
    expect(limiter.currentTokenSum()).toBe(4);
  } finally {
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});
