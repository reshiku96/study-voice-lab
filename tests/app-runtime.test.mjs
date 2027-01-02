import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { startApp } from '../app.js';
import { LibraryStore as RealLibraryStore } from '../storage.js';
import { CloudSync as RealCloudSync } from '../cloud-sync.js';
import { cloudKeyHash } from '../cloud-crypto.js';
import { newFamilyKey, decryptLibrary } from '../family-crypto.js';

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

class Document extends Events {
  constructor() {
    super();
    this.ids = new Map(); this.body = new Element('body', this); this.title = '';
    for (const match of html.matchAll(/<([a-z0-9-]+)\b[^>]*\bid="([^"]+)"[^>]*>/gi)) {
      const element = this.createElement(match[1]); element.id = match[2];
      element.hidden = /\bhidden(?:[\s>])/.test(match[0]);
      this.ids.set(element.id, element); this.body.append(element);
    }
    for (const id of ['editor-back', 'save-book', 'book-title', 'book-text', 'import-text', 'character-picker', 'check-text', 'restore-original']) this.getElementById('editor-view').append(this.getElementById(id));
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
    this.books = clone(initialBooks); this.preferences = preferences(); this.positions = []; this.positionAttempts = [];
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
  async savePosition(id, anchor, expectedText) {
    this.positionAttempts.push({ id, anchor, expectedText });
    const item = this.books.find((item) => item.id === id);
    if (item && typeof expectedText === 'string' && item.text !== expectedText) return null;
    this.positions.push({ id, anchor });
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

async function fixture(initialBooks = [], options = {}) {
  const document = new Document(), store = options.store || new Store(initialBooks);
  const environment = new Events();
  let timer = 0;
  Object.assign(environment, {
    navigator: { onLine: true }, location: options.location || { reload() {} }, scrollTo() {},
    setTimeout() { return ++timer; }, clearTimeout() {},
    speechSynthesis: new Events(),
  });
  Object.assign(environment, options.environment || {});
  if (options.intervals) {
    environment.intervals = new Map();
    environment.setInterval = (callback, delay) => { const id = ++timer; environment.intervals.set(id, { callback, delay }); return id; };
    environment.clearInterval = (id) => environment.intervals.delete(id);
  }
  environment.speechSynthesis.getVoices = () => [];
  options.onStart?.({ document, environment, store });
  const app = await startApp(document, environment, { LibraryStore: class { constructor() { return store; } }, ReaderController: Reader, ...(options.FamilySync ? { FamilySync: options.FamilySync } : {}), ...(options.CloudSync ? { CloudSync: options.CloudSync } : {}) });
  const $ = (id) => document.getElementById(id);
  const click = async (id) => { $(id).click(); await settle(); };
  const cover = (index) => $('book-grid').children[index].children[0];
  const setEditor = (title = '自己的課文', text = '  完整課文，保留文字。\n') => { $('book-title').value = title; $('book-text').value = text; };
  return { app, store, document, environment, $, click, cover, setEditor };
}

function familyDouble(options = {}) {
  let instance;
  class Sync {
    constructor(configuration) {
      instance = this; this.options = configuration; this.publishes = []; this.drafts = []; this.reloads = 0; this.syncs = [];
      this.state = { mode: 'manager', id: 'home-family', connected: true, pending: false, conflict: false, busy: false, revision: 1, status: '課文已與上次發布一致。', pairingURL: 'https://reshiku96.github.io/study-voice-lab/#family=home-family&key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', ...options.state };
    }
    emit(partial = {}) { Object.assign(this.state, partial); this.options.onStatus(this.state); }
    async initialize() {
      this.emit();
      if (options.hydrate) { this.options.store.books = clone(options.hydrate); await this.options.onLibrary(); }
      if (options.initializeError) throw new Error(options.initializeError);
    }
    async markDraft(books) { this.drafts.push(clone(books)); this.emit({ pending: true, status: '有本機修改，準備好後按「發布到 iPad」。' }); }
    async publish(books) {
      this.publishes.push(clone(books)); this.emit({ busy: true });
      try {
        const result = options.publish ? await options.publish(books) : { revision: 2 };
        this.emit({ pending: false, revision: result.revision, status: '已發布，iPad 現在可以更新課文。' });
        return result;
      } catch (error) { this.emit({ pending: true, status: error.message }); throw error; }
      finally { this.emit({ busy: false }); }
    }
    async reloadManager() {
      this.reloads += 1;
      if (options.reloadBooks) this.options.store.books = clone(options.reloadBooks);
      this.emit({ pending: false, conflict: false }); await this.options.onLibrary();
    }
    async sync(input) { this.syncs.push(clone(input)); return { skipped: true }; }
  }
  return { FamilySync: Sync, get current() { return instance; } };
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

test('character cleanup previews its exact change and preserves an undo copy when saved', async () => {
  const f = await fixture();
  const original = '  今天打撃，\r\n\r\n第二次打撃。𠮷😀  ';
  await f.click('add-first'); f.setEditor('手打課文', original);
  await f.click('check-text');
  assert.equal(f.$('normalization-dialog').open, true);
  assert.deepEqual(f.$('normalization-changes').children.map((item) => item.textContent), ['撃 → 擊（2 處）']);
  assert.equal(f.$('book-text').value, original, 'preview does not alter the typed article');
  f.$('normalization-dialog').close('apply'); await settle();
  const normalized = original.replaceAll('撃', '擊');
  assert.equal(f.$('book-text').value, normalized);
  assert.equal(f.$('restore-original').hidden, false);
  f.$('editor-form').dispatch('submit'); await settle();
  assert.equal(f.app.getView(), 'shelf');
  assert.equal(f.store.saves.length, 1);
  assert.equal(f.store.saves[0].text, normalized);
  assert.equal(f.store.saves[0].originalText, original);
});

test('cancelling cleanup leaves every typed character intact without saving', async () => {
  const f = await fixture();
  const original = '　未改動的撃字。\n\n\t𠮷 撃  ';
  await f.click('add-first'); f.setEditor('保留手打', original);
  await f.click('check-text');
  f.$('normalization-dialog').close('cancel'); await settle();
  assert.equal(f.$('book-text').value, original);
  assert.equal(f.$('book-title').value, '保留手打');
  assert.equal(f.$('restore-original').hidden, true);
  assert.equal(f.store.saves.length, 0);
  assert.equal(f.app.getView(), 'editor');
});

test('the save-time preview can be cancelled and then saved with its original characters', async () => {
  const f = await fixture();
  const original = '  保留撃字。\r\n下一段仍然完整。  ';
  await f.click('add-first'); f.setEditor('原樣保存', original);
  f.$('editor-form').dispatch('submit'); await settle();
  assert.equal(f.$('normalization-dialog').open, true);
  f.$('normalization-dialog').close('cancel'); await settle();
  assert.equal(f.store.saves.length, 0);
  assert.equal(f.$('book-text').value, original);
  f.$('editor-form').dispatch('submit'); await settle();
  f.$('normalization-dialog').close('keep'); await settle();
  assert.equal(f.store.saves.length, 1);
  assert.equal(f.store.saves[0].text, original);
  assert.equal(f.store.saves[0].originalText, null);
  assert.equal(f.app.getView(), 'shelf');
});

test('adopting cleanup from the save-time preview saves the reviewed text once', async () => {
  const f = await fixture();
  await f.click('add-first'); f.setEditor('整理並儲存', '打撃。');
  f.$('editor-form').dispatch('submit'); await settle();
  assert.equal(f.$('normalization-dialog').open, true);
  f.$('normalization-dialog').close('apply'); await settle();
  assert.equal(f.store.saves.length, 1);
  assert.equal(f.store.saves[0].text, '打擊。');
  assert.equal(f.store.saves[0].originalText, '打撃。');
});

test('a reopened normalized lesson retains its original text and can explicitly restore it', async () => {
  const original = '  打撃。\n原來的段落。  ';
  const saved = { ...book('normalized'), text: '  打擊。\n原來的段落。  ', originalText: original };
  const f = await fixture([saved]);
  await f.click('edit-library'); f.cover(0).click(); await settle();
  assert.equal(f.$('restore-original').hidden, false);
  assert.equal(f.$('book-text').value, saved.text);
  await f.click('restore-original');
  assert.equal(f.$('confirm-dialog').open, true);
  f.$('confirm-dialog').close('cancel'); await settle();
  assert.equal(f.$('book-text').value, saved.text);
  await f.click('restore-original'); f.$('confirm-dialog').close('accept'); await settle();
  assert.equal(f.$('book-text').value, original);
  assert.equal(f.$('restore-original').hidden, true);
  f.$('editor-form').dispatch('submit'); await settle();
  f.$('normalization-dialog').close('keep'); await settle();
  assert.equal(f.store.saves[0].text, original);
  assert.equal(f.store.saves[0].originalText, null);
});

test('a changed article cannot be overwritten by an older cleanup preview', async () => {
  const f = await fixture();
  await f.click('add-first'); f.setEditor('持續手打', '原來打撃。');
  await f.click('check-text');
  f.$('book-text').value = '預覽後繼續輸入的撃字。';
  f.$('normalization-dialog').close('apply'); await settle();
  assert.equal(f.$('book-text').value, '預覽後繼續輸入的撃字。');
  assert.equal(f.$('restore-original').hidden, true);
  assert.equal(f.store.saves.length, 0);
});

test('shared lessons stay readable and have no delete button in shelf editing mode', async () => {
  const shared = { ...book('shared'), familyId: 'home-family', sourceBookId: 'source-one' };
  const f = await fixture([shared, book('local')]);
  await f.click('edit-library');
  const sharedSlot = f.$('book-grid').children[0];
  const localSlot = f.$('book-grid').children[1];
  assert.equal(sharedSlot.children.some((item) => item.className === 'delete-book'), false);
  assert.equal(localSlot.children.some((item) => item.className === 'delete-book'), true);
  assert.match(f.cover(0).getAttribute('aria-label'), /^閱讀 /);
  f.cover(0).click(); await settle();
  assert.equal(f.app.getView(), 'reader');
  assert.equal(f.app.reader.opened.at(-1).id, shared.id);
  assert.equal(f.store.saves.length, 0);
});

test('two immediate save submissions cannot write the same lesson twice', async () => {
  const f = await fixture(), pending = deferred();
  await f.click('add-first'); f.setEditor('快速儲存', '手打的完整全文。');
  let writes = 0;
  f.store.saveBook = async () => { writes += 1; await pending.promise; return book('saved'); };
  f.$('editor-form').dispatch('submit');
  f.$('editor-form').dispatch('submit');
  await settle();
  assert.equal(writes, 1);
  pending.resolve(); await settle();
});

test('the computer manager hydrates its published shelf and exposes one-time pairing', async () => {
  const sync = familyDouble({ hydrate: [book('published')] });
  const f = await fixture([], { FamilySync: sync.FamilySync, location: new URL('http://127.0.0.1:4174/') });
  assert.equal(f.app.family, sync.current);
  assert.equal(f.$('manager-panel').hidden, false);
  assert.equal(f.$('family-settings').hidden, true);
  assert.equal(f.$('publish-family').disabled, false);
  assert.equal(f.$('empty-shelf').hidden, true);
  assert.equal(f.$('book-grid').children.length, 1);
  assert.match(f.cover(0).getAttribute('aria-label'), /published/);
  assert.equal(f.$('pairing-url').value, sync.current.state.pairingURL);
  assert.equal(f.$('pairing-details').hidden, true);
  await f.click('show-pairing');
  assert.equal(f.$('pairing-details').hidden, false);
});

test('saving in computer management marks a draft without automatically publishing it', async () => {
  const sync = familyDouble();
  const f = await fixture([], { FamilySync: sync.FamilySync, location: new URL('http://127.0.0.1:4174/') });
  const original = '  電腦整理的完整課文。\n\n保留段落。  ';
  await f.click('add-first'); f.setEditor('電腦課文', original);
  f.$('editor-form').dispatch('submit'); await settle();
  assert.equal(f.app.getView(), 'shelf');
  assert.equal(sync.current.drafts.length, 1);
  assert.equal(sync.current.drafts[0][0].text, original);
  assert.equal(sync.current.publishes.length, 0);
  assert.equal(sync.current.state.pending, true);
  assert.match(f.$('manager-status').textContent, /本機修改/);
  assert.match(f.$('shelf-storage-note').textContent, /草稿/);
});

test('a failed computer publish leaves saved input intact and restores management controls', async () => {
  const waiting = deferred();
  const sync = familyDouble({ state: { pending: true }, publish: () => waiting.promise });
  const original = '  手打課文，發布失敗也要保留。\r\n第二段。  ';
  const f = await fixture([{ ...book('draft'), title: '我的草稿', text: original }], { FamilySync: sync.FamilySync, location: new URL('http://127.0.0.1:4174/') });
  await f.click('publish-family');
  assert.equal(sync.current.publishes.length, 1);
  for (const id of ['publish-family', 'edit-library', 'add-first', 'add-book']) assert.equal(f.$(id).disabled, true, id);
  await f.click('publish-family');
  assert.equal(sync.current.publishes.length, 1);
  waiting.reject(new Error('暫時連不上 GitHub，草稿已保留。')); await settle();
  assert.equal(f.app.getView(), 'shelf');
  assert.equal(f.store.books[0].text, original);
  assert.equal(f.$('edit-library').disabled, false);
  assert.equal(f.$('publish-family').disabled, false);
  assert.equal(sync.current.state.pending, true);
  assert.match(f.$('app-message').textContent, /草稿已保留/);
  await f.click('edit-library'); f.cover(0).click(); await settle();
  assert.equal(f.app.getView(), 'editor');
  assert.equal(f.$('book-title').value, '我的草稿');
  assert.equal(f.$('book-text').value, original);
});

test('a successful computer publish sends saved lessons once and clears the pending indicator', async () => {
  const sync = familyDouble({ state: { pending: true } });
  const f = await fixture([book('draft')], { FamilySync: sync.FamilySync, location: new URL('http://127.0.0.1:4174/') });
  await f.click('publish-family');
  assert.equal(sync.current.publishes.length, 1);
  assert.equal(sync.current.publishes[0][0].id, 'draft');
  assert.equal(sync.current.state.pending, false);
  assert.equal(f.$('publish-family').disabled, false);
  assert.match(f.$('app-message').textContent, /已發布/);
});

test('reloading published computer lessons needs confirmation and cancellation retains drafts', async () => {
  const sync = familyDouble({ state: { pending: true }, reloadBooks: [book('published-new')] });
  const f = await fixture([book('draft')], { FamilySync: sync.FamilySync, location: new URL('http://127.0.0.1:4174/') });
  await f.click('reload-family');
  assert.equal(f.$('confirm-dialog').open, true);
  f.$('confirm-dialog').close('cancel'); await settle();
  assert.equal(sync.current.reloads, 0);
  assert.equal(f.store.books[0].id, 'draft');
  await f.click('reload-family'); f.$('confirm-dialog').close('accept'); await settle();
  assert.equal(sync.current.reloads, 1);
  assert.equal(f.store.books[0].id, 'published-new');
  assert.match(f.cover(0).getAttribute('aria-label'), /published-new/);
});

test('a family refresh with unchanged reading text keeps the current reader open', async () => {
  const sync = familyDouble({ state: { mode: 'reader', pairingURL: undefined } });
  const f = await fixture([book('reading')], { FamilySync: sync.FamilySync });
  f.cover(0).click(); await settle();
  const opened = f.app.reader.opened.length;
  await sync.current.options.onLibrary();
  assert.equal(f.app.getView(), 'reader');
  assert.equal(f.app.reader.opened.length, opened);
  assert.equal(f.app.reader.book.id, 'reading');
  f.store.books[0].text = '電腦已更改這篇課文。';
  await sync.current.options.onLibrary();
  assert.equal(f.app.getView(), 'shelf');
  assert.match(f.$('app-message').textContent, /家庭課文已更新/);
});

test('automatic family updates wait while the user is reading or editing', async () => {
  const sync = familyDouble({ state: { mode: 'reader', pairingURL: undefined } });
  const f = await fixture([book('local')], { FamilySync: sync.FamilySync });
  f.environment.dispatch('online'); await settle();
  assert.equal(sync.current.syncs.length, 1);
  f.cover(0).click(); await settle();
  f.environment.dispatch('pageshow'); await settle();
  assert.equal(sync.current.syncs.length, 1);
  await f.click('reader-back'); await f.click('edit-library'); f.cover(0).click(); await settle();
  assert.equal(f.app.getView(), 'editor');
  f.environment.dispatch('online'); await settle();
  assert.equal(sync.current.syncs.length, 1);
});

test('a failed family startup still leaves existing local lessons readable', async () => {
  const sync = familyDouble({ state: { mode: 'reader', pairingURL: undefined }, initializeError: '暫時離線，課文已保留。' });
  const f = await fixture([book('offline-local')], { FamilySync: sync.FamilySync });
  assert.equal(f.$('app').getAttribute('aria-busy'), 'false');
  assert.match(f.$('app-message').textContent, /暫時離線/);
  f.cover(0).click(); await settle();
  assert.equal(f.app.getView(), 'reader');
  assert.equal(f.app.reader.opened.at(-1).id, 'offline-local');
});

test('an old reader position cannot overwrite the start of newly synced text', async () => {
  const sync = familyDouble({ state: { mode: 'reader', pairingURL: undefined } });
  const initial = { ...book('shared-reading'), familyId: 'family-one', sourceBookId: 'source-one' };
  const f = await fixture([initial], { FamilySync: sync.FamilySync });
  f.cover(0).click(); await settle(); await f.app.flush();
  const gate = deferred(), entered = deferred();
  const savePosition = f.store.savePosition.bind(f.store);
  f.store.savePosition = async (id, anchor, expectedText) => {
    entered.resolve(); await gate.promise;
    return savePosition(id, anchor, expectedText);
  };
  f.app.reader.turnPage(1); await entered.promise;
  f.store.books[0] = { ...f.store.books[0], text: '電腦剛剛更新的完整全文。', anchor: 0 };
  const refreshed = sync.current.options.onLibrary();
  gate.resolve(); await refreshed; await f.app.flush();
  assert.equal(f.store.books[0].anchor, 0);
  assert.equal(f.store.positionAttempts.at(-1).expectedText, initial.text);
  assert.equal(f.app.getView(), 'shelf');
});

test('computer editing and restore controls stay locked while its management service is busy', async () => {
  const sync = familyDouble({ state: { connected: false, busy: true } });
  const f = await fixture([], { FamilySync: sync.FamilySync, location: new URL('http://127.0.0.1:4174/') });
  for (const id of ['edit-library', 'add-first', 'add-book', 'restore-backup']) assert.equal(f.$(id).disabled, true, id);
  await f.click('add-first');
  assert.equal(f.app.getView(), 'shelf');
  sync.current.emit({ connected: true, busy: false });
  await f.click('add-first');
  assert.equal(f.app.getView(), 'editor');
});

function cloudDouble(options = {}) {
  let instance;
  class Sync {
    constructor(configuration) {
      instance = this; this.options = configuration; this.saves = []; this.deletes = []; this.deleteExpectations = []; this.syncs = []; this.trash = clone(options.trash || []); this.restores = [];
      this.logins = []; this.passwordChanges = []; this.logouts = 0;
      this.state = { mode: 'cloud', authentication: 'password', id: 'family-one', loginRequired: false, connected: true, pending: false, busy: false, status: '家庭書架已連接。', ...options.state };
    }
    emit(partial = {}) { Object.assign(this.state, partial); this.options.onStatus(this.state); }
    async initialize() {
      this.emit();
      if (options.initialize) await options.initialize(this);
      if (options.hydrate) { this.options.store.books = clone(options.hydrate); await this.options.onLibrary(); }
      if (options.initializeError) throw new Error(options.initializeError);
    }
    async login(password) {
      this.logins.push(password); this.emit({ busy: true });
      try {
        if (options.login) await options.login(password, this);
        if (options.loginBooks) this.options.store.books = clone(options.loginBooks);
        this.emit({ connected: true, loginRequired: false });
        await this.options.onLibrary();
      } finally { this.emit({ busy: false }); }
    }
    async changePassword(current, next) { this.passwordChanges.push({ current, next }); if (options.changePassword) await options.changePassword(current, next, this); }
    async logout() { this.logouts += 1; this.emit({ connected: false, loginRequired: true }); if (options.logout) await options.logout(this); }
    canEdit(item) { return !item.familyId && (!item.cloudFamilyId || (this.state.connected && item.cloudFamilyId === 'family-one')); }
    async saveBook(input, expected) {
      this.saves.push({ input: clone(input), expected: clone(expected) });
      if (options.save) return options.save(input, expected, this);
      const saved = await this.options.store.saveBook(input);
      const index = this.options.store.books.findIndex((item) => item.id === saved.id);
      this.options.store.books[index] = { ...saved, cloudFamilyId: 'family-one', cloudBookId: saved.id, cloudVersion: 2, cloudLocalRevision: 2 };
      this.emit({ pending: Boolean(options.pendingSave) });
      return clone(this.options.store.books[index]);
    }
    async deleteBook(id, expected) { this.deletes.push(id); this.deleteExpectations.push(clone(expected)); await this.options.store.deleteBook(id); this.emit({ pending: Boolean(options.pendingDelete) }); }
    async sync(input) { this.syncs.push(clone(input)); return { skipped: true }; }
    async listDeleted() { return clone(this.trash); }
    async restoreDeleted(trashId) {
      this.restores.push(trashId);
      if (options.restore) return options.restore(trashId, this);
      const index = this.trash.findIndex((entry) => entry.trashId === trashId);
      const entry = this.trash[index];
      const { id, ...content } = entry.book;
      const restored = await this.saveBook(content, {});
      this.trash.splice(index, 1);
      return restored;
    }
  }
  return { CloudSync: Sync, get current() { return instance; } };
}

test('cloud shelves use the ordinary save action without a publication panel', async () => {
  const sync = cloudDouble();
  const f = await fixture([], { CloudSync: sync.CloudSync });
  assert.equal(f.$('manager-panel').hidden, true);
  assert.equal(f.$('family-settings').hidden, true);
  assert.equal(f.$('password-settings').hidden, false);
  assert.equal(f.$('shelf-sync').hidden, true);
  await f.click('add-first'); f.setEditor('家庭新增', '  手機加入的全文。\n保留段落。  ');
  f.$('editor-form').dispatch('submit'); await settle();
  assert.equal(sync.current.saves.length, 1);
  assert.equal(sync.current.saves[0].input.text, '  手機加入的全文。\n保留段落。  ');
  assert.equal(f.app.getView(), 'shelf');
  assert.equal(f.$('save-book').textContent, '儲存');
  assert.match(f.$('shelf-storage-note').textContent, /全家共用/);
  assert.doesNotMatch(f.$('shelf-storage-note').textContent, /發布|電腦/);
});

test('cloud initialization keeps cached books hidden until the latest pull finishes', async () => {
  const waiting = deferred(), shown = []; let context;
  const sync = cloudDouble({ initialize: () => waiting.promise, hydrate: [book('latest')] });
  const started = fixture([book('cached')], { CloudSync: sync.CloudSync, onStart(value) {
    context = value;
    for (const name of ['shelf', 'editor', 'reader', 'settings']) {
      const node = value.document.getElementById(name + '-view'); let hidden = node.hidden;
      Object.defineProperty(node, 'hidden', { get: () => hidden, set(next) { hidden = next; if (!next) shown.push(name); } });
    }
  } });
  await settle();
  assert.deepEqual(shown, []);
  assert.equal(context.document.getElementById('login-loading').hidden, false);
  assert.equal(context.document.getElementById('login-form').hidden, true);
  assert.equal(context.document.getElementById('book-grid').children.length, 0);
  waiting.resolve(); const f = await started;
  assert.deepEqual(shown, ['shelf']);
  assert.match(f.cover(0).getAttribute('aria-label'), /latest/);
  assert.equal(f.$('login-view').hidden, true);
});

test('password login waits for the latest library and permits a four digit password', async () => {
  const waiting = deferred();
  const sync = cloudDouble({ state: { connected: false, loginRequired: true }, login: async (_password, client) => {
    client.emit({ connected: true, loginRequired: false }); await waiting.promise;
  }, loginBooks: [book('latest-login')] });
  const f = await fixture([book('old-cache')], { CloudSync: sync.CloudSync });
  assert.equal(f.app.getView(), 'login');
  f.$('login-password').value = '2468'; f.$('login-form').dispatch('submit'); await settle();
  assert.equal(f.app.getView(), 'login');
  assert.equal(f.$('shelf-view').hidden, true);
  assert.equal(f.$('login-loading').hidden, false);
  assert.equal(f.$('login-form').hidden, true);
  waiting.resolve(); await settle();
  assert.deepEqual(sync.current.logins, ['2468']);
  assert.equal(f.app.getView(), 'shelf');
  assert.match(f.cover(0).getAttribute('aria-label'), /latest-login/);
  assert.equal(f.$('login-password').value, '');
  assert.equal(f.$('open-settings').disabled, false);
});

test('wrong passwords remain inline and can immediately be retried', async () => {
  const sync = cloudDouble({ state: { connected: false, loginRequired: true }, login: async (password) => {
    if (password !== '2468') throw new Error('家庭密碼不正確，請再試一次。');
  } });
  const f = await fixture([book('private')], { CloudSync: sync.CloudSync });
  for (const password of ['wrong-one', 'wrong-two', 'wrong-three']) {
    f.$('login-password').value = password; f.$('login-form').dispatch('submit'); await settle();
    assert.equal(f.app.getView(), 'login');
    assert.equal(f.$('login-form').hidden, false);
    assert.equal(f.$('login-error').hidden, false);
    assert.match(f.$('login-error').textContent, /密碼不正確/);
    assert.equal(f.$('login-password').value, password);
    assert.equal(f.$('login-submit').disabled, false);
    assert.equal(f.$('shelf-view').hidden, true);
  }
  f.$('login-password').value = '2468'; f.$('login-form').dispatch('submit'); await settle();
  assert.equal(sync.current.logins.length, 4);
  assert.equal(f.app.getView(), 'shelf');
});

test('password change validates confirmation and keeps this device signed in', async () => {
  const sync = cloudDouble(), f = await fixture([], { CloudSync: sync.CloudSync });
  await f.click('open-settings');
  f.$('current-password').value = 'old-fixture'; f.$('new-password').value = '2468'; f.$('confirm-password').value = '2469';
  f.$('password-form').dispatch('submit'); await settle();
  assert.match(f.$('password-error').textContent, /兩次/);
  assert.equal(sync.current.passwordChanges.length, 0);
  f.$('confirm-password').value = '2468'; f.$('password-form').dispatch('submit'); await settle();
  assert.deepEqual(sync.current.passwordChanges, [{ current: 'old-fixture', next: '2468' }]);
  assert.equal(f.app.getView(), 'settings');
  assert.equal(sync.current.state.connected, true);
  assert.equal(f.$('password-success').hidden, false);
  assert.match(f.$('password-success').textContent, /這部裝置可繼續使用。其他裝置需要重新登入/);
  for (const id of ['current-password', 'new-password', 'confirm-password']) assert.equal(f.$(id).value, '');
});

test('a rejected current password leaves the change form available with its input', async () => {
  const sync = cloudDouble({ changePassword: async () => { throw new Error('目前的家庭密碼不正確，請再試一次。'); } });
  const f = await fixture([], { CloudSync: sync.CloudSync }); await f.click('open-settings');
  f.$('current-password').value = 'wrong-fixture'; f.$('new-password').value = '2468'; f.$('confirm-password').value = '2468';
  f.$('password-form').dispatch('submit'); await settle();
  assert.equal(f.app.getView(), 'settings');
  assert.equal(f.$('password-error').hidden, false);
  assert.match(f.$('password-error').textContent, /目前的家庭密碼不正確/);
  assert.equal(f.$('new-password').value, '2468');
  assert.equal(f.$('change-password').disabled, false);
});

test('expired cloud authentication stops reading and requires login', async () => {
  const sync = cloudDouble(), f = await fixture([book('reading-private')], { CloudSync: sync.CloudSync });
  f.cover(0).click(); await settle();
  assert.equal(f.app.getView(), 'reader');
  sync.current.emit({ loginRequired: true, connected: false });
  assert.equal(f.app.getView(), 'login');
  assert.equal(f.app.reader.book, null);
  assert.equal(f.$('reader-view').hidden, true);
  f.environment.dispatch('online'); await settle();
  assert.equal(sync.current.syncs.length, 0);
});

test('expired authentication preserves unsaved editor text through the next login', async () => {
  const sync = cloudDouble(), f = await fixture([], { CloudSync: sync.CloudSync });
  await f.click('add-first'); f.setEditor('尚未儲存的課文', '  原樣保留的手打文字。\n\n下一段。  ');
  sync.current.emit({ loginRequired: true, connected: false });
  assert.equal(f.app.getView(), 'login');
  assert.equal(f.$('editor-view').hidden, true);
  assert.equal(f.environment.dispatch('beforeunload').defaultPrevented, true);
  f.$('login-password').value = '2468'; f.$('login-form').dispatch('submit'); await settle();
  assert.equal(f.app.getView(), 'editor');
  assert.equal(f.$('book-title').value, '尚未儲存的課文');
  assert.equal(f.$('book-text').value, '  原樣保留的手打文字。\n\n下一段。  ');
  assert.equal(f.store.saves.length, 0);
});

test('cloud shared lessons can be edited with the version observed by the editor', async () => {
  const sync = cloudDouble();
  const shared = { ...book('cloud-one'), cloudFamilyId: 'family-one', cloudBookId: 'source-one', cloudVersion: 7, cloudLocalRevision: 3 };
  const f = await fixture([shared], { CloudSync: sync.CloudSync });
  await f.click('edit-library');
  assert.match(f.cover(0).getAttribute('aria-label'), /^編輯 /);
  f.cover(0).click(); await settle();
  assert.equal(f.app.getView(), 'editor');
  f.setEditor('家人修改', '平板修改後的全文。');
  f.$('editor-form').dispatch('submit'); await settle();
  assert.equal(sync.current.saves.length, 1);
  assert.deepEqual(sync.current.saves[0].expected, { expectedVersion: 7, expectedLocalRevision: 3 });
  assert.equal(sync.current.saves[0].input.id, 'cloud-one');
  assert.equal(f.store.books[0].text, '平板修改後的全文。');
});

test('cloud delete explains the family-wide change and uses the shared writer', async () => {
  const sync = cloudDouble();
  const shared = { ...book('cloud-delete'), cloudFamilyId: 'family-one', cloudBookId: 'source-delete', cloudVersion: 2, cloudLocalRevision: 2 };
  const f = await fixture([shared], { CloudSync: sync.CloudSync });
  await f.click('edit-library');
  f.$('book-grid').children[0].children.find((element) => element.className === 'delete-book').click(); await settle();
  assert.match(f.$('confirm-description').textContent, /家庭書架|其他裝置/);
  f.$('confirm-dialog').close('cancel'); await settle();
  assert.deepEqual(sync.current.deletes, []);
  f.$('book-grid').children[0].children.find((element) => element.className === 'delete-book').click(); await settle();
  f.$('confirm-dialog').close('accept'); await settle();
  assert.deepEqual(sync.current.deletes, ['cloud-delete']);
  assert.deepEqual(sync.current.deleteExpectations, [{ expectedVersion: 2, expectedLocalRevision: 2 }]);
  assert.equal(f.store.books.length, 0);
});

test('a durable offline cloud save reports pending upload without losing the article', async () => {
  const sync = cloudDouble({ pendingSave: true });
  const f = await fixture([], { CloudSync: sync.CloudSync });
  await f.click('add-first'); f.setEditor('離線草稿', '  暫時離線仍保留的全文。  ');
  f.$('editor-form').dispatch('submit'); await settle();
  assert.equal(f.app.getView(), 'shelf');
  assert.equal(f.store.books[0].text, '  暫時離線仍保留的全文。  ');
  assert.match(f.$('app-message').textContent, /已儲存在這部裝置/);
  assert.doesNotMatch(f.$('app-message').textContent, /失敗|已更新/);
  assert.match(f.$('shelf-storage-note').textContent, /等待更新/);
  assert.equal(f.$('editor-error').hidden, true);
});

test('cloud changes retain their input when durable local saving fails', async () => {
  const sync = cloudDouble({ save: async () => { throw new Error('裝置空間不足，輸入仍在。'); } });
  const f = await fixture([], { CloudSync: sync.CloudSync });
  await f.click('add-first'); f.setEditor('保留輸入', '不能儲存時仍然完整的全文。');
  f.$('editor-form').dispatch('submit'); await settle();
  assert.equal(f.app.getView(), 'editor');
  assert.equal(f.$('book-text').value, '不能儲存時仍然完整的全文。');
  assert.equal(f.$('editor-error').hidden, false);
  assert.match(f.$('editor-error').textContent, /空間不足/);
  assert.equal(f.$('save-book').disabled, false);
});

test('cloud settings use shared password controls and logout returns to login', async () => {
  const sync = cloudDouble();
  const f = await fixture([book('retained')], { CloudSync: sync.CloudSync });
  await f.click('open-settings');
  assert.equal(f.$('password-settings').hidden, false);
  assert.equal(f.$('connect-family-form').hidden, true);
  assert.equal(f.$('sync-family').hidden, true);
  assert.equal(f.$('disconnect-family').hidden, true);
  await f.click('logout');
  assert.equal(sync.current.logouts, 1);
  assert.equal(f.app.getView(), 'login');
  assert.equal(f.$('login-form').hidden, false);
  for (const name of ['shelf', 'editor', 'reader', 'settings']) assert.equal(f.$(name + '-view').hidden, true);
  assert.equal(f.store.books[0].id, 'retained');
});

test('cloud startup preserves standalone books and labels them as local', async () => {
  const sync = cloudDouble();
  const f = await fixture([book('original-local')], { CloudSync: sync.CloudSync });
  assert.equal(sync.current.saves.length, 0);
  assert.equal(sync.current.deletes.length, 0);
  assert.equal(f.store.books[0].id, 'original-local');
  assert.equal(f.$('book-grid').children[0].children.find((element) => element.className === 'family-book-label').textContent, '只在這部裝置');
});

test('an offline logout still gates the device and explains that the server session is pending', async () => {
  const status = '這部裝置已登出。暫時無法連到伺服器，重新連網後請再確認登出。';
  const sync = cloudDouble({ logout: async (client) => { client.emit({ status }); throw new Error('offline'); } });
  const f = await fixture([book('cached-logout')], { CloudSync: sync.CloudSync }); await f.click('open-settings');
  f.$('current-password').value = 'old-fixture';
  await f.click('logout');
  assert.equal(f.app.getView(), 'login');
  assert.equal(f.$('login-error').textContent, status);
  assert.equal(f.$('login-error').hidden, false);
  assert.equal(f.$('current-password').value, '');
  assert.equal(f.store.books.length, 1);
});

test('a remembered offline device labels its cached library as waiting for the latest version', async () => {
  const status = '目前離線，先顯示這部裝置已保存的課文。連網後會自動讀取最新版本。';
  const sync = cloudDouble({ state: { offline: true, stale: true, status } });
  const f = await fixture([book('offline-cache')], { CloudSync: sync.CloudSync });
  assert.equal(f.app.getView(), 'shelf');
  assert.equal(f.$('shelf-storage-note').textContent, status);
  f.cover(0).click(); await settle();
  assert.equal(f.app.getView(), 'reader');
});

test('cloud mode keeps legacy shared lessons read-only', async () => {
  const sync = cloudDouble();
  const legacy = { ...book('legacy'), familyId: 'legacy-family', sourceBookId: 'legacy-source' };
  const f = await fixture([legacy], { CloudSync: sync.CloudSync });
  await f.click('edit-library');
  assert.match(f.cover(0).getAttribute('aria-label'), /^閱讀 /);
  assert.equal(f.$('book-grid').children[0].children.some((element) => element.className === 'delete-book'), false);
  f.cover(0).click(); await settle();
  assert.equal(f.app.getView(), 'reader');
  assert.equal(sync.current.saves.length, 0);
});

test('cloud automatic updates wait while the user is reading and editing', async () => {
  const sync = cloudDouble();
  const f = await fixture([book('cloud-local')], { CloudSync: sync.CloudSync });
  f.environment.dispatch('online'); await settle();
  assert.equal(sync.current.syncs.length, 1);
  f.cover(0).click(); await settle();
  f.environment.dispatch('pageshow'); await settle();
  assert.equal(sync.current.syncs.length, 1);
  await f.click('reader-back');
  const afterReturn = sync.current.syncs.length;
  await f.click('edit-library'); f.cover(0).click(); await settle();
  f.environment.dispatch('online'); await settle();
  assert.equal(sync.current.syncs.length, afterReturn);
  assert.equal(f.app.getView(), 'editor');
});

test('cloud shelf polling pauses in the background and is removed on destruction', async () => {
  const sync = cloudDouble();
  const f = await fixture([], { CloudSync: sync.CloudSync, intervals: true });
  assert.equal(f.environment.intervals.size, 1);
  const interval = [...f.environment.intervals.values()][0];
  assert.equal(interval.delay, 30000);
  f.document.visibilityState = 'hidden';
  interval.callback(); await settle();
  assert.equal(sync.current.syncs.length, 0);
  f.document.visibilityState = 'visible';
  interval.callback(); await settle();
  assert.equal(sync.current.syncs.length, 1);
  assert.equal(sync.current.syncs[0], undefined);
  f.app.destroy();
  assert.equal(f.environment.intervals.size, 0);
  interval.callback(); await settle();
  assert.equal(sync.current.syncs.length, 1);
});

test('returning to the shelf, foregrounding and reconnecting all request a fresh pull', async () => {
  const sync = cloudDouble(), f = await fixture([book('auto-refresh')], { CloudSync: sync.CloudSync });
  f.environment.dispatch('online'); await settle();
  f.environment.dispatch('pageshow'); await settle();
  f.document.visibilityState = 'visible'; f.document.dispatch('visibilitychange'); await settle();
  assert.deepEqual(sync.current.syncs, [{ manual: true }, { manual: true }, { manual: true }]);
  f.cover(0).click(); await settle();
  f.environment.dispatch('online'); await settle();
  assert.equal(sync.current.syncs.length, 3);
  await f.click('reader-back');
  assert.deepEqual(sync.current.syncs[3], { manual: true });
  await sync.current.options.onLibrary(); await settle();
  assert.equal(sync.current.syncs.length, 4, 'a library callback does not schedule another pull');
});

test('an unauthenticated cloud connection keeps every content screen locked', async () => {
  const sync = cloudDouble({ state: { connected: false, loginRequired: true } });
  const f = await fixture([book('private')], { CloudSync: sync.CloudSync });
  assert.equal(f.app.getView(), 'login');
  for (const id of ['add-first', 'add-book', 'edit-library', 'open-settings']) assert.equal(f.$(id).disabled, true, id);
  await f.click('add-first'); await f.click('open-settings');
  f.cover(0).click(); await settle();
  assert.equal(f.app.getView(), 'login');
  sync.current.emit({ busy: false });
  await f.click('add-first');
  assert.equal(f.app.getView(), 'login');
  for (const name of ['shelf', 'editor', 'reader', 'settings']) assert.equal(f.$(name + '-view').hidden, true);
});

test('cloud settings can restore a locally retained deletion as a new shared lesson', async () => {
  const removed = book('removed', '誤刪課文');
  const sync = cloudDouble({ trash: [{ trashId: 'trash-one', book: removed, deletedAt: 10 }] });
  const f = await fixture([], { CloudSync: sync.CloudSync });
  await f.click('open-settings');
  assert.equal(f.$('cloud-trash').hidden, false);
  assert.equal(f.$('cloud-trash-empty').hidden, true);
  const restore = f.$('cloud-trash-list').children[0].children[1];
  assert.equal(restore.getAttribute('aria-label'), '還原 誤刪課文');
  restore.click(); await settle();
  assert.deepEqual(sync.current.restores, ['trash-one']);
  assert.equal(f.store.books.length, 1);
  assert.equal(f.store.books[0].title, removed.title);
  assert.notEqual(f.store.books[0].id, removed.id);
  assert.equal(f.$('cloud-trash-list').children.length, 0);
  assert.equal(f.$('cloud-trash-empty').hidden, false);
  assert.match(f.$('app-message').textContent, /已還原/);
});

test('cloud restoration prevents duplicate clicks and preserves its entry on failure', async () => {
  const waiting = deferred();
  const sync = cloudDouble({ trash: [{ trashId: 'trash-pending', book: book('removed'), deletedAt: 10 }], restore: () => waiting.promise });
  const f = await fixture([], { CloudSync: sync.CloudSync });
  await f.click('open-settings');
  const restore = f.$('cloud-trash-list').children[0].children[1];
  restore.click(); restore.click(); await settle();
  assert.deepEqual(sync.current.restores, ['trash-pending']);
  assert.equal(restore.disabled, true);
  waiting.reject(new Error('裝置暫時未能儲存，刪除備份已保留。')); await settle();
  assert.equal(f.$('cloud-trash-list').children.length, 1);
  assert.equal(f.$('cloud-trash-list').children[0].children[1].disabled, false);
  assert.match(f.$('app-message').textContent, /備份已保留/);
});

class IntegrationLibrary extends RealLibraryStore {
  constructor() { super({ makeId: () => webcrypto.randomUUID() }); this.value = { version: 1, books: [], settings: {} }; this.tail = Promise.resolve(); }
  async open() { return this; }
  transaction(write, update) {
    const task = this.tail.then(() => {
      const value = clone(this.value), result = update(value);
      if (write) this.value = value;
      return clone(result);
    });
    this.tail = task.catch(() => {}); return task;
  }
}

async function realCloudFixture() {
  const familyId = webcrypto.randomUUID(), key = newFamilyKey(webcrypto);
  const keyHash = await cloudKeyHash(key, webcrypto), rows = new Map(), mutations = new Map();
  const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const backend = { offline: false, rows, password: 'fixture-2468', sessionVersion: 1,
    async fetch(session, address, options = {}) {
      if (backend.offline) throw new TypeError('offline');
      assert.equal(options.credentials, 'same-origin');
      assert.equal(options.headers?.Authorization, undefined);
      const url = new URL(address);
      const body = options.body ? JSON.parse(options.body) : {};
      const authenticated = () => response({ authenticated: true, id: familyId, key, keyHash });
      if (url.pathname === '/api/login') {
        if (body.password !== backend.password) return response({}, 401);
        session.version = backend.sessionVersion; return authenticated();
      }
      if (url.pathname === '/api/logout') { session.version = 0; return response({ authenticated: false }); }
      if (session.version !== backend.sessionVersion) return response({}, 401);
      if (url.pathname === '/api/session') return authenticated();
      if (url.pathname === '/api/password') {
        if (body.currentPassword !== backend.password) return response({}, 400);
        backend.password = body.newPassword; backend.sessionVersion += 1; session.version = backend.sessionVersion; return authenticated();
      }
      if (url.pathname === '/api/family') return response({ id: familyId, keyHash, books: [...rows.values()].filter((row) => !row.deleted), deleted: [...rows.values()].filter((row) => row.deleted).map(({ id, version }) => ({ id, version })) });
      const id = url.pathname.split('/').at(-1);
      if (mutations.has(body.mutationId)) return response(mutations.get(body.mutationId));
      const existing = rows.get(id);
      if ((existing?.version || 0) !== body.baseVersion) return response({}, 409);
      const result = { id, version: body.baseVersion + 1, mutationId: body.mutationId, deleted: options.method === 'DELETE' };
      rows.set(id, { id, version: result.version, ...(result.deleted ? { deleted: true } : { envelope: body.envelope }) });
      mutations.set(body.mutationId, result); return response(result);
    },
  };
  const device = async () => {
    const location = new URL('https://family-ui.example/'), session = { version: 0 };
    const metadata = { value: null, async get() { return clone(this.value); }, async set(value) { this.value = clone(value); }, async clear() { this.value = null; } };
    class Client extends RealCloudSync { constructor(configuration) { super({ ...configuration, metadata }); } }
    const f = await fixture([], { store: new IntegrationLibrary(), CloudSync: Client, location, environment: { crypto: webcrypto, history: { replaceState(_state, _title, next) { location.href = new URL(next, location.href).href; } }, fetch: (url, options) => backend.fetch(session, url, options) } });
    assert.equal(f.app.getView(), 'login');
    f.$('login-password').value = backend.password; f.$('login-form').dispatch('submit');
    await settleUntil(() => f.app.getView() === 'shelf');
    return f;
  };
  return { device, backend, key };
}

async function settleUntil(predicate) {
  for (let attempt = 0; attempt < 2000; attempt += 1) { if (predicate()) return; await settle(); }
  assert.fail('UI operation did not finish');
}

test('real cloud UI and storage share articles and preserve the reader when text changes', async () => {
  const server = await realCloudFixture(), first = await server.device(), second = await server.device();
  assert.equal(first.environment.location.hash, '');
  assert.equal(first.app.family.state.connected, true);
  await first.click('add-first'); first.setEditor('兩部裝置', '  第一版全文。\n\n保留段落。  ');
  first.$('editor-form').dispatch('submit'); await settleUntil(() => first.app.getView() === 'shelf');
  const initial = (await first.store.listBooks())[0];
  assert.equal(initial.cloudVersion, 1);
  assert.equal(JSON.stringify(server.backend.rows.get(initial.cloudBookId)).includes(initial.text), false);
  await second.app.family.sync({ manual: true });
  assert.equal((await second.store.listBooks())[0].text, initial.text);
  first.cover(0).click(); await settle(); first.app.reader.turnPage(1); await first.app.flush();
  await second.click('edit-library'); second.cover(0).click(); await settle();
  second.setEditor('兩部裝置', '家人在另一部裝置修改的第二版全文。');
  second.$('editor-form').dispatch('submit'); await settleUntil(() => second.app.getView() === 'shelf');
  await first.app.family.sync({ manual: true }); await first.app.flush();
  assert.equal(first.app.getView(), 'shelf');
  assert.equal((await first.store.getBook(initial.id)).anchor, 0);
  assert.equal((await first.store.getBook(initial.id)).text, '家人在另一部裝置修改的第二版全文。');
  assert.match(first.$('app-message').textContent, /家庭課文已更新/);
  const encrypted = server.backend.rows.get(initial.cloudBookId);
  assert.equal((await decryptLibrary(encrypted.envelope, server.key, webcrypto)).books[0].text, (await first.store.getBook(initial.id)).text);
});

test('real cloud UI keeps an offline save and later restores a removed lesson as a new copy', async () => {
  const server = await realCloudFixture(), f = await server.device();
  server.backend.offline = true;
  await f.click('add-first'); f.setEditor('離線和還原', '離線保存的完整文章。');
  f.$('editor-form').dispatch('submit'); await settleUntil(() => f.app.getView() === 'shelf');
  assert.equal(f.app.family.state.pending, true);
  assert.match(f.$('app-message').textContent, /已儲存在這部裝置/);
  server.backend.offline = false; await f.app.family.sync({ manual: true });
  const original = (await f.store.listBooks())[0];
  assert.equal(original.cloudVersion, 1);
  await f.click('edit-library');
  f.$('book-grid').children[0].children.find((element) => element.className === 'delete-book').click(); await settle();
  f.$('confirm-dialog').close('accept'); await settleUntil(() => f.$('book-grid').children.length === 0);
  await f.click('open-settings');
  assert.equal(f.$('cloud-trash-list').children.length, 1);
  f.$('cloud-trash-list').children[0].children[1].click();
  await settleUntil(() => f.$('cloud-trash-list').children.length === 0);
  const restored = (await f.store.listBooks())[0];
  assert.equal(restored.text, original.text);
  assert.notEqual(restored.cloudBookId, original.cloudBookId);
  assert.equal(restored.cloudVersion, 1);
  assert.equal(f.app.family.state.pending, false);
});

test('changing the real shared password keeps this device and gates another device on its next request', async () => {
  const server = await realCloudFixture(), first = await server.device(), second = await server.device();
  await first.click('open-settings');
  first.$('current-password').value = server.backend.password;
  first.$('new-password').value = '1357'; first.$('confirm-password').value = '1357';
  first.$('password-form').dispatch('submit');
  await settleUntil(() => !first.$('password-success').hidden);
  assert.equal(first.app.getView(), 'settings');
  assert.equal(first.app.family.state.connected, true);
  await first.app.family.sync({ manual: true });
  await second.app.family.sync({ manual: true }).catch(() => {});
  assert.equal(second.app.getView(), 'login');
  assert.equal(second.$('shelf-view').hidden, true);
  second.$('login-password').value = '1357'; second.$('login-form').dispatch('submit');
  await settleUntil(() => second.app.getView() === 'shelf');
  assert.equal(second.app.family.state.connected, true);
});

test('logout keeps cached cloud lessons behind the login screen', async () => {
  const sync = cloudDouble();
  const shared = { ...book('disconnect-view'), cloudFamilyId: 'family-one', cloudBookId: 'source-disconnect', cloudVersion: 1, cloudLocalRevision: 1 };
  const f = await fixture([shared], { CloudSync: sync.CloudSync });
  await f.click('edit-library');
  assert.match(f.cover(0).getAttribute('aria-label'), /^編輯 /);
  await f.click('open-settings'); await f.click('logout');
  assert.equal(f.app.getView(), 'login');
  assert.equal(f.$('shelf-view').hidden, true);
  f.cover(0).click(); await settle();
  assert.equal(f.app.getView(), 'login');
  assert.equal(f.app.reader.opened.length, 0);
  assert.equal(f.store.books.length, 1);
});
