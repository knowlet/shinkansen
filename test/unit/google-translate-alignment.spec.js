import { test, expect } from '@playwright/test';
import { translateGoogleBatch } from '../../shinkansen/lib/google-translate.js';

const SEP = '\n\u2063\u2063\u2063\n';
let originalFetch;
test.beforeEach(() => { originalFetch = globalThis.fetch; });
test.afterEach(() => { globalThis.fetch = originalFetch; });

for (const [name, translated] of [
  ['removed separator', '第一段第二段'],
  ['extra separator', ['第一段', '多出一段', '第二段'].join(SEP)],
]) {
  test(`rejects ${name} instead of returning misaligned cacheable translations`, async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return { ok: true, json: async () => [[[translated]]] };
    };
    await expect(translateGoogleBatch(['first', 'second'])).rejects.toThrow(/segment count mismatch/i);
    expect(calls).toBe(1);
  });
}

test('rejects a later invalid group rather than returning partial translations', async () => {
  let calls = 0;
  globalThis.fetch = async url => {
    calls++;
    const source = new URL(url).searchParams.get('q');
    const translated = calls === 1 ? source : ['wrong', 'extra'].join(SEP);
    return { ok: true, json: async () => [[[translated]]] };
  };
  await expect(translateGoogleBatch(['a'.repeat(5400), 'b'.repeat(5400)])).rejects.toThrow(/segment count mismatch/i);
  expect(calls).toBe(2);
});

test('rejects an empty response for a final one-input group', async () => {
  const encodedSep = encodeURIComponent(SEP).length;
  const maxEncoded = 5500;
  const tail = 'tail';
  const tailEncoded = encodeURIComponent(tail).length + encodedSep;
  const head = 'a'.repeat(maxEncoded - encodedSep - tailEncoded + 1);
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    const body = calls === 1 ? [[['甲']]] : [[]];
    return { ok: true, json: async () => body };
  };
  await expect(translateGoogleBatch([head, tail])).rejects.toThrow(/expected 1, received 0/);
  expect(calls).toBe(2);
});

test('rejects a one-input response whose chunk has no translated text', async () => {
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => [[[null, 'source']]],
  });
  await expect(translateGoogleBatch(['source'])).rejects.toThrow(/expected 1, received 0/);
});

test('rejects a group when one nonempty input is missing and another is translated', async () => {
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => [[[null, 'first'], [SEP], ['乙', 'second']]],
  });
  await expect(translateGoogleBatch(['first', 'second'])).rejects.toThrow(/empty segment for nonempty input/);
});

test('preserves correctly aligned responses and character accounting', async () => {
  globalThis.fetch = async () => ({ ok: true, json: async () => [[['第一段'], [SEP], ['第二段']]] });
  await expect(translateGoogleBatch(['first', 'second'])).resolves.toEqual({
    translations: ['第一段', '第二段'], chars: 11,
  });
});

test('rejects whitespace-only output for a nonblank single input', async () => {
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => [[[' \t\u00a0', 'source']]],
  });
  await expect(translateGoogleBatch(['source'])).rejects.toThrow(/empty segment for nonempty input/);
});

test('rejects a whitespace-only segment even when batch cardinality matches', async () => {
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => [[['\n\u00a0', 'first'], [SEP], [' 乙 ', 'second']]],
  });
  await expect(translateGoogleBatch(['first', 'second'])).rejects.toThrow(/empty segment for nonempty input/);
});

test('preserves legitimate surrounding whitespace and blank input slots', async () => {
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => [[[' 乙 ', 'first'], [SEP], ['  ', '  ']]],
  });
  await expect(translateGoogleBatch(['first', '  '])).resolves.toEqual({ translations: [' 乙 ', '  '], chars: 7 });
});
