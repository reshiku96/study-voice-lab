import test from 'node:test';
import assert from 'node:assert/strict';
import { LibraryStore } from '../storage.js';

const duplicate = (value) => structuredClone(value);

// This test IndexedDB runs queued transactions, publishes writes only on
// completion, and rolls back put failures. No file or browser data is touched.
class TestIndexedDB {
  constructor() { this.records = new Map(); this.failNextWrite = false; this.writes = 0; }
  open(name) {
    const request = {};
    queueMicrotask(() => {
      const created = !this.records.has(name);
      if (created) this.records.set(name, { tail: Promise.resolve(), value: undefined, stores: new Set() });
      const record = this.records.get(name);
      request.result = {
        objectStoreNames: { contains: (name) => record.stores.has(name) },
        createObjectStore: (name) => record.stores.add(name),
        transaction: (store, mode) => {
          assert.equal(store, 'library');
          return new TestTransaction(this, record, mode);
        },
        close() {},
      };
      if (created) request.onupgradeneeded?.();
      request.onsuccess?.();
    });
    return request;
  }
}

class TestTransaction {
  constructor(factory, record, mode) {
    this.factory = factory; this.record = record; this.mode = mode; this.queue = []; this.active = true;
    let unlock;
    const previous = record.tail;
    record.tail = new Promise((resolve) => { unlock = resolve; });
    this.unlock = unlock;
    previous.then(() => {
      this.value = duplicate(record.value);
      this.ready = true;
      this.pump();
    });
  }
  objectStore() {
    return {
      get: (key) => this.request('get', key),
      put: (value, key) => this.request('put', key, duplicate(value)),
    };
  }
  request(type, key, value) {
    assert.equal(key, 'current');
    const request = {};
    this.queue.push({ type, value, request });
    this.pump();
    return request;
  }
  pump() {
    if (!this.ready || this.running || !this.active) return;
    this.running = true;
    queueMicrotask(() => {
      const next = this.queue.shift();
      if (!this.active) return;
      if (!next) {
        if (this.mode === 'readwrite') this.record.value = duplicate(this.value);
        this.active = false; this.running = false; this.unlock(); this.oncomplete?.();
        return;
      }
      if (next.type === 'put') {
        assert.equal(this.mode, 'readwrite');
        if (this.factory.failNextWrite) {
          this.factory.failNextWrite = false;
          this.error = new Error('QuotaExceededError');
          this.onerror?.(); this.abort();
          return;
        }
        this.factory.writes += 1; this.value = next.value;
      } else next.request.result = duplicate(this.value);
      next.request.onsuccess?.();
      this.running = false; this.pump();
    });
  }
  abort() {
    if (!this.active) return;
    this.active = false; this.queue.length = 0; this.unlock();
    queueMicrotask(() => this.onabort?.());
  }
}

function fixture() {
  const indexedDB = new TestIndexedDB();
  let id = 0; let now = 100;
  const options = { indexedDB, now: () => ++now, makeId: () => 'test-' + ++id };
  return { indexedDB, options, store: new LibraryStore(options) };
}

test('a new library remains empty and never reads or removes old test-page data', async () => {
  const context = fixture();
  let accessed = 0;
  Object.defineProperty(context.options, 'localStorage', { get() { accessed += 1; throw new Error('Must not read legacy data'); } });
  const store = await new LibraryStore(context.options).open();
  assert.deepEqual(await store.listBooks(), []);
  assert.equal(accessed, 0);
  assert.equal(context.indexedDB.writes, 0);
  assert.deepEqual(await store.getSettings(), { language: 'yue', rate: 0.8, fontSize: 29, preferredVoices: {}, showBuddy: true });
});

test('same titles remain separate and long Unicode passages round-trip exactly', async () => {
  const { store } = fixture(); await store.open();
  const text = '  𠮷仔😀<b>花</b>。\n\n'.replaceAll('\n', String.fromCharCode(10)).repeat(350);
  const first = await store.saveBook({ title: ' 同名 ', text });
  const second = await store.saveBook({ title: '同名', text: '另一篇。' });
  assert.notEqual(first.id, second.id);
  assert.equal(first.title, '同名');
  assert.equal((await store.getBook(first.id)).text, text);
  assert.ok(text.length > 2000);
  assert.equal((await store.listBooks()).length, 2);
  const outside = await store.listBooks(); outside[0].text = '無效外部變更。';
  assert.equal((await store.getBook(first.id)).text, text);
});

test('queued readwrite transactions do not lose concurrent creates', async () => {
  const { store, options } = fixture(); await store.open();
  const other = await new LibraryStore(options).open();
  await Promise.all([store.saveBook({ title: '一', text: '第一篇。' }), other.saveBook({ title: '二', text: '第二篇。' })]);
  assert.deepEqual((await store.listBooks()).map((book) => book.text), ['第一篇。', '第二篇。']);
});

test('renaming preserves the reading position and changing the passage starts from its beginning', async () => {
  const { store } = fixture(); await store.open();
  const book = await store.saveBook({ title: '原名', text: '第一句，第二句。', character: 'shelly' });
  const positioned = await store.savePosition(book.id, 5);
  assert.equal(positioned.anchor, 5);
  assert.ok(positioned.lastReadAt > book.updatedAt);
  const renamed = await store.saveBook({ id: book.id, title: '新名', text: book.text });
  assert.equal(renamed.anchor, 5);
  assert.equal(renamed.character, 'shelly');
  assert.equal(renamed.createdAt, book.createdAt);
  assert.equal((await store.saveBook({ id: book.id, title: '新名', text: '全新課文。', anchor: 3 })).anchor, 0);
  assert.equal((await store.savePosition(book.id, 999)).anchor, '全新課文。'.length - 1);
  assert.equal((await store.savePosition(book.id, -99)).anchor, 0);
});

test('preferences merge language-specific voices and reject invalid changes atomically', async () => {
  const { store } = fixture(); await store.open();
  await store.saveSettings({ language: 'cmn', preferredVoices: { yue: 'HK-local' }, rate: 0.7 });
  const settings = await store.saveSettings({ preferredVoices: { cmn: 'CN-local' }, showBuddy: false });
  assert.deepEqual(settings.preferredVoices, { yue: 'HK-local', cmn: 'CN-local' });
  assert.equal(settings.language, 'cmn');
  await assert.rejects(store.saveSettings({ fontSize: 999, language: 'yue' }), /設定/);
  assert.deepEqual(await store.getSettings(), settings);
});

test('a backup restores exact passages, covers, reading positions and preferences in a new library', async () => {
  const { store } = fixture(); await store.open();
  const text = '　山上的花兒，開了。' + String.fromCharCode(10, 10) + '小鳥飛來。';
  const book = await store.saveBook({ title: '原文', text, character: 'astro' });
  await store.savePosition(book.id, 9);
  await store.saveSettings({ language: 'cmn', fontSize: 33, rate: 0.6, showBuddy: false });
  const backup = JSON.stringify(await store.exportBackup());
  const other = await fixture().store.open();
  assert.equal(other.inspectBackup(backup).count, 1);
  assert.deepEqual(await other.importBackup(backup), { added: 1, skipped: 0, total: 1 });
  assert.deepEqual(await other.listBooks(), await store.listBooks());
  assert.deepEqual(await other.getSettings(), await store.getSettings());
});

test('restore skips duplicate contents and preserves both passages when their IDs collide', async () => {
  const { store } = fixture(); await store.open();
  const first = await store.saveBook({ title: '同名', text: '原有內容。' });
  const backup = await store.exportBackup();
  backup.books.push({ ...first, title: '另一標題' });
  backup.books.push({ ...first, text: '不同的內容。' });
  const original = duplicate(backup);
  assert.deepEqual(await store.importBackup(backup), { added: 1, skipped: 2, total: 2 });
  const books = await store.listBooks();
  assert.notEqual(books[0].id, books[1].id);
  assert.equal(books[0].text, '原有內容。');
  assert.equal(books[1].text, '不同的內容。');
  assert.deepEqual(backup, original);
});

test('every backup entry is checked before restore can write any data', async () => {
  const { store, indexedDB } = fixture(); await store.open();
  const first = await store.saveBook({ title: '保留', text: '不能被覆蓋。' });
  const before = await store.exportBackup();
  const backup = duplicate(before); backup.books[0].text = '新內容。'; backup.books.push({ title: '壞檔' });
  const writes = indexedDB.writes;
  await assert.rejects(store.importBackup(backup), /格式不正確/);
  assert.equal(indexedDB.writes, writes);
  assert.deepEqual(await store.getBook(first.id), before.books[0]);
  for (const input of ['{', '{}', null, { format: 'study-reading-library', version: 2, books: [] }]) {
    await assert.rejects(store.importBackup(input), /備份|讀取/);
  }
});

test('a failed IndexedDB write rolls back imported passages and imported settings together', async () => {
  const { store, indexedDB } = fixture(); await store.open();
  await store.saveBook({ title: '原有', text: '原有內容。' });
  const backup = await store.exportBackup();
  backup.books[0].text = '另一篇內容。'; backup.settings.language = 'cmn';
  const beforeBooks = await store.listBooks(); const beforeSettings = await store.getSettings();
  indexedDB.failNextWrite = true;
  await assert.rejects(store.importBackup(backup), /未能保存課文/);
  assert.deepEqual(await store.listBooks(), beforeBooks);
  assert.deepEqual(await store.getSettings(), beforeSettings);
});

test('deleted passages stay deleted after reopen and no legacy migration can recreate them', async () => {
  const { store, options } = fixture(); await store.open();
  const book = await store.saveBook({ title: '測試', text: '可以刪除。' });
  assert.equal(await store.deleteBook(book.id), true);
  assert.equal(await store.deleteBook(book.id), false);
  store.close();
  const reopened = await new LibraryStore(options).open();
  assert.deepEqual(await reopened.listBooks(), []);
  assert.equal(await reopened.getBook(book.id), null);
  assert.equal(await reopened.savePosition(book.id, 1), null);
});

test('invalid or unavailable storage never reports a successful save', async () => {
  const missing = new LibraryStore({ indexedDB: null });
  await assert.rejects(missing.open(), /無法保存課文/);
  const { store } = fixture();
  await assert.rejects(store.listBooks(), /尚未開啟/);
  await store.open();
  await assert.rejects(store.saveBook({ title: '空白', text: '　。。' }), /內容/);
  await assert.rejects(store.saveBook({ title: ' ', text: '內容。' }), /標題/);
  await assert.rejects(store.saveBook({ id: 'gone', title: '不存在', text: '內容。' }), /找不到/);
  assert.deepEqual(await store.listBooks(), []);
});
