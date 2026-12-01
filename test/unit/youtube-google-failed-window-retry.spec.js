// The first Google subtitle batch in a window can reject before any later
// batch is sent. That window stays out of translatedWindows, so seeking back
// requests the captions that were never translated.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIRST = 'hello subtitle';
const SECOND = 'second caption';

function browserMock(sendMessage) {
  return {
    runtime: {
      sendMessage,
      getManifest: () => ({ version: 'test' }),
      onMessage: { addListener() {} },
    },
    storage: {
      sync: {
        get: async (key) => {
          if (key === 'ytSubtitle' || key == null) {
            return { ytSubtitle: { engine: 'google', autoTranslate: false, windowSizeS: 30, lookaheadS: 10 } };
          }
          return {};
        },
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

test('a rejected first Google subtitle batch leaves the window eligible on seek-back', async () => {
  const calls = [];
  let rejectNext = true;
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <div class="html5-video-player">
        <div class="ytp-caption-window-container">
          <span class="ytp-caption-segment">${FIRST}</span>
          <span class="ytp-caption-segment">${SECOND}</span>
        </div>
        <video></video>
      </div>
    </body></html>`,
    {
      url: 'https://www.youtube.com/watch?v=googlefail',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
    },
  );
  const win = dom.window;
  const browser = browserMock(async (msg) => {
    if (msg?.type === 'TRANSLATE_SUBTITLE_BATCH') {
      calls.push({ engine: 'gemini', texts: [...(msg.payload?.texts || [])] });
      return { ok: true, result: (msg.payload?.texts || []).map(() => '不該走 Gemini') };
    }
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH_GOOGLE') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    calls.push({ engine: 'google', texts });
    if (rejectNext) {
      rejectNext = false;
      return { ok: false, error: 'Google Translate segment count mismatch: expected 1, received 0' };
    }
    return {
      ok: true,
      result: texts.map(text => (text === FIRST ? '你好' : '第二句')),
      usage: { engine: 'google', chars: textLength(texts), cacheHits: 0 },
    };
  });
  win.chrome = browser;
  win.browser = browser;

  try {
    win.eval(fs.readFileSync(path.join(root, 'shinkansen/content-ns.js'), 'utf8'));
    win.eval(fs.readFileSync(path.join(root, 'shinkansen/content-youtube.js'), 'utf8'));

    const video = win.document.querySelector('video');
    video.currentTime = 0;
    win.__SK.YT.rawSegments = [
      { startMs: 1000, endMs: 3000, text: FIRST, normText: FIRST, groupId: null },
      { startMs: 8000, endMs: 10000, text: SECOND, normText: SECOND, groupId: null },
    ];

    await win.__SK.translateYouTubeSubtitles();

    const segments = () => [...win.document.querySelectorAll('.ytp-caption-segment')].map(el => el.textContent);
    expect(win.__SK.YT.firstBatchSize).toBe(1);
    expect(calls).toEqual([{ engine: 'google', texts: [FIRST] }]);
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(false);
    expect(win.__SK.YT.captionMapCoverageUpToMs).toBe(0);
    expect(win.__SK.YT.captionMap.size).toBe(0);
    expect(segments()).toEqual([FIRST, SECOND]);
    expect(win.__SK.YT.translatingWindows.size).toBe(0);

    video.currentTime = 0;
    video.dispatchEvent(new win.Event('seeked'));

    await expect.poll(() => calls.length, { timeout: 1000 }).toBe(3);
    expect(calls).toEqual([
      { engine: 'google', texts: [FIRST] },
      { engine: 'google', texts: [FIRST] },
      { engine: 'google', texts: [SECOND] },
    ]);
    await expect.poll(() => segments().join('|'), { timeout: 1000 }).toBe('你好|第二句');
    expect(win.__SK.YT.captionMap.get(FIRST)).toBe('你好');
    expect(win.__SK.YT.captionMap.get(SECOND)).toBe('第二句');
    expect(Array.from(win.__SK.YT.translatedWindows)).toEqual([0]);
    expect(win.__SK.YT.captionMapCoverageUpToMs).toBe(30_000);
  } finally {
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

function textLength(texts) {
  return texts.reduce((sum, text) => sum + text.length, 0);
}
