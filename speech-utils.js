/**
 * Text and Web Speech helpers. All offsets use JavaScript UTF-16 code units,
 * matching DOM text offsets and SpeechSynthesisEvent.charIndex.
 */

const SENTENCE_END = new Set('。.．！？!?…，,：:；;');
const CLOSING_MARKS = new Set('”’」』）》〉】〕〗〙〛〞）］｝)]}');
const DIGIT = /[0-9０-９]/u;
const SINGLE_HAN = /^\p{Script=Han}\p{Mark}*$/u;
let graphemeSegmenter;

function requireText(text) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string');
  }
}

function isNumericSeparator(text, index) {
  const mark = text[index];
  if (!DIGIT.test(text[index - 1])) return false;
  if (mark === ':' || mark === '：' || mark === '.' || mark === '．') return DIGIT.test(text[index + 1]);
  if (mark !== ',' && mark !== '，') return false;
  // Keep each three-digit group in 1,000,000.50, but split a list like 1,2,3.
  return DIGIT.test(text[index + 1]) && DIGIT.test(text[index + 2])
    && DIGIT.test(text[index + 3]) && !DIGIT.test(text[index + 4]);
}

/**
 * Each tap reads a short clause. Keep punctuation and closing quotes on its
 * left, and preserve the original UTF-16 offsets even across trimmed spaces.
 */
export function splitSentences(text) {
  requireText(text);
  const sentences = [];
  const openQuotes = new Set();
  let start = 0;
  let hasContent = false;
  let pendingBreak = false;

  const append = (end) => {
    let contentStart = start;
    let contentEnd = end;
    while (contentStart < contentEnd && /\s/u.test(text[contentStart])) contentStart += 1;
    while (contentEnd > contentStart && /\s/u.test(text[contentEnd - 1])) contentEnd -= 1;
    if (hasContent) {
      sentences.push({
        id: `s${sentences.length}`,
        text: text.slice(contentStart, contentEnd),
        start: contentStart,
        end: contentEnd,
      });
    }
    start = end;
    hasContent = false;
    pendingBreak = false;
  };

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '\n' || character === '\r' || character === '\u2028' || character === '\u2029') {
      append(index);
      start = index + 1;
      openQuotes.clear();
      continue;
    }
    if (/\s/u.test(character)) continue;

    // Wait for the next clause before cutting, so nested closers and runs of
    // punctuation stay together. A straight quote after a colon can open it.
    if (SENTENCE_END.has(character) && !isNumericSeparator(text, index)) {
      pendingBreak = hasContent;
      continue;
    }
    if (CLOSING_MARKS.has(character)) continue;
    if (character === '"' || character === "'") {
      if (character === "'" && /[a-z]/i.test(text[index - 1] || '') && /[a-z]/i.test(text[index + 1] || '')) continue;
      if (openQuotes.delete(character)) continue;
      openQuotes.add(character);
    }
    if (pendingBreak) append(index);
    if (!/\p{P}/u.test(character)) hasContent = true;
  }
  append(text.length);
  return sentences;
}

/**
 * Segment graphemes when supported. The fallback preserves code points and
 * UTF-16 offsets, but cannot combine all emoji/combining-mark sequences.
 */
export function graphemes(text) {
  requireText(text);
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    graphemeSegmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    return Array.from(graphemeSegmenter.segment(text), ({ segment, index }) => ({
      text: segment,
      start: index,
      end: index + segment.length,
    }));
  }

  let offset = 0;
  return Array.from(text, (character) => {
    const start = offset;
    offset += character.length;
    return { text: character, start, end: offset };
  });
}

/**
 * Classify locale tags only; voice names and localService do not prove dialect.
 * A bare zh is a Mandarin candidate, not confirmation of its spoken variety.
 */
export function classifyVoice(voice) {
  if (!voice || typeof voice.lang !== 'string') return null;
  const locale = voice.lang.trim().replaceAll('_', '-').toLowerCase();
  const parts = locale.split('-');
  const language = parts[0];
  if (language === 'yue') return 'yue';
  if (language === 'cmn') return 'cmn';
  if (language !== 'zh') return null;

  // Ignore private-use subtags rather than treating a private x-hk as a region.
  const privateIndex = parts.indexOf('x');
  const subtags = parts.slice(1, privateIndex === -1 ? undefined : privateIndex);
  if (subtags.includes('hk')) return 'yue';
  if (parts.length === 1 || subtags.some((part) => ['cn', 'tw', 'sg', 'hans', 'hant'].includes(part))) {
    return 'cmn';
  }
  return null;
}

const invalidBoundary = () => ({ start: null, end: null, knownLength: false, valid: false });

/**
 * Return the browser's exact UTF-16 range, without guessing a missing length.
 * For a valid position with unknown/zero length, start === end is a cursor,
 * not a one-character range. charIndex must point inside nonempty text.
 */
export function getBoundaryRange(text, event) {
  requireText(text);
  const start = event?.charIndex;
  const length = event?.charLength;
  if (!Number.isInteger(start) || start < 0 || start >= text.length) return invalidBoundary();
  if (length === undefined || length === 0) {
    return { start, end: start, knownLength: false, valid: true };
  }
  if (!Number.isInteger(length) || length < 0 || length > text.length - start) {
    return invalidBoundary();
  }
  return { start, end: start + length, knownLength: true, valid: true };
}

/**
 * Numeric diagnostics, not a synchronization pass/fail verdict.
 * count includes all received events. Invalid events contribute only to count;
 * knownRanges and unknownLengths count valid events. Single Han and multi-
 * character counts describe known ranges only (graphemes, not UTF-16 units).
 */
export function summarizeBoundaries(text, events) {
  requireText(text);
  const summary = {
    count: 0,
    knownRanges: 0,
    unknownLengths: 0,
    singleHanRanges: 0,
    multiCharacterRanges: 0,
  };

  for (const event of events) {
    summary.count += 1;
    const range = getBoundaryRange(text, event);
    if (!range.valid) continue;
    if (!range.knownLength) {
      summary.unknownLengths += 1;
      continue;
    }
    summary.knownRanges += 1;
    const reportedText = text.slice(range.start, range.end);
    const characters = graphemes(reportedText);
    if (characters.length === 1 && SINGLE_HAN.test(reportedText)) summary.singleHanRanges += 1;
    if (characters.length > 1) summary.multiCharacterRanges += 1;
  }
  return summary;
}
