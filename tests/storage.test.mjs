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

const familyBook = (id, changes = {}) => ({ id, title: '家庭課文', text: '第一句，第二句。', character: 'shelly', createdAt: 50, updatedAt: 60, ...changes });

test('family sync adds its own books without replacing local books with colliding IDs or matching text', async () => {
  const { store } = fixture(); await store.open();
  const local = await store.saveBook({ title: '本機', text: '第一句，第二句。' });
  await store.savePosition(local.id, 4);
  await store.saveSettings({ language: 'cmn', rate: 0.6 });
  assert.equal(await store.getFamilyRevision('family-a'), null);
  assert.deepEqual(await store.applyFamilyLibrary({ id: 'family-a', revision: 1, books: [familyBook(local.id)] }), { added: 1, updated: 0, removed: 0, total: 2, revision: 1, unchanged: false });
  const books = await store.listBooks();
  assert.equal(books[0].id, local.id);
  assert.equal(books[0].anchor, 4);
  assert.equal(books[0].familyId, undefined);
  assert.notEqual(books[1].id, local.id);
  assert.equal(books[1].familyId, 'family-a');
  assert.equal(books[1].sourceBookId, local.id);
  assert.equal(books[1].anchor, 0);
  assert.equal(books[1].lastReadAt, 0);
  assert.equal(await store.getFamilyRevision('family-a'), 1);
  assert.equal((await store.getSettings()).rate, 0.6);
  assert.equal((await store.getSettings()).language, 'cmn');
});

test('family updates preserve device reading position for identical text and reset only changed text', async () => {
  const { store, options } = fixture(); await store.open();
  const original = familyBook('source-a', { text: '　花兒開了。\n\n小鳥飛來了。', originalText: '　花兒開了。\n\n小鳥飛來了撃。' });
  await store.applyFamilyLibrary({ id: 'family-a', revision: 1, books: [original] });
  const first = (await store.listBooks())[0];
  const read = await store.savePosition(first.id, 9);
  await store.applyFamilyLibrary({ id: 'family-a', revision: 2, books: [{ ...original, title: '新標題', character: 'astro', updatedAt: 70 }] });
  let updated = await store.getBook(first.id);
  assert.equal(updated.id, first.id);
  assert.equal(updated.title, '新標題');
  assert.equal(updated.character, 'astro');
  assert.equal(updated.text, original.text);
  assert.equal(updated.originalText, original.originalText);
  assert.equal(updated.anchor, 9);
  assert.equal(updated.lastReadAt, read.lastReadAt);
  await store.applyFamilyLibrary({ id: 'family-a', revision: 3, books: [{ ...original, text: '全新的文章。', originalText: undefined, updatedAt: 80 }] });
  updated = await store.getBook(first.id);
  assert.equal(updated.anchor, 0);
  assert.equal(updated.lastReadAt, read.lastReadAt);
  assert.equal(updated.originalText, undefined);
  store.close();
  const reopened = await new LibraryStore(options).open();
  assert.deepEqual(await reopened.getBook(first.id), updated);
  assert.equal(await reopened.getFamilyRevision('family-a'), 3);
});

test('sync deletion is restricted to the current family and revision rollback cannot resurrect books', async () => {
  const { store } = fixture(); await store.open();
  const local = await store.saveBook({ title: '保留本機', text: '本機內容。' });
  await store.applyFamilyLibrary({ id: 'family-b', revision: 5, books: [familyBook('same-source')] });
  await store.applyFamilyLibrary({ id: 'family-a', revision: 1, books: [familyBook('same-source'), familyBook('remove-me', { text: '稍後刪除。' })] });
  const first = await store.listBooks();
  const otherFamily = first.find((book) => book.familyId === 'family-b');
  assert.deepEqual(await store.applyFamilyLibrary({ id: 'family-a', revision: 2, books: [] }), { added: 0, updated: 0, removed: 2, total: 2, revision: 2, unchanged: false });
  assert.deepEqual(await store.listBooks(), [await store.getBook(local.id), otherFamily]);
  await assert.rejects(store.applyFamilyLibrary({ id: 'family-a', revision: 1, books: [familyBook('remove-me')] }), /版本較舊/);
  assert.equal((await store.listBooks()).length, 2);
  assert.equal(await store.getFamilyRevision('family-b'), 5);
});

test('repeating the same family revision is idempotent and cannot change local reading position', async () => {
  const { store } = fixture(); await store.open();
  const library = { id: 'family-a', revision: 0, books: [familyBook('source-a')] };
  await store.applyFamilyLibrary(library);
  const book = (await store.listBooks())[0];
  await store.savePosition(book.id, 5);
  assert.deepEqual(await store.applyFamilyLibrary(library), { added: 0, updated: 0, removed: 0, total: 1, revision: 0, unchanged: true });
  assert.equal((await store.getBook(book.id)).anchor, 5);
  await store.applyFamilyLibrary({ ...library, books: [] });
  assert.equal((await store.listBooks()).length, 1);
});

test('ordinary editing and deletion cannot mutate shared lessons while reading positions remain device-local', async () => {
  const { store } = fixture(); await store.open();
  await store.applyFamilyLibrary({ id: 'family-a', revision: 1, books: [familyBook('source-a')] });
  const shared = (await store.listBooks())[0];
  await assert.rejects(store.saveBook({ ...shared, title: '非法修改' }), /電腦修改/);
  await assert.rejects(store.deleteBook(shared.id), /電腦刪除/);
  assert.deepEqual(await store.getBook(shared.id), shared);
  assert.equal((await store.savePosition(shared.id, 3)).anchor, 3);
  const local = await store.saveBook({ title: '本機', text: '自由管理。', familyId: 'family-a', sourceBookId: 'spoof' });
  assert.equal(local.familyId, undefined);
  assert.equal(await store.deleteBook(local.id), true);
});

test('family validation finishes before writes and rejects duplicate source IDs atomically', async () => {
  const { store, indexedDB } = fixture(); await store.open();
  await store.applyFamilyLibrary({ id: 'family-a', revision: 1, books: [familyBook('source-a')] });
  const before = await store.listBooks();
  const writes = indexedDB.writes;
  const invalid = [
    null, { id: 'family-a', revision: -1, books: [] },
    { id: 'family-a', revision: Number.MAX_SAFE_INTEGER + 1, books: [] },
    { id: 'family-a', revision: 2, books: [familyBook('dup'), familyBook('dup')] },
    { id: '', revision: 2, books: [] },
    { id: 'bad\nfamily', revision: 2, books: [] },
    { id: 'family-a', revision: 2, books: [familyBook('a', { text: '。。' })] },
    { id: 'family-a', revision: 2, books: [familyBook('a', { character: 'unknown' })] },
    { id: 'family-a', revision: 2, books: [familyBook('a', { updatedAt: NaN })] },
    { id: 'family-a', revision: 2, books: [familyBook('a', { originalText: {} })] },
  ];
  for (const input of invalid) await assert.rejects(store.applyFamilyLibrary(input), /格式不正確/);
  assert.equal(indexedDB.writes, writes);
  assert.deepEqual(await store.listBooks(), before);
  assert.equal(await store.getFamilyRevision('family-a'), 1);
});

test('failed family sync rolls back additions, replacements, deletions and revision together', async () => {
  const { store, indexedDB } = fixture(); await store.open();
  await store.applyFamilyLibrary({ id: 'family-a', revision: 1, books: [familyBook('a'), familyBook('b')] });
  const before = await store.listBooks();
  indexedDB.failNextWrite = true;
  await assert.rejects(store.applyFamilyLibrary({ id: 'family-a', revision: 2, books: [familyBook('a', { text: '更新的文字。' }), familyBook('c')] }), /未能保存課文/);
  assert.deepEqual(await store.listBooks(), before);
  assert.equal(await store.getFamilyRevision('family-a'), 1);
});

test('simultaneous sync and position saves remain atomic', async () => {
  const { store, options } = fixture(); await store.open();
  const other = await new LibraryStore(options).open();
  await store.applyFamilyLibrary({ id: 'family-a', revision: 1, books: [familyBook('a')] });
  const book = (await store.listBooks())[0];
  await Promise.all([
    store.savePosition(book.id, 6),
    other.applyFamilyLibrary({ id: 'family-a', revision: 2, books: [familyBook('a', { title: '新標題' }), familyBook('b')] }),
  ]);
  assert.equal((await store.getBook(book.id)).anchor, 6);
  assert.equal((await store.getBook(book.id)).title, '新標題');
  assert.equal((await store.listBooks()).length, 2);
});

test('backups keep shared lesson content while excluding sync ownership, family revisions and private settings', async () => {
  const { store } = fixture(); await store.open();
  await store.applyFamilyLibrary({ id: 'family-a', revision: 4, books: [familyBook('a', { originalText: '第一句，第二句撃。' })] });
  await store.saveSettings({ familyKey: 'must-not-export', pairing: { key: 'must-not-export' } });
  const backup = await store.exportBackup();
  assert.equal(backup.books[0].familyId, undefined);
  assert.equal(backup.books[0].sourceBookId, undefined);
  assert.equal(backup.familyLibraries, undefined);
  assert.equal(backup.settings.familyKey, undefined);
  assert.equal(backup.settings.pairing, undefined);
  assert.equal(backup.books[0].originalText, '第一句，第二句撃。');
  backup.books[0].familyId = 'malicious-owner';
  backup.books[0].sourceBookId = 'malicious-source';
  backup.familyLibraries = [{ id: 'malicious-owner', revision: 999 }];
  const other = await fixture().store.open();
  await other.importBackup(backup);
  const restored = (await other.listBooks())[0];
  assert.equal(restored.familyId, undefined);
  assert.equal(restored.sourceBookId, undefined);
  assert.equal(restored.originalText, backup.books[0].originalText);
  assert.equal(await other.getFamilyRevision('malicious-owner'), null);
  await other.saveBook({ ...restored, title: '可以管理的本機副本' });
  assert.equal(await other.deleteBook(restored.id), true);
});

test('normalization originals survive unchanged edits and backups with explicit restoration support', async () => {
  const { store } = fixture(); await store.open();
  const book = await store.saveBook({ title: '原字', text: '打擊。', originalText: '打撃。' });
  assert.equal(book.originalText, '打撃。');
  const renamed = await store.saveBook({ id: book.id, title: '新標題', text: book.text });
  assert.equal(renamed.originalText, book.originalText);
  const backup = await store.exportBackup();
  assert.equal(store.inspectBackup(backup).books[0].originalText, '打撃。');
  await assert.rejects(store.saveBook({ id: book.id, title: '壞原字', text: book.text, originalText: {} }), /原字格式/);
  assert.equal((await store.getBook(book.id)).title, '新標題');
  const restored = await store.saveBook({ id: book.id, title: '原字', text: '打撃。', originalText: null });
  assert.equal(restored.originalText, undefined);
  const equal = await store.saveBook({ title: '相同', text: '打擊。', originalText: '打擊。' });
  assert.equal(equal.originalText, undefined);
  const second = await store.saveBook({ title: '另改', text: '打擊。', originalText: '打撃。' });
  const edited = await store.saveBook({ id: second.id, title: '另改', text: '家長改了內容。' });
  assert.equal(edited.originalText, undefined);
});

test('the separate manager library hydrates atomically and preserves positions only for unchanged IDs and text', async () => {
  const { store } = fixture(); await store.open();
  const local = await store.saveBook({ title: '舊草稿', text: '原有草稿。' });
  await store.savePosition(local.id, 3);
  const incoming = [familyBook(local.id, { text: local.text, title: '遠端標題' }), familyBook('new-book', { text: '打擊。', originalText: '打撃。' })];
  const books = await store.replaceManagerLibrary({ books: incoming });
  assert.equal(books.length, 2);
  assert.equal(books[0].anchor, 3);
  assert.equal(books[0].title, '遠端標題');
  assert.equal(books[1].anchor, 0);
  assert.equal(books[1].originalText, '打撃。');
  assert.equal(books[1].familyId, undefined);
  assert.equal(books[1].sourceBookId, undefined);
  const changed = await store.replaceManagerLibrary({ books: [{ ...incoming[0], text: '新的內容。', anchor: 999, familyId: 'ignored' }] });
  assert.equal(changed.length, 1);
  assert.equal(changed[0].anchor, 0);
  assert.equal(changed[0].familyId, undefined);
  assert.equal(await store.getBook('new-book'), null);
  assert.equal((await store.saveBook({ ...changed[0], title: '可以繼續編輯' })).title, '可以繼續編輯');
});

test('manager hydration validation and write failure preserve the complete draft', async () => {
  const { store, indexedDB } = fixture(); await store.open();
  const book = await store.saveBook({ title: '草稿', text: '請保留。' });
  const before = await store.listBooks();
  for (const input of [null, {}, { books: [familyBook('duplicate'), familyBook('duplicate')] }, { books: [familyBook('valid'), { id: 'broken' }] }]) {
    await assert.rejects(store.replaceManagerLibrary(input), /格式不正確/);
    assert.deepEqual(await store.listBooks(), before);
  }
  indexedDB.failNextWrite = true;
  await assert.rejects(store.replaceManagerLibrary({ books: [] }), /未能保存課文/);
  assert.deepEqual(await store.getBook(book.id), book);
});

test('manager hydration compares its expected draft inside the same transaction and preserves concurrent edits', async () => {
  const { store, options } = fixture(); await store.open();
  const other = await new LibraryStore(options).open();
  const original = await store.saveBook({ title: '初始草稿', text: '原有文字。' });
  const expectedBooks = await store.listBooks();
  const saved = await other.saveBook({ id: original.id, title: '另一分頁已改', text: original.text });
  await assert.rejects(store.replaceManagerLibrary({ books: [familyBook('remote')], expectedBooks }), /載入期間已有修改/);
  assert.deepEqual(await store.listBooks(), [saved]);
  const empty = [];
  await assert.rejects(store.replaceManagerLibrary({ books: [], expectedBooks: empty }), /草稿已保留/);
  assert.deepEqual(await store.listBooks(), [saved]);
});

test('manager hydration expected draft comparison ignores reading positions and device-only fields', async () => {
  const { store } = fixture(); await store.open();
  const book = await store.saveBook({ title: '草稿', text: '原有的完整文字。', originalText: '原有的完整文字撃。' });
  const expectedBooks = await store.listBooks();
  expectedBooks[0].anchor = 0; expectedBooks[0].lastReadAt = 0;
  expectedBooks[0].familyId = 'ignored-metadata'; expectedBooks[0].sourceBookId = 'ignored-source';
  await store.savePosition(book.id, 4);
  const hydrated = await store.replaceManagerLibrary({ books: [familyBook(book.id, { text: book.text, title: '遠端標題' })], expectedBooks });
  assert.equal(hydrated[0].title, '遠端標題');
  assert.equal(hydrated[0].anchor, 4);
  assert.equal(hydrated[0].familyId, undefined);
});

test('manager hydration expected draft comparison includes originals, timestamps, order and deletions', async () => {
  const { store } = fixture(); await store.open();
  const first = await store.saveBook({ title: '一', text: '第一篇。', originalText: '第一篇撃。' });
  await store.saveBook({ title: '二', text: '第二篇。' });
  const current = await store.listBooks();
  const variants = [
    current.map((book) => book.id === first.id ? { ...book, originalText: '另一份原字。' } : book),
    current.map((book) => book.id === first.id ? { ...book, updatedAt: book.updatedAt + 1 } : book),
    [...current].reverse(),
    current.slice(0, 1),
  ];
  for (const expectedBooks of variants) {
    await assert.rejects(store.replaceManagerLibrary({ books: [], expectedBooks }), /草稿已保留/);
    assert.deepEqual(await store.listBooks(), current);
  }
  for (const expectedBooks of [null, {}, [null]]) await assert.rejects(store.replaceManagerLibrary({ books: [], expectedBooks }), /格式不正確/);
});

test('a late old-text position save cannot replace the zero anchor of a newly synced lesson', async () => {
  const { store } = fixture(); await store.open();
  const old = familyBook('source-a', { text: '這是舊版課文，孩子正在閱讀。' });
  await store.applyFamilyLibrary({ id: 'family-a', revision: 1, books: [old] });
  const book = (await store.listBooks())[0];
  assert.equal((await store.savePosition(book.id, 7, old.text)).anchor, 7);
  await store.applyFamilyLibrary({ id: 'family-a', revision: 2, books: [{ ...old, text: '新版課文，從頭讀。' }] });
  assert.equal(await store.savePosition(book.id, 7, old.text), null);
  assert.equal((await store.getBook(book.id)).anchor, 0);
  assert.equal((await store.savePosition(book.id, 3, '新版課文，從頭讀。')).anchor, 3);
  assert.equal((await store.savePosition(book.id, 4)).anchor, 4);
});
