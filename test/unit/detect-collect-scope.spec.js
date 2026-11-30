// A block is validated once. Sibling links do not run language detection on
// the parent again. A leaf inside a nested table is collected when an outer
// grid cell qualifies, including when that leaf is the recorded failure.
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
