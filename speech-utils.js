/**
 * Text and Web Speech helpers. All offsets use JavaScript UTF-16 code units,
 * matching DOM text offsets and SpeechSynthesisEvent.charIndex.
 */

const SENTENCE_END = new Set(['。', '！', '？', '!', '?', '…']);
const CLOSING_MARKS = new Set(Array.from('”’」』）》〉】〕〗〙〛〞）］｝)]}\"\''));
const SINGLE_HAN = /^\p{Script=Han}\p{Mark}*$/u;

function requireText(text) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string');
  }
}

/**
 * Split on Chinese sentence punctuation, !, ?, ellipses, or line breaks.
 * Whitespace around a sentence is excluded; offsets still refer to the input.
 * Adjacent closing quotation/bracket marks belong to the preceding sentence.
 * This deliberately does not depend on locale-specific sentence segmenters.
 */
export function splitSentences(text) {
  requireText(text);
  const sentences = [];
  let start = 0;

  const append = (end) => {
    let contentStart = start;
    let contentEnd = end;
    while (contentStart < contentEnd && /\s/u.test(text[contentStart])) contentStart += 1;
    while (contentEnd > contentStart && /\s/u.test(text[contentEnd - 1])) contentEnd -= 1;
    if (contentStart < contentEnd) {
      sentences.push({
        id: `s${sentences.length}`,
        text: text.slice(contentStart, contentEnd),
        start: contentStart,
        end: contentEnd,
      });
    }
    start = end;
  };

  let index = 0;
  while (index < text.length) {
    const character = text[index];
    if (character === '\n' || character === '\r' || character === '\u2028' || character === '\u2029') {
      append(index);
      index += character === '\r' && text[index + 1] === '\n' ? 2 : 1;
      start = index;
      continue;
    }

    if (SENTENCE_END.has(character)) {
      let end = index + 1;
      while (end < text.length && (SENTENCE_END.has(text[end]) || CLOSING_MARKS.has(text[end]))) {
        end += 1;
      }
      append(end);
      index = end;
      continue;
    }
    index += 1;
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
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    return Array.from(segmenter.segment(text), ({ segment, index }) => ({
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
