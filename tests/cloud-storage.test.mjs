import test from 'node:test';
import assert from 'node:assert/strict';
import { LibraryStore } from '../storage.js';

// The real update callbacks run serially against isolated transactional copies.
class MemoryLibrary extends LibraryStore {
  constructor(shared = {}) { let id = 0; super({ makeId: () => 'id-' + ++id, now: () => 100 + id }); this.shared = shared; shared.tail ||= Promise.resolve(); }
  transaction(write, update) {
    const task = this.shared.tail.then(() => {
      const state = structuredClone(this.shared.state || { version: 1, books: [], settings: {} });
      const value = update(state);
      if (write) { if (this.shared.fail) { this.shared.fail = false; throw new Error('測試課文寫入失敗'); } this.shared.state = state; }
      return structuredClone(value);
    });
    this.shared.tail = task.catch(() => {}); return task;
  }
}
const FAMILY = 'family-one';
const input = (title = '課文', text = '完整課文。') => ({ title, text, character: 'dandy' });
const remote = (id = 'remote-one', version = 1, text = '雲端課文。') => ({ id: FAMILY, books: [{ id, version, book: { ...input('雲端', text), id, createdAt: 1, updatedAt: version } }], deleted: [] });

test('cloud lesson and durable upload intent are stored in one transaction', async () => {
  const store = new MemoryLibrary();
  const saved = await store.saveCloudBook(input(), FAMILY);
  const [entry] = await store.getCloudOutbox(FAMILY);
  assert.equal(saved.cloudFamilyId, FAMILY); assert.equal(entry.localId, saved.id);
  assert.equal(entry.baseVersion, 0); assert.equal(entry.book.text, saved.text);
  assert.equal('anchor' in entry.book, false);
  store.shared.fail = true;
  await assert.rejects(store.saveCloudBook(input('第二篇'), FAMILY));
  assert.equal((await store.listBooks()).length, 1); assert.equal((await store.getCloudOutbox(FAMILY)).length, 1);
});

test('connecting never enrolls existing local lessons for upload', async () => {
  const store = new MemoryLibrary(); const local = await store.saveBook(input('本機'));
  await store.applyCloudSnapshot(remote());
  assert.equal((await store.getBook(local.id)).cloudFamilyId, undefined);
  assert.equal((await store.getCloudOutbox(FAMILY)).length, 0);
  assert.equal((await store.listBooks()).length, 2);
});

test('same mutation keeps the first prepared ciphertext across concurrent prepares', async () => {
  const store = new MemoryLibrary(); const saved = await store.saveCloudBook(input(), FAMILY);
  const [entry] = await store.getCloudOutbox(FAMILY);
  const [first, second] = await Promise.all([store.prepareCloudMutation(FAMILY, saved.cloudBookId, entry.mutationId, { iv: 'first' }), store.prepareCloudMutation(FAMILY, saved.cloudBookId, entry.mutationId, { iv: 'second' })]);
  assert.deepEqual(first.envelope, { iv: 'first' }); assert.deepEqual(second.envelope, first.envelope);
});

test('an obsolete encryption task cannot prepare a later local edit', async () => {
  const store = new MemoryLibrary(); const saved = await store.saveCloudBook(input(), FAMILY);
  const [old] = await store.getCloudOutbox(FAMILY);
  await store.saveCloudBook({ ...saved, text: '新文字。' }, FAMILY);
  assert.equal(await store.prepareCloudMutation(FAMILY, old.remoteId, old.mutationId, { iv: 'late' }), null);
});

test('an upload acknowledgement rebases later edits without replacing their text', async () => {
  const store = new MemoryLibrary(); const saved = await store.saveCloudBook(input(), FAMILY);
  const [head] = await store.getCloudOutbox(FAMILY);
  await store.prepareCloudMutation(FAMILY, head.remoteId, head.mutationId, { iv: 'first' });
  await store.saveCloudBook({ ...saved, text: '上傳中再修改。' }, FAMILY);
  await store.acknowledgeCloudMutation(FAMILY, head.remoteId, head.mutationId, 1);
  const [next] = await store.getCloudOutbox(FAMILY);
  assert.equal(next.baseVersion, 1); assert.notEqual(next.mutationId, head.mutationId);
  assert.equal(next.book.text, '上傳中再修改。'); assert.equal(next.envelope, undefined);
  assert.equal((await store.getBook(saved.id)).text, '上傳中再修改。');
  assert.equal((await store.getBook(saved.id)).cloudVersion, 1);
  await store.acknowledgeCloudMutation(FAMILY, head.remoteId, head.mutationId, 1);
  assert.equal((await store.getCloudOutbox(FAMILY))[0].mutationId, next.mutationId);
});

test('remote pull preserves local pending edits and other local lessons', async () => {
  const store = new MemoryLibrary(); await store.applyCloudSnapshot(remote());
  const saved = await store.saveCloudBook({ ...(await store.listBooks())[0], text: '離線修改。' }, FAMILY);
  await store.applyCloudSnapshot(remote('remote-one', 2, '另一裝置修改。'));
  assert.equal((await store.getBook(saved.id)).text, '離線修改。');
  assert.equal((await store.getBook(saved.id)).cloudVersion, 1);
});

test('conflict preserves local id as a new shared lesson and reloads remote original', async () => {
  const store = new MemoryLibrary(); await store.applyCloudSnapshot(remote());
  const original = (await store.listBooks())[0];
  const saved = await store.saveCloudBook({ ...original, text: '我的修改。' }, FAMILY);
  const [entry] = await store.getCloudOutbox(FAMILY);
  await store.resolveCloudConflict(FAMILY, entry.remoteId, entry.mutationId);
  await store.applyCloudSnapshot(remote('remote-one', 2, '家人的修改。'));
  const local = await store.getBook(saved.id);
  assert.equal(local.text, '我的修改。'); assert.match(local.title, /保留修改/);
  assert.notEqual(local.cloudBookId, 'remote-one'); assert.equal(local.cloudVersion, 0);
  assert.ok((await store.listBooks()).some((book) => book.text === '家人的修改。'));
  assert.equal((await store.getCloudOutbox(FAMILY))[0].book.text, '我的修改。');
});

test('stale editor save makes a separate copy and stale deletion is refused', async () => {
  const store = new MemoryLibrary(); await store.applyCloudSnapshot(remote());
  const old = (await store.listBooks())[0];
  await store.applyCloudSnapshot(remote('remote-one', 2, '更新文字。'));
  const saved = await store.saveCloudBook({ ...old, text: '舊編輯畫面的修改。' }, FAMILY, { expectedVersion: old.cloudVersion, expectedLocalRevision: old.cloudLocalRevision });
  assert.notEqual(saved.id, old.id); assert.match(saved.title, /保留修改/);
  await assert.rejects(store.deleteCloudBook(old.id, FAMILY, { expectedVersion: old.cloudVersion }), /新修改/);
  assert.equal((await store.getBook(old.id)).text, '更新文字。');
});

test('deleting an unsent new lesson cancels its intent without remote work', async () => {
  const store = new MemoryLibrary(); const saved = await store.saveCloudBook(input(), FAMILY);
  await store.deleteCloudBook(saved.id, FAMILY);
  assert.equal((await store.getCloudOutbox(FAMILY)).length, 0); assert.equal((await store.listBooks()).length, 0);
});

test('deletion during upload is queued after that exact acknowledged version', async () => {
  const store = new MemoryLibrary(); const saved = await store.saveCloudBook(input(), FAMILY);
  const [head] = await store.getCloudOutbox(FAMILY);
  await store.prepareCloudMutation(FAMILY, head.remoteId, head.mutationId, { iv: 'prepared' });
  await store.deleteCloudBook(saved.id, FAMILY);
  await store.acknowledgeCloudMutation(FAMILY, head.remoteId, head.mutationId, 1);
  const [next] = await store.getCloudOutbox(FAMILY);
  assert.equal(next.kind, 'delete'); assert.equal(next.baseVersion, 1); assert.equal((await store.listBooks()).length, 0);
});

test('remote tombstones only remove their own family and never pending edits', async () => {
  const store = new MemoryLibrary(); const local = await store.saveBook(input('本機')); await store.applyCloudSnapshot(remote());
  const shared = (await store.listBooks()).find((book) => book.cloudFamilyId);
  await store.saveCloudBook({ ...shared, text: '保留我。' }, FAMILY);
  await store.applyCloudSnapshot({ id: FAMILY, books: [], deleted: [{ id: 'remote-one', version: 2 }] });
  assert.ok(await store.getBook(shared.id)); assert.ok(await store.getBook(local.id));
});

test('unchanged text preserves position while changed cloud text resets it', async () => {
  const store = new MemoryLibrary(); await store.applyCloudSnapshot(remote());
  const shared = (await store.listBooks())[0]; await store.savePosition(shared.id, 2, shared.text);
  await store.applyCloudSnapshot(remote('remote-one', 2));
  assert.equal((await store.getBook(shared.id)).anchor, 2);
  await store.applyCloudSnapshot(remote('remote-one', 3, '新課文。'));
  assert.equal((await store.getBook(shared.id)).anchor, 0);
  assert.equal(await store.savePosition(shared.id, 3, shared.text), null);
});

test('ordinary backups strip cloud ownership and never contain upload intents', async () => {
  const store = new MemoryLibrary(); const saved = await store.saveCloudBook(input(), FAMILY);
  const backup = await store.exportBackup();
  assert.equal(backup.books.length, 1); assert.equal(backup.books[0].text, saved.text);
  assert.equal(JSON.stringify(backup).includes('cloudFamilyId'), false);
  assert.equal(JSON.stringify(backup).includes('mutationId'), false);
  await assert.rejects(store.saveBook({ ...saved, text: '不能繞過同步。' }), /連接/);
  await assert.rejects(store.deleteBook(saved.id), /連接/);
});

test('snapshot validation completes before mutating any lesson', async () => {
  const store = new MemoryLibrary(); const before = await store.saveBook(input('保留'));
  const snapshot = remote(); snapshot.books.push({ ...snapshot.books[0] });
  await assert.rejects(store.applyCloudSnapshot(snapshot));
  assert.deepEqual(await store.listBooks(), [before]);
});

test('a late pre-deletion response cannot resurrect a removed cloud lesson', async () => {
  const store = new MemoryLibrary(); await store.applyCloudSnapshot(remote());
  await store.applyCloudSnapshot({ id: FAMILY, books: [], deleted: [{ id: 'remote-one', version: 2 }] });
  await store.applyCloudSnapshot(remote());
  assert.equal((await store.listBooks()).length, 0);
  await store.applyCloudSnapshot(remote('remote-one', 3, '明確的新版本。'));
  await store.applyCloudSnapshot({ id: FAMILY, books: [], deleted: [{ id: 'remote-one', version: 2 }] });
  assert.equal((await store.listBooks())[0].text, '明確的新版本。');
});

test('recently deleted lessons restore as a new shared copy with a durable intent', async () => {
  const store = new MemoryLibrary(); await store.applyCloudSnapshot(remote());
  const original = (await store.listBooks())[0];
  await store.deleteCloudBook(original.id, FAMILY);
  const [deleted] = await store.getCloudTrash(FAMILY);
  assert.equal(deleted.book.text, original.text);
  assert.equal('cloudFamilyId' in deleted.book, false);
  const restored = await store.restoreCloudTrash(deleted.trashId, FAMILY);
  assert.notEqual(restored.cloudBookId, original.cloudBookId);
  assert.equal(restored.text, original.text); assert.equal(restored.cloudVersion, 0);
  assert.equal((await store.getCloudTrash(FAMILY)).length, 0);
  assert.ok((await store.getCloudOutbox(FAMILY)).some((entry) => entry.kind === 'put' && entry.remoteId === restored.cloudBookId));
  await assert.rejects(store.restoreCloudTrash(deleted.trashId, FAMILY));
});

test('another device deletion leaves a recoverable local copy for downloaded lessons', async () => {
  const store = new MemoryLibrary(); await store.applyCloudSnapshot(remote());
  await store.applyCloudSnapshot({ id: FAMILY, books: [], deleted: [{ id: 'remote-one', version: 2 }] });
  const [deleted] = await store.getCloudTrash(FAMILY);
  assert.equal(deleted.book.text, '雲端課文。');
  assert.equal((await store.getCloudTrash('another-family')).length, 0);
  const backup = await store.exportBackup();
  assert.equal(JSON.stringify(backup).includes('雲端課文'), false);
});
