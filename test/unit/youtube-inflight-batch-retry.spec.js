// Ten captions at the start of a window split into batches of 1, 8 and 1.
// Rejecting the middle batch must not release the window while the last
// batch is still in flight, and a seek during that wait must not send the
// last caption again. After the window settles, a seek retries only the
// batch that failed. The same path is used for Google and Gemini.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function browserMock(engine, sendMessage) {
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
            return { ytSubtitle: { engine, autoTranslate: false, windowSizeS: 30, lookaheadS: 10 } };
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

function deferred() {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
}

async function flushPromises() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

for (const engine of ['google', 'gemini']) {
  test(`a rejected middle ${engine} batch does not resend a caption that is still in flight`, async () => {
    const messageType = engine === 'google'
      ? 'TRANSLATE_SUBTITLE_BATCH_GOOGLE'
      : 'TRANSLATE_SUBTITLE_BATCH';
    const calls = [];
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>
        <div class="ytp-caption-window-container"></div>
        <video></video>
      </body></html>`,
      {
        url: `https://www.youtube.com/watch?v=inflight-${engine}`,
        runScripts: 'dangerously',
        pretendToBeVisual: true,
      },
    );
    const win = dom.window;
    const pageBrowser = browserMock(engine, async (msg) => {
      if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH' && msg?.type !== 'TRANSLATE_SUBTITLE_BATCH_GOOGLE') {
        return { ok: true };
      }
      if (msg.type !== messageType) {
        throw new Error(`unexpected message ${msg.type}`);
      }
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
          chars: texts.join('').length, engine,
        },
      };
    });
    win.chrome = pageBrowser;
    win.browser = pageBrowser;

    try {
      win.eval(fs.readFileSync(path.join(root, 'shinkansen/content-ns.js'), 'utf8'));
      win.eval(fs.readFileSync(path.join(root, 'shinkansen/content-youtube.js'), 'utf8'));
      win.__SK.YT.rawSegments = Array.from({ length: 10 }, (_, i) => ({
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
      expect(calls[2].texts).toEqual(['line 9']);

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
}
