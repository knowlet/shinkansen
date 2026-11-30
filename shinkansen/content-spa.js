// content-spa.js — Shinkansen SPA 導航支援 + Content Guard
// 負責：SPA 導航偵測（History API 攔截 + URL 輪詢 + hashchange）、
// MutationObserver 動態段落偵測、Content Guard 週期性修復。

(function(SK) {

  const STATE = SK.STATE;

  let spaLastUrl = location.href;
  let spaObserver = null;
  let spaObserverDebounceTimer = null;
  let spaObserverRescanCount = 0;
  let contentGuardInterval = null;
  const GUARD_SWEEP_INTERVAL_MS = 1000;

  // ─── 重置翻譯狀態 ────────────────────────────────────

  function resetForSpaNavigation() {
    if (STATE.translating && STATE.abortController) {
      STATE.abortController.abort();
      STATE.translating = false;
      STATE.abortController = null;
    }
    SK.cancelRescan();
    stopSpaObserver();
    STATE.originalHTML.clear();
    STATE.translatedHTML.clear();
    STATE.cache.clear();
    STATE.translated = false;
    STATE.translatedBy = null;
    SK.retirePageTranslation();
    STATE._glossaryPromise = null;
    browser.runtime.sendMessage({ type: 'CLEAR_BADGE' }).catch(() => {});
    SK.hideToast();
    SK.sendLog('info', 'spa', 'SPA navigation detected, state reset', { url: location.href, stickyTranslate: STATE.stickyTranslate });
  }

  // ─── 自動翻譯網站名單比對 ────────────────────────────

  SK.isDomainWhitelisted = async function isDomainWhitelisted() {
    try {
      const { domainRules } = await browser.storage.sync.get('domainRules');
      if (!domainRules?.whitelist?.length) return false;
      const hostname = location.hostname;
      return domainRules.whitelist.some(pattern => {
        if (pattern.startsWith('*.')) {
          const suffix = pattern.slice(1);
          return hostname === pattern.slice(2) || hostname.endsWith(suffix);
        }
        return hostname === pattern;
      });
    } catch (err) {
      SK.sendLog('warn', 'system', 'isDomainWhitelisted: failed to read storage', { error: err.message });
      return false;
    }
  };

  // ─── SPA 導航處理 ────────────────────────────────────

  async function handleSpaNavigation() {
    const newUrl = location.href;
    if (newUrl === spaLastUrl) return;
    spaLastUrl = newUrl;
    const wasSticky = STATE.stickyTranslate;
    const prevSlot = STATE.stickySlot;  // v1.4.12: 記錄續翻用的 preset slot
    resetForSpaNavigation();

    await new Promise(r => setTimeout(r, SK.SPA_NAV_SETTLE_MS));

    if (wasSticky) {
      // v1.4.12: 上次若由 preset 快速鍵觸發就按同 slot 續翻，保留 engine+model；
      // 舊路徑（例如 autoTranslate 白名單）stickySlot 為 null，fallback 舊行為
      if (prevSlot != null && typeof SK.handleTranslatePreset === 'function') {
        SK.sendLog('info', 'spa', 'SPA nav: sticky translate active, re-triggering preset', { url: location.href, slot: prevSlot });
        SK.handleTranslatePreset(prevSlot);
      } else {
        SK.sendLog('info', 'spa', 'SPA nav: sticky translate active, auto-translating (no preset slot)', { url: location.href });
        SK.translatePage();
      }
      return;
    }

    try {
      const { autoTranslate = false } = await browser.storage.sync.get('autoTranslate');
      if (autoTranslate && await SK.isDomainWhitelisted()) {
        SK.sendLog('info', 'spa', 'SPA nav: domain in auto-translate list, translating', { url: location.href });
        SK.translatePage();
        return;
      }
    } catch (err) {
      SK.sendLog('warn', 'spa', 'SPA nav: auto-translate list check failed', { error: err.message });
    }
  }

  // ─── History API 攔截 ─────────────────────────────────
  // 防止 content script 重複執行時（例如 extension reload）產生雙層 patch，
  // 導致 _origPushState 指向已被 patch 的版本，形成循環呼叫。

  if (!history.pushState.__sk_patched) {
    const _origPushState = history.pushState.bind(history);
    const _origReplaceState = history.replaceState.bind(history);

    history.pushState = function (...args) {
      _origPushState(...args);
      handleSpaNavigation();
    };
    history.replaceState = function (...args) {
      _origReplaceState(...args);
      spaLastUrl = location.href;
    };
    history.pushState.__sk_patched = true;
  }
  window.addEventListener('popstate', () => handleSpaNavigation());
  window.addEventListener('hashchange', () => handleSpaNavigation());

  // ─── URL 輪詢（SPA 導航 safety net） ─────────────────

  const SPA_URL_POLL_MS = 500;
  setInterval(() => {
    if (location.href !== spaLastUrl) {
      if (STATE.translated && !STATE.stickyTranslate && document.querySelector('[data-shinkansen-translated]')) {
        SK.sendLog('info', 'spa', 'URL changed while translated content present — scroll-based update, skipping reset', { newUrl: location.href, oldUrl: spaLastUrl });
        spaLastUrl = location.href;
        return;
      }
      handleSpaNavigation();
    }
  }, SPA_URL_POLL_MS);

  // ─── MutationObserver（動態段落偵測） ─────────────────

  // v1.2.1: 記錄在此 SPA session 內已翻譯過的文字，避免 widget 週期性重設 DOM 造成無限循環
  const spaObserverSeenTexts = new Set();

  SK.startSpaObserver = function startSpaObserver() {
    if (spaObserver) return;
    spaObserverRescanCount = 0;
    spaObserverSeenTexts.clear();
    spaObserver = new MutationObserver(onSpaObserverMutations);
    spaObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    if (!contentGuardInterval) {
      contentGuardInterval = setInterval(runContentGuard, GUARD_SWEEP_INTERVAL_MS);
    }
    SK.sendLog('info', 'spa', 'SPA observer started');
  };

  function stopSpaObserver() {
    if (spaObserverDebounceTimer) {
      clearTimeout(spaObserverDebounceTimer);
      spaObserverDebounceTimer = null;
    }
    if (contentGuardInterval) {
      clearInterval(contentGuardInterval);
      contentGuardInterval = null;
    }
    if (spaObserver) {
      spaObserver.disconnect();
      spaObserver = null;
    }
    spaObserverRescanCount = 0;
    spaObserverSeenTexts.clear();
  }
  SK.stopSpaObserver = stopSpaObserver;

  // ─── Content Guard ────────────────────────────────────

  function runContentGuard() {
    if (!STATE.translated) return;
    let restored = 0;
    for (const [el, savedHTML] of STATE.translatedHTML) {
      if (!el.isConnected) continue;
      if (el.innerHTML === savedHTML) continue;
      const rect = el.getBoundingClientRect();
      if (rect.bottom < -500 || rect.top > window.innerHeight + 500) continue;
      el.innerHTML = savedHTML;
      restored++;
    }
    if (restored > 0) {
      SK.sendLog('info', 'guard', `Content guard restored ${restored} overwritten nodes`);
    }
  }

  // 暴露給 Debug API
  SK.testRunContentGuard = function testRunContentGuard() {
    if (!STATE.translated) return 0;
    let restored = 0;
    for (const [el, savedHTML] of STATE.translatedHTML) {
      if (!el.isConnected) continue;
      if (el.innerHTML === savedHTML) continue;
      el.innerHTML = savedHTML;
      restored++;
    }
    return restored;
  };

  // 失敗記在 fragment 上，外層的弱鍵是它的區塊。childList 的目標是父元素，
  // 新增的常常是文字節點，所以要比對這次變動碰到的節點和它們的兄弟。
  // 同一次 callback 裡，每個碰到的區塊只收集一次，而且只收集那個區塊。
  function nodesTouchedByMutation(mutation) {
    const nodes = [];
    const push = (node) => { if (node) nodes.push(node); };
    push(mutation.target);
    if (mutation.type === 'childList') {
      mutation.addedNodes.forEach(push);
      mutation.removedNodes.forEach(push);
      mutation.addedNodes.forEach(node => push(node.previousSibling));
      mutation.addedNodes.forEach(node => push(node.nextSibling));
      mutation.removedNodes.forEach(node => push(node.previousSibling));
      mutation.removedNodes.forEach(node => push(node.nextSibling));
    }
    return nodes;
  }

  function failedTextsChanged(mutations) {
    const failed = STATE.sessionFailures;
    if (!failed || typeof SK.collectParagraphs !== 'function') return false;
    const blocks = new Set();
    for (const mutation of mutations) {
      if (mutation.type !== 'characterData' && mutation.type !== 'childList') continue;
      for (const node of nodesTouchedByMutation(mutation)) {
        let el = node.nodeType === 1 ? node : node.parentElement;
        while (el) {
          if (failed.has(el)) blocks.add(el);
          el = el.parentElement || null;
        }
      }
    }
    for (const block of blocks) {
      const records = failed.get(block);
      if (!records) continue;
      const units = SK.collectParagraphs(block, null, { scoped: true });
      for (const unit of units) {
        if (SK.failureBlock(unit) !== block) continue;
        const key = SK.failureKey(unit);
        if (!key) continue;
        const recorded = records.get(key);
        if (recorded !== undefined && recorded !== SK.unitRequestText(unit)) return true;
      }
    }
    return false;
  }

  function onSpaObserverMutations(mutations) {
    if (!STATE.translated) { stopSpaObserver(); return; }
    if (spaObserverRescanCount >= SK.SPA_OBSERVER_MAX_RESCANS) return;

    const hasNewContent = failedTextsChanged(mutations) || mutations.some(m =>
      (m.type === 'childList' && m.addedNodes.length > 0 &&
      // 排除已翻譯節點內部的變動
      !(m.target.nodeType === 1 && m.target.closest?.('[data-shinkansen-translated]')) &&
      // v1.2.13: 排除 YouTube 字幕容器的 DOM 變動（字幕翻譯替換文字時不觸發 SPA rescan）
      !(m.target.nodeType === 1 && m.target.closest?.('.ytp-caption-window-container, .ytp-caption-segment')) &&
      Array.from(m.addedNodes).some(n =>
        n.nodeType === Node.ELEMENT_NODE && n.textContent.trim().length > 10 &&
        !n.classList?.contains('ytp-caption-segment') &&
        !n.closest?.('.ytp-caption-window-container')
      ))
    );
    if (!hasNewContent) return;

    if (spaObserverDebounceTimer) clearTimeout(spaObserverDebounceTimer);
    spaObserverDebounceTimer = setTimeout(spaObserverRescan, SK.SPA_OBSERVER_DEBOUNCE_MS);
  }

  /** 從 unit 提取原始文字（用於 seen-text 去重） */
  function unitText(unit) {
    if (unit.kind === 'fragment') {
      let t = '';
      let n = unit.startNode;
      while (n) {
        t += n.textContent || '';
        if (n === unit.endNode) break;
        n = n.nextSibling;
      }
      return t.trim();
    }
    return (unit.el?.innerText || '').trim();
  }

  async function spaObserverRescan() {
    spaObserverDebounceTimer = null;
    if (!STATE.translated) return;
    if (spaObserverRescanCount >= SK.SPA_OBSERVER_MAX_RESCANS) {
      SK.sendLog('info', 'spa', 'SPA observer: reached max rescans, stopping NEW translations only', { maxRescans: SK.SPA_OBSERVER_MAX_RESCANS });
      return;
    }
    spaObserverRescanCount++;

    let newUnits = SK.excludeSessionFailures(SK.collectParagraphs());
    if (newUnits.length === 0) return;

    // v1.2.1: 過濾掉此 SPA session 內已翻譯過的文字，防止頁面 widget 週期性重設 DOM 造成無限迴圈
    newUnits = newUnits.filter(unit => !spaObserverSeenTexts.has(unitText(unit)));
    if (newUnits.length === 0) {
      SK.sendLog('info', 'spa', 'SPA observer rescan: all units already seen in this session, skipping');
      return;
    }
    // 在翻譯前先記錄，防止注入自身觸發的 mutation 再次進入迴圈
    newUnits.forEach(unit => spaObserverSeenTexts.add(unitText(unit)));

    if (newUnits.length > SK.SPA_OBSERVER_MAX_UNITS) {
      SK.sendLog('warn', 'spa', 'SPA observer rescan capped', { found: newUnits.length, cap: SK.SPA_OBSERVER_MAX_UNITS });
      newUnits = newUnits.slice(0, SK.SPA_OBSERVER_MAX_UNITS);
    }

    SK.sendLog('info', 'spa', `SPA observer rescan #${spaObserverRescanCount}`, { newUnits: newUnits.length });
    SK.showToast('loading', `翻譯新內容… 0 / ${newUnits.length}`, { progress: 0, startTimer: true });
    try {
      const { done, failures } = await SK.translateSessionUnits(newUnits, {
        onProgress: (d, t) => SK.showToast('loading', `翻譯新內容… ${d} / ${t}`, {
          progress: d / t,
        }),
      });
      if (!STATE.translated) return;
      const failedCount = failures.length;
      if (done === 0) {
        if (failedCount > 0) {
          SK.sendLog('warn', 'spa', `SPA observer rescan #${spaObserverRescanCount} failed`, { failures: failedCount });
          SK.showToast('error', `新內容翻譯失敗:${failures[0].error}`, { stopTimer: true });
        }
        return;
      }
      SK.sendLog('info', 'spa', `SPA observer rescan #${spaObserverRescanCount} done`, { done, failures: failedCount });
      if (failedCount > 0) {
        SK.showToast('error', `新內容翻譯部分失敗:${failedCount} / ${newUnits.length} 段`, { stopTimer: true });
      } else {
        SK.showToast('success', `已翻譯 ${done} 段新內容`, { progress: 1, stopTimer: true, autoHideMs: 2000 });
      }
    } catch (err) {
      SK.sendLog('warn', 'spa', 'SPA observer rescan failed', { error: err.message });
      SK.showToast('error', `新內容翻譯失敗:${err.message}`, { stopTimer: true });
    }
  }

  // ─── 頁面離開時取消進行中的翻譯 ──────────────────────
  window.addEventListener('beforeunload', () => {
    if (STATE.translating && STATE.abortController) {
      STATE.abortController.abort();
    }
  });

})(window.__SK);
