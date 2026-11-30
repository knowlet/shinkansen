// Session, unit identity, and the settings race for YouTube subtitle windows.
//
// A request still in flight after stop or SPA navigation must not suppress the
// next video's caption or draw the old error onto it. Completion follows the
// whole translation unit, so a multiline placeholder does not finish a later
// standalone line, and a different group that only shares a line is sent after
// the pending request settles. A seek during the settings read must not enter
// the same window twice. A displayed failure is cleared once playback leaves
// its window. Repeated JSON3 cues stay in the parsed track. A standalone line
// does not borrow a group's translation. A window that finds its cue already
// in flight waits for that request and surfaces its failure. On-the-fly
// success counts as a completed standalone unit. Usage is recorded for the
// video that sent the batch. A window keeps the attempt it started waiting
// on, so a failure in that attempt is not sent again while another unit in
// the same window is still running. On-the-fly uses the configured subtitle
// engine. A caption window is repainted from the ordered source keys whenever
// its lines change. A batch that skips a unit keeps that unit's attempt,
// including one that already failed during the same pass. A reused node
// drops its old source key before the CJK check. A new window size drops
// the old window completion and requests the current range again.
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

function captionsEvent(win, videoId, events) {
  win.dispatchEvent(new win.CustomEvent('shinkansen-yt-captions', {
    detail: {
      url: `https://www.youtube.com/api/timedtext?v=${videoId}`,
      responseText: JSON.stringify({ events }),
    },
  }));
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
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    captionsEvent(win, 'multiline', [
      { tStartMs: 1000, segs: [{ utf8: 'Wait\nGo' }] },
      { tStartMs: 31000, segs: [{ utf8: 'Go' }] },
    ]);
    expect(win.__SK.YT.rawSegments.map(segment => segment.text)).toEqual(['Wait', 'Go', 'Go']);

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
    standalone.textContent = 'Go';
    cap.appendChild(standalone);
    video.currentTime = 30;
    video.dispatchEvent(new win.Event('seeked'));

    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1].texts).toEqual(['Go']);
    expect(standalone.textContent).toBe('Go');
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

test('a standalone line does not show an earlier group translation', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap">
         <span class="ytp-caption-segment" id="line-a">Wait</span>
         <span class="ytp-caption-segment" id="line-b">Go</span>
       </div>
     </div>
     <video></video>`,
    'group-standalone',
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
    captionsEvent(win, 'group-standalone', [
      { tStartMs: 1000, segs: [{ utf8: 'Wait\nGo' }] },
      { tStartMs: 31000, segs: [{ utf8: 'Wait' }] },
    ]);
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    calls[0].gate.resolve({ result: ['等候 走'] });
    await started;

    const cap = win.document.getElementById('cap');
    cap.replaceChildren();
    const standalone = win.document.createElement('span');
    standalone.className = 'ytp-caption-segment';
    standalone.textContent = 'WAIT';
    cap.appendChild(standalone);
    expect(standalone.textContent).toBe('WAIT');

    video.currentTime = 30;
    video.dispatchEvent(new win.Event('seeked'));
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1].texts).toEqual(['Wait']);
    expect(standalone.textContent).toBe('WAIT');
    calls[1].gate.resolve({ result: ['等候'] });
    await expect.poll(() => standalone.textContent).toBe('等候');
    expect(win.__SK.YT.captionMap.get('wait')).toBe('等候');
  } finally {
    for (const call of calls) call.gate.resolve({ result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a window waits for an identical in-flight request and shows its failure', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container"></div><video></video>`,
    'shared-failure',
  );
  const win = dom.window;
  const watched = new Set();
  const origSet = win.setInterval.bind(win);
  const origClear = win.clearInterval.bind(win);
  win.setInterval = (fn, ms, ...args) => {
    const id = origSet(fn, ms, ...args);
    if (ms === 250) watched.add(id);
    return id;
  };
  win.clearInterval = (id) => {
    watched.delete(id);
    return origClear(id);
  };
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
      { startMs: 1000, endMs: 3000, text: 'Welcome', normText: 'welcome', groupId: null },
      { startMs: 31000, endMs: 33000, text: 'WELCOME', normText: 'welcome', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].texts).toEqual(['Welcome']);

    video.currentTime = 30;
    video.dispatchEvent(new win.Event('seeked'));
    await drain();
    expect(calls).toHaveLength(1);
    const status = () => win.document.getElementById('__sk-yt-caption-status');
    expect(status()?.textContent).toBe('翻譯中…');
    expect(watched.size).toBeGreaterThan(0);

    calls[0].gate.resolve({ ok: false, error: 'shared failed' });
    await started.catch(() => {});
    await expect.poll(() => status()?.textContent).toBe('翻譯失敗：shared failed');
    expect(watched.size).toBe(0);
    expect(calls).toHaveLength(1);
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(false);
    expect(win.__SK.YT.translatedWindows.has(30000)).toBe(false);
  } finally {
    for (const call of calls) call.gate.resolve({ ok: true, result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a window that shares an in-flight caption is translated when that request succeeds', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <span class="ytp-caption-segment">WELCOME</span>
     </div>
     <video></video>`,
    'shared-success',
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
      { startMs: 1000, endMs: 3000, text: 'Welcome', normText: 'welcome', groupId: null },
      { startMs: 31000, endMs: 33000, text: 'WELCOME', normText: 'welcome', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);

    video.currentTime = 30;
    video.dispatchEvent(new win.Event('seeked'));
    await drain();
    expect(calls).toHaveLength(1);

    calls[0].gate.resolve({ result: ['歡迎'] });
    await started;
    await expect.poll(() => win.__SK.YT.translatedWindows.has(30000)).toBe(true);
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(win.document.querySelector('.ytp-caption-segment').textContent).toBe('歡迎');
  } finally {
    for (const call of calls) call.gate.resolve({ result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('an on-the-fly translation completes the standalone unit', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <span class="ytp-caption-segment" id="line">Hello</span>
     </div>
     <video></video>`,
    'onthefly-complete',
  );
  const win = dom.window;
  const pageBrowser = browserMock(
    async (msg) => {
      if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
      const texts = [...(msg.payload?.texts || [])];
      calls.push(texts);
      return {
        ok: true,
        result: texts.map(text => `譯${text}`),
        usage: usage(),
      };
    },
    async () => ({ ytSubtitle: { onTheFly: true } }),
  );
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    await win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => win.__SK.YT.captionMap.get('hello')).toBe('譯hello');
    expect(calls).toEqual([['hello']]);

    captionsEvent(win, 'onthefly-complete', [
      { tStartMs: 1000, segs: [{ utf8: 'Hello' }] },
    ]);
    await drain();
    await expect.poll(() => win.__SK.YT.translatedWindows.has(0)).toBe(true);
    expect(calls).toEqual([['hello']]);
    expect(win.document.getElementById('line').textContent).toBe('譯hello');
  } finally {
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a batch that succeeds after navigation still records usage for the original video', async () => {
  const calls = [];
  const logs = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <span class="ytp-caption-segment">Welcome</span>
     </div>
     <video></video>`,
    'usage-video',
  );
  const win = dom.window;
  let model = 'yt-model-a';
  const pageBrowser = browserMock(
    async (msg) => {
      if (msg?.type === 'LOG_USAGE') {
        logs.push(msg.payload);
        return { ok: true };
      }
      if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
      const texts = [...(msg.payload?.texts || [])];
      const gate = deferred();
      calls.push({ texts, gate });
      const outcome = await gate.promise;
      return { ok: true, result: outcome.result, usage: usage() };
    },
    async () => ({ ytSubtitle: { model } }),
  );
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    captionsEvent(win, 'usage-video', [
      { tStartMs: 1000, segs: [{ utf8: 'Welcome' }] },
    ]);
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const first = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);

    model = 'yt-model-b';
    win.history.pushState({}, '', '/watch?v=secondvideo');
    win.dispatchEvent(new win.CustomEvent('yt-navigate-finish'));
    await expect.poll(() => win.__SK.YT.active).toBe(false);
    await expect.poll(() => win.__SK.YT.active).toBe(true);

    calls[0].gate.resolve({ result: ['歡迎'] });
    await first.catch(() => {});
    await expect.poll(() => logs.length).toBe(1);
    expect(logs[0].videoId).toBe('usage-video');
    expect(logs[0].model).toBe('yt-model-a');
    expect(logs[0].url).toContain('v=usage-video');
    expect(logs[0].inputTokens).toBe(1);
    expect(win.__SK.YT.sessionUsage.inputTokens).toBe(0);
    expect(win.__SK.YT.captionMap.has('welcome')).toBe(false);
    expect(win.document.querySelector('.ytp-caption-segment').textContent).not.toBe('歡迎');
  } finally {
    for (const call of calls) call.gate.resolve({ result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a second window does not resend a unit that failed while it was waiting', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container"></div><video></video>`,
    'held-failure',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    if (outcome.ok === false) return { ok: false, error: outcome.error };
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 1000, endMs: 2000, text: 'X', normText: 'x', groupId: null },
      { startMs: 31000, endMs: 32000, text: 'X', normText: 'x', groupId: null },
      { startMs: 32000, endMs: 33000, text: 'Y', normText: 'y', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].texts).toEqual(['X']);

    video.currentTime = 30;
    video.dispatchEvent(new win.Event('seeked'));
    await expect.poll(() => calls.map(call => call.texts)).toEqual([['X'], ['Y']]);

    calls[0].gate.resolve({ ok: false, error: 'x failed' });
    calls[1].gate.resolve({ result: ['譯Y'] });
    await started.catch(() => {});
    await expect.poll(() => win.__SK.YT.translatingWindows.has(30000)).toBe(false);
    expect(calls.map(call => call.texts)).toEqual([['X'], ['Y']]);
    await expect.poll(() => win.document.getElementById('__sk-yt-caption-status')?.textContent)
      .toBe('翻譯失敗：x failed');
  } finally {
    for (const call of calls) call.gate.resolve({ ok: true, result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('on-the-fly uses the configured subtitle engine and does not replace it later', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <span class="ytp-caption-segment" id="line">Hello</span>
     </div>
     <video></video>`,
    'google-engine',
  );
  const win = dom.window;
  const pageBrowser = browserMock(
    async (msg) => {
      if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH' && msg?.type !== 'TRANSLATE_SUBTITLE_BATCH_GOOGLE') {
        return { ok: true };
      }
      const texts = [...(msg.payload?.texts || [])];
      const gate = deferred();
      calls.push({ type: msg.type, texts, gate });
      const outcome = await gate.promise;
      return { ok: true, result: outcome.result, usage: usage() };
    },
    async () => ({ ytSubtitle: { onTheFly: true, engine: 'google' } }),
  );
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].type).toBe('TRANSLATE_SUBTITLE_BATCH_GOOGLE');
    expect(calls[0].texts).toEqual(['hello']);
    calls[0].gate.resolve({ result: ['谷歌你好'] });
    await expect.poll(() => win.document.getElementById('line').textContent).toBe('谷歌你好');

    captionsEvent(win, 'google-engine', [
      { tStartMs: 1000, segs: [{ utf8: 'Hello' }] },
    ]);
    await drain();
    expect(calls).toHaveLength(1);
    expect(win.document.getElementById('line').textContent).toBe('谷歌你好');
    expect(win.__SK.YT.captionMap.get('hello')).toBe('谷歌你好');
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(true);
  } finally {
    for (const call of calls) call.gate.resolve({ result: ['谷歌你好'] });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a cached group is shown when its lines arrive in separate DOM updates', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap"></div>
     </div>
     <video></video>`,
    'staggered-group',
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
    captionsEvent(win, 'staggered-group', [
      { tStartMs: 1000, segs: [{ utf8: 'Wait\nGo' }] },
    ]);
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].texts).toEqual(['Wait Go']);
    calls[0].gate.resolve({ result: ['等候 走'] });
    await started.catch(() => {});
    await expect.poll(() => win.__SK.YT.translatedWindows.has(0)).toBe(true);

    const cap = win.document.getElementById('cap');
    const wait = win.document.createElement('span');
    wait.className = 'ytp-caption-segment';
    wait.textContent = 'Wait';
    cap.appendChild(wait);
    await expect.poll(() => wait.dataset.skOrig).toBe('wait');
    expect(wait.textContent).toBe('Wait');

    const go = win.document.createElement('span');
    go.className = 'ytp-caption-segment';
    go.textContent = 'Go';
    cap.appendChild(go);
    await expect.poll(() => wait.textContent).toBe('等候 走');
    expect(go.textContent).toBe('');
    expect(calls).toHaveLength(1);
  } finally {
    for (const call of calls) call.gate.resolve({ result: ['等候 走'] });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('two identical lines in one group keep their own slots', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <div class="caption-window" id="cap">
         <span class="ytp-caption-segment">Go</span>
         <span class="ytp-caption-segment">Go</span>
       </div>
     </div>
     <video></video>`,
    'double-go',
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
      { startMs: 1000, endMs: 2000, text: 'Go', normText: 'go', groupId: 1 },
      { startMs: 1000, endMs: 2000, text: 'Go', normText: 'go', groupId: 1 },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].texts).toEqual(['Go Go']);
    calls[0].gate.resolve({ result: ['走走'] });
    const lines = win.document.querySelectorAll('.ytp-caption-segment');
    await expect.poll(() => lines[0].textContent).toBe('走走');
    expect(lines[1].textContent).toBe('');
  } finally {
    for (const call of calls) call.gate.resolve({ result: ['走走'] });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('usage records the model the request actually used', async () => {
  const logs = [];
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <span class="ytp-caption-segment">Welcome</span>
     </div>
     <video></video>`,
    'model-video',
  );
  const win = dom.window;
  const pageBrowser = browserMock(
    async (msg) => {
      if (msg?.type === 'LOG_USAGE') {
        logs.push(msg.payload);
        return { ok: true };
      }
      if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
      const texts = [...(msg.payload?.texts || [])];
      const gate = deferred();
      calls.push({ texts, gate });
      const outcome = await gate.promise;
      return { ok: true, result: outcome.result, usage: usage(), model: outcome.model };
    },
    async () => ({ ytSubtitle: { model: '' } }),
  );
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    captionsEvent(win, 'model-video', [
      { tStartMs: 1000, segs: [{ utf8: 'Welcome' }] },
    ]);
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    win.__SK.YT.config.model = 'global-b';
    calls[0].gate.resolve({ result: ['歡迎'], model: 'global-a' });
    await expect.poll(() => logs.length).toBe(1);
    expect(logs[0].model).toBe('global-a');
  } finally {
    for (const call of calls) call.gate.resolve({ result: call.texts, model: 'global-a' });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a retried unit shows the error from that attempt', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <span class="ytp-caption-segment">Hello</span>
     </div>
     <video></video>`,
    'retry-error',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    if (outcome.ok === false) return { ok: false, error: outcome.error };
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 1000, endMs: 2000, text: 'Hello', normText: 'hello', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    calls[0].gate.resolve({ ok: false, error: 'old' });
    await started.catch(() => {});
    const status = () => win.document.getElementById('__sk-yt-caption-status');
    await expect.poll(() => status()?.textContent).toBe('翻譯失敗：old');

    video.currentTime = 0;
    video.dispatchEvent(new win.Event('seeked'));
    await expect.poll(() => calls.length).toBe(2);
    calls[1].gate.resolve({ ok: false, error: 'new' });
    await expect.poll(() => status()?.textContent).toBe('翻譯失敗：new');
  } finally {
    for (const call of calls) call.gate.resolve({ ok: true, result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a later batch keeps the attempt it skipped when that unit fails', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container"></div><video></video>`,
    'skipped-attempt',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    if (outcome.ok === false) return { ok: false, error: outcome.error };
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 1000, endMs: 1500, text: 'A', normText: 'a', groupId: null },
      { startMs: 2000, endMs: 2500, text: 'X', normText: 'x', groupId: null },
      { startMs: 3000, endMs: 3500, text: 'Y', normText: 'y', groupId: null },
      { startMs: 31000, endMs: 32000, text: 'X', normText: 'x', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.map(call => call.texts)).toEqual([['A']]);

    video.currentTime = 30;
    video.dispatchEvent(new win.Event('seeked'));
    await expect.poll(() => calls.map(call => call.texts)).toEqual([['A'], ['X']]);

    calls[0].gate.resolve({ result: ['譯A'] });
    await expect.poll(() => calls.map(call => call.texts)).toEqual([['A'], ['X'], ['Y']]);

    calls[1].gate.resolve({ ok: false, error: 'x failed' });
    calls[2].gate.resolve({ result: ['譯Y'] });
    await started.catch(() => {});
    await expect.poll(() => win.__SK.YT.translatingWindows.has(0)).toBe(false);
    expect(calls.map(call => call.texts)).toEqual([['A'], ['X'], ['Y']]);
    await expect.poll(() => win.document.getElementById('__sk-yt-caption-status')?.textContent)
      .toBe('翻譯失敗：x failed');
  } finally {
    for (const call of calls) call.gate.resolve({ ok: true, result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a later batch adopts an attempt that failed before the first batch finished', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container"></div><video></video>`,
    'settled-during-wave',
  );
  const win = dom.window;
  const pageBrowser = browserMock(async (msg) => {
    if (msg?.type !== 'TRANSLATE_SUBTITLE_BATCH') return { ok: true };
    const texts = [...(msg.payload?.texts || [])];
    const gate = deferred();
    calls.push({ texts, gate });
    const outcome = await gate.promise;
    if (outcome.ok === false) return { ok: false, error: outcome.error };
    return { ok: true, result: outcome.result, usage: usage() };
  });
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 1000, endMs: 1500, text: 'A', normText: 'a', groupId: null },
      { startMs: 2000, endMs: 2500, text: 'X', normText: 'x', groupId: null },
      { startMs: 3000, endMs: 3500, text: 'Y', normText: 'y', groupId: null },
      { startMs: 31000, endMs: 32000, text: 'X', normText: 'x', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    const started = win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.map(call => call.texts)).toEqual([['A']]);

    video.currentTime = 30;
    video.dispatchEvent(new win.Event('seeked'));
    await expect.poll(() => calls.map(call => call.texts)).toEqual([['A'], ['X']]);

    calls[1].gate.resolve({ ok: false, error: 'x failed' });
    await drain();
    calls[0].gate.resolve({ result: ['譯A'] });
    await expect.poll(() => calls.map(call => call.texts)).toEqual([['A'], ['X'], ['Y']]);

    calls[2].gate.resolve({ result: ['譯Y'] });
    await started.catch(() => {});
    await expect.poll(() => win.__SK.YT.translatingWindows.has(0)).toBe(false);
    expect(calls.map(call => call.texts)).toEqual([['A'], ['X'], ['Y']]);
    await expect.poll(() => win.document.getElementById('__sk-yt-caption-status')?.textContent)
      .toBe('翻譯失敗：x failed');
  } finally {
    for (const call of calls) call.gate.resolve({ ok: true, result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a larger window size does not reuse the previous window completion', async () => {
  const calls = [];
  let onChanged = () => {};
  const dom = domWith(
    `<div class="ytp-caption-window-container"></div><video></video>`,
    'window-size',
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
  pageBrowser.storage.onChanged = {
    addListener(fn) { onChanged = fn; },
  };
  win.chrome = pageBrowser;
  win.browser = pageBrowser;

  try {
    loadYouTube(win);
    win.__SK.YT.rawSegments = [
      { startMs: 1000, endMs: 2000, text: 'Hello', normText: 'hello', groupId: null },
      { startMs: 40000, endMs: 41000, text: 'Later', normText: 'later', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.map(call => call.texts)).toEqual([['Hello']]);
    calls[0].gate.resolve({ result: ['你好'] });
    await expect.poll(() => win.__SK.YT.translatedWindows.has(0)).toBe(true);
    expect(win.__SK.YT.translatedUpToMs).toBe(30000);

    onChanged({ ytSubtitle: { newValue: { windowSizeS: 60, engine: 'google' } } }, 'sync');
    expect(win.__SK.YT.config.windowSizeS).toBe(60);
    expect(win.__SK.YT.config.engine).toBeUndefined();
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(false);

    video.currentTime = 40;
    video.dispatchEvent(new win.Event('seeked'));
    await expect.poll(() => calls.map(call => call.texts)).toEqual([['Hello'], ['Later']]);
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(false);
    calls[1].gate.resolve({ result: ['之後'] });
    await expect.poll(() => win.__SK.YT.captionMap.get('later')).toBe('之後');
    expect(win.__SK.YT.translatedWindows.has(0)).toBe(true);
    expect(win.__SK.YT.translatedUpToMs).toBe(60000);
    expect(calls.map(call => call.texts)).toEqual([['Hello'], ['Later']]);
  } finally {
    for (const call of calls) call.gate.resolve({ result: call.texts });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});

test('a reused caption node does not keep the previous source key', async () => {
  const calls = [];
  const dom = domWith(
    `<div class="ytp-caption-window-container">
       <span class="ytp-caption-segment" id="line">Hello</span>
     </div>
     <video></video>`,
    'reused-node',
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
      { startMs: 1000, endMs: 2000, text: 'Hello', normText: 'hello', groupId: null },
    ];
    const video = win.document.querySelector('video');
    video.currentTime = 0;
    win.__SK.translateYouTubeSubtitles();
    await expect.poll(() => calls.length).toBe(1);
    calls[0].gate.resolve({ result: ['你好'] });
    const line = win.document.getElementById('line');
    await expect.poll(() => line.textContent).toBe('你好');
    expect(line.dataset.skOrig).toBe('hello');

    line.textContent = '日本語';
    await expect.poll(() => line.dataset.skOrig || '').toBe('');
    expect(line.textContent).toBe('日本語');
  } finally {
    for (const call of calls) call.gate.resolve({ result: ['你好'] });
    win.__SK?.stopYouTubeTranslation?.();
    win.close();
  }
});
