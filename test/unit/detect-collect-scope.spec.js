// A block is validated once. Sibling links do not run language detection on
// the parent again. A leaf inside a nested table is collected when an outer
// grid cell qualifies, including when that leaf is the recorded failure.
// A nested table cell or header cell is not itself a leaf: translating the page leaves its button.
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function loadDetector(html) {
  const win = new JSDOM(html, {
    url: 'https://example.com/article',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
  }).window;
  win.eval(fs.readFileSync(path.join(root, 'shinkansen/content-ns.js'), 'utf8'));
  win.eval(fs.readFileSync(path.join(root, 'shinkansen/content-detect.js'), 'utf8'));
  win.__SK.isVisible = () => true;
  Object.defineProperty(win.HTMLElement.prototype, 'innerText', {
    configurable: true,
    get() { return this.textContent; },
    set(value) { this.textContent = value; },
  });
  return win;
}

test('sibling links do not revalidate the parent block', () => {
  const links = Array.from({ length: 256 }, (_, i) => `<a href="/t/${i}">Link ${i} text</a>`).join('');
  const win = loadDetector(
    `<!DOCTYPE html><html lang="en"><body>
      <ul><li id="item"><div>${links}</div></li></ul>
    </body></html>`,
  );
  try {
    const item = win.document.getElementById('item');
    const itemText = item.innerText.trim();
    let checks = 0;
    const original = win.__SK.isTraditionalChinese;
    win.__SK.isTraditionalChinese = (text) => {
      if (text === itemText) checks += 1;
      return original(text);
    };

    const units = win.__SK.collectParagraphs();
    expect(itemText.length).toBeGreaterThan(1000);
    expect(checks).toBe(1);
    expect(units).toHaveLength(256);
    expect(units.every(unit => unit.el && unit.el.tagName === 'A')).toBe(true);
  } finally {
    win.close();
  }
});

test('a short leaf in a nested cell is collected through the outer grid cell', () => {
  const win = loadDetector(
    `<!DOCTYPE html><html lang="en"><body>
      <p id="control">This is a normal article paragraph that should still be detected.</p>
      <table role="grid">
        <tbody>
          <tr>
            <td id="outer">EXTRA
              <table>
                <tbody>
                  <tr><td id="inner"><span id="leaf">Sixteen chars!!</span></td></tr>
                </tbody>
              </table>
            </td>
          </tr>
        </tbody>
      </table>
    </body></html>`,
  );
  try {
    const units = win.__SK.collectParagraphs();
    const ids = units.map(unit => unit.el && unit.el.id).filter(Boolean);
    expect(ids).toContain('control');
    expect(ids).toContain('leaf');
    expect(ids).not.toContain('inner');
    expect(ids).not.toContain('outer');

    const leaf = win.document.getElementById('leaf');
    const records = new Map([[leaf, 'Sixteen chars!!']]);
    win.__SK.STATE.sessionFailures.set(leaf, records);
    const scoped = win.__SK.collectParagraphs(leaf, null, { scoped: true });
    expect(scoped.map(unit => unit.el && unit.el.id)).toEqual(['leaf']);
  } finally {
    win.close();
  }
});

const CONTENT_SCRIPTS = [
  'content-ns.js',
  'content-toast.js',
  'content-detect.js',
  'content-serialize.js',
  'content-inject.js',
  'content-spa.js',
  'content.js',
];

for (const cellTag of ['td', 'th']) {
test(`a nested ${cellTag} keeps its button`, async () => {
  const requests = [];
  const win = new JSDOM(
    `<!DOCTYPE html><html lang="en"><body>
      <p id="control">This is a normal article paragraph that should still be detected.</p>
      <table role="grid">
        <tbody>
          <tr>
            <td id="outer">
              Extra subject text for the outer cell.
              <span id="leaf">Sixteen chars!!</span>
              <table>
                <tbody>
                  <tr>
                    <${cellTag} id="inner">Long message subject <button id="open" type="button">Open</button></${cellTag}>
                  </tr>
                </tbody>
              </table>
            </td>
          </tr>
        </tbody>
      </table>
    </body></html>`,
    {
      url: 'https://example.com/inbox',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
    },
  ).window;
  const browser = {
    runtime: {
      sendMessage: async (msg) => {
        if (msg?.type !== 'TRANSLATE_BATCH_GOOGLE') return { ok: true };
        const texts = [...(msg.payload?.texts || [])];
        requests.push(texts);
        return {
          ok: true,
          result: texts.map(text => `譯:${text}`),
          usage: { engine: 'google', chars: texts.join('').length, cacheHits: 0 },
        };
      },
      getManifest: () => ({ version: 'test' }),
      onMessage: { addListener() {} },
    },
    storage: {
      sync: {
        get: async () => ({ skipTraditionalChinesePage: true, autoTranslate: false }),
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

  try {
    for (const file of CONTENT_SCRIPTS) {
      win.eval(fs.readFileSync(path.join(root, 'shinkansen', file), 'utf8'));
    }
    win.__SK.isVisible = () => true;
    Object.defineProperty(win.HTMLElement.prototype, 'innerText', {
      configurable: true,
      get() { return this.textContent; },
      set(value) { this.textContent = value; },
    });
    win.__SK.RESCAN_DELAYS_MS = [60000, 60000];
    win.__SK.SPA_OBSERVER_DEBOUNCE_MS = 60000;

    const before = win.__SK.collectParagraphs().map(unit => unit.el && unit.el.id).filter(Boolean);
    expect(before).toContain('control');
    expect(before).toContain('leaf');
    expect(before).not.toContain('inner');
    expect(before).not.toContain('outer');

    await win.__SK.translatePageGoogle();
    const button = win.document.getElementById('open');
    expect(button).not.toBeNull();
    expect(button.isConnected).toBe(true);
    expect(button.textContent).toBe('Open');
    expect(button.parentElement.id).toBe('inner');
    expect(win.document.getElementById('inner').textContent).toContain('Long message subject');
    expect(win.document.getElementById('inner').hasAttribute('data-shinkansen-translated')).toBe(false);
    expect(win.document.getElementById('leaf').textContent.startsWith('譯:')).toBe(true);
    expect(win.document.getElementById('control').textContent.startsWith('譯:')).toBe(true);
    expect(requests.some(texts => texts.some(text => text.includes('Open')))).toBe(false);
  } finally {
    win.__SK?.cancelRescan?.();
    win.__SK?.stopSpaObserver?.();
    win.close();
  }
});
}
