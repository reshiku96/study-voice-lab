import { splitSentences, graphemes, classifyVoice, getBoundaryRange } from './speech-utils.js';

const LANGUAGES = { yue: '廣東話', cmn: '普通話' };
const clamp = (number, low, high) => Math.max(low, Math.min(high, number));
const noop = () => {};

export function voiceKey(voice) {
  return JSON.stringify([voice.voiceURI, voice.name, voice.lang, voice.localService]);
}

export function localVoices(voices, language) {
  return Array.from(voices || []).filter((voice) => voice.localService === true && classifyVoice(voice) === language);
}

export function chooseLocalVoice(voices, language, preferred) {
  const choices = localVoices(voices, language);
  const chosen = choices.find((voice) => voiceKey(voice) === preferred || voice.voiceURI === preferred);
  return chosen || (language === 'cmn' && choices.find((voice) => /[-_]cn$/i.test(voice.lang)))
    || choices.find((voice) => voice.default) || choices[0] || null;
}

/** A local-voice reader. Offsets always refer to the unchanged UTF-16 source. */
export class ReaderController {
  constructor(root, options = {}) {
    if (!root?.querySelector) throw new TypeError('Reader root is required');
    this.root = root;
    this.reader = root.querySelector('[data-reader-text]');
    if (!this.reader) throw new TypeError('Reader text container is required');
    this.document = root.ownerDocument || globalThis.document;
    this.environment = options.environment || this.document?.defaultView || globalThis;
    this.synth = this.environment.speechSynthesis;
    this.Utterance = this.environment.SpeechSynthesisUtterance;
    this.onPosition = options.onPosition || noop;
    this.onStatus = options.onStatus || noop;
    this.onLanguage = options.onLanguage || noop;
    this.onFontSize = options.onFontSize || noop;
    this.preferences = { language: 'yue', rate: 0.8, fontSize: 29, preferredVoices: {} };
    this.book = null;
    this.opened = false;
    this.page = 0;
    this.count = 1;
    this.anchor = 0;
    this.stride = 0;
    this.layout = 'columns';
    this.pageTops = [0];
    this.offsets = [];
    this.lines = [];
    this.active = null;
    this.highlighted = [];
    this.cursor = null;
    this.frame = null;
    this.pointer = null;
    this.suppressClick = false;
    this.message = '';
    this.handlers = [];
    this.listen(this.reader, 'pointerdown', (event) => this.pointerDown(event));
    this.listen(this.reader, 'pointermove', (event) => this.pointerMove(event));
    this.listen(this.reader, 'pointerup', (event) => this.pointerUp(event));
    this.listen(this.reader, 'pointercancel', () => { this.pointer = null; this.suppressClick = true; });
    this.listen(this.environment, 'resize', () => this.reflow());
    this.listen(this.environment, 'orientationchange', () => this.reflow());
    this.listen(this.environment.visualViewport, 'resize', () => this.reflow());
    this.listen(this.environment, 'pagehide', () => { if (this.opened) this.stop(); });
    this.listen(this.document, 'visibilitychange', () => { if (this.document.hidden && this.opened) this.stop(); });
    this.listen(this.environment, 'keydown', (event) => {
      if (!this.opened || event.altKey || event.metaKey || event.ctrlKey || event.defaultPrevented) return;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target?.tagName) || event.target?.isContentEditable) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        this.turnPage(event.key === 'ArrowRight' ? 1 : -1);
      } else if (event.key === 'Escape') this.stop();
    });
    this.listen(this.synth, 'voiceschanged', () => {
      if (!this.opened) return;
      if (this.active && !this.voice()) this.stop();
      this.emit(this.hint());
    });
    if (this.environment.ResizeObserver) {
      this.resizeObserver = new this.environment.ResizeObserver(() => this.reflow());
      this.resizeObserver.observe(this.reader.parentNode || this.reader);
    }
    this.document.fonts?.ready.then(() => this.reflow()).catch(noop);
  }

  listen(target, type, handler) {
    target?.addEventListener?.(type, handler);
    this.handlers.push([target, type, handler]);
  }

  voice() {
    let voices = [];
    try { voices = this.synth?.getVoices() || []; } catch { /* A later voiceschanged event can retry. */ }
    return chooseLocalVoice(voices, this.preferences.language, this.preferences.preferredVoices[this.preferences.language]);
  }

  hint() {
    if (!this.synth || !this.Utterance) return '這個瀏覽器沒有提供朗讀功能，請用 iPad Safari 開啟。';
    return this.voice() ? '點任何字，聽它所在的小句。'
      : '未找到本機' + LANGUAGES[this.preferences.language] + '聲線，請到設定選擇或下載聲線。';
  }

  getState() {
    return { page: this.page, count: this.count, anchor: this.anchor, speaking: Boolean(this.active),
      language: this.preferences.language, voiceMissing: !this.voice(), open: this.opened, bookId: this.book?.id || null };
  }

  emit(message = this.message) {
    this.message = message;
    this.onStatus(message, this.getState());
  }

  open(book, preferences = {}) {
    if (!book || typeof book.text !== 'string') throw new TypeError('A book with text is required');
    this.stop(false);
    this.book = book;
    this.opened = true;
    this.page = 0;
    this.count = 1;
    this.anchor = clamp(Number.isInteger(preferences.anchor) ? preferences.anchor : Number.isInteger(book.anchor) ? book.anchor : 0, 0, book.text.length);
    this.updatePreferences(preferences);
    this.lines = [];
    const children = [];
    let offset = 0;
    const gap = (end) => {
      if (offset >= end) return;
      const element = this.document.createElement('span');
      element.className = 'text-gap';
      element.textContent = book.text.slice(offset, end);
      children.push(element);
    };
    for (const sentence of splitSentences(book.text)) {
      gap(sentence.start);
      const line = this.createLine(sentence, this.lines.length);
      children.push(line.element);
      this.lines.push(line);
      offset = sentence.end;
    }
    gap(book.text.length);
    this.reader.replaceChildren(...children);
    this.reader.scrollLeft = this.reader.scrollTop = 0;
    this.emit(this.hint());
    this.reflow();
    return this.getState();
  }

  createLine(sentence, number) {
    const element = this.document.createElement('span');
    element.className = 'sentence';
    element.dataset.sentence = sentence.id;
    element.setAttribute('role', 'button');
    element.tabIndex = 0;
    element.setAttribute('aria-label', '朗讀第 ' + (number + 1) + ' 句，' + sentence.text);
    const line = { sentence, element, letters: [], byOffset: [], firstPage: 0, lastPage: 0 };
    for (const letter of graphemes(sentence.text)) {
      const span = this.document.createElement('span');
      span.className = 'letter character';
      span.dataset.offset = String(sentence.start + letter.start);
      span.textContent = letter.text;
      span.setAttribute('aria-hidden', 'true');
      element.append(span);
      for (let i = letter.start; i < letter.end; i++) line.byOffset[i] = line.letters.length;
      line.letters.push({ ...letter, span, page: 0 });
    }
    element.addEventListener('keydown', (event) => {
      if (!['Enter', ' '].includes(event.key)) return;
      event.preventDefault();
      if (!event.repeat) this.speakLine(line);
    });
    element.addEventListener('click', (event) => {
      if (this.suppressClick && event.detail !== 0) { this.suppressClick = false; return; }
      if (this.environment.getSelection?.()?.toString()) return;
      if (event.target?.classList?.contains('letter') && !event.target.textContent.trim()) return;
      this.speakLine(line);
    });
    return line;
  }

  updatePreferences(preferences) {
    const old = this.preferences;
    this.preferences = {
      language: ['yue', 'cmn'].includes(preferences.language) ? preferences.language : old.language,
      rate: Number.isFinite(preferences.rate) ? clamp(preferences.rate, 0.5, 1.1) : old.rate,
      fontSize: Number.isFinite(preferences.fontSize) ? clamp(preferences.fontSize, 23, 43) : old.fontSize,
      preferredVoices: preferences.preferredVoices && typeof preferences.preferredVoices === 'object'
        ? { ...preferences.preferredVoices } : old.preferredVoices,
    };
    this.root.style.setProperty('--reader-size', this.preferences.fontSize + 'px');
  }

  setPreferences(preferences = {}) {
    const old = this.preferences;
    this.stop(false);
    this.updatePreferences(preferences);
    if (old.language !== this.preferences.language) this.onLanguage(this.preferences.language);
    if (old.fontSize !== this.preferences.fontSize) this.onFontSize(this.preferences.fontSize);
    if (this.opened) { this.reflow(); this.emit(this.hint()); }
    return this.getState();
  }

  reflow() {
    if (!this.opened || this.frame !== null) return;
    const request = this.environment.requestAnimationFrame?.bind(this.environment) || ((callback) => this.environment.setTimeout(callback, 0));
    this.frame = request(() => {
      this.frame = null;
      if (!this.opened || !this.reader.clientWidth) return;
      // Give multi-column layout a definite height, including in a flex item.
      // A percentage height can otherwise leave the article flowing downwards.
      const area = this.reader.parentNode;
      const areaStyle = area && this.environment.getComputedStyle?.(area);
      const height = area?.clientHeight - (parseFloat(areaStyle?.paddingTop) || 0)
        - (parseFloat(areaStyle?.paddingBottom) || 0);
      if (height > 0) this.reader.style.height = Math.floor(height) + 'px';
      this.layout = this.reader.dataset.layout = 'columns';
      this.reader.scrollLeft = this.reader.scrollTop = 0;
      const box = this.reader.getBoundingClientRect();
      const style = this.environment.getComputedStyle?.(this.reader);
      const columnGap = parseFloat(style?.columnGap) || 0;
      this.stride = box.width + columnGap;
      if (!this.stride) return;
      let measured = this.measureLetters(box);
      const heightAvailable = this.reader.clientHeight || box.height;
      const glyphPages = measured.reduce((count, item) => Math.max(count,
        Math.floor((item.left + columnGap / 2) / this.stride) + 1), 1);
      this.count = Math.max(glyphPages, Math.ceil((this.reader.scrollWidth + columnGap - 1) / this.stride), 1);
      // Some engines report one scrollable column even when glyph geometry
      // extends beyond it. Confirm that the final column can actually be shown.
      const lastColumn = (this.count - 1) * this.stride;
      this.reader.scrollLeft = lastColumn;
      const unreachable = Math.abs(this.reader.scrollLeft - lastColumn) > 2;
      this.reader.scrollLeft = this.reader.scrollTop = 0;
      const verticalOverflow = measured.some((item) => item.bottom > heightAvailable + 2 || item.top < -2);
      this.pageTops = [0];
      if (verticalOverflow || unreachable) {
        this.layout = this.reader.dataset.layout = 'vertical';
        this.reader.style.setProperty('--reader-page-height', heightAvailable + 'px');
        measured = this.measureLetters(this.reader.getBoundingClientRect());
        this.paginateRows(measured, heightAvailable);
      } else {
        for (const item of measured) item.letter.page = Math.max(0, Math.floor((item.left + columnGap / 2) / this.stride));
      }
      this.offsets = [];
      const anchor = this.active?.boundaryAnchor ?? this.anchor;
      let target = 0;
      for (const line of this.lines) {
        for (const letter of line.letters) {
          const offset = line.sentence.start + letter.start;
          this.offsets[letter.page] ??= offset;
          if (offset <= anchor) target = letter.page;
        }
        line.firstPage = line.letters[0]?.page || 0;
        line.lastPage = line.letters[line.letters.length - 1]?.page || line.firstPage;
      }
      this.showPage(target, false);
    });
  }

  measureLetters(box) {
    const result = [];
    for (const line of this.lines) {
      for (const letter of line.letters) {
        const rect = letter.span.getBoundingClientRect();
        result.push({ letter, left: rect.left - box.left, top: rect.top - box.top,
          bottom: (rect.bottom ?? rect.top + rect.height) - box.top });
      }
    }
    return result;
  }

  paginateRows(measured, height) {
    // Use complete rendered rows so a page turn never drops the line that
    // straddles an arbitrary multiple of the viewport height.
    const rows = [];
    for (const item of measured) {
      let row = rows[rows.length - 1];
      if (!row || item.top >= row.bottom - 1) {
        row = { top: item.top, bottom: item.bottom, items: [] };
        rows.push(row);
      }
      row.top = Math.min(row.top, item.top);
      row.bottom = Math.max(row.bottom, item.bottom);
      row.items.push(item);
    }
    let page = 0;
    for (const row of rows) {
      if (row.bottom > this.pageTops[page] + height + 1 && row.top > this.pageTops[page] + 1) {
        this.pageTops.push(Math.max(0, Math.floor(row.top)));
        page += 1;
      }
      for (const item of row.items) item.letter.page = page;
    }
    this.count = this.pageTops.length;
  }

  showPage(page, remember = true) {
    this.page = clamp(page, 0, this.count - 1);
    this.reader.scrollLeft = this.layout === 'vertical' ? 0 : this.page * this.stride;
    this.reader.scrollTop = this.layout === 'vertical' ? this.pageTops[this.page] : 0;
    const nextTop = this.pageTops[this.page + 1];
    const clip = this.layout === 'vertical' && nextTop !== undefined
      ? Math.max(0, this.reader.clientHeight - (nextTop - this.pageTops[this.page])) : 0;
    this.reader.style.setProperty('--reader-page-clip', clip + 'px');
    if (remember) {
      this.anchor = this.offsets[this.page] ?? this.anchor;
      this.onPosition(this.anchor);
    }
    for (const line of this.lines) line.element.tabIndex = line.firstPage <= this.page && line.lastPage >= this.page ? 0 : -1;
    this.emit();
  }

  turnPage(delta) {
    if (!this.opened || !Number.isFinite(delta) || !delta) return;
    const target = clamp(this.page + Math.sign(delta), 0, this.count - 1);
    if (target === this.page) return;
    this.stop(false);
    this.message = '點任何字，聽它所在的小句。';
    this.showPage(target);
  }

  follow(letter) {
    if (letter && Number.isInteger(letter.page) && letter.page !== this.page) this.showPage(letter.page);
  }

  clearHighlight() {
    for (const span of this.highlighted) span.classList.remove('reported', 'partial');
    this.highlighted = [];
    this.cursor?.classList.remove('cursor');
    this.cursor = null;
  }

  clearSpeaking() {
    this.clearHighlight();
    for (const line of this.lines) line.element.classList.remove('speaking');
  }

  renderBoundary(line, event) {
    const range = getBoundaryRange(line.sentence.text, event);
    if (!range.valid) return false;
    // Reflow follows the actual reported speech position without replacing the
    // saved page anchor used after speech has ended.
    if (this.active?.line === line) this.active.boundaryAnchor = line.sentence.start + range.start;
    const first = line.byOffset[range.start];
    this.follow(line.letters[first]);
    this.clearHighlight();
    if (!range.knownLength) {
      this.cursor = line.letters[first].span;
      this.cursor.classList.add('cursor');
      return true;
    }
    const last = line.byOffset[range.end - 1];
    for (let i = first; i <= last; i++) {
      const letter = line.letters[i];
      letter.span.classList.add(letter.start >= range.start && letter.end <= range.end ? 'reported' : 'partial');
      this.highlighted.push(letter.span);
    }
    return true;
  }

  speakLine(line) {
    if (!this.opened || !this.lines.includes(line)) return;
    this.stop(false);
    const voice = this.voice();
    if (!voice || !this.synth || !this.Utterance) { this.emit(this.hint()); return; }
    const utterance = new this.Utterance(line.sentence.text);
    utterance.voice = voice;
    utterance.lang = voice.lang;
    utterance.rate = this.preferences.rate;
    const current = { line, utterance, boundaries: 0, boundaryAnchor: null, timer: null };
    this.active = current;
    const isCurrent = () => this.active === current && this.opened;
    const clearTimer = () => { if (current.timer !== null) this.environment.clearTimeout?.(current.timer); current.timer = null; };
    utterance.onstart = () => {
      if (!isCurrent()) return;
      clearTimer();
      this.emit('正在朗讀這一小句。');
    };
    utterance.onboundary = (event) => {
      if (!isCurrent()) return;
      if (!this.renderBoundary(line, event)) return;
      current.boundaries += 1;
      clearTimer();
      if (current.boundaries === 1) this.emit('正在朗讀這一小句。');
    };
    const finish = (error) => {
      if (!isCurrent()) return;
      clearTimer();
      this.active = null;
      this.clearSpeaking();
      this.emit(error ? '未能朗讀，請再點一次，或到設定重新選擇本機聲線。' : '已讀完，點字可以再聽。');
    };
    utterance.onend = () => finish();
    utterance.onerror = (event) => finish(event?.error || 'speech-error');
    this.follow(line.letters[0]);
    line.element.classList.add('speaking');
    this.emit('正在準備朗讀…');
    current.timer = this.environment.setTimeout?.(() => {
      if (isCurrent()) this.emit('裝置尚未開始朗讀，請按停止後再點一次。');
    }, 8000) ?? null;
    // Keep speak in the user gesture, with the explicit local voice and locale.
    try { this.synth.speak(utterance); } catch { finish('speak-threw'); }
  }

  stop(announce = true) {
    const current = this.active;
    this.active = null;
    if (current) {
      if (current.timer !== null) this.environment.clearTimeout?.(current.timer);
      try { this.synth.cancel(); } catch { /* The active token is already invalidated. */ }
    }
    this.clearSpeaking();
    if (announce && this.opened) this.emit('已停止，點字可以再聽。');
  }

  pointerDown(event) {
    if (event.isPrimary === false) { this.pointer = null; this.suppressClick = true; return; }
    this.suppressClick = false;
    this.pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
  }

  pointerMove(event) {
    if (this.pointer?.id === event.pointerId && Math.hypot(event.clientX - this.pointer.x, event.clientY - this.pointer.y) > 12) this.pointer.moved = true;
  }

  pointerUp(event) {
    const pointer = this.pointer;
    if (!pointer || pointer.id !== event.pointerId) return;
    const dx = event.clientX - pointer.x, dy = event.clientY - pointer.y;
    this.suppressClick = pointer.moved || Math.hypot(dx, dy) > 12;
    this.pointer = null;
    if (Math.abs(dx) > 42 && Math.abs(dx) > 1.4 * Math.abs(dy)) this.turnPage(dx < 0 ? 1 : -1);
  }

  close() {
    if (this.opened) this.onPosition(this.anchor);
    this.stop(false);
    this.opened = false;
    this.pointer = null;
    this.emit('');
  }

  destroy() {
    this.close();
    this.resizeObserver?.disconnect();
    for (const [target, type, handler] of this.handlers) target?.removeEventListener?.(type, handler);
    this.handlers = [];
    if (this.frame !== null) this.environment.cancelAnimationFrame?.(this.frame);
    this.frame = null;
  }
}
