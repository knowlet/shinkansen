// Session, unit identity, and the settings race for YouTube subtitle windows.
//
// A request still in flight after stop or SPA navigation must not suppress the
// next video's caption or draw the old error onto it. Completion follows the
// whole translation unit, so a multiline placeholder does not finish a later
// standalone line, and a different group that only shares a line is sent after
// the pending request settles. A seek during the settings read must not enter
// the same window twice. A displayed failure is cleared once playback leaves
// its window.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function browserMock(sendMessage, storageGet) {
  return {
    runtime: {
      sendMessage,
      getManifest: () => ({ version: 'test' }),
      onMessage: { addListener() {} },
    },
    storage: {
      sync: {
        get: storageGet || (async () => ({})),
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

function usage() {
  return {
    inputTokens: 1,
    outputTokens: 1,
    cachedTokens: 0,
    billedInputTokens: 1,
    billedCostUSD: 0,
    cacheHits: 0,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
}

async function drain() {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

function loadYouTube(win) {
  win.eval(fs.readFileSync(path.join(root, 'shinkansen/content-ns.js'), 'utf8'));
  win.eval(fs.readFileSync(path.join(root, 'shinkansen/content-youtube.js'), 'utf8'));
}

function domWith(html, videoId) {
  return new JSDOM(
    `<!DOCTYPE html><html><body>${html}</body></html>`,
    {
      url: `https://www.youtube.com/watch?v=${videoId}`,
      runScripts: 'dangerously',
      pretendToBeVisual: true,
    },
  );
}

async function welcomeAcrossNavigation(settleOld, afterOld) {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <span class="ytp-caption-segment">Welcome</span>
     </div>
     <video></video>`,
    'firstvideo',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    const call = { texts, gate, settled: false };
    calls.push(call);
    const outcome = await gate.promise;
    call.settled = true;
    if (!outcome.ok) return { ok: false, error: outcome.error };
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [{
      startMs: 1000,
      endMs: 3000,
      text: 'Welcome',
      normText: 'welcome',
      groupId: null,
    }];
    const video = win.document.querySelector('video');
    video.currentTime = 0;

    const first = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].texts).toEqual(['Welcome']);

    win.history.pushState({}, '', '/watch?v=secondvideo');
    win.dispatchEvent(new win.CustomEvent('yt-navigate-finish'));
    await expect.poll(() => win.__SK.YT.active).toBe(false);
    expect(calls).toHaveLength(1);
    await expect.poll(() => win.__SK.YT.active).toBe(true);

    win.dispatchEvent(new win.CustomEvent('shinkansen-yt-captions', {
      detail: {
        url: 'https://www.youtube.com/api/timedtext?v=secondvideo',
        responseText: JSON.stringify({
          events: [{ tStartMs: 1000, segs: [{ utf8: 'Welcome' }] }],
        }),
      },
    }));

    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1].texts).toEqual(['Welcome']);
    expect(calls[0].settled).toBe(false);

    const status = () => win.document.getElementById('__sk-yt-caption-status')?.textContent;
    await expect.poll(status).toBe('翻譯中…');
    calls[0].gate.resolve(settleOld);
    await expect.poll(() => calls[0].settled).toBe(true);
    await drain();
    await afterOld({ win, status, calls, video });

    calls[1].gate.resolve({ ok: true, result: ['歡迎'] });
    await first;
    const segment = win.document.querySelector('.ytp-caption-segment');
    await expect.poll(() => segment.textContent).toBe('歡迎');
    expect(win.__SK.YT.captionMap.get('welcome')).toBe('歡迎');
    expect(status() || '').not.toContain('old video failed');
    expect(status() || '').not.toContain('舊譯');
    expect(calls).toHaveLength(2);
  } finally {
    for (const call of calls) call.gate.resolve({ ok: true, result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
}

test('an in-flight caption from the previous video does not block or fail the next video', async () => {
  await welcomeAcrossNavigation(
    { ok: false, error: 'old video failed' },
    ({ win, status, calls, video }) => {
      expect(status()).toBe('翻譯中…');
      expect(win.__SK.YT.translatingWindows.has(0)).toBe(true);
      expect(win.document.querySelector('.ytp-caption-segment').textContent).toBe('Welcome');
      video.currentTime = 0;
      video.dispatchEvent(new win.Event('seeked'));
      return drain().then(() => {
        expect(calls).toHaveLength(2);
      });
    },
  );
});

test('a finished request from the previous video does not replace the next caption', async () => {
  await welcomeAcrossNavigation(
    { ok: true, result: ['舊譯'] },
    ({ win, status, calls, video }) => {
      expect(win.document.querySelector('.ytp-caption-segment').textContent).toBe('Welcome');
      expect(win.__SK.YT.captionMap.has('welcome')).toBe(false);
      expect(status()).toBe('翻譯中…');
      expect(win.__SK.YT.translatingWindows.has(0)).toBe(true);
      video.currentTime = 0;
      video.dispatchEvent(new win.Event('seeked'));
      return drain().then(() => {
        expect(calls).toHaveLength(2);
      });
    },
  );
});

test('a multiline placeholder does not complete a later standalone caption', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap">
         <span class="ytp-caption-segment" id="line-a">Wait</span>
         <span class="ytp-caption-segment" id="line-b">Go</span>
       </div>
     </div>
     <video></video>`,
    'multiline',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 1000, endMs: 3000, text: 'Wait', normText: 'wait', groupId: 1 },
      { startMs: 1000, endMs: 3000, text: 'Go', normText: 'go', groupId: 1 },
      { startMs: 31000, endMs: 33000, text: 'GO', normText: 'go', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;

    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].texts).toEqual(['Wait Go']);
    calls[0].gate.resolve({ result: ['等候 走'] });
    await started;

    expect(win.document.getElementById('line-a').textContent).toBe('等候 走');
    expect(win.document.getElementById('line-b').textContent).toBe('');
    expect(win.__SK.YT.captionMap.has('go')).toBe(false);
    expect(win.__SK.YT.captionMap.has('wait')).toBe(false);
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(true);
    expect(win.__SK.YT.translatedWindows.has(30000)).toBe(false);

    const cap = win.document.getElementById('cap');
    cap.replaceChildren();
    const standalone = win.document.createElement('span');
    standalone.className = 'ytp-caption-segment';
    standalone.textContent = 'GO';
    cap.appendChild(standalone);
    video.currentTime = 30;
    video.dispatchEvent(new win.Event('seeked'));

    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1].texts).toEqual(['GO']);
    expect(standalone.textContent).toBe('GO');
    calls[1].gate.resolve({ result: ['走'] });
    await expect.poll(() => standalone.textContent).toBe('走');
    expect(win.__SK.YT.captionMap.get('go')).toBe('走');
    expect(win.__SK.YT.translatedWindows.has(30000)).toBe(true);

    cap.replaceChildren();
    const againA = win.document.createElement('span');
    againA.className = 'ytp-caption-segment';
    againA.textContent = 'Wait';
    const againB = win.document.createElement('span');
    againB.className = 'ytp-caption-segment';
    againB.textContent = 'Go';
    cap.append(againA, againB);
    video.currentTime = 0;
    video.dispatchEvent(new win.Event('seeked'));
    await expect.poll(() => againA.textContent).toBe('等候 走');
    expect(againB.textContent).toBe('');
    expect(calls).toHaveLength(2);
  } finally {
    for (const call of calls) call.gate.resolve({ result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a later group that only shares a line is sent after the pending group settles', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container"></div><video></video>`,
    'overlap',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 1000, endMs: 3000, text: 'Hello', normText: 'hello', groupId: 1 },
      { startMs: 1000, endMs: 3000, text: 'world', normText: 'world', groupId: 1 },
      { startMs: 31000, endMs: 33000, text: 'hello', normText: 'hello', groupId: 2 },
      { startMs: 31000, endMs: 33000, text: 'again', normText: 'again', groupId: 2 },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;

    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].texts).toEqual(['Hello world']);

    video.currentTime = 30;
    video.dispatchEvent(new win.Event('seeked'));
    await drain();
    expect(calls).toHaveLength(1);
    expect(win.__SK.YT.translatedWindows.has(30000)).toBe(false);

    calls[0].gate.resolve({ result: ['你好 世界'] });
    await started;
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1].texts).toEqual(['hello again']);
    calls[1].gate.resolve({ result: ['你好 再'] });
    await expect.poll(() => win.__SK.YT.translatedWindows.has(30000)).toBe(true);
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(true);
    const texts = calls.map(call => call.texts.join('|'));
    expect(texts.filter(item => item === 'Hello world')).toHaveLength(1);
    expect(texts.filter(item => item === 'hello again')).toHaveLength(1);
  } finally {
    for (const call of calls) call.gate.resolve({ result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a seek while activation is reading settings does not send the same caption twice', async () => {
  const calls = [];
  const sendGate = deferred();
  const dom = domWith(
    `<div class="ytp-caption-window-container"></div><video></video>`,
    'settings-race',
  );
  const win = dom.window;
  const storageGate = deferred();
  let storageWaits = 0;
  const pageBrowser = browserMock(
    async (msg) => {
      if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
      const texts = [...(msg.payload?.texts || [])];
      calls.push(texts);
      await sendGate.promise;
      return {
        ok: true,
        result: texts.map(text => `譯${text}`),
        usage: usage(),
      };
    },
    async () => {
      storageWaits += 1;
      await storageGate.promise;
      return {};
    },
  );
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 1000, endMs: 2000, text: 'Alpha', normText: 'alpha', groupId: null },
      { startMs: 5000, endMs: 6000, text: 'Beta', normText: 'beta', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;

    const pending = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => storageWaits).toBe(1);
    video.currentTime = 0.4;
    video.dispatchEvent(new win.Event('seeked'));
    await expect.poll(() => storageWaits).toBe(2);

    storageGate.resolve();
    await expect.poll(() => calls.length).toBeGreaterThan(0);
    await drain();
    // The first batch is still held. A second caller that entered during the
    // settings read would already have sent Alpha again, or Beta.
    expect(calls).toEqual([['Alpha']]);
    sendGate.resolve();
    await pending;
    await expect.poll(() => win.__SK.YT.translatedWindows.has(0)).toBe(true);
    await drain();
    expect(calls).toEqual([['Alpha'], ['Beta']]);
    expect(win.__SK.YT.translatingWindows.size).toBe(0);
  } finally {
    storageGate.resolve();
    sendGate.resolve();
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a timeupdate while activation is reading settings does not send the second caption twice', async () => {
  const calls = [];
  const sendGate = deferred();
  const dom = domWith(
    `<div class="ytp-caption-window-container"></div><video></video>`,
    'settings-timeupdate',
  );
  const win = dom.window;
  const storageGate = deferred();
  let storageWaits = 0;
  const pageBrowser = browserMock(
    async (msg) => {
      if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
      const texts = [...(msg.payload?.texts || [])];
      calls.push(texts);
      await sendGate.promise;
      return {
        ok: true,
        result: texts.map(text => `譯${text}`),
        usage: usage(),
      };
    },
    async () => {
      storageWaits += 1;
      await storageGate.promise;
      return {};
    },
  );
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 1000, endMs: 2000, text: 'Alpha', normText: 'alpha', groupId: null },
      { startMs: 5000, endMs: 6000, text: 'Beta', normText: 'beta', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;

    const pending = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => storageWaits).toBe(1);
    video.currentTime = 0.4;
    video.dispatchEvent(new win.Event('timeupdate'));
    await expect.poll(() => storageWaits).toBe(2);

    storageGate.resolve();
    await expect.poll(() => calls.length).toBeGreaterThan(0);
    await drain();
    // Alpha is the only request so far. A second caller that entered this
    // window during the settings read would already have sent it again, and
    // would send Beta twice once this request returns.
    expect(calls).toEqual([['Alpha']]);
    expect(calls.filter(texts => texts.includes('Beta'))).toHaveLength(0);
    sendGate.resolve();
    await pending;
    await expect.poll(() => win.__SK.YT.translatedWindows.has(0)).toBe(true);
    await drain();
    expect(calls).toEqual([['Alpha'], ['Beta']]);
    expect(calls.filter(texts => texts.includes('Beta'))).toHaveLength(1);
    expect(win.__SK.YT.translatingWindows.size).toBe(0);
  } finally {
    storageGate.resolve();
    sendGate.resolve();
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('grouped Good and bye do not finish a later standalone Bye', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap">
         <span class="ytp-caption-segment" id="line-a">Good</span>
         <span class="ytp-caption-segment" id="line-b">bye</span>
       </div>
     </div>
     <video></video>`,
    'good-bye',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 2000, text: 'Good', normText: 'good', groupId: 1 },
      { startMs: 0, endMs: 2000, text: 'bye', normText: 'bye', groupId: 1 },
      { startMs: 31000, endMs: 33000, text: 'Bye', normText: 'bye', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;

    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].texts).toEqual(['Good bye']);
    calls[0].gate.resolve({ result: ['好 再見'] });
    await started;

    expect(win.document.getElementById('line-a').textContent).toBe('好 再見');
    expect(win.document.getElementById('line-b').textContent).toBe('');
    expect(win.__SK.YT.captionMap.has('bye')).toBe(false);
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(true);
    expect(win.__SK.YT.translatedWindows.has(30000)).toBe(false);

    const cap = win.document.getElementById('cap');
    cap.replaceChildren();
    const standalone = win.document.createElement('span');
    standalone.className = 'ytp-caption-segment';
    standalone.textContent = 'Bye';
    cap.appendChild(standalone);
    video.currentTime = 31;
    video.dispatchEvent(new win.Event('seeked'));

    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1].texts).toEqual(['Bye']);
    expect(standalone.textContent).toBe('Bye');
    calls[1].gate.resolve({ result: ['再見'] });
    await expect.poll(() => standalone.textContent).toBe('再見');
    expect(win.__SK.YT.captionMap.get('bye')).toBe('再見');
    expect(win.__SK.YT.translatedWindows.has(30000)).toBe(true);
  } finally {
    for (const call of calls) call.gate.resolve({ result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('identical Good and bye lines survive parsing and the later bye is translated', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap">
         <span class="ytp-caption-segment" id="line-a">Good</span>
         <span class="ytp-caption-segment" id="line-b">bye</span>
       </div>
     </div>
     <video></video>`,
    'same-spelling',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => win.__SK.YT.active).toBe(true);
    win.dispatchEvent(new win.CustomEvent('shinkansen-yt-captions', {
      detail: {
        url: 'https://www.youtube.com/api/timedtext?v=same-spelling',
        responseText: JSON.stringify({
          events: [
            { tStartMs: 0, segs: [{ utf8: 'Good\nbye' }] },
            { tStartMs: 31000, segs: [{ utf8: 'bye' }] },
          ],
        }),
      },
    }));

    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].texts).toEqual(['Good bye']);
    const byes = win.__SK.YT.rawSegments.filter(segment => segment.normText === 'bye');
    expect(byes.map(segment => segment.startMs)).toEqual([0, 31000]);
    calls[0].gate.resolve({ result: ['好 再見'] });
    await started;
    await expect.poll(() => win.__SK.YT.translatedWindows.has(0)).toBe(true);

    const cap = win.document.getElementById('cap');
    cap.replaceChildren();
    const standalone = win.document.createElement('span');
    standalone.className = 'ytp-caption-segment';
    standalone.textContent = 'bye';
    cap.appendChild(standalone);
    video.currentTime = 31;
    video.dispatchEvent(new win.Event('seeked'));

    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1].texts).toEqual(['bye']);
    expect(standalone.textContent).toBe('bye');
    calls[1].gate.resolve({ result: ['再見'] });
    await expect.poll(() => standalone.textContent).toBe('再見');
  } finally {
    for (const call of calls) call.gate.resolve({ result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a standalone GOOD stays in the source language until its own translation arrives', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap">
         <span class="ytp-caption-segment" id="line-a">Good</span>
         <span class="ytp-caption-segment" id="line-b">bye</span>
       </div>
     </div>
     <video></video>`,
    'standalone-good',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 2000, text: 'Good', normText: 'good', groupId: 1 },
      { startMs: 0, endMs: 2000, text: 'bye', normText: 'bye', groupId: 1 },
      { startMs: 31000, endMs: 33000, text: 'GOOD', normText: 'good', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].texts).toEqual(['Good bye']);
    calls[0].gate.resolve({ result: ['好 再見'] });
    await started;

    const cap = win.document.getElementById('cap');
    cap.replaceChildren();
    const standalone = win.document.createElement('span');
    standalone.className = 'ytp-caption-segment';
    standalone.textContent = 'GOOD';
    cap.appendChild(standalone);
    await expect.poll(() => standalone.dataset.skOrig).toBe('good');
    expect(standalone.textContent).toBe('GOOD');

    video.currentTime = 31;
    video.dispatchEvent(new win.Event('seeked'));
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1].texts).toEqual(['GOOD']);
    expect(standalone.textContent).toBe('GOOD');
    calls[1].gate.resolve({ result: ['很好'] });
    await expect.poll(() => standalone.textContent).toBe('很好');
  } finally {
    for (const call of calls) call.gate.resolve({ result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('an on-the-fly reply from the previous video does not block or rewrite the next one', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <span class="ytp-caption-segment" id="line">Welcome back</span>
     </div>
     <video></video>`,
    'onthefly-a',
  );
  const win = dom.window;
  const pageBrowser = browserMock(
    async (msg) => {
      if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
      const texts = [...(msg.payload?.texts || [])];
      const gate = deferred();
      calls.push({ texts, gate });
      const outcome = await gate.promise;
      return { ok: true, result: outcome.result, usage: usage() };
    },
    async () => ({ ytSubtitle: { onTheFly: true, autoTranslate: false } }),
  );
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    const line = win.document.getElementById('line');
    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].texts).toEqual(['welcome back']);

    win.__SK.stopYouTubeTranslation();
    await started;
    win.history.pushState({}, '', '/watch?v=onthefly-b');
    const restarted = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1].texts).toEqual(['welcome back']);

    calls[0].gate.resolve({ result: ['舊譯'] });
    await drain();
    expect(line.textContent).toBe('Welcome back');
    expect(win.__SK.YT.captionMap.get('welcome back')).toBeUndefined();

    calls[1].gate.resolve({ result: ['歡迎回來'] });
    await restarted;
    await expect.poll(() => line.textContent).toBe('歡迎回來');
    expect(win.__SK.YT.captionMap.get('welcome back')).toBe('歡迎回來');
  } finally {
    for (const call of calls) call.gate.resolve({ result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('repeated lines in one cue are painted by position', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap">
         <span class="ytp-caption-segment" id="line-a">Go</span>
         <span class="ytp-caption-segment" id="line-b">Go</span>
       </div>
     </div>
     <video></video>`,
    'repeat-go',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 2000, text: 'Go', normText: 'go', groupId: 1 },
      { startMs: 0, endMs: 2000, text: 'Go', normText: 'go', groupId: 1 },
      { startMs: 31000, endMs: 33000, text: 'Go', normText: 'go', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].texts).toEqual(['Go Go']);
    calls[0].gate.resolve({ result: ['走 走'] });
    await started;

    const lineA = win.document.getElementById('line-a');
    const lineB = win.document.getElementById('line-b');
    expect(lineA.textContent).toBe('走 走');
    expect(lineB.textContent).toBe('');

    const cap = win.document.getElementById('cap');
    cap.replaceChildren();
    const standalone = win.document.createElement('span');
    standalone.className = 'ytp-caption-segment';
    standalone.textContent = 'Go';
    cap.appendChild(standalone);
    video.currentTime = 31;
    video.dispatchEvent(new win.Event('seeked'));
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1].texts).toEqual(['Go']);
    expect(standalone.textContent).toBe('Go');
    calls[1].gate.resolve({ result: ['走'] });
    await expect.poll(() => standalone.textContent).toBe('走');
    expect(lineA.textContent).toBe('走 走');
  } finally {
    for (const call of calls) call.gate.resolve({ result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a cached two-line cue repaints every span when the second line appears', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap"></div>
     </div>
     <video></video>`,
    'incremental-cue',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 2000, text: 'Good', normText: 'good', groupId: 1 },
      { startMs: 0, endMs: 2000, text: 'bye', normText: 'bye', groupId: 1 },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].texts).toEqual(['Good bye']);
    calls[0].gate.resolve({ result: ['再見'] });
    await started;

    const cap = win.document.getElementById('cap');
    const first = win.document.createElement('span');
    first.className = 'ytp-caption-segment';
    first.textContent = 'Good';
    cap.appendChild(first);
    await expect.poll(() => first.dataset.skOrig).toBe('good');
    expect(first.textContent).toBe('Good');

    const second = win.document.createElement('span');
    second.className = 'ytp-caption-segment';
    second.textContent = 'bye';
    cap.appendChild(second);
    await expect.poll(() => first.textContent).toBe('再見');
    expect(second.textContent).toBe('');
    expect(calls).toHaveLength(1);
  } finally {
    for (const call of calls) call.gate.resolve({ result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('an empty Gemini subtitle part does not finish the window', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <span class="ytp-caption-segment" id="line">Hello subtitle</span>
     </div>
     <video></video>`,
    'empty-part',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    calls.push(texts);
    // Gemini's parser already removed the «1» marker, so the content script sees an empty part.
    if (calls.length === 1) return { ok: true, result: [''], usage: usage() };
    return { ok: true, result: ['你好'], usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 1000, endMs: 3000, text: 'Hello subtitle', normText: 'hello subtitle', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const line = win.document.getElementById('line');
    await win.__SK.translateYouTubeSubtitles();
    expect(calls).toEqual([['Hello subtitle']]);
    expect(line.textContent).toBe('Hello subtitle');
    expect(win.__SK.YT.captionMap.has('hello subtitle')).toBe(false);
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(false);

    video.currentTime = 0;
    video.dispatchEvent(new win.Event('seeked'));
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1]).toEqual(['Hello subtitle']);
    await expect.poll(() => line.textContent).toBe('你好');
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(true);
  } finally {
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a Google subtitle that is a quoted number is kept', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <span class="ytp-caption-segment" id="line">Nineteen eighty four</span>
     </div>
     <video></video>`,
    'quoted-number',
  );
  const win = dom.window;
  const pageBrowser = browserMock(
    async (msg) => {
      if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH_GOOGLE') return { ok: true };
      const texts = [...(msg.payload?.texts || [])];
      calls.push(texts);
      return { ok: true, result: ['«1984»'], usage: usage() };
    },
    async () => ({ ytSubtitle: { engine: 'google' } }),
  );
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 1000, endMs: 3000, text: 'Nineteen eighty four', normText: 'nineteen eighty four', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const line = win.document.getElementById('line');
    await win.__SK.translateYouTubeSubtitles();
    expect(calls).toEqual([['Nineteen eighty four']]);
    expect(line.textContent).toBe('«1984»');
    expect(win.__SK.YT.captionMap.get('nineteen eighty four')).toBe('«1984»');
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(true);

    video.currentTime = 0;
    video.dispatchEvent(new win.Event('seeked'));
    await drain();
    expect(calls).toHaveLength(1);
    expect(line.textContent).toBe('«1984»');
  } finally {
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a displayed caption failure clears when playback leaves its window', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <span class="ytp-caption-segment">Hello subtitle</span>
     </div>
     <video></video>`,
    'failure-window',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    calls.push(texts);
    if (texts.includes('Hello subtitle')) return { ok: false, error: 'nope' };
    return {
      ok: true,
      result: texts.map(() => '好'),
      usage: usage(),
    };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 1000, endMs: 3000, text: 'Hello subtitle', normText: 'hello subtitle', groupId: null },
      { startMs: 31000, endMs: 33000, text: 'ok', normText: 'ok', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 30;
    await win.__SK.translateYouTubeSubtitles();
    expect(calls).toEqual([['ok']]);
    expect(win.__SK.YT.translatedWindows.has(30000)).toBe(true);

    video.currentTime = 0;
    video.dispatchEvent(new win.Event('seeked'));
    const status = () => win.document.getElementById('__sk-yt-caption-status');
    await expect.poll(() => status()?.textContent).toBe('翻譯失敗：nope');
    expect(calls).toEqual([['ok'], ['Hello subtitle']]);

    video.currentTime = 1;
    video.dispatchEvent(new win.Event('timeupdate'));
    await drain();
    expect(status()?.isConnected).toBe(true);
    expect(status()?.textContent).toBe('翻譯失敗：nope');

    video.currentTime = 30;
    video.dispatchEvent(new win.Event('seeked'));
    await drain();
    expect(status()).toBeNull();
    expect(calls).toEqual([['ok'], ['Hello subtitle']]);
    expect(win.__SK.YT.translatedWindows.has(30000)).toBe(true);
  } finally {
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('an empty on-the-fly result does not request the caption again while playback is paused', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap"></div>
     </div>
     <video></video>`,
    'empty-onthefly',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    const started = win.__SK.translateYouTubeSubtitles();
    await drain();
    win.__SK.YT.config = { ...(win.__SK.YT.config || {}), onTheFly: true };
    const cap = win.document.getElementById('cap');
    const line = win.document.createElement('span');
    line.className = 'ytp-caption-segment';
    line.textContent = 'Hello subtitle';
    cap.appendChild(line);
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].texts).toEqual(['hello subtitle']);
    calls[0].gate.resolve({ result: [''] });
    await started;
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(calls).toHaveLength(1);
    expect(line.textContent).toBe('Hello subtitle');

    line.textContent = 'Next caption line';
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1].texts).toEqual(['next caption line']);
  } finally {
    for (const call of calls) call.gate.resolve({ result: ['好'] });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a reused caption node does not keep the previous translation', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap">
         <span class="ytp-caption-segment" id="line">Good</span>
       </div>
     </div>
     <video></video>`,
    'reused-caption',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    calls.push(texts);
    return { ok: true, result: texts.map(() => '好'), usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 2000, text: 'Good', normText: 'good', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const line = win.document.getElementById('line');
    await win.__SK.translateYouTubeSubtitles();
    expect(line.textContent).toBe('好');

    line.textContent = '';
    await drain();
    expect(line.textContent).toBe('');

    line.textContent = 'Good';
    await drain();
    expect(line.textContent).toBe('好');

    line.textContent = '東京';
    await drain();
    expect(line.textContent).toBe('東京');
  } finally {
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('an incomplete multiline cue does not show an earlier standalone translation', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap">
         <span class="ytp-caption-segment" id="line">Good</span>
       </div>
     </div>
     <video></video>`,
    'partial-cue',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    calls.push(texts);
    const result = texts[0] === 'Good bye' ? ['再見'] : ['好'];
    return { ok: true, result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 2000, text: 'Good', normText: 'good', groupId: null },
      { startMs: 31000, endMs: 33000, text: 'Good', normText: 'good', groupId: 7 },
      { startMs: 31000, endMs: 33000, text: 'bye', normText: 'bye', groupId: 7 },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    await win.__SK.translateYouTubeSubtitles();
    expect(calls[0]).toEqual(['Good']);

    video.currentTime = 31;
    video.dispatchEvent(new win.Event('seeked'));
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1]).toEqual(['Good bye']);
    await drain();

    const cap = win.document.getElementById('cap');
    cap.replaceChildren();
    const first = win.document.createElement('span');
    first.className = 'ytp-caption-segment';
    first.textContent = 'Good';
    cap.appendChild(first);
    await expect.poll(() => first.dataset.skOrig).toBe('good');
    expect(first.textContent).toBe('Good');

    const second = win.document.createElement('span');
    second.className = 'ytp-caption-segment';
    second.textContent = 'bye';
    cap.appendChild(second);
    await expect.poll(() => first.textContent).toBe('再見');
    expect(second.textContent).toBe('');
  } finally {
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a repeated timed cue keeps its own timestamp and the shared translation', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap"></div>
     </div>
     <video></video>`,
    'repeat-ab',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 1000, text: 'A', normText: 'a', groupId: 1 },
      { startMs: 0, endMs: 1000, text: 'B', normText: 'b', groupId: 1 },
      { startMs: 5000, endMs: 6000, text: 'C', normText: 'c', groupId: null },
      { startMs: 10000, endMs: 11000, text: 'A', normText: 'a', groupId: 2 },
      { startMs: 10000, endMs: 11000, text: 'B', normText: 'b', groupId: 2 },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].texts).toEqual(['A B']);
    calls[0].gate.resolve({ result: ['甲乙'] });
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1].texts).toEqual(['C']);
    calls[1].gate.resolve({ result: ['丙'] });
    await started;
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(true);
    expect(calls.filter(call => call.texts.join('\n') === 'A B')).toHaveLength(1);
    const repeated = win.__SK.YT.cues.filter(cue => cue.startMs === 10000);
    expect(repeated.map(cue => cue.lines)).toEqual([['甲乙', '']]);

    video.currentTime = 10;
    const cap = win.document.getElementById('cap');
    const first = win.document.createElement('span');
    first.className = 'ytp-caption-segment';
    first.textContent = 'A';
    const second = win.document.createElement('span');
    second.className = 'ytp-caption-segment';
    second.textContent = 'B';
    cap.appendChild(first);
    cap.appendChild(second);
    await expect.poll(() => first.textContent).toBe('甲乙');
    expect(second.textContent).toBe('');
    expect(calls).toHaveLength(2);
  } finally {
    for (const call of calls) call.gate.resolve({ result: ['譯'] });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

function usePageTimers(win) {
  let now = 0;
  let seq = 1;
  const queue = [];
  win.setTimeout = (fn, ms) => {
    const id = seq;
    seq += 1;
    queue.push({ id, fn, at: now + (ms || 0) });
    return id;
  };
  win.clearTimeout = (id) => {
    const index = queue.findIndex(item => item.id === id);
    if (index >= 0) queue.splice(index, 1);
  };
  return {
    async advance(ms) {
      const target = now + ms;
      while (queue.some(item => item.at <= target)) {
        const due = queue
          .filter(item => item.at <= target)
          .sort((a, b) => a.at - b.at || a.id - b.id)[0];
        const index = queue.indexOf(due);
        if (index >= 0) queue.splice(index, 1);
        now = due.at;
        due.fn();
        await drain();
      }
      now = target;
    },
  };
}

test('a playback tick does not send a second fallback while the first is in flight', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap"></div>
     </div>
     <video></video>`,
    'inflight-fallback',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH' && msg?.type !== 'TRANSLATE_SUBTITLE_BATCH_GOOGLE') {
      return { ok: true };
    }
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ type: msg.type, texts, gate });
    const outcome = await gate.promise;
    if (!outcome.ok) return { ok: false, error: outcome.error };
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    const clock = usePageTimers(win);
    const started = win.__SK.translateYouTubeSubtitles();
    await drain();
    win.__SK.YT.config = {
      ...(win.__SK.YT.config || {}),
      onTheFly: true,
      engine: 'google',
    };
    const cap = win.document.getElementById('cap');
    const line = win.document.createElement('span');
    line.className = 'ytp-caption-segment';
    line.textContent = 'Hello subtitle';
    cap.appendChild(line);
    await drain();
    await clock.advance(300);
    expect(calls).toHaveLength(1);
    expect(calls[0].type).toBe('TRANSLATE_SUBTITLE_BATCH_GOOGLE');
    expect(calls[0].texts).toEqual(['hello subtitle']);

    const video = win.document.querySelector('video');
    const queued = () => win.__SK.YT.pendingQueue.has('hello subtitle');
    video.dispatchEvent(new win.Event('timeupdate'));
    await drain();
    expect(calls).toHaveLength(1);
    expect(queued()).toBe(false);

    calls[0].gate.resolve({ ok: false, error: 'no gemini key' });
    await drain();
    await clock.advance(150);
    expect(calls).toHaveLength(1);
    expect(queued()).toBe(false);
    expect(line.textContent).toBe('Hello subtitle');

    video.dispatchEvent(new win.Event('timeupdate'));
    await clock.advance(300);
    expect(calls).toHaveLength(1);
    expect(queued()).toBe(false);
    await started;
  } finally {
    for (const call of calls) call.gate.resolve({ ok: true, result: ['好'] });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('stopping translation restores a caption that still shows the painted text', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap">
         <span class="ytp-caption-segment" id="line">Good</span>
       </div>
     </div>
     <video></video>`,
    'restore-paint',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    const segment = {
      startMs: 0, endMs: 2000, text: 'Good', normText: 'good', groupId: null,
    };
    win.__SK.YT.rawSegments = [segment];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const line = win.document.getElementById('line');
    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    calls[0].gate.resolve({ result: ['好'] });
    await started;
    expect(line.textContent).toBe('好');

    win.__SK.stopYouTubeTranslation();
    expect(line.textContent).toBe('Good');

    win.__SK.YT.rawSegments = [segment];
    video.currentTime = 0;
    const restarted = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1].texts).toEqual(['Good']);
    expect(line.textContent).toBe('Good');
    calls[1].gate.resolve({ result: ['好'] });
    await restarted;
    await expect.poll(() => line.textContent).toBe('好');
  } finally {
    for (const call of calls) call.gate.resolve({ result: ['好'] });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a pending grouped cue does not show the cached standalone line', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap">
         <span class="ytp-caption-segment" id="line">Good</span>
       </div>
     </div>
     <video></video>`,
    'pending-group',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 2000, text: 'Good', normText: 'good', groupId: null },
      { startMs: 31000, endMs: 33000, text: 'Good', normText: 'good', groupId: 7 },
      { startMs: 31000, endMs: 33000, text: 'bye', normText: 'bye', groupId: 7 },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const line = win.document.getElementById('line');
    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    calls[0].gate.resolve({ result: ['好'] });
    await expect.poll(() => line.textContent).toBe('好');

    video.currentTime = 31;
    video.dispatchEvent(new win.Event('seeked'));
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1].texts).toEqual(['Good bye']);
    await drain();
    expect(line.textContent).toBe('Good');
    expect(win.__SK.YT.captionMap.get('good')).toBe('好');

    calls[1].gate.resolve({ result: ['再見'] });
    await started;
    await drain();
    expect(line.textContent).toBe('Good');

    const bye = win.document.createElement('span');
    bye.className = 'ytp-caption-segment';
    bye.textContent = 'bye';
    line.parentElement.appendChild(bye);
    await expect.poll(() => line.textContent).toBe('再見');
    expect(bye.textContent).toBe('');
  } finally {
    for (const call of calls) call.gate.resolve({ result: ['譯'] });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a paused seek paints a repeated cue that is already translated', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap">
         <span class="ytp-caption-segment" id="a">A</span>
         <span class="ytp-caption-segment" id="b">B</span>
       </div>
     </div>
     <video></video>`,
    'seek-repeat',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    calls.push(texts);
    const result = texts[0] === 'A B' ? ['甲乙'] : ['丙'];
    return { ok: true, result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 1000, text: 'A', normText: 'a', groupId: 1 },
      { startMs: 0, endMs: 1000, text: 'B', normText: 'b', groupId: 1 },
      { startMs: 5000, endMs: 6000, text: 'C', normText: 'c', groupId: null },
      { startMs: 40000, endMs: 41000, text: 'A', normText: 'a', groupId: 2 },
      { startMs: 40000, endMs: 41000, text: 'B', normText: 'b', groupId: 2 },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    await win.__SK.translateYouTubeSubtitles();
    expect(calls).toEqual([['A B'], ['C']]);
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(true);

    const first = win.document.getElementById('a');
    const second = win.document.getElementById('b');
    video.currentTime = 40;
    first.textContent = 'A';
    second.textContent = 'B';
    video.dispatchEvent(new win.Event('seeked'));
    await expect.poll(() => first.textContent).toBe('甲乙');
    expect(second.textContent).toBe('');
    expect(calls).toEqual([['A B'], ['C']]);
    expect(win.__SK.YT.translatedWindows.has(30000)).toBe(true);
  } finally {
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('stopping translation restores the raw caption text', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap"></div>
     </div>
     <video></video>`,
    'restore-raw',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    calls.push(texts);
    return { ok: true, result: ['你好世界'], usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 2000, text: 'Hello ', normText: 'hello', groupId: 1 },
      { startMs: 0, endMs: 2000, text: 'world', normText: 'world', groupId: 1 },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const cap = win.document.getElementById('cap');
    const first = win.document.createElement('span');
    first.className = 'ytp-caption-segment';
    first.textContent = 'Hello ';
    const second = win.document.createElement('span');
    second.className = 'ytp-caption-segment';
    second.textContent = 'world';
    cap.append(first, second);
    await win.__SK.translateYouTubeSubtitles();
    expect(calls).toEqual([['Hello  world']]);
    expect(first.textContent).toBe('你好世界');
    expect(second.textContent).toBe('');

    win.__SK.stopYouTubeTranslation();
    expect(first.textContent).toBe('Hello ');
    expect(second.textContent).toBe('world');
    expect(first.textContent + second.textContent).toBe('Hello world');
  } finally {
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a failed standalone cue shows a fallback for that caption', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap">
         <span class="ytp-caption-segment" id="line">Hello</span>
       </div>
     </div>
     <video></video>`,
    'failed-cue',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    if (!outcome.ok) return { ok: false, error: outcome.error };
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 2000, text: 'Hello', normText: 'hello', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const line = win.document.getElementById('line');
    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    calls[0].gate.resolve({ ok: false, error: 'nope' });
    await started;
    expect(line.textContent).toBe('Hello');
    expect(win.__SK.YT.cues.map(cue => cue.state)).toEqual(['failed']);

    win.__SK.YT.captionMap.set('hello', '你好');
    line.textContent = 'Hello';
    await expect.poll(() => line.textContent).toBe('你好');
    expect(calls).toHaveLength(1);
  } finally {
    for (const call of calls) call.gate.resolve({ ok: true, result: ['好'] });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('an unpainted caption keeps the raw text the player wrote', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap"></div>
     </div>
     <video></video>`,
    'restore-pending-raw',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 2000, text: 'Hello', normText: 'hello', groupId: 1 },
      { startMs: 0, endMs: 2000, text: 'world', normText: 'world', groupId: 1 },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const cap = win.document.getElementById('cap');
    const first = win.document.createElement('span');
    first.className = 'ytp-caption-segment';
    first.textContent = 'Hello';
    const second = win.document.createElement('span');
    second.className = 'ytp-caption-segment';
    second.textContent = 'world';
    cap.append(first, second);
    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    first.textContent = 'Hello ';
    await drain();
    calls[0].gate.resolve({ result: ['你好世界'] });
    await started;
    expect(first.textContent).toBe('你好世界');

    win.__SK.stopYouTubeTranslation();
    expect(first.textContent).toBe('Hello ');
    expect(second.textContent).toBe('world');
    expect(first.textContent + second.textContent).toBe('Hello world');
  } finally {
    for (const call of calls) call.gate.resolve({ result: ['好'] });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a google subtitle response is not logged a second time', async () => {
  const types = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap"></div>
     </div>
     <video></video>`,
    'google-usage',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    types.push(msg?.type);
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH_GOOGLE') return { ok: true };
    return {
      ok: true,
      result: ['你好'],
      usage: { engine: 'google', chars: 5, cacheHits: 0 },
    };
  }, async () => ({ ytSubtitle: { engine: 'google', autoTranslate: false } }));
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 2000, text: 'Hello', normText: 'hello', groupId: null },
    ];
    win.document.querySelector('video').currentTime = 0;
    await win.__SK.translateYouTubeSubtitles();
    expect(types.filter(type => type === 'TRANSLATE_SUBTITLE_BATCH_GOOGLE')).toHaveLength(1);
    expect(types.filter(type => type === 'LOG_USAGE')).toEqual([]);
  } finally {
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a gemini subtitle response is logged once', async () => {
  const types = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap"></div>
     </div>
     <video></video>`,
    'gemini-usage',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    types.push(msg?.type);
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    return { ok: true, result: ['你好'], usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 2000, text: 'Hello', normText: 'hello', groupId: null },
    ];
    win.document.querySelector('video').currentTime = 0;
    await win.__SK.translateYouTubeSubtitles();
    expect(types.filter(type => type === 'TRANSLATE_SUBTITLE_BATCH')).toHaveLength(1);
    expect(types.filter(type => type === 'LOG_USAGE')).toHaveLength(1);
  } finally {
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a rejected first batch does not leave the unsent cue pending', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap">
         <span class="ytp-caption-segment" id="line">Alpha caption</span>
       </div>
     </div>
     <video></video>`,
    'unsent-cue',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    calls.push(texts);
    if (texts.includes('Alpha caption')) return { ok: false, error: 'nope' };
    return { ok: true, result: texts.map(() => '乙'), usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 2000, text: 'Alpha caption', normText: 'alpha caption', groupId: null },
      { startMs: 8000, endMs: 10000, text: 'Beta caption', normText: 'beta caption', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    await win.__SK.translateYouTubeSubtitles();

    expect(win.__SK.YT.firstBatchSize).toBe(1);
    expect(calls).toEqual([['Alpha caption']]);
    expect(win.__SK.YT.translatingWindows.size).toBe(0);
    expect(win.__SK.YT.cues.map(cue => cue.state)).toEqual(['failed', 'failed']);

    win.__SK.YT.config = { ...(win.__SK.YT.config || {}), onTheFly: true };
    win.__SK.YT.captionMap.set('beta caption', '乙');
    video.currentTime = 8;
    const line = win.document.getElementById('line');
    line.textContent = 'Beta caption';
    await expect.poll(() => line.textContent).toBe('乙');
    expect(calls).toEqual([['Alpha caption']]);

    win.__SK.YT.captionMap.delete('beta caption');
    line.textContent = 'Beta caption';
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1]).toEqual(['beta caption']);
    await expect.poll(() => line.textContent).toBe('乙');
  } finally {
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a failed grouped cue paints the fallback lines it requested', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap"></div>
     </div>
     <video></video>`,
    'grouped-fallback',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    calls.push(texts);
    if (texts.length === 1 && texts[0] === 'Hello world') return { ok: false, error: 'nope' };
    return {
      ok: true,
      result: texts.map(text => (text === 'hello' ? '你好' : '世界')),
      usage: usage(),
    };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 2000, text: 'Hello', normText: 'hello', groupId: 1 },
      { startMs: 0, endMs: 2000, text: 'world', normText: 'world', groupId: 1 },
    ];
    win.document.querySelector('video').currentTime = 0;
    await win.__SK.translateYouTubeSubtitles();
    expect(calls).toEqual([['Hello world']]);
    expect(win.__SK.YT.cues.map(cue => cue.state)).toEqual(['failed']);

    win.__SK.YT.config = { ...(win.__SK.YT.config || {}), onTheFly: true };
    const cap = win.document.getElementById('cap');
    const first = win.document.createElement('span');
    first.className = 'ytp-caption-segment';
    first.textContent = 'Hello';
    const second = win.document.createElement('span');
    second.className = 'ytp-caption-segment';
    second.textContent = 'world';
    cap.append(first, second);

    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1]).toEqual(['hello', 'world']);
    await expect.poll(() => first.textContent).toBe('你好');
    expect(second.textContent).toBe('世界');
    expect(win.__SK.YT.cues.map(cue => cue.state)).toEqual(['failed']);
  } finally {
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a seek-back retry holds the cue while that request is in flight', async () => {
  const calls = [];
  let held = null;
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap">
         <span class="ytp-caption-segment" id="line">Hello</span>
       </div>
     </div>
     <video></video>`,
    'seek-retry-pending',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    calls.push(texts);
    if (calls.length === 1) return { ok: false, error: 'nope' };
    held = deferred();
    const outcome = await held.promise;
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 2000, text: 'Hello', normText: 'hello', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const line = win.document.getElementById('line');
    await win.__SK.translateYouTubeSubtitles();
    expect(calls).toEqual([['Hello']]);
    expect(win.__SK.YT.cues.map(cue => cue.state)).toEqual(['failed']);

    video.dispatchEvent(new win.Event('seeked'));
    await expect.poll(() => calls.length).toBe(2);
    expect(win.__SK.YT.cues.map(cue => cue.state)).toEqual(['pending']);

    win.__SK.YT.config = { ...(win.__SK.YT.config || {}), onTheFly: true };
    line.textContent = 'Hello ';
    await drain();
    expect(win.__SK.YT.pendingQueue.size).toBe(0);
    expect(calls).toHaveLength(2);
  } finally {
    if (held) held.resolve({ result: ['你好'] });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a rejected middle batch fails its cues while a later batch is open', async () => {
  const calls = [];
  let holdLast = null;
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap"></div>
     </div>
     <video></video>`,
    'middle-batch',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    calls.push(texts);
    if (texts.length === 8) return { ok: false, error: 'middle failed' };
    if (texts.length === 1 && texts[0] === 'Line 9') {
      holdLast = deferred();
      const outcome = await holdLast.promise;
      return { ok: true, result: outcome.result, usage: usage() };
    }
    return { ok: true, result: texts.map(() => '甲'), usage: usage() };
  }, async () => ({ ytSubtitle: { onTheFly: true, autoTranslate: false } }));
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    const segs = [];
    for (let i = 0; i < 10; i += 1) {
      segs.push({
        startMs: i * 1000,
        endMs: i * 1000 + 800,
        text: `Line ${i}`,
        normText: `line ${i}`,
        groupId: null,
      });
    }
    win.__SK.YT.rawSegments = segs;
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const running = win.__SK.translateYouTubeSubtitles();

    await expect.poll(() => calls.length).toBe(3);
    await expect.poll(() => {
      const cues = win.__SK.YT.cues || [];
      return cues.length === 10
        && cues[0].state === 'done'
        && cues.slice(1, 9).every(cue => cue.state === 'failed')
        && cues[9].state === 'pending';
    }).toBe(true);
    expect(win.__SK.YT.translatingWindows.size).toBe(1);
    expect(calls[0]).toEqual(['Line 0']);
    expect(calls[1]).toHaveLength(8);
    expect(calls[2]).toEqual(['Line 9']);

    win.__SK.YT.captionMap.set('line 1', '壹');
    video.currentTime = 1;
    const cap = win.document.getElementById('cap');
    const line = win.document.createElement('span');
    line.className = 'ytp-caption-segment';
    line.textContent = 'Line 1';
    cap.appendChild(line);
    await expect.poll(() => line.textContent).toBe('壹');
    expect(calls.some(texts => texts.includes('line 1'))).toBe(false);

    video.currentTime = 2;
    line.textContent = 'Line 2';
    await expect.poll(() => calls.some(texts => texts.includes('line 2'))).toBe(true);
    await expect.poll(() => line.textContent).toBe('甲');
    expect(win.__SK.YT.translatingWindows.size).toBe(1);
    expect(win.__SK.YT.cues[9].state).toBe('pending');
    holdLast.resolve({ result: ['終'] });
    await running;
    expect(win.__SK.YT.translatingWindows.size).toBe(0);
  } finally {
    if (holdLast) holdLast.resolve({ result: ['終'] });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a caption already visible when its batch fails gets one fallback', async () => {
  const calls = [];
  let holdMiddle = null;
  let holdLast = null;
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap"></div>
     </div>
     <video></video>`,
    'visible-before-reject',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    calls.push(texts);
    if (texts.length === 8) {
      holdMiddle = deferred();
      const outcome = await holdMiddle.promise;
      if (!outcome.ok) return { ok: false, error: outcome.error || 'middle failed' };
      return { ok: true, result: outcome.result, usage: usage() };
    }
    if (texts.length === 1 && texts[0] === 'Line 9') {
      holdLast = deferred();
      const outcome = await holdLast.promise;
      return { ok: true, result: outcome.result, usage: usage() };
    }
    if (texts.includes('line 2')) return { ok: true, result: ['乙'], usage: usage() };
    return { ok: true, result: texts.map(() => '甲'), usage: usage() };
  }, async () => ({ ytSubtitle: { onTheFly: true, autoTranslate: false } }));
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  let running;
  try {
    loadYouTube(win);
    const clock = usePageTimers(win);
    const segs = [];
    for (let i = 0; i < 10; i += 1) {
      segs.push({
        startMs: i * 1000,
        endMs: i * 1000 + 800,
        text: `Line ${i}`,
        normText: `line ${i}`,
        groupId: null,
      });
    }
    win.__SK.YT.rawSegments = segs;
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    running = win.__SK.translateYouTubeSubtitles();

    await expect.poll(() => calls.length).toBe(3);
    expect(calls[1]).toHaveLength(8);
    expect(win.__SK.YT.cues[2].state).toBe('pending');
    expect(win.__SK.YT.translatingWindows.size).toBe(1);

    video.currentTime = 2;
    const cap = win.document.getElementById('cap');
    const line = win.document.createElement('span');
    line.className = 'ytp-caption-segment';
    line.textContent = 'Line 2';
    cap.appendChild(line);
    await drain();
    expect(line.textContent).toBe('Line 2');
    expect(win.__SK.YT.pendingQueue.has('line 2')).toBe(false);
    expect(calls.filter(texts => texts.includes('line 2'))).toHaveLength(0);

    holdMiddle.resolve({ ok: false, error: 'middle failed' });
    await drain();
    expect(win.__SK.YT.cues[2].state).toBe('failed');
    expect(win.__SK.YT.cues[9].state).toBe('pending');
    expect(win.__SK.YT.pendingQueue.has('line 2')).toBe(true);
    expect(calls.filter(texts => texts.includes('line 2'))).toHaveLength(0);

    await clock.advance(300);
    expect(calls.filter(texts => texts.includes('line 2'))).toEqual([['line 2']]);
    for (let i = 0; i < 10 && line.textContent !== '乙'; i += 1) await drain();
    expect(line.textContent).toBe('乙');
    await clock.advance(400);
    expect(calls.filter(texts => texts.includes('line 2'))).toHaveLength(1);
    expect(win.__SK.YT.translatingWindows.size).toBe(1);
    expect(win.__SK.YT.cues[9].state).toBe('pending');
  } finally {
    if (holdMiddle) holdMiddle.resolve({ ok: false, error: 'middle failed' });
    if (holdLast) holdLast.resolve({ result: ['終'] });
    if (running) await running.catch(() => {});
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a second failure while a translated cue is showing clears the loading badge', async () => {
  const calls = [];
  let betaCount = 0;
  let holdRetry = null;
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap">
         <span class="ytp-caption-segment" id="line">Alpha caption</span>
       </div>
     </div>
     <video></video>`,
    'loading-badge-cleared',
  );
  const win = dom.window;
  const activeTimers = new Set();
  const realSetInterval = win.setInterval.bind(win);
  const realClearInterval = win.clearInterval.bind(win);
  win.setInterval = (fn, ms, ...args) => {
    const id = realSetInterval(fn, ms, ...args);
    activeTimers.add(id);
    return id;
  };
  win.clearInterval = (id) => {
    activeTimers.delete(id);
    realClearInterval(id);
  };
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    calls.push(texts);
    if (texts[0] === 'Alpha caption') return { ok: true, result: ['甲'], usage: usage() };
    betaCount += 1;
    if (betaCount === 1) return { ok: false, error: 'beta failed' };
    holdRetry = deferred();
    const outcome = await holdRetry.promise;
    if (!outcome.ok) return { ok: false, error: outcome.error || 'beta failed' };
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 2000, text: 'Alpha caption', normText: 'alpha caption', groupId: null },
      { startMs: 5000, endMs: 7000, text: 'Beta caption', normText: 'beta caption', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const line = win.document.getElementById('line');
    await win.__SK.translateYouTubeSubtitles();

    expect(calls).toEqual([['Alpha caption'], ['Beta caption']]);
    expect(win.__SK.YT.cues.map(cue => cue.state)).toEqual(['done', 'failed']);
    expect(line.textContent).toBe('甲');
    expect(win.document.getElementById('__sk-yt-caption-status')).toBeNull();
    expect(activeTimers.size).toBe(0);
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(false);

    video.currentTime = 1;
    video.dispatchEvent(new win.Event('seeked'));
    await expect.poll(() => calls.length).toBe(3);
    expect(calls[2]).toEqual(['Beta caption']);
    expect(win.document.getElementById('__sk-yt-caption-status')?.textContent).toBe('翻譯中…');
    expect(activeTimers.size).toBe(1);

    holdRetry.resolve({ ok: false, error: 'beta failed' });
    await drain();
    expect(line.textContent).toBe('甲');
    expect(win.__SK.YT.cues.map(cue => cue.state)).toEqual(['done', 'failed']);
    expect(win.document.getElementById('__sk-yt-caption-status')).toBeNull();
    expect(activeTimers.size).toBe(0);
    expect(calls).toHaveLength(3);
  } finally {
    if (holdRetry) holdRetry.resolve({ ok: false, error: 'beta failed' });
    for (const id of activeTimers) realClearInterval(id);
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a failed grouped cue with cached lines does not keep the failure badge', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap">
         <span class="ytp-caption-segment" id="a">Hello</span>
         <span class="ytp-caption-segment" id="b">world</span>
       </div>
     </div>
     <video></video>`,
    'cached-group-failure',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    calls.push(texts);
    if (texts[0] === 'Hello world') return { ok: false, error: 'grouped failed' };
    return { ok: true, result: texts.map(() => '甲'), usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 0, endMs: 2000, text: 'Hello', normText: 'hello', groupId: 1 },
      { startMs: 0, endMs: 2000, text: 'world', normText: 'world', groupId: 1 },
    ];
    win.__SK.YT.captionMap.set('hello', '你好');
    win.__SK.YT.captionMap.set('world', '世界');
    win.document.querySelector('video').currentTime = 0;
    await win.__SK.translateYouTubeSubtitles();

    expect(calls).toEqual([['Hello world']]);
    expect(win.__SK.YT.cues.map(cue => cue.state)).toEqual(['failed']);
    expect(win.document.getElementById('a').textContent).toBe('你好');
    expect(win.document.getElementById('b').textContent).toBe('世界');
    expect(win.document.getElementById('__sk-yt-caption-status')).toBeNull();
  } finally {
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});
