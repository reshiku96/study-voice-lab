import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startApp } from '../app.js';

// These fixtures exercise the real app's event handlers with controllable
// storage promises. They do not emulate Safari layout, speech or downloads.
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const clone = (value) => structuredClone(value);
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const settle = () => new Promise((resolve) => setImmediate(resolve));
const preferences = () => ({ language: 'yue', rate: 0.8, fontSize: 29, preferredVoices: {}, showBuddy: true });
const book = (id, title = id) => ({ id, title, text: title + '，完整課文。', character: 'dandy', anchor: 0, lastReadAt: 0, createdAt: 1, updatedAt: 1 });

class Events {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, callback, options = {}) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push({ callback, once: options.once });
  }
  dispatch(type, data = {}) {
    const event = { target: this, currentTarget: this, preventDefault() { this.defaultPrevented = true; }, ...data, type };
    for (const entry of [...(this.listeners.get(type) || [])]) {
      if (entry.once) this.listeners.set(type, this.listeners.get(type).filter((item) => item !== entry));
      entry.callback(event);
    }
    return event;
  }
}

class Element extends Events {
  constructor(tag, document) {
    super(); this.tagName = tag.toUpperCase(); this.ownerDocument = document; this.children = [];
    this.attributes = new Map(); this.dataset = {}; this.className = ''; this.hidden = false;
    this.disabled = false; this.value = ''; this.textContent = ''; this.files = [];
    this.classList = { toggle: (name, enabled) => {
      const names = new Set(this.className.split(' ').filter(Boolean));
      if (enabled) names.add(name); else names.delete(name);
      this.className = [...names].join(' ');
    } };
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  append(...nodes) { for (const node of nodes) { node.parentNode = this; this.children.push(node); } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) {
    const tags = selector.split(',').map((tag) => tag.trim().toUpperCase());
    const output = [];
    const visit = (parent) => { for (const child of parent.children) {
      if (tags.includes(child.tagName)) output.push(child);
      visit(child);
    } };
    visit(this); return output;
  }
  focus() { this.ownerDocument.activeElement = this; }
  click() { if (!this.disabled) this.dispatch('click'); }
  showModal() { this.open = true; }
  close(value = this.returnValue) { this.returnValue = value; this.open = false; this.dispatch('close'); }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((node) => node !== this); }
}

class Document {
  constructor() {
    this.ids = new Map(); this.body = new Element('body', this); this.title = '';
    for (const match of html.matchAll(/<([a-z0-9-]+)\b[^>]*\bid="([^"]+)"[^>]*>/gi)) {
      const element = this.createElement(match[1]); element.id = match[2];
      element.hidden = /\bhidden(?:[\s>])/.test(match[0]);
      this.ids.set(element.id, element); this.body.append(element);
    }
    for (const id of ['editor-back', 'save-book', 'book-title', 'book-text', 'import-text', 'character-picker']) this.getElementById('editor-view').append(this.getElementById(id));
    this.getElementById('reader-buddy').append(this.createElement('use'));
    this.languages = ['yue', 'cmn'].map((language) => {
      const button = this.createElement('button'); button.dataset.language = language; return button;
    });
  }
  createElement(tag) { return new Element(tag, this); }
  createElementNS(namespace, tag) { return this.createElement(tag); }
  getElementById(id) { return this.ids.get(id); }
  querySelectorAll(selector) { return selector === '[data-language]' ? this.languages : []; }
}

class Store {
  constructor(initialBooks = []) {
    this.books = clone(initialBooks); this.preferences = preferences(); this.positions = [];
    this.saves = []; this.imports = []; this.nextId = 0;
  }
  async open() { return this; }
  async listBooks() { return clone(this.books); }
  async getSettings() { return clone(this.preferences); }
  async getBook(id) { return clone(this.books.find((item) => item.id === id) || null); }
  async saveBook(input) {
    this.saves.push(clone(input));
    const saved = { ...book(input.id || 'new-' + ++this.nextId), ...input };
    const index = this.books.findIndex((item) => item.id === saved.id);
    if (index < 0) this.books.push(saved); else this.books[index] = saved;
    return clone(saved);
  }
  async savePosition(id, anchor) {
    this.positions.push({ id, anchor });
    const item = this.books.find((item) => item.id === id);
    if (item) { item.anchor = anchor; item.lastReadAt = 10; }
    return clone(item || null);
  }
  async saveSettings(partial) { this.preferences = { ...this.preferences, ...partial }; return clone(this.preferences); }
  inspectBackup(input) { return JSON.parse(input); }
  async importBackup(input) {
    this.imports.push(input);
    const parsed = JSON.parse(input);
    if (parsed.settings) this.preferences = parsed.settings;
    return { added: parsed.count, skipped: 0 };
  }
  async deleteBook(id) { this.books = this.books.filter((item) => item.id !== id); return true; }
}

class Reader {
  constructor(root, options) { this.options = options; this.opened = []; this.preferenceChanges = []; this.anchor = 0; }
  open(book, preferences) { this.book = book; this.anchor = book.anchor; this.opened.push(clone(book)); this.preferences = preferences; }
  close() { if (this.book) this.options.onPosition(this.anchor); this.book = null; }
  setPreferences(preferences) { this.preferences = preferences; this.preferenceChanges.push(clone(preferences)); }
  turnPage(delta) { this.anchor += delta * 20; this.options.onPosition(this.anchor); }
  stop() { this.stops = (this.stops || 0) + 1; }
  destroy() { this.close(); }
}

async function fixture(initialBooks = []) {
  const document = new Document(), store = new Store(initialBooks);
  const environment = new Events();
  let timer = 0;
  Object.assign(environment, {
    navigator: { onLine: true }, location: { reload() {} }, scrollTo() {},
    setTimeout() { return ++timer; }, clearTimeout() {},
    speechSynthesis: new Events(),
  });
  environment.speechSynthesis.getVoices = () => [];
  const app = await startApp(document, environment, { LibraryStore: class { constructor() { return store; } }, ReaderController: Reader });
  const $ = (id) => document.getElementById(id);
  const click = async (id) => { $(id).click(); await settle(); };
  const cover = (index) => $('book-grid').children[index].children[0];
  const setEditor = (title = '自己的課文', text = '  完整課文，保留文字。\n') => { $('book-title').value = title; $('book-text').value = text; };
  return { app, store, document, environment, $, click, cover, setEditor };
}

test('startup binds the empty formal shelf without creating a lesson', async () => {
  const f = await fixture();
  assert.equal(f.app.getView(), 'shelf');
  assert.equal(f.$('empty-shelf').hidden, false);
  assert.equal(f.$('book-grid').children.length, 0);
  assert.equal(f.store.saves.length, 0);
  assert.equal(f.$('app').getAttribute('aria-busy'), 'false');
});

test('a late first book lookup cannot replace the second selected book', async () => {
  const f = await fixture([book('a'), book('b')]), first = deferred();
  f.store.getBook = (id) => id === 'a' ? first.promise : Promise.resolve(book('b'));
  f.cover(0).click(); await settle();
  f.cover(1).click(); await settle();
  assert.equal(f.$('reading-title').textContent, 'b');
  first.resolve(book('a')); await settle();
  assert.equal(f.app.getView(), 'reader');
  assert.deepEqual(f.app.reader.opened.map((item) => item.id), ['b']);
  assert.equal(f.$('reading-title').textContent, 'b');
});

test('a pending book lookup cannot navigate away from a newer editor', async () => {
  const f = await fixture([book('a')]), pending = deferred();
  f.store.getBook = () => pending.promise;
  f.cover(0).click(); await settle();
  await f.click('edit-library'); await f.click('add-book');
  f.setEditor('未儲存', '還在編輯。');
  pending.resolve(book('a')); await settle();
  assert.equal(f.app.getView(), 'editor');
  assert.equal(f.$('book-title').value, '未儲存');
  assert.equal(f.app.reader.opened.length, 0);
});

test('late settings lookup cannot replace a newer editing screen', async () => {
  const f = await fixture(), pending = deferred();
  f.store.getSettings = () => pending.promise;
  f.$('open-settings').click(); await settle();
  await f.click('add-first'); f.setEditor('新編輯', '等待期間寫下的文字。');
  pending.resolve({ ...preferences(), language: 'cmn' }); await settle();
  assert.equal(f.app.getView(), 'editor');
  assert.equal(f.$('book-title').value, '新編輯');
  assert.equal(f.$('book-text').value, '等待期間寫下的文字。');
});

test('late TXT contents cannot overwrite a newly opened editor', async () => {
  const f = await fixture(), pending = deferred();
  await f.click('add-first');
  f.$('text-file').files = [{ name: '舊檔.txt', arrayBuffer: () => pending.promise }];
  f.$('text-file').dispatch('change'); await settle();
  await f.click('editor-back'); await f.click('add-first');
  f.setEditor('新的一篇', '新輸入保留。');
  pending.resolve(new TextEncoder().encode('舊讀檔內容。')); await settle();
  assert.equal(f.app.getView(), 'editor');
  assert.equal(f.$('book-title').value, '新的一篇');
  assert.equal(f.$('book-text').value, '新輸入保留。');
  assert.equal(f.$('confirm-dialog').open, undefined);
});

test('saving disables editing and a write failure retains exact user input', async () => {
  const f = await fixture(), pending = deferred();
  await f.click('add-first'); f.setEditor();
  let writes = 0;
  f.store.saveBook = () => { writes += 1; return pending.promise; };
  f.$('editor-form').dispatch('submit'); await settle();
  for (const id of ['editor-back', 'save-book', 'book-title', 'book-text', 'import-text']) assert.equal(f.$(id).disabled, true, id);
  f.$('editor-form').dispatch('submit'); await settle();
  assert.equal(writes, 1);
  pending.reject(new Error('儲存空間不足')); await settle();
  assert.equal(f.app.getView(), 'editor');
  assert.equal(f.$('book-title').value, '自己的課文');
  assert.equal(f.$('book-text').value, '  完整課文，保留文字。\n');
  assert.equal(f.$('editor-error').textContent, '儲存空間不足');
  assert.equal(f.$('editor-error').hidden, false);
  assert.equal(f.$('book-text').disabled, false);
});

test('empty titles and punctuation-only articles cannot reach storage', async () => {
  const f = await fixture(); await f.click('add-first');
  for (const [title, text] of [['  ', '可以閱讀。'], ['已有標題', ' ，。！？\n']]) {
    f.setEditor(title, text); f.$('editor-form').dispatch('submit'); await settle();
    assert.equal(f.$('editor-error').hidden, false);
    assert.equal(f.store.saves.length, 0);
    assert.equal(f.$('book-title').value, title);
    assert.equal(f.$('book-text').value, text);
  }
});

test('successful commit followed by refresh failure retries the same saved ID', async () => {
  const f = await fixture();
  await f.click('add-first'); f.setEditor();
  const originalList = f.store.listBooks.bind(f.store);
  f.store.listBooks = async () => { throw new Error('讀取暫停'); };
  f.$('editor-form').dispatch('submit'); await settle();
  assert.equal(f.store.books.length, 1);
  assert.equal(f.app.getView(), 'editor');
  assert.match(f.$('editor-error').textContent, /課文已儲存/);
  f.store.listBooks = originalList;
  f.$('editor-form').dispatch('submit'); await settle();
  assert.equal(f.app.getView(), 'shelf');
  assert.equal(f.store.books.length, 1);
  assert.equal(f.store.saves[1].id, f.store.books[0].id);
});

test('cover selection preserves the original focused button and only updates selection', async () => {
  const f = await fixture(); await f.click('add-first');
  const choices = [...f.$('character-picker').children], chosen = choices[4];
  chosen.focus(); chosen.click(); await settle();
  assert.equal(f.document.activeElement, chosen);
  assert.deepEqual(f.$('character-picker').children, choices);
  assert.equal(chosen.getAttribute('aria-pressed'), 'true');
  assert.equal(choices[0].getAttribute('aria-pressed'), 'false');
  f.setEditor(); f.$('editor-form').dispatch('submit'); await settle();
  assert.equal(f.store.books[0].character, 'shelly');
});

test('queued position saves retain their book ID after returning to the shelf', async () => {
  const f = await fixture([book('a'), book('b')]);
  f.cover(0).click(); await settle(); await f.app.flush();
  const pending = deferred(), original = f.store.savePosition.bind(f.store);
  let first = true;
  f.store.savePosition = async (id, anchor) => {
    if (first) { first = false; await pending.promise; }
    return original(id, anchor);
  };
  f.app.reader.turnPage(1); f.app.reader.turnPage(1);
  f.$('reader-back').click(); await settle();
  assert.equal(f.app.getView(), 'shelf');
  pending.resolve(); await settle(); await f.app.flush();
  assert.deepEqual(f.store.positions.slice(-3), [{ id: 'a', anchor: 20 }, { id: 'a', anchor: 40 }, { id: 'a', anchor: 40 }]);
  assert.equal(f.store.books.find((item) => item.id === 'b').anchor, 0);
});

test('discard cancellation preserves editor content until an explicit acceptance', async () => {
  const f = await fixture(); await f.click('add-first'); f.setEditor();
  await f.click('editor-back');
  assert.equal(f.$('confirm-dialog').open, true);
  f.$('confirm-dialog').close('cancel'); await settle();
  assert.equal(f.app.getView(), 'editor');
  assert.equal(f.$('book-text').value, '  完整課文，保留文字。\n');
  await f.click('editor-back'); f.$('confirm-dialog').close('accept'); await settle();
  assert.equal(f.app.getView(), 'shelf');
  assert.equal(f.store.saves.length, 0);
});

test('simultaneous restore reads cannot replace an open confirmation or import twice', async () => {
  const f = await fixture(); await f.click('open-settings');
  const one = JSON.stringify({ count: 1, settings: { ...preferences(), language: 'cmn' } });
  f.$('backup-file').files = [{ text: async () => one }];
  f.$('backup-file').dispatch('change'); await settle();
  assert.equal(f.$('confirm-dialog').open, true);
  f.$('backup-file').files = [{ text: async () => JSON.stringify({ count: 9 }) }];
  f.$('backup-file').dispatch('change'); await settle();
  assert.match(f.$('confirm-description').textContent, /1 篇課文/);
  f.$('confirm-dialog').close('accept'); await settle();
  assert.deepEqual(f.store.imports, [one]);
  assert.equal(f.app.reader.preferences.language, 'cmn');
});

test('late restore input is ignored after navigating away from settings', async () => {
  const f = await fixture(), pending = deferred(); await f.click('open-settings');
  f.$('backup-file').files = [{ text: () => pending.promise }];
  f.$('backup-file').dispatch('change'); await settle();
  await f.click('settings-back');
  pending.resolve(JSON.stringify({ count: 1 })); await settle();
  assert.equal(f.app.getView(), 'shelf');
  assert.equal(f.store.imports.length, 0);
  assert.equal(f.$('confirm-dialog').open, undefined);
});

test('invalid restore reports its error without invoking the import transaction', async () => {
  const f = await fixture([book('a')]); await f.click('open-settings');
  f.$('backup-file').files = [{ text: async () => 'broken-json' }];
  f.$('backup-file').dispatch('change'); await settle();
  assert.equal(f.store.imports.length, 0);
  assert.deepEqual(f.store.books.map((item) => item.id), ['a']);
  assert.equal(f.$('app-message').hidden, false);
  assert.match(f.$('app-message').className, /error/);
});
