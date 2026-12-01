// content-youtube.js — Shinkansen YouTube 字幕翻譯模組（isolated world）
// v1.3.12：MAIN world XHR monkey-patch 攔截架構（從 v1.3.8 恢復）
//
// 依賴：window.__SK（content-ns.js）、SK.sendLog、SK.showToast、SK.hideToast
// 載入順序：必須在 content.js 之前、content-ns.js 之後
// 外部介面：SK.YT（狀態物件）、SK.translateYouTubeSubtitles、SK.stopYouTubeTranslation、SK.isYouTubePage
//
// 核心設計（v1.3.12）：
//   1. content-youtube-main.js（MAIN world）XHR monkey-patch 攔截 YouTube 播放器自己的
//      /api/timedtext 請求，取得含 POT 的完整 response，以 shinkansen-yt-captions CustomEvent
//      傳入 isolated world → rawSegments[{text,normText,startMs}]
//   2. 按時間視窗翻譯（預設 30 秒一批），video.timeupdate 驅動觸發下一批
//   3. 在剩餘時間 < lookaheadS（預設 10 秒）時提前翻譯下一批
//   4. observer 提前啟動，支援 on-the-fly 備援（XHR 尚未到來時逐條即時翻譯）
//   5. 字幕翻譯設定（prompt/temperature/windowSizeS/lookaheadS）從 ytSubtitle settings 讀取

(function(SK) {

  // ─── 預設設定（storage 讀不到時用這組） ────────────────────
  const DEFAULT_YT_CONFIG = {
    windowSizeS: 30,
    lookaheadS:  10,
    debugToast:  false,
    onTheFly:    false,          // v1.2.49: cache miss 時是否送 on-the-fly API 翻譯
    // preserveLineBreaks 已移除 toggle（v1.2.38），永遠 true（見 translateWindowFrom）
  };

  // ─── Debug 狀態面板 ─────────────────────────────────────
  // 開啟 ytSubtitle.debugToast 後，頁面左上角顯示即時狀態面板。

  let _debugEl        = null;
  let _debugInterval  = null;
  let _lastEvent      = '—';
  // debugToast 開啟時，記錄已 log 過的 miss key，避免同一條字幕重複刷 log
  let _debugMissedKeys = new Set();

  function _debugRender() {
    if (!_debugEl) return;
    const YT = SK.YT;
    const maxMs = YT.rawSegments.length > 0
      ? YT.rawSegments[YT.rawSegments.length - 1].startMs : 0;
    const video   = YT.videoEl || document.querySelector('video');
    const curS    = video ? video.currentTime.toFixed(1) : '0.0';
    const speed   = video ? `${video.playbackRate}x` : '—';
    const config  = YT.config || DEFAULT_YT_CONFIG;
    // v1.2.40: buffer = translatedUpToMs - video.currentTime（正數=超前備妥，負數=字幕追不上）
    // v1.2.59: 若當前視窗 API 還在飛（translatingWindows）且尚未完成（translatedWindows 不含），
    //          buffer 顯示「翻譯中…」，不顯示因 translatedUpToMs 提前佔位造成的虛假正值。
    const bufMs   = video ? YT.translatedUpToMs - video.currentTime * 1000 : 0;
    const _curWinStart = video
      ? Math.floor(video.currentTime * 1000 / ((config.windowSizeS || 30) * 1000)) * ((config.windowSizeS || 30) * 1000)
      : 0;
    const _curWinTranslating = YT.translatingWindows?.has(_curWinStart);
    const _curWinDone        = YT.translatedWindows?.has(_curWinStart);
    const bufStr  = (_curWinTranslating && !_curWinDone)
      ? '翻譯中…'
      : bufMs >= 0
        ? `+${(bufMs / 1000).toFixed(1)}s ✓`
        : `${(bufMs / 1000).toFixed(1)}s ⚠️ 落後`;
    // v1.2.43: 各批次耗時，格式如「5230 / 7110 / 16770ms」，進行中的批次顯示「…」
    const batchArr = YT.batchApiMs || [];
    const batchStr = batchArr.length === 0
      ? (YT.lastApiMs > 0 ? `${YT.lastApiMs}ms` : '—')
      : batchArr.map(t => t > 0 ? `${t}` : '…').join(' / ') + 'ms';
    _debugEl.textContent = [
      '🔍 Shinkansen 字幕 Debug',
      `active      : ${YT.active}`,
      `translating : ${YT.translatingWindows.size > 0}（${YT.translatingWindows.size} 視窗）`,
      `speed       : ${speed}`,
      `rawSegments : ${YT.rawSegments.length} 條（涵蓋 ${Math.round(maxMs/1000)}s）`,
      `captionMap  : ${YT.captionMap.size} 條`,
      `translated↑ : ${Math.round(YT.translatedUpToMs/1000)}s`,
      `coverage    : ${YT.captionMapCoverageUpToMs > 0 ? Math.round(YT.captionMapCoverageUpToMs/1000) + 's' : '—'}`,
      `video now   : ${curS}s`,
      `buffer      : ${bufStr}`,
      `batch API   : ${batchStr}`,
      `batch0 size : ${(() => { const lead = YT.lastLeadMs; const s = YT.firstBatchSize || 8; const tag = lead <= 0 ? `⚠️ lead ${(lead/1000).toFixed(1)}s` : `lead +${(lead/1000).toFixed(1)}s`; return `${s} 條（${tag}）`; })()}`,
      `on-the-fly  : ${YT.onTheFlyTotal} 條`,
      `stale skip  : ${YT.staleSkipCount > 0 ? `⚠️ ${YT.staleSkipCount} 次` : '0'}`,
      `window/look : ${config.windowSizeS}s / ${config.lookaheadS}s`,
      `adapt look  : ${YT.adaptiveLookaheadMs > 0 ? Math.round(YT.adaptiveLookaheadMs / 1000) + 's' : '—'}`,
      `事件        : ${_lastEvent}`,
    ].join('\n');
  }

  function _debugUpdate(eventLabel) {
    const YT = SK.YT;
    if (!YT.config?.debugToast) return;
    _lastEvent = eventLabel;

    if (!_debugEl) {
      _debugEl = document.createElement('div');
      _debugEl.id = '__sk-yt-debug';
      Object.assign(_debugEl.style, {
        position:   'fixed',
        top:        '8px',
        left:       '8px',
        background: 'rgba(0,0,0,0.88)',
        color:      '#39ff14',
        fontFamily: 'monospace',
        fontSize:   '11px',
        lineHeight: '1.65',
        padding:    '8px 12px',
        borderRadius: '6px',
        zIndex:     '2147483647',
        maxWidth:   '340px',
        pointerEvents: 'none',
        whiteSpace: 'pre',
      });
      document.body.appendChild(_debugEl);
      // 啟動 500ms 重繪 timer，讓 video now / captionMap 等欄位即時更新
      _debugInterval = setInterval(_debugRender, 500);
    }

    _debugRender();
  }

  function _debugRemove() {
    if (_debugInterval) { clearInterval(_debugInterval); _debugInterval = null; }
    if (_debugEl) { _debugEl.remove(); _debugEl = null; }
    _lastEvent = '—';
    _debugMissedKeys.clear();
  }

  // ─── 字幕區狀態提示（取代 toast）─────────────────────────
  // 在 .ytp-caption-window-container 內注入一個仿原生字幕樣式的提示元素，
  // 用 setInterval 追蹤 .caption-window 位置，貼在英文字幕正上方。
  // 第一條中文字幕出現（_firstCacheHitLogged）時自動移除。

  let _captionStatusEl    = null;
  let _captionStatusTimer = null;
  // 失敗提示綁在它的時間視窗上。播放或 seek 離開該視窗就清掉，避免殘留到後續字幕。
  let _captionFailure     = null;

  function _updateCaptionStatusPosition() {
    if (!_captionStatusEl) return;
    const container = _captionStatusEl.parentElement;
    if (!container) return;

    const captionWindow = document.querySelector('.caption-window');
    if (captionWindow) {
      const contRect  = container.getBoundingClientRect();
      const capRect   = captionWindow.getBoundingClientRect();
      // 若字幕容器在畫面外（播放器未展示）則略過
      if (capRect.height === 0) return;
      const ourH      = _captionStatusEl.offsetHeight || 28;
      const relTop    = capRect.top  - contRect.top - ourH - 4;
      const relLeft   = capRect.left - contRect.left + capRect.width / 2;
      _captionStatusEl.style.top    = Math.max(2, relTop) + 'px';
      _captionStatusEl.style.bottom = '';
      _captionStatusEl.style.left   = relLeft + 'px';
    } else {
      // 尚無英文字幕：貼在字幕區預設底部位置
      _captionStatusEl.style.top    = '';
      _captionStatusEl.style.bottom = '8%';
      _captionStatusEl.style.left   = '50%';
    }
  }

  function showCaptionStatus(text) {
    _captionFailure = null;
    // 注入目標：.ytp-caption-window-container > 我們的 div
    // 退而求其次用 #movie_player，仍在播放器範圍內
    const container =
      document.querySelector('.ytp-caption-window-container') ||
      document.querySelector('#movie_player');
    if (!container) return;

    if (!_captionStatusEl) {
      _captionStatusEl = document.createElement('div');
      _captionStatusEl.id = '__sk-yt-caption-status';
      // 讀取現有字幕的字型大小，若尚無字幕則用 14px
      const seg      = document.querySelector('.ytp-caption-segment');
      const fontSize = seg ? getComputedStyle(seg).fontSize : '14px';
      Object.assign(_captionStatusEl.style, {
        position:      'absolute',
        zIndex:        '99',
        background:    'rgba(8, 8, 8, 0.75)',
        color:         '#fff',
        fontFamily:    '"YouTube Noto", Roboto, Arial, Helvetica, sans-serif',
        fontSize,
        lineHeight:    '1.5',
        padding:       '0.1em 0.45em',
        borderRadius:  '2px',
        pointerEvents: 'none',
        whiteSpace:    'nowrap',
        transform:     'translateX(-50%)',
        // 初始預設位置
        bottom:        '8%',
        left:          '50%',
      });
      container.appendChild(_captionStatusEl);
    }

    _captionStatusEl.textContent = text;
    // v1.3.5: 250ms 追蹤——每秒 4 次足夠追蹤字幕位置，節省 60% 定時器開銷（原 100ms）
    // 失敗路徑會清掉計時器但留下元素；下次再顯示進度時要把計時器重新掛上。
    if (!_captionStatusTimer) {
      _captionStatusTimer = setInterval(_updateCaptionStatusPosition, 250);
      _updateCaptionStatusPosition();
    }
  }

  function showCaptionFailure(message, windowStartMs, windowEndMs) {
    showCaptionStatus(message ? `翻譯失敗：${message}` : '翻譯失敗');
    _captionFailure = { windowStartMs, windowEndMs };
    if (_captionStatusTimer) {
      clearInterval(_captionStatusTimer);
      _captionStatusTimer = null;
    }
  }

  function clearCaptionFailureIfOutside(nowMs) {
    if (!_captionFailure) return;
    if (nowMs >= _captionFailure.windowStartMs && nowMs < _captionFailure.windowEndMs) return;
    hideCaptionStatus();
  }

  function windowIsOnScreen(windowStartMs, windowEndMs) {
    const video = SK.YT.videoEl || document.querySelector('video');
    if (!video) return true;
    const now = video.currentTime * 1000;
    return now >= windowStartMs && now < windowEndMs;
  }

  function hideCaptionStatus() {
    _captionFailure = null;
    if (_captionStatusTimer) {
      clearInterval(_captionStatusTimer);
      _captionStatusTimer = null;
    }
    if (_captionStatusEl) {
      _captionStatusEl.remove();
      _captionStatusEl = null;
    }
  }

  // ─── 狀態 ──────────────────────────────────────────────────
  SK.YT = {
    captionMap:       new Map(),   // normText(原文) → 譯文
    rawSegments:      [],          // [{text, normText, startMs}] sorted by startMs
    pendingQueue:     new Map(),   // on-the-fly 備案：normText → [DOM element]
    observer:         null,
    batchTimer:       null,
    flushing:         false,
    active:           false,
    videoId:          null,
    translatingWindows: new Set(), // v1.2.54: 正在翻譯中的視窗 startMs 集合（允許不同視窗並行）
    translatedUpToMs: 0,           // 已翻譯涵蓋到的時間點（ms）
    config:           null,        // ytSubtitle settings 快取
    videoEl:          null,        // video element（timeupdate 監聽對象）
    // v1.2.39: 本次影片 session 的累積用量（用於 LOG_USAGE）
    sessionUsage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, billedInputTokens: 0, billedCostUSD: 0, segments: 0, cacheHits: 0 },
    sessionStartTime: 0,
    // v1.2.40: debug 面板診斷資料
    lastApiMs:           0,    // 第一批完成的耗時（ms），用於 buffer 監控
    batchApiMs:          [],   // v1.2.43: 各批次完成耗時陣列，debug 面板逐批顯示
    adaptiveLookaheadMs: 0,    // v1.2.44: 自適應 lookahead（根據上次 API 耗時動態調整）
    staleSkipCount:          0,    // v1.2.45: API 完成時 video 已超過 window end 的次數（追趕跳位）
    captionMapCoverageUpToMs: 0,   // v1.2.46: 實際翻過最遠的位置（僅供 debug 顯示）
    translatedWindows:    new Set(), // v1.2.48: 精確記錄已翻視窗的 windowStartMs 集合
    groupDisplays:        new Map(), // 多行單位 id → { keys, lines }。第二行以後的空白只放這裡，不進 captionMap
    cues:             [],    // { startMs, keys, lines }。畫面上的每一行用它在視窗裡的位置對上，不靠文字搜尋
    onTheFlyTotal:            0,   // 本 session 累計落入 on-the-fly 的字幕條數
    firstBatchSize:           8,   // v1.2.50: 最近一次視窗實際使用的首批大小（debug 用）
    lastLeadMs:               0,   // v1.2.50: 最近一次視窗起點距影片位置的 ms（負數=緊急）
    _firstCacheHitLogged:     false, // v1.2.51: 本 session 是否已記錄第一次 cache hit
  };

  // ─── 工具 ──────────────────────────────────────────────────

  SK.isYouTubePage = function isYouTubePage() {
    return location.hostname === 'www.youtube.com'
      && location.pathname.startsWith('/watch');
  };

  function normText(t) {
    return t.replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function getVideoIdFromUrl() {
    return new URL(location.href).searchParams.get('v') || null;
  }

  async function getYtConfig() {
    if (SK.YT.config) return SK.YT.config;
    const saved = await browser.storage.sync.get('ytSubtitle');
    SK.YT.config = { ...DEFAULT_YT_CONFIG, ...(saved.ytSubtitle || {}) };
    return SK.YT.config;
  }

  // ─── 時間字串轉 ms（TTML 格式 "HH:MM:SS.mmm"） ────────────

  function parseTimeToMs(timeStr) {
    if (!timeStr) return 0;
    const parts = timeStr.split(':');
    const secs = parts.reduce((acc, p) => acc * 60 + parseFloat(p || 0), 0);
    return Math.round(secs * 1000);
  }

  // ─── 字幕解析：JSON3（含時間戳）────────────────────────────

  function parseJson3(text) {
    const json = JSON.parse(text);
    const segments = [];
    let groupCounter = 0;
    for (const ev of (json.events || [])) {
      if (!ev.segs) continue;
      const full = ev.segs.map(s => s.utf8 || '').join('');
      // YouTube 以 \n 分隔同一 event 內的多行歌詞；DOM 每行獨立渲染為一個 .ytp-caption-segment
      // 拆行後分別建立條目，確保 normText 與 DOM 字幕對齊，避免落入 on-the-fly
      // preserveLineBreaks 開啟時，同一 event 的多行共用 groupId，供整組送翻
      // 同一行字在別的時間再出現要留著。這裡若用全文去重，群組裡的第二行會吃掉
      // 後來單獨的同一句，那個 cue 就不會再被送翻。
      const lines = full.split('\n').map(l => l.trim()).filter(Boolean);
      const groupId = lines.length > 1 ? groupCounter++ : null;
      for (const line of lines) {
        segments.push({ text: line, normText: normText(line), startMs: ev.tStartMs || 0, groupId });
      }
    }
    return segments.sort((a, b) => a.startMs - b.startMs);
  }

  // ─── 字幕解析：XML/TTML（含時間戳）────────────────────────

  function parseTtml(text) {
    const doc = new DOMParser().parseFromString(text, 'text/xml');
    const els = doc.querySelectorAll('text, p');
    const segments = [];
    for (const el of els) {
      const t = el.textContent.replace(/\n/g, ' ').replace(/\s+/g, ' ').trim();
      if (!t) continue;
      const begin = el.getAttribute('begin') || '0';
      const startMs = begin.includes(':') ? parseTimeToMs(begin) : parseInt(begin, 10) || 0;
      segments.push({ text: t, normText: normText(t), startMs });
    }
    return segments.sort((a, b) => a.startMs - b.startMs);
  }

  // ─── 自動偵測格式並解析 ────────────────────────────────────

  function parseCaptionResponse(responseText) {
    if (!responseText) return [];
    try { return parseJson3(responseText); } catch (_) {}
    try { return parseTtml(responseText); } catch (_) {}
    return [];
  }

  // ─── v1.3.12: MAIN world XHR 攔截結果接收 ────────────────────
  // content-youtube-main.js 的 monkey-patch 攔截 YouTube 播放器自己的 /api/timedtext 請求，
  // 把 responseText 以 CustomEvent 傳進 isolated world。
  //
  // 為什麼不主動 fetch：YouTube 的 /api/timedtext URL 含 exp=xpv 實驗旗標，
  // 所有主動 fetch（包含 MAIN world same-origin、service worker、isolated world）
  // 都會得到 HTTP 200 但 body 為空——必須由播放器自己帶 POT 發出請求，我們攔截它的 response。

  window.addEventListener('shinkansen-yt-captions', async (e) => {
    const { url, responseText } = e.detail || {};
    if (!responseText) return;

    const segments = parseCaptionResponse(responseText);
    if (segments.length === 0) return;

    const YT = SK.YT;
    YT.rawSegments = segments;
    const lastMs = segments[segments.length - 1]?.startMs ?? 0;
    SK.sendLog('info', 'youtube', 'XHR captions captured', {
      segmentCount: segments.length,
      lastMs,
      urlSnippet: url ? url.substring(url.indexOf('/api/timedtext'), Math.min(url.length, url.indexOf('/api/timedtext') + 60)) : '',
    });

    if (YT.active) {
      // translateYouTubeSubtitles 已啟動但在等待（rawSegments 剛被填入）
      // 直接觸發當前視窗的翻譯
      const video = document.querySelector('video');
      const currentMs = video ? Math.floor(video.currentTime * 1000) : 0;
      const config = YT.config || await getYtConfig();
      const windowSizeMs = (config.windowSizeS || 30) * 1000;
      const windowStartMs = Math.floor(currentMs / windowSizeMs) * windowSizeMs;
      _debugUpdate(`XHR 攔截 ${segments.length} 條字幕（至 ${Math.round(lastMs / 1000)}s），開始翻譯`);
      showCaptionStatus('翻譯中…');
      translateWindowFrom(windowStartMs);
    }
  });

  // ─── 強制重載字幕（CC toggle）────────────────────────────────
  // rawSegments=0 時，CC 字幕資料可能已存在 YouTube 播放器記憶體中，
  // 不會重新發出 /api/timedtext XHR。
  // 解法：把 CC 按鈕關掉再打開，強迫播放器重新抓一次字幕，讓 monkey-patch 有機會攔截。

  async function forceSubtitleReload() {
    const btn = document.querySelector('.ytp-subtitles-button');
    if (!btn) {
      SK.sendLog('warn', 'youtube', 'forceSubtitleReload: CC button not found');
      return;
    }
    const isOn = btn.getAttribute('aria-pressed') === 'true';
    if (!isOn) {
      SK.sendLog('info', 'youtube', 'forceSubtitleReload: CC is off, skip toggle');
      return; // CC 未開，不強制操作
    }
    SK.sendLog('info', 'youtube', 'forceSubtitleReload: toggling CC to force new XHR');
    btn.click(); // 關閉 CC → 播放器清空字幕狀態
    await new Promise(r => setTimeout(r, 200));
    if (SK.YT.active) btn.click(); // 重新開啟 CC → 播放器重新抓字幕，觸發 /api/timedtext XHR
  }

  // ─── 翻譯單位建構（preserveLineBreaks 模式用）────────────
  // preserve=false：每條 segment 各自一個單位（現有行為）
  // preserve=true ：同一 groupId 的 segment 合成一個單位，以空格串接後整組送翻
  //   （不用 \n 串接，避免 LLM 誤輸出 literal \n 字串進譯文）
  //   翻完後第一個 key 存完整合併譯文，其餘 key 存空字串讓 DOM segment 視覺消失

  function cueOccurrences(segs, preserve) {
    const occurrences = [];
    if (!preserve) {
      for (const seg of segs) occurrences.push({ keys: [seg.normText], startMs: seg.startMs || 0 });
      return occurrences;
    }
    let i = 0;
    while (i < segs.length) {
      const seg = segs[i];
      if (seg.groupId != null) {
        const group = [seg];
        let j = i + 1;
        while (j < segs.length && segs[j].groupId === seg.groupId) {
          group.push(segs[j]);
          j++;
        }
        occurrences.push({
          keys: group.map(s => s.normText),
          startMs: group[0].startMs || 0,
        });
        i = j;
      } else {
        occurrences.push({ keys: [seg.normText], startMs: seg.startMs || 0 });
        i++;
      }
    }
    return occurrences;
  }

  // 軌道上的每一次出現都有自己的時間。相同的行序共用一份譯文。
  function indexTrackCues(segs, preserve) {
    for (const occ of cueOccurrences(segs, preserve)) {
      rememberCue(occ.startMs, occ.keys, linesForKeys(occ.keys));
    }
  }

  function buildTranslationUnits(segs, preserve) {
    const units = [];
    const seenUnits = new Set();
    const pushUnit = (unit) => {
      // 送出的請求按行序去重。每一次出現仍留在 cue 索引裡。
      const id = unit.keys.join('\n');
      if (seenUnits.has(id)) return;
      seenUnits.add(id);
      units.push(unit);
    };
    if (!preserve) {
      for (const seg of segs) pushUnit({ text: seg.text, keys: [seg.normText], startMs: seg.startMs || 0 });
      return units;
    }
    let i = 0;
    while (i < segs.length) {
      const seg = segs[i];
      if (seg.groupId != null) {
        // 收集所有相鄰且 groupId 相同的 segment
        const group = [seg];
        let j = i + 1;
        while (j < segs.length && segs[j].groupId === seg.groupId) {
          group.push(segs[j]);
          j++;
        }
        pushUnit({
          text: group.map(s => s.text).join(' '),
          keys: group.map(s => s.normText),
          startMs: group[0].startMs || 0,
        });
        i = j;
      } else {
        pushUnit({ text: seg.text, keys: [seg.normText], startMs: seg.startMs || 0 });
        i++;
      }
    }
    return units;
  }

  // 每次開始或停止翻譯都換一個 session。進行中的請求只持有自己那份
  // in-flight / 視窗鎖；停止、換片或新的一輪開始後，舊回呼不能改字幕、不能畫錯誤，
  // 也不能把新一輪的視窗鎖放掉。
  let translationSessionSeq = 0;
  let activeTranslationSession = null;

  function retireTranslationSession() {
    const session = activeTranslationSession;
    if (!session) return;
    session.retired = true;
    if (session.flushTimer) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
    activeTranslationSession = null;
  }

  function installTranslationSession() {
    retireTranslationSession();
    translationSessionSeq += 1;
    const session = {
      id: translationSessionSeq,
      retired: false,
      inFlight: new Map(),
      translatingWindows: new Set(),
      completedUnits: new Set(),
      pendingQueue: new Map(),
      inFlightKeys: new Set(),
      flushing: false,
      flushTimer: null,
    };
    activeTranslationSession = session;
    SK.YT.translatingWindows = session.translatingWindows;
    SK.YT.pendingQueue = session.pendingQueue;
    SK.YT.groupDisplays = new Map();
    SK.YT.cues = [];
    SK.YT.captionLines = new WeakMap();
    return session;
  }

  function sessionIsCurrent(session) {
    return !!session && session === activeTranslationSession && !session.retired;
  }

  // 完整翻譯單位的身份。多行群組用全部 key，單獨一行不會跟「同一行是群組第二行」撞在一起。
  function unitId(unit) {
    return unit.keys.join('\n');
  }

  function retainUnits(session, units) {
    for (const unit of units) {
      const id = unitId(unit);
      let entry = session.inFlight.get(id);
      if (!entry) {
        let resolve;
        const settled = new Promise(resolveSettled => { resolve = resolveSettled; });
        entry = { count: 0, settled, resolve };
        session.inFlight.set(id, entry);
      }
      entry.count += 1;
      setCueStates(unit.keys, 'pending');
    }
  }

  function releaseUnits(session, units) {
    for (const unit of units) {
      const entry = session.inFlight.get(unitId(unit));
      if (!entry) continue;
      entry.count -= 1;
      if (entry.count <= 0) {
        session.inFlight.delete(unitId(unit));
        entry.resolve();
      }
    }
  }

  function unitComplete(session, unit) {
    return session.completedUnits.has(unitId(unit));
  }

  function identicalInFlight(session, unit) {
    const entry = session.inFlight.get(unitId(unit));
    return !!entry && entry.count > 0;
  }

  // 完全相同的單位才算做過或在飛。只共用其中一行的另一組要等那次請求落地再送。
  function unitEligible(session, unit) {
    return !unitComplete(session, unit) && !identicalInFlight(session, unit);
  }

  function overlapsDistinctInFlight(session, unit) {
    const id = unitId(unit);
    for (const [otherId, entry] of session.inFlight) {
      if (!entry || entry.count <= 0 || otherId === id) continue;
      const otherKeys = otherId.split('\n');
      if (unit.keys.some(key => otherKeys.includes(key))) return true;
    }
    return false;
  }

  function overlapSettledPromises(session, units) {
    const promises = [];
    const seen = new Set();
    for (const unit of units) {
      const id = unitId(unit);
      for (const [otherId, entry] of session.inFlight) {
        if (!entry || entry.count <= 0 || otherId === id || seen.has(otherId)) continue;
        const otherKeys = otherId.split('\n');
        if (unit.keys.some(key => otherKeys.includes(key))) {
          seen.add(otherId);
          promises.push(entry.settled);
        }
      }
    }
    return promises;
  }

  function partitionWave(session, units) {
    const ready = [];
    const deferred = [];
    const claimed = new Set();
    for (const unit of units) {
      if (!unitEligible(session, unit)) continue;
      const overlapsWave = unit.keys.some(key => claimed.has(key));
      if (overlapsWave || overlapsDistinctInFlight(session, unit)) deferred.push(unit);
      else {
        ready.push(unit);
        for (const key of unit.keys) claimed.add(key);
      }
    }
    return { ready, deferred };
  }

  // 序號標記只在 Gemini parser 去掉一次。這裡只看去掉空白之後還有沒有譯文。
  // Google 沒有這個標記，譯文本身若是「«1984»」要留著。
  function subtitleTranslationText(raw) {
    if (typeof raw !== 'string') return '';
    return raw.trim();
  }

  function sameCueKeys(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function cachedCaption(key) {
    if (!key || !SK.YT.captionMap.has(key)) return undefined;
    return SK.YT.captionMap.get(key);
  }

  function linesForKeys(keys) {
    const YT = SK.YT;
    const found = (YT.cues || []).find(cue => cue.lines && sameCueKeys(cue.keys, keys));
    if (found) return found.lines.slice();
    if (keys.length === 1) {
      const cached = cachedCaption(keys[0]);
      if (cached !== undefined) return [cached];
    }
    const grouped = YT.groupDisplays?.get(keys.join('\n'));
    if (grouped?.lines) return grouped.lines.slice();
    return null;
  }

  // pending / done / failed 只在這裡寫。done 不會被進行中的請求或失敗蓋掉。
  function setCueState(cue, state, lines) {
    if (cue.state === 'done' && state !== 'done') return false;
    const nextLines = state === 'done' ? lines : null;
    if (cue.state === state && cue.lines === nextLines) return false;
    cue.state = state;
    cue.lines = nextLines;
    return true;
  }

  function setCueStates(keys, state, lines) {
    let changed = false;
    for (const cue of SK.YT.cues || []) {
      if (!sameCueKeys(cue.keys, keys)) continue;
      if (setCueState(cue, state, lines)) changed = true;
    }
    return changed;
  }

  // 一批落地、或視窗結束時，沒完成的單位改成失敗。done 不會被蓋掉。
  // 相同單位還有別的請求在飛就先留著，那次請求會自己結算。
  // enqueue：這一批剛失敗。畫面上還沒有譯文的那一行排一次備援。
  // 視窗收尾只標沒送出的單位，不在這裡排隊。
  function failUnfinishedUnits(session, units, enqueue) {
    if (!units || !sessionIsCurrent(session) || !SK.YT.active) return;
    let changed = false;
    for (const unit of units) {
      if (unitComplete(session, unit)) continue;
      if (identicalInFlight(session, unit)) continue;
      if (setCueStates(unit.keys, 'failed')) changed = true;
    }
    if (changed) refreshVisibleCaptions(!!enqueue);
  }

  function rememberCue(startMs, keys, lines) {
    const YT = SK.YT;
    if (!YT.cues) YT.cues = [];
    const existing = YT.cues.find(cue => cue.startMs === startMs && sameCueKeys(cue.keys, keys));
    if (existing) {
      if (lines) setCueState(existing, 'done', lines);
      return existing;
    }
    const cue = { startMs, keys: keys.slice(), lines: null };
    YT.cues.push(cue);
    setCueState(cue, lines ? 'done' : 'pending', lines);
    return cue;
  }

  function publishCueLines(keys, lines, startMs) {
    if (!setCueStates(keys, 'done', lines)) rememberCue(startMs, keys, lines);
  }

  function storeUnitTranslation(session, unit, rawTrans) {
    if (!sessionIsCurrent(session)) return;
    const YT = SK.YT;
    const lines = unit.keys.length <= 1
      ? [rawTrans]
      : unit.keys.map((_, index) => (index === 0
        ? rawTrans.replace(/\\n/g, ' ').replace(/\n/g, ' ').trim()
        : ''));
    if (unit.keys.length <= 1) {
      YT.captionMap.set(unit.keys[0], rawTrans);
    } else {
      // 多行的空白行不進 captionMap，否則之後單獨出現的同一行會被當成已經翻完。
      YT.groupDisplays.set(unitId(unit), { keys: unit.keys.slice(), lines });
    }
    const startMs = Number.isFinite(unit.startMs) ? unit.startMs : 0;
    publishCueLines(unit.keys, lines, startMs);
    session.completedUnits.add(unitId(unit));
  }

  // ─── 時間視窗翻譯 ──────────────────────────────────────────

  // 一批 8 條：字幕很短，30 秒視窗才拆得出 2–3 批。batch 0 先送完再並行送後面的批，
  // 讓第一批先暖熱 provider cache。平行的那幾批用 allSettled，不能在其中一批失敗時
  // 先把視窗鎖放掉。
  const SUBTITLE_BATCH = 8;

  function sendSubtitleBatch(texts) {
    const type = SK.YT.config?.engine === 'google'
      ? 'TRANSLATE_SUBTITLE_BATCH_GOOGLE'
      : 'TRANSLATE_SUBTITLE_BATCH';
    return browser.runtime.sendMessage({
      type,
      payload: { texts, glossary: null },
    });
  }

  async function dispatchWave(session, units, windowStartMs, sentIds) {
    const YT = SK.YT;
    const skipped = [];
    const videoNowMs = YT.videoEl ? YT.videoEl.currentTime * 1000 : 0;
    const leadMs = windowStartMs - videoNowMs;
    const firstBatchSize = leadMs <= 0    ? 1
                         : leadMs < 5000  ? 2
                         : leadMs < 10000 ? 4
                         : SUBTITLE_BATCH;
    YT.firstBatchSize = firstBatchSize;
    YT.lastLeadMs     = leadMs;
    SK.sendLog('info', 'youtube', 'adaptive batch0', {
      leadMs: Math.round(leadMs), firstBatchSize, totalUnits: units.length,
    });

    const batches = [];
    if (units.length > 0) {
      batches.push(units.slice(0, Math.min(firstBatchSize, units.length)));
      for (let i = firstBatchSize; i < units.length; i += SUBTITLE_BATCH) {
        batches.push(units.slice(i, i + SUBTITLE_BATCH));
      }
    }
    if (!sessionIsCurrent(session) || !YT.active || batches.length === 0) {
      return { skipped, aborted: !sessionIsCurrent(session) || !YT.active };
    }

    const _t0 = Date.now();
    const _batchApiMs = new Array(batches.length).fill(0);

    // 送出前再看一次：等設定或其他視窗的期間，相同單位可能已經在飛或翻完。
    const _runBatch = (batchUnits, b) => {
      if (!sessionIsCurrent(session) || !YT.active) return Promise.resolve();
      const still = [];
      for (const unit of batchUnits) {
        if (!unitEligible(session, unit)) continue;
        if (overlapsDistinctInFlight(session, unit)) {
          skipped.push(unit);
          continue;
        }
        still.push(unit);
      }
      if (!still.length) return Promise.resolve();
      retainUnits(session, still);
      for (const unit of still) sentIds.add(unitId(unit));
      return Promise.resolve()
        .then(() => sendSubtitleBatch(still.map(u => u.text)))
        .then(res => {
          const elapsed = Date.now() - _t0;
          _batchApiMs[b] = elapsed;
          if (!sessionIsCurrent(session)) return;
          if (!res?.ok) throw new Error(res?.error || '翻譯失敗');
          _logWindowUsage(still.length, res.usage);
          for (let j = 0; j < still.length; j++) {
            const translated = subtitleTranslationText(res.result?.[j]);
            // 有原文卻沒有譯文時不要拿原文充數。那樣會把單位標成完成，
            // 視窗寫進 translatedWindows，seek 回來也不會再送。
            if (!translated && (still[j].text || '').trim()) continue;
            storeUnitTranslation(session, still[j], translated);
          }
          refreshVisibleCaptions();
          SK.sendLog('info', 'youtube', 'batch done', {
            batchIdx: b,
            batchSize: still.length,
            elapsedMs: elapsed,
            sessionOffsetMs: Date.now() - YT.sessionStartTime,
            domSegmentCount: document.querySelectorAll('.ytp-caption-segment').length,
            captionMapSize: YT.captionMap.size,
          });
        })
        .finally(() => {
          releaseUnits(session, still);
          // 這一批沒翻成的，在這一批落地時就失敗。後面的批還在飛，視窗鎖先留著。
          // 已經在畫面上、而且沒有譯文的，這時排一次備援。
          failUnfinishedUnits(session, still, true);
        });
    };

    // batch 0 先送（暖熱 cache），再並行送 batch 1+。
    // 平行批次用 allSettled：其中一批失敗時，其他批還在飛也不能放掉視窗鎖。
    await _runBatch(batches[0], 0);
    if (!sessionIsCurrent(session) || !YT.active) return { skipped, aborted: true };
    YT.lastApiMs = _batchApiMs[0];
    if (batches.length > 1) {
      const settled = await Promise.allSettled(
        batches.slice(1).map((bu, i) => _runBatch(bu, i + 1))
      );
      if (!sessionIsCurrent(session) || !YT.active) return { skipped, aborted: true };
      const rejected = settled.find(item => item.status === 'rejected');
      if (rejected) throw rejected.reason;
    }
    YT.batchApiMs = _batchApiMs;
    return { skipped, aborted: false };
  }

  async function dispatchUnits(session, units, windowStartMs, sentIds) {
    let pending = units.slice();
    while (pending.length && sessionIsCurrent(session) && SK.YT.active) {
      const { ready, deferred } = partitionWave(session, pending);
      if (ready.length) {
        const wave = await dispatchWave(session, ready, windowStartMs, sentIds);
        if (wave.aborted || !sessionIsCurrent(session) || !SK.YT.active) return;
        pending = deferred.concat(wave.skipped);
        continue;
      }
      if (!deferred.length) return;
      const waits = overlapSettledPromises(session, deferred);
      if (!waits.length) return;
      await Promise.all(waits);
    }
  }

  async function translateWindowFrom(windowStartMs) {
    const YT = SK.YT;
    const session = activeTranslationSession;
    // 鎖在 await 設定之前就取。activation 還在讀 storage 時 seek 進來，
    // 不能讓兩個 caller 都通過檢查再各自送出同一視窗。
    if (!sessionIsCurrent(session) || !YT.active) return;
    if (session.translatingWindows.has(windowStartMs)) return;
    session.translatingWindows.add(windowStartMs);

    let windowEndMs = windowStartMs + DEFAULT_YT_CONFIG.windowSizeS * 1000;
    let windowUnits = null;
    const sentIds = new Set();
    try {
      const config = await getYtConfig();
      if (!sessionIsCurrent(session) || !YT.active) return;

      const windowSizeMs = (config.windowSizeS || 30) * 1000;
      windowEndMs = windowStartMs + windowSizeMs;
      // 標記「已排程翻譯到此位置」，防止 timeupdate 重複觸發
      YT.translatedUpToMs = windowEndMs;

      // v1.2.48: 若此視窗已確實翻過（Set 精確記錄），直接推進不送 API。
      if (YT.translatedWindows.has(windowStartMs)) {
        refreshVisibleCaptions();
        return;
      }

      const windowSegs = YT.rawSegments.filter(
        s => s.startMs >= windowStartMs && s.startMs < windowEndMs
      );
      const preserve = true; // v1.2.38 起固定開啟，已移除設定頁 toggle
      if (windowSegs.length > 0) indexTrackCues(windowSegs, preserve);
      refreshVisibleCaptions();

      SK.sendLog('info', 'youtube', 'translateWindow start', {
        windowStartMs, windowEndMs, segCount: windowSegs.length,
        sessionOffsetMs: Date.now() - YT.sessionStartTime,
      });
      if (config.debugToast && windowSegs.length > 0) {
        SK.sendLog('info', 'youtube-debug', 'translateWindow texts', {
          window: `${Math.round(windowStartMs/1000)}–${Math.round(windowEndMs/1000)}s`,
          texts: windowSegs.map(s => ({ ms: s.startMs, norm: s.normText })),
        });
      }
      _debugUpdate(`翻譯視窗 ${Math.round(windowStartMs/1000)}–${Math.round(windowEndMs/1000)}s（${windowSegs.length} 條）`);

      const allUnits = windowSegs.length > 0 ? buildTranslationUnits(windowSegs, preserve) : [];
      windowUnits = allUnits;
      if (allUnits.length > 0) {
        await dispatchUnits(session, allUnits, windowStartMs, sentIds);
      }
      if (!sessionIsCurrent(session) || !YT.active) return;
      // 還有單位沒完成（這次失敗、仍在別的請求裡，或重疊群組還沒輪到）就不記這個視窗。
      if (allUnits.some(unit => !unitComplete(session, unit))) return;

      YT.captionMapCoverageUpToMs = Math.max(YT.captionMapCoverageUpToMs, windowEndMs);
      YT.translatedWindows.add(windowStartMs);

      // v1.2.45: API 完成時影片已經跑過這個視窗，就把翻譯起點跳到現在的視窗。
      const catchUpVideoMs = YT.videoEl ? Math.floor(YT.videoEl.currentTime * 1000) : 0;
      if (catchUpVideoMs > YT.translatedUpToMs) {
        const catchUpNewStart = Math.floor(catchUpVideoMs / windowSizeMs) * windowSizeMs;
        YT.staleSkipCount++;
        SK.sendLog('warn', 'youtube', '⚠️ 視窗過期，跳位追趕', {
          videoNowMs: catchUpVideoMs,
          windowEnd:  YT.translatedUpToMs,
          jumpTo:     catchUpNewStart,
          staleSkipCount: YT.staleSkipCount,
        });
        YT.translatedUpToMs = catchUpNewStart;
        _debugUpdate(`⚠️ 過期跳位 → ${Math.round(catchUpNewStart / 1000)}s（第 ${YT.staleSkipCount} 次）`);
      }

      if (YT.lastApiMs > 0) {
        const configLookaheadMs = (YT.config?.lookaheadS ?? DEFAULT_YT_CONFIG.lookaheadS) * 1000;
        const playbackRate = YT.videoEl?.playbackRate || 1;
        const needed = Math.ceil(YT.lastApiMs * 1.3 * playbackRate);
        YT.adaptiveLookaheadMs = Math.min(Math.max(needed, configLookaheadMs), 60000);
      }

      _debugUpdate(`視窗 ${Math.round(windowStartMs/1000)}–${Math.round(windowEndMs/1000)}s 完成（captionMap: ${YT.captionMap.size}）`);

      const maxMs = YT.rawSegments.length > 0
        ? YT.rawSegments[YT.rawSegments.length - 1].startMs
        : 0;
      if (YT.translatedUpToMs <= maxMs && YT.active) {
        SK.sendLog('info', 'youtube', 'more captions remain', {
          translatedUpToMs: YT.translatedUpToMs, maxMs,
        });
      }
    } catch (err) {
      if (!sessionIsCurrent(session) || !YT.active) return;
      const message = err?.message || String(err);
      SK.sendLog('error', 'youtube', 'window translation failed', { error: message });
      // 失敗視窗不記 coverage、不加 translatedWindows。徽章跟畫譯文用同一個結果。
      refreshVisibleCaptions(false, { message, windowStartMs, windowEndMs });
    } finally {
      // 送過的單位已經在各自的批次落地時結算。這裡只處理這次沒送出的。
      if (windowUnits && sessionIsCurrent(session) && YT.active) {
        const neverSent = [];
        for (const unit of windowUnits) {
          if (!sentIds.has(unitId(unit))) neverSent.push(unit);
        }
        failUnfinishedUnits(session, neverSent);
      }
      // 只放掉這次 session 的鎖。換片後舊的 finally 不能清掉新影片的同一個視窗。
      session.translatingWindows.delete(windowStartMs);
    }
  }

  // ─── video.timeupdate 驅動（觸發下一視窗）────────────────

  function onVideoTimeUpdate() {
    const YT = SK.YT;
    // v1.2.54: 移除 translating guard — translateWindowFrom 內部用 translatingWindows Set 防重入，
    // 讓 timeupdate 可在當前視窗翻譯進行中提前啟動下一個視窗（消除英文字幕間隙）
    if (!YT.active) return;

    const video = YT.videoEl;
    if (!video) return;
    clearCaptionFailureIfOutside(video.currentTime * 1000);
    if (YT.rawSegments.length === 0) return;

    const config = YT.config || DEFAULT_YT_CONFIG;
    // v1.2.44: effectiveLookaheadMs 取設定值與自適應值的較大者。
    // 自適應值在每個視窗完成後根據上次 API 耗時 × 1.3 更新，確保下次觸發足夠早。
    // 速度愈快，play-time lookahead 也需要等比例放大，讓 real-time 餘量維持不變。
    const configLookaheadMs = (config.lookaheadS || 10) * 1000 * (video.playbackRate || 1);
    const lookaheadMs = Math.max(configLookaheadMs, YT.adaptiveLookaheadMs || 0);

    const currentMs = video.currentTime * 1000;

    // 所有字幕都翻完了
    const maxMs = YT.rawSegments[YT.rawSegments.length - 1].startMs;
    if (YT.translatedUpToMs > maxMs) return;

    // 若距離已翻譯邊界不足 lookaheadMs，或已超過，立刻翻下一批
    if (currentMs >= YT.translatedUpToMs - lookaheadMs) {
      _debugUpdate(`timeupdate 觸發下一批（now: ${Math.round(currentMs/1000)}s，up to: ${Math.round(YT.translatedUpToMs/1000)}s）`);
      translateWindowFrom(YT.translatedUpToMs);
    }
  }

  // ─── video.ratechange 驅動（切換播放速度時重新檢查是否需要立刻翻譯）──
  // 切速後 lookaheadMs 改變（乘以新 playbackRate），當前位置可能已進入新的
  // 預警範圍但 timeupdate 還沒觸發；直接在 ratechange 時做一次檢查。

  function onVideoRateChange() {
    const YT = SK.YT;
    if (!YT.active || YT.rawSegments.length === 0) return;  // v1.2.54: 移除 translating guard
    const video = YT.videoEl;
    if (!video) return;

    const config = YT.config || DEFAULT_YT_CONFIG;
    const configLookaheadMs = (config.lookaheadS || 10) * 1000 * (video.playbackRate || 1);
    const lookaheadMs = Math.max(configLookaheadMs, YT.adaptiveLookaheadMs || 0);
    const currentMs   = video.currentTime * 1000;
    const maxMs       = YT.rawSegments[YT.rawSegments.length - 1].startMs;
    if (YT.translatedUpToMs > maxMs) return;

    if (currentMs >= YT.translatedUpToMs - lookaheadMs) {
      _debugUpdate(`ratechange(${video.playbackRate}x) 觸發下一批`);
      translateWindowFrom(YT.translatedUpToMs);
    }
  }

  // ─── video.seeked 驅動（跳轉後重設翻譯起點）──────────────
  // 向前跳：新位置超出 translatedUpToMs → captionMap 缺對應條目，需立刻翻譯。
  // 向後跳：新位置在已翻範圍內 → captionMap 仍有效，但 translatedUpToMs 須重置，
  //         否則 buffer 顯示暴衝（+1345s 等不合理數字）。
  // v1.2.46：統一重置 translatedUpToMs；translateWindowFrom 內有 captionMapCoverageUpToMs
  //          跳過判斷，向後拖後重播已翻範圍不會重複送 API。

  function onVideoSeeked() {
    const YT = SK.YT;
    if (!YT.active) return;
    const video = YT.videoEl;
    if (!video) return;

    const currentMs    = video.currentTime * 1000;
    clearCaptionFailureIfOutside(currentMs);
    if (YT.rawSegments.length === 0) return;

    const config       = YT.config || DEFAULT_YT_CONFIG;
    const windowSizeMs = (config.windowSizeS || 30) * 1000;
    const newWindowStart = Math.floor(currentMs / windowSizeMs) * windowSizeMs;

    // 不論向前或向後，一律重設翻譯起點（向後拖時讓 buffer 顯示回到合理值）
    YT.translatedUpToMs = newWindowStart;
    _debugUpdate(`seeked → 重設翻譯起點 ${Math.round(newWindowStart/1000)}s`);
    // v1.2.57: 若跳到尚未翻譯的視窗，立刻顯示「翻譯中…」提示
    // （translateWindowFrom 內部有防重入，已翻視窗會直接 return，不需要提示）
    if (!YT.translatedWindows.has(newWindowStart)) {
      showCaptionStatus('翻譯中…');
    }
    // v1.2.54: translateWindowFrom 內部用 translatingWindows Set 防重入，無需外部 guard
    translateWindowFrom(newWindowStart);
  }

  function attachVideoListener() {
    const YT = SK.YT;
    const video = document.querySelector('video');
    if (!video || YT.videoEl === video) return;
    if (YT.videoEl) {
      YT.videoEl.removeEventListener('timeupdate', onVideoTimeUpdate);
      YT.videoEl.removeEventListener('seeked',     onVideoSeeked);
      YT.videoEl.removeEventListener('ratechange', onVideoRateChange);
    }
    YT.videoEl = video;
    video.addEventListener('timeupdate', onVideoTimeUpdate);
    video.addEventListener('seeked',     onVideoSeeked);
    video.addEventListener('ratechange', onVideoRateChange);
  }

  // ─── MutationObserver：即時替換字幕 ──────────────────────

  // 判斷字串是否已含中日韓字元（表示已翻譯完成）
  // 用途：el.textContent 賦值會觸發 characterData mutation，若不跳過中文譯文會形成迴圈
  const RE_CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;


  // ─── 字幕行展開（防止長譯文折行 + 維持置中）──────────────────────
  // 注入中文譯文後無條件展開字幕框：
  //   方法 A：segment 設 nowrap，確保文字不在 segment 內折行
  //   方法 B：向上走遍所有 block 容器，全部設 width: max-content
  //   方法 C：到達 caption-window 時修正置中定位——
  //     YouTube 原本用「left: 50% + margin-left: -固定寬/2」置中，
  //     寬度改為 max-content 後 margin-left 算法失效導致偏右；
  //     改為清除 margin-left，改用 transform: translateX(-50%) 置中，
  //     讓容器永遠以自身寬度的一半為中心點對齊 left: 50%。

  function expandCaptionLine(el) {
    // 方法 A：segment 自身設 nowrap，覆蓋 YouTube 預設的 pre-wrap
    el.style.whiteSpace = 'nowrap';
    // 方法 B + C：向上走所有 block 容器
    let node = el.parentElement;
    while (node && !node.classList.contains('ytp-caption-window-container')) {
      const display = getComputedStyle(node).display;
      if (display !== 'inline' && display !== 'inline-block') {
        node.style.maxWidth = 'none';
        node.style.width = 'max-content';
        if (node.classList.contains('caption-window')) {
          // YouTube 的 margin-left 是 -固定寬/2，寬度改後不再準確；
          // 改用 transform 置中，自動適應任意寬度
          node.style.marginLeft = '0';
          node.style.transform = 'translateX(-50%)';
          break; // caption-window 是最外需修改的層，到此為止
        }
      }
      node = node.parentElement;
    }
  }

  function dropCaptionLine(el) {
    SK.YT.captionLines?.delete(el);
    delete el.dataset.skOrig;
    delete el.dataset.skSource;
    delete el.dataset.skShown;
  }

  function adoptCaptionLine(el, raw) {
    const norm = (raw || '').trim();
    if (!norm || RE_CJK.test(norm)) return null;
    if (!SK.YT.captionLines) SK.YT.captionLines = new WeakMap();
    const line = { key: normText(norm), source: raw, norm, painted: null };
    SK.YT.captionLines.set(el, line);
    el.dataset.skOrig = line.key;
    el.dataset.skSource = norm;
    delete el.dataset.skShown;
    return line;
  }

  // 每一行的來源 key 和畫上去的文字都在這個 model。
  // source 留原始文字，比對用去掉空白的那份。畫面上的字跟我們上次畫的不一樣，就把舊 key 丟掉。
  function captionLine(el) {
    const raw = el.textContent || '';
    const live = raw.trim();
    const line = SK.YT.captionLines?.get(el) || null;
    if (!line) return adoptCaptionLine(el, raw);
    const expected = line.painted != null ? line.painted : line.norm;
    if (live !== expected) {
      dropCaptionLine(el);
      return adoptCaptionLine(el, raw);
    }
    // 還沒畫上譯文時，播放器改的空白要留在原文裡，還原才不會把相鄰行黏在一起。
    if (line.painted == null) line.source = raw;
    return line;
  }

  function captionWindowsOf(node) {
    const el = node?.nodeType === 1 ? node : node?.parentElement;
    if (!el) return [];
    if (el.classList?.contains('caption-window')) return [el];
    const nested = typeof el.querySelectorAll === 'function'
      ? [...el.querySelectorAll('.caption-window')]
      : [];
    if (nested.length) return nested;
    const owned = el.closest?.('.caption-window');
    if (owned) return [owned];
    const container = el.classList?.contains('ytp-caption-window-container')
      ? el
      : el.closest?.('.ytp-caption-window-container');
    if (container) return [container];
    return el.querySelector?.('.ytp-caption-segment') ? [el] : [];
  }

  function cuesAtActiveTime(nowMs) {
    const cues = SK.YT.cues || [];
    let past = null;
    let future = null;
    for (const cue of cues) {
      if (!cue.keys || !cue.keys.length) continue;
      if (cue.startMs <= nowMs) {
        if (past == null || cue.startMs > past) past = cue.startMs;
      } else if (future == null || cue.startMs < future) future = cue.startMs;
    }
    const at = past != null ? past : future;
    if (at == null) return [];
    return cues.filter(cue => cue.keys && cue.keys.length && cue.startMs === at);
  }

  function isKeyPrefix(shorter, longer) {
    if (!shorter || !longer || shorter.length === 0 || shorter.length >= longer.length) return false;
    for (let i = 0; i < shorter.length; i++) if (shorter[i] !== longer[i]) return false;
    return true;
  }

  // 先用播放時間選現在這一條 cue，再對上畫面上的行序。
  // 多行 cue 只出現了開頭時，不用更早的單行譯文填上去。
  function matchActiveCue(keys, nowMs) {
    const group = cuesAtActiveTime(nowMs);
    for (const cue of group) {
      if (sameCueKeys(cue.keys, keys)) return { cue, partial: false };
    }
    for (const cue of group) {
      if (isKeyPrefix(keys, cue.keys)) return { cue, partial: true };
    }
    return null;
  }

  function paintCaptionSpan(el, line, translated) {
    if (translated === undefined) {
      if (
        line && line.painted != null && line.source &&
        line.painted !== line.source &&
        (el.textContent || '').trim() === line.painted
      ) {
        line.painted = null;
        delete el.dataset.skShown;
        el.textContent = line.source;
      }
      return;
    }
    if (!line) return;
    if ((el.textContent || '') === translated) {
      line.painted = translated;
      el.dataset.skShown = translated;
      return;
    }
    const YT = SK.YT;
    if (translated && !YT._firstCacheHitLogged) {
      YT._firstCacheHitLogged = true;
      SK.sendLog('info', 'youtube', '🎯 first translated subtitle visible', {
        sessionOffsetMs: Date.now() - YT.sessionStartTime,
        videoNowMs: Math.round((YT.videoEl?.currentTime || 0) * 1000),
        captionMapSize: YT.captionMap.size,
        key: (line.key || '').slice(0, 40),
      });
    }
    if (translated) hideCaptionStatus();
    line.painted = translated;
    el.dataset.skShown = translated;
    el.textContent = translated;
    if (translated) expandCaptionLine(el);
  }

  function queueCaptionMiss(el, key) {
    if (!key || !SK.YT.config?.onTheFly) return;
    const session = activeTranslationSession;
    if (!sessionIsCurrent(session)) return;
    if (session.inFlightKeys.has(key) || SK.YT.captionMap.has(key)) return;
    const original = el.dataset.skSource || el.textContent.trim();
    if (!_debugMissedKeys.has(key)) SK.YT.onTheFlyTotal++;
    if (SK.YT.config?.debugToast && !_debugMissedKeys.has(key)) {
      _debugMissedKeys.add(key);
      SK.sendLog('warn', 'youtube-debug', 'captionMap miss → on-the-fly', {
        domText: original,
        normKey: key,
        captionMapSize: SK.YT.captionMap.size,
        rawSegCount: SK.YT.rawSegments.length,
      });
    }
    if (!session.pendingQueue.has(key)) session.pendingQueue.set(key, []);
    const queued = session.pendingQueue.get(key);
    if (!queued.includes(el)) queued.push(el);
    // 已經排程就不要重設計時。播放事件一直進來時，不能把 flush 一直往後推。
    if (!session.flushTimer) scheduleOnTheFlyFlush(session);
  }

  // 這一行現在怎麼顯示。畫譯文、排一次備援、失敗徽章都看這個結果。
  function visibleTranslation(line, cue, partial, index) {
    if (cue && (cue.state === 'pending' || (partial && cue.state !== 'failed'))) {
      return { hold: true };
    }
    if (cue && cue.state === 'done') {
      return { text: cue.lines ? cue.lines[index] : undefined };
    }
    const cached = cachedCaption(line && line.key);
    if (cached !== undefined) return { text: cached };
    return {};
  }

  // 畫面上的 cue 只在這裡決定要畫譯文、排一次備援，還是仍沒有譯文。
  // enqueue 只在字幕變更，或這一批剛失敗時。單純重畫不排隊，空的成功結果就停在這次。
  function renderCaptionWindow(root, enqueue) {
    if (!root || !SK.YT.active) return false;
    const spans = [...root.querySelectorAll('.ytp-caption-segment')];
    if (spans.length === 0) return false;
    const lines = spans.map(captionLine);
    const keys = lines.map(line => (line && line.key) || '');
    const nowMs = (SK.YT.videoEl?.currentTime || 0) * 1000;
    const match = matchActiveCue(keys, nowMs);
    const cue = match && match.cue;
    const partial = !!(match && match.partial);
    let untranslated = false;
    spans.forEach((el, index) => {
      const line = lines[index];
      const shown = visibleTranslation(line, cue, partial, index);
      paintCaptionSpan(el, line, shown.text);
      if (shown.text !== undefined) return;
      untranslated = true;
      if (enqueue && !shown.hold) queueCaptionMiss(el, line?.key);
    });
    return untranslated;
  }

  function refreshVisibleCaptions(enqueue, failure) {
    const roots = new Set();
    document.querySelectorAll('.ytp-caption-segment').forEach(el => {
      captionWindowsOf(el).forEach(root => roots.add(root));
    });
    let untranslated = false;
    roots.forEach(root => {
      if (renderCaptionWindow(root, !!enqueue)) untranslated = true;
    });
    if (!failure || !windowIsOnScreen(failure.windowStartMs, failure.windowEndMs)) return;
    // 畫面上的 cue 已經有譯文（含快取）就不蓋失敗徽章，載入中的計時器也收掉。沒有字幕也算還沒翻到。
    if (document.querySelector('.ytp-caption-segment') && !untranslated) {
      hideCaptionStatus();
      return;
    }
    showCaptionFailure(failure.message, failure.windowStartMs, failure.windowEndMs);
  }

  function scheduleOnTheFlyFlush(session, delayMs) {
    if (!sessionIsCurrent(session)) return;
    if (session.flushTimer) clearTimeout(session.flushTimer);
    session.flushTimer = setTimeout(() => {
      session.flushTimer = null;
      flushOnTheFly(session);
    }, delayMs == null ? 300 : delayMs);
  }

  async function flushOnTheFly(session) {
    const YT = SK.YT;
    if (!session) session = activeTranslationSession;
    if (!sessionIsCurrent(session)) return;
    if (session.pendingQueue.size === 0 || session.flushing) return;
    session.flushing = true;

    const queue = new Map(session.pendingQueue);
    session.pendingQueue.clear();
    const texts = [];
    for (const key of queue.keys()) {
      if (session.inFlightKeys.has(key) || YT.captionMap.has(key)) continue;
      session.inFlightKeys.add(key);
      texts.push(key);
    }
    if (texts.length === 0) {
      session.flushing = false;
      if (sessionIsCurrent(session)) refreshVisibleCaptions();
      if (sessionIsCurrent(session) && session.pendingQueue.size > 0) {
        scheduleOnTheFlyFlush(session, 100);
      }
      return;
    }

    if (YT.config?.debugToast) {
      SK.sendLog('info', 'youtube-debug', 'flushOnTheFly batch', {
        count: texts.length,
        texts,
      });
    }

    try {
      const res = await sendSubtitleBatch(texts);
      if (!sessionIsCurrent(session)) return;
      if (!res?.ok) throw new Error(res?.error || '翻譯失敗');
      // v1.2.39: 累積並記錄 on-the-fly 批次用量
      _logWindowUsage(texts.length, res.usage);

      for (let i = 0; i < texts.length; i++) {
        if (!sessionIsCurrent(session)) return;
        const key = texts[i];
        const trans = subtitleTranslationText(res.result?.[i]);
        if (!trans) continue;
        YT.captionMap.set(key, trans);
      }
      if (sessionIsCurrent(session)) refreshVisibleCaptions();
    } catch (err) {
      SK.sendLog('warn', 'youtube', 'on-the-fly flush error', { error: err.message });
    } finally {
      for (const key of texts) session.inFlightKeys.delete(key);
      session.flushing = false;
    }

    if (sessionIsCurrent(session) && session.pendingQueue.size > 0) {
      scheduleOnTheFlyFlush(session, 100);
    }
  }

  function startCaptionObserver() {
    const YT = SK.YT;
    if (YT.observer) { YT.observer.disconnect(); YT.observer = null; }

    // 啟動時畫面上已有的字幕是一次字幕事件，可以排隊。之後的重畫不排。
    refreshVisibleCaptions(true);

    YT.observer = new MutationObserver((mutations) => {
      const roots = new Set();
      const add = (node) => {
        captionWindowsOf(node).forEach(root => roots.add(root));
      };
      for (const mutation of mutations) {
        if (mutation.type === 'childList') {
          mutation.addedNodes.forEach(add);
          if (mutation.removedNodes.length) add(mutation.target);
        }
        if (mutation.type === 'characterData') add(mutation.target);
      }
      roots.forEach(root => renderCaptionWindow(root, true));
    });

    const root =
      document.querySelector('.ytp-caption-window-container') ||
      document.querySelector('#movie_player') ||
      document.body;

    YT.observer.observe(root, { childList: true, subtree: true, characterData: true });
    SK.sendLog('info', 'youtube', 'caption observer started', {
      root: root.className || root.tagName,
      translatedUpToMs: YT.translatedUpToMs,
    });
    _debugUpdate(`Observer 已啟動（root: ${root.className?.slice(0,30) || root.tagName}）`);
  }

  // ─── v1.2.39: 用量累積與紀錄 ──────────────────────────────
  // 每次 TRANSLATE_SUBTITLE_BATCH 回傳後，累積到 YT.sessionUsage；
  // 同時立刻送出 LOG_USAGE（逐批紀錄，方便查看每段字幕的費用細目）。

  function _logWindowUsage(batchTexts, usage) {
    // Google 回應的用量由 background handler 記錄。這裡再送會記到設定裡的 Gemini 模型。
    if (!usage || usage.engine === 'google') return;
    if (usage.inputTokens === 0 && usage.cacheHits === 0) return;
    const YT = SK.YT;
    const u = usage;

    // 累積 session 合計
    YT.sessionUsage.inputTokens     += u.inputTokens     || 0;
    YT.sessionUsage.outputTokens    += u.outputTokens    || 0;
    YT.sessionUsage.cachedTokens    += u.cachedTokens    || 0;
    YT.sessionUsage.billedInputTokens += u.billedInputTokens || 0;
    YT.sessionUsage.billedCostUSD   += u.billedCostUSD   || 0;
    YT.sessionUsage.segments        += batchTexts;
    YT.sessionUsage.cacheHits       += u.cacheHits       || 0;

    // 取得本次使用的模型名稱（from config，若設定了 ytModel 就帶入）
    const model = (YT.config?.model) || undefined;

    browser.runtime.sendMessage({
      type: 'LOG_USAGE',
      payload: {
        url:   location.href,
        title: document.title,
        source: 'youtube-subtitle',
        videoId: YT.videoId || getVideoIdFromUrl(),  // v1.4.18: 合併用 key
        model,
        inputTokens:      u.inputTokens     || 0,
        outputTokens:     u.outputTokens    || 0,
        cachedTokens:     u.cachedTokens    || 0,
        billedInputTokens: u.billedInputTokens || 0,
        billedCostUSD:    u.billedCostUSD   || 0,
        segments:         batchTexts,
        cacheHits:        u.cacheHits       || 0,
        durationMs:       0,  // 字幕翻譯是串流式，不計整頁耗時
        timestamp:        Date.now(),
      },
    }).catch(() => {});
  }

  // ─── 停止 ─────────────────────────────────────────────────

  function restorePaintedCaptions() {
    document.querySelectorAll('.ytp-caption-segment').forEach((el) => {
      const line = SK.YT.captionLines?.get(el);
      if (!line || line.painted == null) return;
      if ((el.textContent || '').trim() !== line.painted) return;
      el.textContent = line.source || '';
    });
  }

  function stopYouTubeTranslation() {
    const YT = SK.YT;
    clearTimeout(YT.batchTimer);
    YT.batchTimer = null;
    if (YT.observer) { YT.observer.disconnect(); YT.observer = null; }
    restorePaintedCaptions();
    if (YT.videoEl) {
      YT.videoEl.removeEventListener('timeupdate',  onVideoTimeUpdate);
      YT.videoEl.removeEventListener('seeked',      onVideoSeeked);    // v1.3.1: 補漏
      YT.videoEl.removeEventListener('ratechange',  onVideoRateChange); // v1.3.1: 補漏
      YT.videoEl = null;
    }
    YT.active             = false;
    retireTranslationSession();
    YT.translatingWindows = new Set();  // v1.2.54
    YT.translatedWindows  = new Set();  // v1.3.5: 補齊（原僅在 translateYouTubeSubtitles 重置）
    YT.translatedUpToMs   = 0;
    YT.rawSegments        = [];         // v1.3.5: 補齊（原僅在 yt-navigate-finish 重置）
    YT.captionMap         = new Map();
    YT.groupDisplays      = new Map();
    YT.cues               = [];
    YT.captionLines       = new WeakMap();
    YT.pendingQueue       = new Map();
    hideCaptionStatus(); // v1.2.55
    _debugRemove();
    SK.sendLog('info', 'youtube', 'stopped');
  }

  SK.stopYouTubeTranslation = stopYouTubeTranslation;

  // ─── 主入口：Alt+S ─────────────────────────────────────────

  SK.translateYouTubeSubtitles = async function translateYouTubeSubtitles() {
    const YT = SK.YT;

    // 切換：再按一次還原
    if (YT.active) {
      stopYouTubeTranslation();
      SK.showToast('success', '已還原原文字幕');
      setTimeout(() => SK.hideToast(), 2000);
      return;
    }

    YT.active  = true;
    YT.videoId = getVideoIdFromUrl();
    YT.config  = null; // 強制重新讀取設定
    // v1.2.39: 重置用量累積器
    YT.sessionUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, billedInputTokens: 0, billedCostUSD: 0, segments: 0, cacheHits: 0 };
    YT.sessionStartTime = Date.now();
    // v1.2.40: 重置 debug 診斷欄位
    YT.lastApiMs           = 0;
    YT.batchApiMs          = [];   // v1.2.43
    YT.adaptiveLookaheadMs = 0;    // v1.2.44
    YT.staleSkipCount            = 0;    // v1.2.45
    YT.captionMapCoverageUpToMs  = 0;    // v1.2.46
    YT.translatedWindows         = new Set(); // v1.2.48
    installTranslationSession();
    YT.onTheFlyTotal             = 0;
    YT.firstBatchSize            = 8;         // v1.2.50
    YT.lastLeadMs                = 0;         // v1.2.50
    YT._firstCacheHitLogged      = false;     // v1.2.51

    // 提前掛 video 監聽器，不等字幕資料回來（使用者可能在等待期間拖進度條）
    attachVideoListener();

    const config = await getYtConfig();
    _debugUpdate('字幕翻譯已啟動，等待 CC 字幕資料…');

    // observer 提前啟動：captionMap 尚空時 cache miss → 字幕保持原文
    // 待 shinkansen-yt-captions 填入 rawSegments 後，translateWindowFrom 寫入 captionMap，字幕瞬間替換
    startCaptionObserver();

    if (YT.rawSegments.length > 0) {
      // 已有快取（interceptor 在 activate 之前就攔截到了）→ 直接開始翻譯
      _debugUpdate(`已有 ${YT.rawSegments.length} 條字幕，開始翻譯`);
      showCaptionStatus('翻譯中…');
      const video = document.querySelector('video');
      const currentMs = video ? Math.floor(video.currentTime * 1000) : 0;
      const windowSizeMs = (config.windowSizeS || 30) * 1000;
      const windowStartMs = Math.floor(currentMs / windowSizeMs) * windowSizeMs;
      await translateWindowFrom(windowStartMs);
      // hideCaptionStatus 由第一條中文字幕出現時觸發（paintCaptionSpan 內呼叫）
    } else {
      // 尚未攔截到字幕：CC 可能還沒開，或播放器尚未發出 XHR
      // → shinkansen-yt-captions 事件的 handler 會在字幕到來時接手翻譯
      showCaptionStatus('等待字幕資料…');

      // 1 秒後若仍無 XHR → 主動 toggle CC 讓播放器重新抓字幕
      setTimeout(() => {
        if (SK.YT.active && SK.YT.rawSegments.length === 0) {
          forceSubtitleReload();
        }
      }, 1000);

      // 5 秒後若仍無資料 → 判斷是否 CC 根本沒開
      setTimeout(() => {
        if (SK.YT.active && SK.YT.rawSegments.length === 0) {
          if (SK.YT.captionMap.size > 0) {
            // on-the-fly 在運作 → 提示由 hideCaptionStatus 自然消失
            hideCaptionStatus();
          } else {
            // captionMap 也是空的 → CC 可能真的沒開
            hideCaptionStatus();
            SK.showToast('success', '字幕翻譯已開啟。請開啟 YouTube 字幕（CC），翻譯將自動開始。');
          }
        }
      }, 5000);
    }

    SK.sendLog('info', 'youtube', 'activated', {
      videoId: YT.videoId,
      rawSegments: YT.rawSegments.length,
      windowSizeS: config.windowSizeS,
      lookaheadS:  config.lookaheadS,
    });
  };

  // ─── SPA 導航重置 ──────────────────────────────────────────

  window.addEventListener('yt-navigate-finish', async () => {
    const YT = SK.YT;
    const wasActive = YT.active;  // v1.3.1: 記錄是否需要在新影片自動重啟
    if (YT.active) stopYouTubeTranslation(); // stopYouTubeTranslation 內已呼叫 hideCaptionStatus + _debugRemove
    hideCaptionStatus(); // v1.2.55: 確保 SPA 導航後殘留的提示也清掉
    _debugRemove(); // 確保即使非 active 狀態也清掉面板（內含 _debugMissedKeys.clear()）
    retireTranslationSession();
    YT.rawSegments        = [];
    YT.captionMap         = new Map();
    YT.groupDisplays      = new Map();
    YT.cues               = [];
    YT.captionLines       = new WeakMap();
    YT.pendingQueue       = new Map();      // v1.3.5: 確保清理 on-the-fly 佇列
    YT.translatedUpToMs   = 0;
    YT.translatedWindows  = new Set();      // v1.3.5: 明確重置（原在 translateYouTubeSubtitles 重置）
    YT.translatingWindows = new Set();      // v1.3.5: 防止 SPA nav 期間的殘留視窗阻塞
    YT.config             = null;
    YT.videoId            = getVideoIdFromUrl();
    SK.sendLog('info', 'youtube', 'SPA navigation reset', { wasActive, newVideoId: YT.videoId });

    // v1.3.1: SPA 導航後自動重啟字幕翻譯
    // 條件：之前字幕翻譯已啟動（wasActive），或 ytSubtitle.autoTranslate 設定開啟
    // 若導航到非 watch 頁（例如首頁），略過。
    // 延遲 500ms 等 YouTube 播放器初始化並發出新字幕 XHR
    if (!SK.isYouTubePage?.()) return;
    try {
      const saved = await browser.storage.sync.get('ytSubtitle');
      const shouldRestart = wasActive || saved.ytSubtitle?.autoTranslate;
      if (shouldRestart) {
        SK.sendLog('info', 'youtube', 'SPA nav: will restart subtitle translation', {
          wasActive, autoTranslate: saved.ytSubtitle?.autoTranslate,
        });
        setTimeout(() => {
          // 若使用者在等待期間已手動操作（active 變 true），不重複啟動
          if (!SK.YT.active && SK.isYouTubePage?.()) {
            SK.translateYouTubeSubtitles?.().catch(err => {
              SK.sendLog('warn', 'youtube', 'SPA nav auto-subtitle restart failed', { error: err.message });
            });
          }
        }, 500);
      }
    } catch (err) {
      SK.sendLog('warn', 'youtube', 'SPA nav autoTranslate check failed', { error: err.message });
    }
  });

})(window.__SK);
