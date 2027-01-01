import test from 'node:test';
import assert from 'node:assert/strict';
import {
  splitSentences,
  graphemes,
  classifyVoice,
  getBoundaryRange,
  summarizeBoundaries,
} from '../speech-utils.js';

test('a tap reads one clause, including the punctuation that ends it', () => {
  assert.deepEqual(
    splitSentences('今天, 我去公園玩耍時, 遇到了小明。').map(({ text }) => text),
    ['今天,', '我去公園玩耍時,', '遇到了小明。'],
  );
  assert.deepEqual(
    splitSentences('小明笑著對我說:「早上好」').map(({ text }) => text),
    ['小明笑著對我說:', '「早上好」'],
  );
});

test('sentences retain closing quotes and exact UTF-16 offsets', () => {
  const text = '  媽媽說：「𠮷仔😀，你好！」\r\n「真係？！」她笑了……尾句未完  ';
  const sentences = splitSentences(text);
  assert.deepEqual(sentences.map(({ id, text }) => ({ id, text })), [
    { id: 's0', text: '媽媽說：' },
    { id: 's1', text: '「𠮷仔😀，' },
    { id: 's2', text: '你好！」' },
    { id: 's3', text: '「真係？！」' },
    { id: 's4', text: '她笑了……' },
    { id: 's5', text: '尾句未完' },
  ]);
  for (const sentence of sentences) {
    assert.equal(text.slice(sentence.start, sentence.end), sentence.text);
    assert.equal(sentence.end - sentence.start, sentence.text.length);
  }
  assert.equal(sentences[0].start, 2);
  assert.equal(sentences[2].start, text.indexOf('你好'));
  assert.equal(sentences[3].start, text.indexOf('「真係'));
  assert.equal(sentences[5].end, text.length - 2);
});

test('sentences split punctuation runs and different line endings without empty entries', () => {
  assert.deepEqual(
    splitSentences('第一行\n\n第二行\r第三行\r\n第四行\u2028第五行\u2029完！?…').map(({ text }) => text),
    ['第一行', '第二行', '第三行', '第四行', '第五行', '完！?…'],
  );
  assert.deepEqual(splitSentences('  \r\n\t'), []);
  assert.deepEqual(splitSentences(''), []);
  assert.deepEqual(splitSentences('，；：\n...\r\n  ？ ！'), []);
  assert.deepEqual(splitSentences('甲， ；乙;丙； 丁！').map(({ text }) => text), ['甲， ；', '乙;', '丙；', '丁！']);
});

test('periods and ellipses split clauses without separating punctuation or closing quotes', () => {
  const original = 'Hello. 你好．Wait...「𠮷仔...」Next．再見．．．';
  const clauses = splitSentences(original);
  assert.deepEqual(clauses.map(({ text }) => text), ['Hello.', '你好．', 'Wait...', '「𠮷仔...」', 'Next．', '再見．．．']);
  for (const { text, start, end } of clauses) assert.equal(original.slice(start, end), text);
  assert.deepEqual(splitSentences('... ．．．'), []);
});

test('periods inside decimals are distinct from the following sentence ending', () => {
  assert.deepEqual(
    splitSentences('共1,234.56.下一個３．１４．還有6.5... 7.25元。').map(({ text }) => text),
    ['共1,234.56.', '下一個３．１４．', '還有6.5...', '7.25元。'],
  );
});

test('times, grouped numbers and decimals stay whole within clauses', () => {
  assert.deepEqual(
    splitSentences('08:30出門，買了1,000件；共1,500,000.25元;版本1.2，未完').map(({ text }) => text),
    ['08:30出門，', '買了1,000件；', '共1,500,000.25元;', '版本1.2，', '未完'],
  );
  assert.deepEqual(
    splitSentences('０８：３０，１，０００元。1,2,3').map(({ text }) => text),
    ['０８：３０，', '１，０００元。', '1,', '2,', '3'],
  );
});

test('sentences attach nested closing marks to the sentence they close', () => {
  assert.deepEqual(
    splitSentences('她說：「試下『好！』」然後問：\"係咪?\"（未完）').map(({ text }) => text),
    ['她說：', '「試下『好！』」', '然後問：', '"係咪?"', '（未完）'],
  );
  assert.deepEqual(
    splitSentences("他說: 'Don't stop, please!' 走吧。").map(({ text }) => text),
    ["他說:", "'Don't stop,", "please!'", '走吧。'],
  );
});

test('graphemes keep supplementary Han, emoji and combining sequences intact', () => {
  assert.deepEqual(graphemes('甲𠮷😀e\u0301👩‍👧'), [
    { text: '甲', start: 0, end: 1 },
    { text: '𠮷', start: 1, end: 3 },
    { text: '😀', start: 3, end: 5 },
    { text: 'e\u0301', start: 5, end: 7 },
    { text: '👩‍👧', start: 7, end: 12 },
  ]);
  assert.deepEqual(graphemes(''), []);
});

test('grapheme fallback preserves code points and UTF-16 offsets', () => {
  const original = Intl.Segmenter;
  try {
    Intl.Segmenter = undefined;
    assert.deepEqual(graphemes('甲𠮷😀e\u0301'), [
      { text: '甲', start: 0, end: 1 },
      { text: '𠮷', start: 1, end: 3 },
      { text: '😀', start: 3, end: 5 },
      { text: 'e', start: 5, end: 6 },
      { text: '\u0301', start: 6, end: 7 },
    ]);
  } finally {
    Intl.Segmenter = original;
  }
});

test('voice classification covers Cantonese and Mandarin locale variants', () => {
  for (const lang of ['zh-HK', 'zh_HK', 'zh-Hant-HK', 'yue', 'yue-HK', 'YUE-hant-hk']) {
    assert.equal(classifyVoice({ lang }), 'yue', lang);
  }
  for (const lang of ['zh-CN', 'zh-TW', 'zh-SG', 'zh-Hans', 'zh-Hant', 'cmn', 'cmn-TW', ' zh ']) {
    assert.equal(classifyVoice({ lang }), 'cmn', lang);
  }
  for (const lang of ['en-HK', 'ja-JP', 'zh-MO', 'zh-x-hk', 'Chinese', '']) {
    assert.equal(classifyVoice({ lang, name: 'Cantonese Mandarin' }), null, lang);
  }
  assert.equal(classifyVoice(null), null);
  assert.equal(classifyVoice({}), null);
  assert.equal(classifyVoice({ lang: 123 }), null);
});

test('known boundary lengths are exact UTF-16 ranges without code-point conversion', () => {
  const text = '甲𠮷😀乙';
  assert.deepEqual(getBoundaryRange(text, { charIndex: 1, charLength: 2 }), {
    start: 1, end: 3, knownLength: true, valid: true,
  });
  assert.deepEqual(getBoundaryRange(text, { charIndex: 3, charLength: 2 }), {
    start: 3, end: 5, knownLength: true, valid: true,
  });
  // The helper reports the actual event even when an engine supplies half a pair.
  assert.deepEqual(getBoundaryRange(text, { charIndex: 1, charLength: 1 }), {
    start: 1, end: 2, knownLength: true, valid: true,
  });
});

test('unknown boundary lengths stay empty cursors instead of invented character ranges', () => {
  for (const charLength of [0, undefined]) {
    assert.deepEqual(getBoundaryRange('𠮷仔', { charIndex: 0, charLength }), {
      start: 0, end: 0, knownLength: false, valid: true,
    });
  }
});

test('invalid boundary indexes and lengths are rejected', () => {
  const invalid = { start: null, end: null, knownLength: false, valid: false };
  for (const charIndex of [-1, 3, 4, 0.5, NaN, Infinity, '0', undefined, null]) {
    assert.deepEqual(getBoundaryRange('你好。', { charIndex, charLength: 0 }), invalid);
  }
  for (const charLength of [-1, 4, 0.5, NaN, Infinity, '1', null]) {
    assert.deepEqual(getBoundaryRange('你好。', { charIndex: 0, charLength }), invalid);
  }
  assert.deepEqual(getBoundaryRange('你好。', { charIndex: 2, charLength: 2 }), invalid);
  assert.deepEqual(getBoundaryRange('', { charIndex: 0 }), invalid);
  assert.deepEqual(getBoundaryRange('你好。', undefined), invalid);
});

test('summary distinguishes single Han from words, emoji, and unknown lengths', () => {
  const text = '甲𠮷😀乙丙';
  assert.deepEqual(summarizeBoundaries(text, [
    { charIndex: 0, charLength: 1 }, // 甲
    { charIndex: 1, charLength: 2 }, // 𠮷 is one Han, two UTF-16 units
    { charIndex: 3, charLength: 2 }, // emoji is one grapheme, not one Han
    { charIndex: 5, charLength: 2 }, // 乙丙 is a multi-character range
    { charIndex: 1, charLength: 0 },
    { charIndex: 5 },
    { charIndex: -1, charLength: 1 },
    { charIndex: 7, charLength: 1 },
  ]), {
    count: 8, knownRanges: 4, unknownLengths: 2, singleHanRanges: 2, multiCharacterRanges: 1,
  });
  assert.deepEqual(summarizeBoundaries(text, []), {
    count: 0, knownRanges: 0, unknownLengths: 0, singleHanRanges: 0, multiCharacterRanges: 0,
  });
});
