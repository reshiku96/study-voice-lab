import test from 'node:test';
import assert from 'node:assert/strict';
import { ReaderController, voiceKey, localVoices, chooseLocalVoice } from '../reader.js';

// This fixture tests controller behavior. Safari audio and layout need a device.
const cantonese = { name: 'Local Cantonese', lang: 'yue-HK', voiceURI: 'local-yue', localService: true };
const mandarin = { name: 'Local Mandarin', lang: 'zh-CN', voiceURI: 'local-cmn', localService: true };
const taiwan = { name: 'Taiwan Mandarin', lang: 'zh-TW', voiceURI: 'local-tw', localService: true, default: true };
const remote = { name: 'Remote', lang: 'yue-HK', voiceURI: 'remote', localService: false, default: true };

class EventTarget {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(handler);
  }
  removeEventListener(type, handler) { this.listeners.get(type)?.delete(handler); }
  dispatchEvent(event) {
    event.target ??= this;
    event.preventDefault ??= () => { event.defaultPrevented = true; };
    for (const handler of this.listeners.get(event.type) || []) handler(event);
    if (event.bubbles && !event.defaultPrevented) this.parentNode?.dispatchEvent(event);
  }
}

class Element extends EventTarget {
  constructor(tagName, document) {
    super(); this.tagName = tagName.toUpperCase(); this.ownerDocument = document; this.children = [];
    this.parentNode = null; this.dataset = {}; this.attributes = new Map(); this.className = ''; this._text = '';
    this.style = { setProperty: (key, value) => this.styles.set(key, value) }; this.styles = new Map();
    this.scrollLeft = 0; this.scrollTop = 0; this.clientWidth = 300;
    const classes = () => new Set(this.className.split(/\s+/).filter(Boolean));
    this.classList = {
      contains: (name) => classes().has(name),
      add: (...names) => { this.className = [...new Set([...classes(), ...names])].join(' '); },
      remove: (...names) => { this.className = [...classes()].filter((name) => !names.includes(name)).join(' '); },
    };
  }
  get textContent() { return this._text + this.children.map((child) => child.textContent).join(''); }
  set textContent(value) { this._text = String(value); this.replaceChildren(); }
  append(...children) { for (const child of children) { child.parentNode = this; this.children.push(child); } }
  replaceChildren(...children) { for (const child of this.children) child.parentNode = null; this.children = []; this.append(...children); }
  setAttribute(key, value) { this.attributes.set(key, String(value)); }
  getAttribute(key) { return this.attributes.get(key); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) {
    const found = [], matches = (e) => selector === '[data-reader-text]' ? e.isReader : selector.startsWith('.') ? e.classList.contains(selector.slice(1)) : e.tagName === selector.toUpperCase();
    const visit = (node) => { for (const child of node.children) { if (matches(child)) found.push(child); visit(child); } };
    visit(this); return found;
  }
  click(detail = 1) { this.dispatchEvent({ type: 'click', bubbles: true, detail }); }
  get scrollWidth() {
    if (!this.isReader) return this.clientWidth;
    const pages = Math.max(1, Math.ceil(this.textContent.length / this.ownerDocument.charactersPerPage));
    return pages * 340 - 40;
  }
  getBoundingClientRect() {
    if (!this.classList.contains('letter')) return { width: 300, height: 200, left: 0, top: 0 };
    const offset = Number(this.dataset.offset);
    const reader = this.ownerDocument.reader;
    return { width: 20, height: 30, left: Math.floor(offset / this.ownerDocument.charactersPerPage) * 340 - reader.scrollLeft, top: 0 };
  }
}

function fixture({ voices = [remote, cantonese, mandarin, taiwan], charsPerPage = 15 } = {}) {
  const frames = [], timers = new Map(), spoken = [], statuses = [], positions = [], languageChanges = [], fontChanges = [];
  let token = 0, cancellations = 0, selectedText = '';
  const environment = new EventTarget(), document = new EventTarget();
  document.defaultView = environment; document.charactersPerPage = charsPerPage;
  document.createElement = (tag) => new Element(tag, document);
  document.hidden = false;
  environment.speechSynthesis = new EventTarget();
  environment.speechSynthesis.getVoices = () => voices;
  environment.speechSynthesis.speak = (utterance) => spoken.push(utterance);
  environment.speechSynthesis.cancel = () => { cancellations += 1; };
  environment.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  environment.requestAnimationFrame = (callback) => { frames.push(callback); return frames.length; };
  environment.cancelAnimationFrame = () => {};
  environment.getComputedStyle = () => ({ columnGap: '40px' });
  environment.setTimeout = (callback) => { const id = ++token; timers.set(id, callback); return id; };
  environment.clearTimeout = (id) => timers.delete(id);
  environment.getSelection = () => ({ toString: () => selectedText });
  environment.visualViewport = new EventTarget();
  const observed = [];
  environment.ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe(target) { observed.push(target); }
    disconnect() { this.disconnected = true; }
  };
  const root = new Element('section', document), reader = new Element('div', document);
  reader.isReader = true; document.reader = reader; root.append(reader);
  const controller = new ReaderController(root, {
    onStatus: (message, state) => statuses.push({ message, state }), onPosition: (anchor) => positions.push(anchor),
    onLanguage: (value) => languageChanges.push(value), onFontSize: (value) => fontChanges.push(value),
  });
  const flush = () => { while (frames.length) frames.shift()(); };
  return { controller, root, reader, environment, document, spoken, statuses, positions, timers, languageChanges, fontChanges, observed,
    get cancelled() { return cancellations; }, set voices(value) { voices = value; },
    open(text, prefs = {}) { controller.open({ id: 'book-1', text }, prefs); flush(); }, flush,
    click(i, letter = 0) { controller.lines[i].letters[letter].span.click(); },
    selection(value) { selectedText = value; },
  };
}

function verticalFixture({ height = 100, rowCapacity = 5 } = {}) {
  const app = fixture();
  app.document.rowCapacity = rowCapacity;
  app.document.viewportHeight = height;
  app.root.clientHeight = height;
  app.reader.clientHeight = height;
  const viewport = () => ({ width: 300, height: app.document.viewportHeight,
    left: 0, top: 0, right: 300, bottom: app.document.viewportHeight });
  app.root.getBoundingClientRect = app.reader.getBoundingClientRect = viewport;
  app.environment.getComputedStyle = () => ({ columnGap: '40px', paddingTop: '0px', paddingBottom: '0px' });
  Object.defineProperty(app.reader, 'scrollWidth', { get: () => 300 });
  app.openVertical = (text, preferences = {}) => {
    app.controller.open({ id: 'vertical-book', text }, preferences);
    for (const line of app.controller.lines) {
      for (const letter of line.letters) {
        letter.span.getBoundingClientRect = () => {
          const offset = Number(letter.span.dataset.offset);
          const top = Math.floor(offset / app.document.rowCapacity) * 40 - app.reader.scrollTop;
          const left = offset % app.document.rowCapacity * 20 - app.reader.scrollLeft;
          return { left, top, width: 20, height: 30, right: left + 20, bottom: top + 30 };
        };
      }
    }
    app.flush();
  };
  return app;
}

test('glyph positions preserve pages when scrollWidth reports one viewport', () => {
  const app = fixture({ charsPerPage: 5 });
  Object.defineProperty(app.reader, 'scrollWidth', { get: () => app.reader.clientWidth });
  const text = '一二三四五六七八九十甲乙丙丁戊。';
  app.open(text);
  assert.equal(app.reader.textContent, text);
  assert.equal(app.controller.getState().count, 4);
  app.controller.turnPage(1); app.controller.turnPage(1); app.controller.turnPage(1);
  assert.equal(app.controller.getState().page, 3);
  assert.equal(app.spoken.length, 0);
});

test('vertical overflow falls back to complete rows and reaches the final glyph', () => {
  const app = verticalFixture();
  const text = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰。';
  app.openVertical(text);
  assert.equal(app.reader.textContent, text);
  assert.equal(app.controller.layout, 'vertical');
  assert.equal(app.reader.dataset.layout, 'vertical');
  assert.deepEqual(app.controller.pageTops, [0, 80, 160]);
  assert.equal(app.reader.styles.get('--reader-page-clip'), '20px');
  while (app.controller.page < app.controller.count - 1) app.controller.turnPage(1);
  const lines = app.controller.lines, lastLine = lines[lines.length - 1];
  const last = lastLine.letters[lastLine.letters.length - 1];
  const rect = last.span.getBoundingClientRect();
  assert.ok(rect.top >= 0);
  assert.ok(rect.bottom <= app.document.viewportHeight);
  assert.ok(app.reader.scrollTop > 0);
  assert.equal(app.reader.styles.get('--reader-page-clip'), '0px');
  assert.equal(app.spoken.length, 0);
});

test('vertical reflow preserves anchors after font, orientation and viewport height changes', () => {
  const app = verticalFixture();
  app.openVertical('一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰。', { anchor: 16 });
  const anchor = app.controller.anchor, initialCount = app.controller.count;
  app.document.rowCapacity = 3;
  app.controller.setPreferences({ fontSize: 43 }); app.flush();
  assert.equal(app.controller.anchor, anchor);
  assert.ok(app.controller.count > initialCount);
  app.document.viewportHeight = app.root.clientHeight = app.reader.clientHeight = 60;
  app.environment.visualViewport.dispatchEvent({ type: 'resize' }); app.flush();
  const letter = app.controller.lines[0].letters.find(item => Number(item.span.dataset.offset) === anchor);
  const rect = letter.span.getBoundingClientRect();
  assert.equal(app.controller.anchor, anchor);
  assert.ok(rect.top >= 0 && rect.bottom <= 60);
  assert.equal(app.reader.style.height, '60px');
  assert.equal(app.spoken.length, 0);
});

test('speech boundaries follow the correct vertical page with UTF-16 offsets', () => {
  const app = verticalFixture();
  app.openVertical('𠮷仔一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰。');
  app.click(0);
  app.spoken[0].onboundary({ charIndex: 20, charLength: 1 });
  const highlighted = app.reader.querySelector('.reported'), rect = highlighted.getBoundingClientRect();
  assert.ok(app.controller.page > 0 && app.reader.scrollTop > 0);
  assert.ok(rect.top >= 0 && rect.bottom <= app.document.viewportHeight);
  assert.equal(highlighted.textContent, '辛');
  assert.equal(app.controller.getState().speaking, true);
});

test('reader height is measured from the parent content box and the parent is observed', () => {
  const app = fixture();
  app.root.clientHeight = 240;
  app.environment.getComputedStyle = (element) => element === app.root
    ? { paddingTop: '10px', paddingBottom: '6px' } : { columnGap: '40px' };
  app.open('文章不應被裁切。');
  assert.equal(app.reader.style.height, '224px');
  assert.deepEqual(app.observed, [app.root]);
});

test('a blocked last-column scroll uses vertical pages and can later return to columns', () => {
  const app = verticalFixture();
  const text = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰。';
  let blocked = true, left = 0;
  Object.defineProperty(app.reader, 'scrollLeft', { get: () => left, set: value => { left = blocked ? 0 : value; } });
  app.controller.open({ id: 'reachability', text });
  for (const line of app.controller.lines) for (const letter of line.letters) {
    letter.span.getBoundingClientRect = () => {
      const offset = Number(letter.span.dataset.offset), vertical = app.reader.dataset.layout === 'vertical';
      const top = (vertical ? Math.floor(offset / 5) * 40 : 0) - app.reader.scrollTop;
      const x = (vertical ? offset % 5 * 20 : Math.floor(offset / 5) * 340) - app.reader.scrollLeft;
      return { left: x, top, width: 20, height: 30 };
    };
  }
  app.flush();
  assert.equal(app.controller.layout, 'vertical');
  assert.equal(app.controller.count, 3);
  app.controller.turnPage(1);
  const anchor = app.controller.anchor;
  blocked = false;
  app.environment.dispatchEvent({ type: 'orientationchange' }); app.flush();
  assert.equal(app.controller.layout, 'columns');
  assert.equal(app.controller.count, 6);
  assert.equal(app.controller.anchor, anchor);
  assert.equal(app.reader.scrollTop, 0);
  assert.equal(app.spoken.length, 0);
});

test('voice choice strictly requires the selected dialect and a confirmed local voice', () => {
  assert.deepEqual(localVoices([remote, cantonese, mandarin], 'yue'), [cantonese]);
  assert.equal(chooseLocalVoice([remote], 'yue'), null);
  assert.equal(chooseLocalVoice([cantonese, mandarin, taiwan], 'cmn'), mandarin);
  assert.equal(chooseLocalVoice([mandarin, taiwan], 'cmn', voiceKey(taiwan)), taiwan);
  assert.equal(chooseLocalVoice([mandarin, taiwan], 'cmn', taiwan.voiceURI), taiwan);
  assert.equal(chooseLocalVoice([remote, cantonese], 'yue', voiceKey(remote)), cantonese);
});

test('opening preserves literal paragraphs and gaps without speech or a 2000-character cut', () => {
  const app = fixture();
  const text = '  今天， 我出門了。\n\n？！\n　<b>小明</b> & 小美。  ' + '文字'.repeat(1500);
  app.open(text);
  assert.equal(app.reader.textContent, text);
  assert.equal(app.reader.querySelector('b'), null);
  assert.ok(app.reader.querySelectorAll('.text-gap').some((gap) => gap.textContent.includes('？！')));
  assert.equal(app.spoken.length, 0);
  assert.ok(app.controller.getState().count > 1);
});

test('a character tap speaks its whole short clause and selects the explicit local voice', () => {
  const app = fixture(); app.open('今天, 我去公園玩耍時, 遇到了小明。');
  app.click(1, 4);
  assert.equal(app.spoken.length, 1);
  assert.equal(app.spoken[0].text, '我去公園玩耍時,');
  assert.equal(app.spoken[0].voice, cantonese);
  assert.equal(app.spoken[0].lang, 'yue-HK');
  assert.equal(app.spoken[0].rate, 0.8);
  assert.equal(app.controller.getState().speaking, true);
  assert.equal(app.reader.querySelectorAll('.reported').length, 0);
  app.spoken[0].onend();
  assert.equal(app.controller.getState().speaking, false);
  assert.equal(app.reader.querySelector('.speaking'), null);
  assert.equal(app.spoken.length, 1);
});

test('a new tap invalidates every late callback of the preceding request', () => {
  const app = fixture(); app.open('第一句。第二句。'); app.click(0);
  const first = app.spoken[0];
  app.click(1); const second = app.spoken[1];
  assert.equal(app.cancelled, 1);
  second.onstart(); second.onboundary({ charIndex: 1, charLength: 1 });
  const message = app.statuses.at(-1).message;
  first.onstart(); first.onboundary({ charIndex: 0, charLength: 4 }); first.onend(); first.onerror({ error: 'late-error' });
  assert.equal(app.controller.active.utterance, second);
  assert.equal(app.reader.querySelector('.reported').textContent, '二');
  assert.equal(app.statuses.at(-1).message, message);
});

test('UTF-16 and partial-grapheme boundaries retain their true reported scope', () => {
  const app = fixture(); app.open('𠮷仔笑了。'); app.click(0); const utterance = app.spoken[0];
  utterance.onboundary({ charIndex: 3, charLength: 1 });
  assert.equal(app.reader.querySelector('.reported').textContent, '笑');
  utterance.onboundary({ charIndex: 1, charLength: 1 });
  assert.equal(app.reader.querySelector('.partial').textContent, '𠮷');
  assert.equal(app.reader.querySelector('.reported'), null);
  utterance.onboundary({ charIndex: 2, charLength: 0 });
  assert.equal(app.reader.querySelector('.cursor').textContent, '仔');
  assert.equal(app.reader.querySelector('.partial'), null);
  utterance.onboundary({ charIndex: 100, charLength: 1 });
  assert.equal(app.reader.querySelector('.cursor').textContent, '仔');
});

test('a real boundary follows the next page while a manual turn cancels speech', () => {
  const app = fixture({ charsPerPage: 5 }); app.open('一二三四五六七八九十。');
  app.click(0, 8); const utterance = app.spoken[0];
  assert.equal(app.controller.getState().page, 0, 'speech starts at the clause beginning');
  utterance.onboundary({ charIndex: 7, charLength: 1 });
  assert.equal(app.controller.getState().page, 1);
  assert.equal(app.reader.querySelector('.reported').textContent, '八');
  assert.equal(app.positions.at(-1), 5);
  app.controller.turnPage(1);
  assert.equal(app.controller.getState().page, 2);
  assert.equal(app.cancelled, 1);
  assert.equal(app.reader.querySelector('.reported'), null);
  utterance.onboundary({ charIndex: 0, charLength: 1 });
  assert.equal(app.controller.getState().page, 2);
  assert.equal(app.spoken.length, 1);
});

test('saved text anchors survive reopening and reflow after a font or orientation change', () => {
  const app = fixture({ charsPerPage: 5 }); app.open('一二三四五六七八九十甲乙丙丁戊。', { anchor: 11 });
  assert.equal(app.controller.getState().page, 2);
  app.controller.turnPage(1);
  assert.equal(app.positions.at(-1), 15);
  app.document.charactersPerPage = 8;
  app.controller.reflow(); app.flush();
  assert.equal(app.controller.getState().page, 1);
  assert.equal(app.controller.getState().anchor, 15);
  assert.equal(app.spoken.length, 0);
});

test('reflow during speech keeps the actual boundary visible and retains the saved page anchor', () => {
  const app = fixture({ charsPerPage: 5 });
  app.open('一二三四五六七八九十甲乙丙丁戊己庚辛壬癸。');
  app.click(0);
  const utterance = app.spoken[0];
  utterance.onboundary({ charIndex: 9, charLength: 1 });
  assert.equal(app.controller.getState().page, 1);
  assert.equal(app.controller.getState().anchor, 5);
  app.document.charactersPerPage = 8;
  app.controller.reflow(); app.flush();
  assert.equal(app.controller.getState().page, 1, 'the ninth offset stays on the visible page after rotation');
  assert.equal(app.controller.getState().anchor, 5, 'reflow does not silently rewrite the saved page anchor');
  assert.equal(app.reader.querySelector('.reported').textContent, '十');
  utterance.onend();
  app.controller.reflow(); app.flush();
  assert.equal(app.controller.getState().page, 0, 'after speech the saved page anchor remains authoritative');
});

test('a valid boundary clears the start timeout even when the device omits the start event', () => {
  const app = fixture(); app.open('孩子自己閱讀。'); app.click(0);
  const utterance = app.spoken[0];
  assert.equal(app.timers.size, 1);
  utterance.onboundary({ charIndex: 100, charLength: 1 });
  assert.equal(app.timers.size, 1, 'an invalid event provides no evidence of speech starting');
  utterance.onboundary({ charIndex: 1, charLength: 1 });
  assert.equal(app.timers.size, 0);
  assert.equal(app.statuses.at(-1).message, '正在朗讀這一小句。');
  assert.equal(app.controller.getState().speaking, true);
});

test('a pending reflow belongs to the currently open book after closing and opening another book', () => {
  const app = fixture({ charsPerPage: 5 });
  app.controller.open({ id: 'first', text: '一二三四五六七八九十。', anchor: 9 });
  app.controller.close();
  app.controller.open({ id: 'second', text: '甲乙丙丁戊己庚辛壬癸子丑寅卯辰。', anchor: 12 });
  app.flush();
  assert.equal(app.controller.getState().bookId, 'second');
  assert.equal(app.controller.getState().page, 2);
  assert.equal(app.controller.getState().anchor, 12);
  assert.equal(app.reader.textContent, '甲乙丙丁戊己庚辛壬癸子丑寅卯辰。');
  assert.equal(app.spoken.length, 0);
});

test('switching dialect and size cancels sound without autoplay and keeps manual voice choices', () => {
  const app = fixture(); app.open('孩子自己閱讀。'); app.click(0);
  app.controller.setPreferences({ language: 'cmn', fontSize: 33, preferredVoices: { cmn: voiceKey(taiwan) } }); app.flush();
  assert.equal(app.cancelled, 1);
  assert.equal(app.spoken.length, 1);
  assert.deepEqual(app.languageChanges, ['cmn']);
  assert.deepEqual(app.fontChanges, [33]);
  assert.equal(app.root.styles.get('--reader-size'), '33px');
  app.click(0);
  assert.equal(app.spoken[1].voice, taiwan);
  assert.equal(app.spoken[1].lang, 'zh-TW');
});

test('missing voices and unknown voices never fall back to a cloud request', () => {
  const app = fixture({ voices: [remote, { ...cantonese, localService: undefined }, mandarin] });
  app.open('仍然可以看書。'); app.click(0);
  assert.equal(app.spoken.length, 0);
  assert.equal(app.controller.getState().voiceMissing, true);
  assert.match(app.statuses.at(-1).message, /未找到本機廣東話/);
  app.voices = [cantonese, mandarin];
  app.environment.speechSynthesis.dispatchEvent({ type: 'voiceschanged' });
  assert.equal(app.controller.getState().voiceMissing, false);
  app.click(0); assert.equal(app.spoken.length, 1);
});

test('a horizontal swipe changes page without also activating the underlying clause', () => {
  const app = fixture({ charsPerPage: 5 }); app.open('一二三四五六七八九十。');
  app.reader.dispatchEvent({ type: 'pointerdown', pointerId: 1, clientX: 180, clientY: 80 });
  app.reader.dispatchEvent({ type: 'pointermove', pointerId: 1, clientX: 60, clientY: 83 });
  app.reader.dispatchEvent({ type: 'pointerup', pointerId: 1, clientX: 60, clientY: 83 });
  app.click(0, 7);
  assert.equal(app.controller.getState().page, 1);
  assert.equal(app.spoken.length, 0);
  app.reader.dispatchEvent({ type: 'pointerdown', pointerId: 2, clientX: 100, clientY: 80 });
  app.reader.dispatchEvent({ type: 'pointerup', pointerId: 2, clientX: 102, clientY: 81 });
  app.click(0, 7);
  assert.equal(app.spoken.length, 1);
});

test('keyboard reading, hiding the app, and returning to the shelf never queue another clause', () => {
  const app = fixture(); app.open('第一句。第二句。');
  app.controller.lines[1].element.dispatchEvent({ type: 'keydown', key: 'Enter', repeat: false });
  assert.equal(app.spoken[0].text, '第二句。');
  app.document.hidden = true; app.document.dispatchEvent({ type: 'visibilitychange' });
  assert.equal(app.cancelled, 1);
  app.document.hidden = false; app.click(0);
  app.controller.close();
  app.spoken[1].onend();
  assert.equal(app.cancelled, 2);
  assert.equal(app.controller.getState().open, false);
  assert.equal(app.controller.getState().speaking, false);
  assert.equal(app.spoken.length, 2);
});

test('selected text, blank gaps, and empty passages cannot trigger speech', () => {
  const app = fixture(); app.open('空白　也在原文。');
  app.selection('空白'); app.click(0); assert.equal(app.spoken.length, 0);
  app.selection(''); app.click(0, 2); assert.equal(app.spoken.length, 0);
  app.open('　\n？！');
  assert.equal(app.reader.textContent, '　\n？！');
  assert.equal(app.controller.lines.length, 0);
  assert.equal(app.spoken.length, 0);
});
