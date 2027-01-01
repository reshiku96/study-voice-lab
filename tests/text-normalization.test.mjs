import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLessonText } from '../text-normalization.js';

test('only reviewed variants are converted and repeated changes are counted', () => {
  const original = '打撃。再打撃！撃';
  assert.deepEqual(normalizeLessonText(original), {
    original,
    normalized: '打擊。再打擊！擊',
    changes: [{ kind: 'variant', before: '撃', after: '擊', count: 3 }],
  });
});

test('an unchanged lesson and an empty lesson have no changes', () => {
  for (const original of ['', '今天一起讀課文。', '打擊。']) {
    assert.deepEqual(normalizeLessonText(original), { original, normalized: original, changes: [] });
  }
});

test('input must be a primitive string', () => {
  for (const invalid of [null, undefined, 3, {}, [], new String('撃')]) {
    assert.throws(() => normalizeLessonText(invalid), TypeError);
  }
});

test('NFC joins canonical equivalents and groups repeated preview changes', () => {
  const original = 'cafe\u0301 et e\u0301';
  assert.deepEqual(normalizeLessonText(original), {
    original,
    normalized: 'café et é',
    changes: [{ kind: 'nfc', before: 'e\u0301', after: 'é', count: 2 }],
  });
});

test('NFC also handles Hangul canonical composition', () => {
  const original = '\u1100\u1161\u11A8';
  assert.equal(normalizeLessonText(original).normalized, '각');
});

test('NFC still works when grapheme segmentation is unavailable', () => {
  const descriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
  try {
    Object.defineProperty(Intl, 'Segmenter', { value: undefined, configurable: true });
    const original = 'e\u0301 e\u0301撃';
    assert.deepEqual(normalizeLessonText(original), {
      original,
      normalized: 'é é擊',
      changes: [
        { kind: 'nfc', before: original, after: 'é é撃', count: 1 },
        { kind: 'variant', before: '撃', after: '擊', count: 1 },
      ],
    });
  } finally {
    Object.defineProperty(Intl, 'Segmenter', descriptor);
  }
});

test('NFC and variant preview entries remain distinct', () => {
  const original = 'e\u0301撃';
  assert.deepEqual(normalizeLessonText(original), {
    original,
    normalized: 'é擊',
    changes: [
      { kind: 'nfc', before: 'e\u0301', after: 'é', count: 1 },
      { kind: 'variant', before: '撃', after: '擊', count: 1 },
    ],
  });
});

test('spaces, paragraphs, punctuation and line endings are preserved', () => {
  const original = '  打撃，\t「撃！」\r\n\r\n第二行\n第三行\r　完。  ';
  assert.equal(normalizeLessonText(original).normalized, '  打擊，\t「擊！」\r\n\r\n第二行\n第三行\r　完。  ');
});

test('rare characters, emoji and unreviewed Chinese variants are preserved', () => {
  const original = '𠮷龘𪚥😀👨‍👩‍👧‍👦 予余欠才 說閱戶 说阅户';
  assert.deepEqual(normalizeLessonText(original), { original, normalized: original, changes: [] });
});

test('compatibility distinctions are preserved without NFKC', () => {
  const original = '2² ① １ ㍑ ℌ';
  assert.deepEqual(normalizeLessonText(original), { original, normalized: original, changes: [] });
});

test('variation selectors and their base characters stay together unchanged', () => {
  const original = '撃\uFE00撃\u{E0100}葛\u{E0101}❤️ 撃';
  assert.deepEqual(normalizeLessonText(original), {
    original,
    normalized: '撃\uFE00撃\u{E0100}葛\u{E0101}❤️ 擊',
    changes: [{ kind: 'variant', before: '撃', after: '擊', count: 1 }],
  });
});

test('large lessons are processed without truncation', () => {
  const original = '𠮷 打撃。\n'.repeat(10000);
  const result = normalizeLessonText(original);
  assert.equal(result.original, original);
  assert.equal(result.normalized, '𠮷 打擊。\n'.repeat(10000));
  assert.deepEqual(result.changes, [{ kind: 'variant', before: '撃', after: '擊', count: 10000 }]);
});

test('normalization is idempotent and does not reuse mutable change objects', () => {
  const first = normalizeLessonText('e\u0301撃撃');
  assert.deepEqual(normalizeLessonText(first.normalized), {
    original: first.normalized, normalized: first.normalized, changes: [],
  });
  first.changes[1].count = 999;
  assert.equal(normalizeLessonText('撃').changes[0].count, 1);
});
