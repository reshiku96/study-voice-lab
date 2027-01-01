// Keep the reviewed list small. A general Japanese or Chinese conversion can
// change the meaning of names and words in a lesson.
const REVIEWED_VARIANTS = new Map([['撃', '擊']]);
const VARIATION_SELECTOR = /^[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]$/u;

function addChange(changes, kind, before, after) {
  const key = JSON.stringify([kind, before, after]);
  const existing = changes.get(key);
  if (existing) {
    existing.count += 1;
  } else {
    changes.set(key, { kind, before, after, count: 1 });
  }
}

function describeNfcChanges(original, normalized, changes) {
  if (original === normalized) return;
  // Segment only for the preview. The result always uses whole-string NFC,
  // including on browsers that do not provide Intl.Segmenter.
  if (typeof globalThis.Intl?.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    const segments = [];
    let reconstructed = '';
    for (const { segment } of segmenter.segment(original)) {
      const after = segment.normalize('NFC');
      reconstructed += after;
      if (segment !== after) segments.push([segment, after]);
    }
    if (reconstructed === normalized) {
      for (const [before, after] of segments) addChange(changes, 'nfc', before, after);
      return;
    }
  }
  addChange(changes, 'nfc', original, normalized);
}

/**
 * Prepare an optional lesson-text preview without changing the source.
 *
 * Each change is { kind, before, after, count }. Variant counts refer to
 * replaced characters. NFC counts refer to changed grapheme clusters, or
 * one whole-text change when grapheme segmentation is unavailable.
 *
 * Variant sequences are left intact. Character cleanup cannot guarantee
 * that a device voice pronounces every character.
 */
export function normalizeLessonText(text) {
  if (typeof text !== 'string') throw new TypeError('Lesson text must be a string.');
  const nfc = text.normalize('NFC');
  const changes = new Map();
  describeNfcChanges(text, nfc, changes);

  const points = Array.from(nfc);
  const output = [];
  for (let index = 0; index < points.length; index += 1) {
    const before = points[index];
    const after = REVIEWED_VARIANTS.get(before);
    if (after && !VARIATION_SELECTOR.test(points[index + 1] || '')) {
      output.push(after);
      addChange(changes, 'variant', before, after);
    } else {
      output.push(before);
    }
  }

  return { original: text, normalized: output.join(''), changes: [...changes.values()] };
}
