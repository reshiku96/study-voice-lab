import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { LibraryStore } from '../storage.js';
import { CloudSync } from '../cloud-sync.js';
import { createCloudPairingURL, parseCloudPairingHash, cloudKeyHash } from '../cloud-crypto.js';
import { newFamilyKey, decryptLibrary } from '../family-crypto.js';

let sequence = 0;
class MemoryLibrary extends LibraryStore {
  constructor(shared = {}) { super({ makeId: () => 'id-' + ++sequence }); this.shared = shared; shared.tail ||= Promise.resolve(); }
  transaction(write, update) {
    const task = this.shared.tail.then(() => { const state = structuredClone(this.shared.state || { version: 1, books: [], settings: {} }); const value = update(state); if (write) this.shared.state = state; return structuredClone(value); });
    this.shared.tail = task.catch(() => {}); return task;
  }
}
class Metadata {
  constructor(record = null) { this.record = structuredClone(record); }
  async get() { return structuredClone(this.record); }
  async set(value) { this.record = structuredClone(value); }
  async clear() { this.record = null; }
}
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const input = (title = '課文', text = '完整課文。') => ({ title, text, character: 'dandy' });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

async function fixture() {
  const id = webcrypto.randomUUID(), key = newFamilyKey(webcrypto), access = newFamilyKey(webcrypto);
  const keyHash = await cloudKeyHash(key, webcrypto), rows = new Map(), mutations = new Map();
  const server = { id, key, access, keyHash, rows, calls: [], offline: false, afterPut: null, beforePut: null, getStatus: 200,
    async handle(address, options = {}) {
      server.calls.push({ address, method: options.method || 'GET', headers: { ...options.headers }, body: options.body });
      if (server.offline) throw new TypeError('offline');
      if (options.headers.Authorization !== 'Bearer ' + access) return json({}, 401);
      const url = new URL(address);
      if (url.pathname === '/api/family') return json({ id, keyHash, books: [...rows.values()].filter((row) => !row.deleted).map(({ id, version, envelope }) => ({ id, version, envelope })), deleted: [...rows.values()].filter((row) => row.deleted).map(({ id, version }) => ({ id, version })) }, server.getStatus);
      const remoteId = url.pathname.split('/').pop();
      const body = JSON.parse(options.body), deleted = options.method === 'DELETE';
      if (server.beforePut) await server.beforePut(body);
      const prior = mutations.get(body.mutationId);
      if (prior) return json(prior.result);
      const current = rows.get(remoteId);
      if ((current?.version || 0) !== body.baseVersion) return json({}, 409);
      const version = body.baseVersion + 1;
      rows.set(remoteId, { id: remoteId, version, envelope: body.envelope, deleted });
      const result = { id: remoteId, version, mutationId: body.mutationId, deleted };
      mutations.set(body.mutationId, { result, body });
      if (server.afterPut) await server.afterPut(body);
      return json(result);
    },
  };
  function device({ shared, metadata = new Metadata(), url = 'https://family.example/' } = {}) {
    const location = new URL(url);
    const environment = { crypto: webcrypto, location, navigator: { onLine: true }, history: { replaceState(_state, _title, next) { location.href = new URL(next, location.href).href; } }, fetch: (url, options) => server.handle(url, options) };
    const store = new MemoryLibrary(shared); const sync = new CloudSync({ environment, store, metadata });
    return { environment, store, metadata, sync };
  }
  const link = createCloudPairingURL('https://family.example/', { id, key, access });
  return { id, key, access, keyHash, server, device, link };
}

test('cloud pairing validates three parameters and stays private to its origin', async () => {
  const f = await fixture(); const d = f.device();
  assert.deepEqual(parseCloudPairingHash(new URL(f.link).hash), { id: f.id, key: f.key, access: f.access });
  assert.equal(parseCloudPairingHash(new URL(f.link).hash + '&access=' + f.access), null);
  assert.equal(parseCloudPairingHash('#family=x&key=y&access=z'), null);
  await assert.rejects(d.sync.connect(f.link.replace('family.example', 'unrelated.example')), /不完整/);
  assert.equal(f.server.calls.length, 0);
});

test('unpaired cloud starts locally without network or enrolling local lessons', async () => {
  const f = await fixture(); const d = f.device();
  await d.store.saveBook(input('本機'));
  await d.sync.initialize();
  assert.equal(f.server.calls.length, 0); assert.equal(d.sync.state.connected, false);
  await d.sync.connect(f.link);
  assert.equal((await d.store.getCloudOutbox(f.id)).length, 0); assert.equal((await d.store.listBooks()).length, 1);
});

test('first cloud link removes the secret fragment and remembers a working connection', async () => {
  const f = await fixture(); const d = f.device({ url: f.link });
  await d.sync.initialize();
  assert.equal(d.environment.location.hash, ''); assert.equal(d.sync.state.connected, true);
  assert.equal(d.metadata.record.key, f.key); assert.equal(d.metadata.record.access, f.access);
  const next = f.device({ metadata: d.metadata }); await next.sync.initialize();
  assert.equal(next.sync.state.connected, true);
  for (const request of f.server.calls) {
    assert.equal(new URL(request.address).origin, 'https://family.example');
    assert.equal(JSON.stringify(request).includes(f.key), false);
    assert.equal(new URL(request.address).hash, '');
    assert.equal(request.headers.Authorization, 'Bearer ' + f.access);
  }
});

test('a wrong key is rejected even while the cloud shelf is empty', async () => {
  const f = await fixture(); const d = f.device();
  await d.sync.connect(f.link); const before = structuredClone(d.metadata.record);
  const wrong = createCloudPairingURL('https://family.example/', { id: f.id, key: newFamilyKey(webcrypto), access: f.access });
  await assert.rejects(d.sync.connect(wrong), /不相符/);
  assert.deepEqual(d.metadata.record, before); assert.equal(d.sync.state.connected, true);
});

test('saving one device publishes ciphertext and another device reads the same article', async () => {
  const f = await fixture(); const first = f.device(), second = f.device();
  await first.sync.connect(f.link); await second.sync.connect(f.link);
  const saved = await first.sync.saveBook(input('第一篇', '  打擊之後，繼續閱讀。\n𠮷😊'));
  assert.equal(first.sync.state.pending, false); assert.equal(saved.cloudVersion, 1);
  const row = f.server.rows.get(saved.cloudBookId);
  assert.equal(JSON.stringify(row).includes(saved.text), false);
  assert.equal((await decryptLibrary(row.envelope, f.key, webcrypto)).books[0].text, saved.text);
  await second.sync.sync({ manual: true });
  const copied = (await second.store.listBooks())[0];
  assert.equal(copied.text, saved.text); assert.equal(copied.title, saved.title);
  assert.equal(copied.cloudVersion, 1);
});

test('offline save is durable and later sync uploads automatically without another save', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.connect(f.link);
  f.server.offline = true;
  const saved = await d.sync.saveBook(input('離線保存'));
  assert.equal((await d.store.getBook(saved.id)).title, '離線保存');
  assert.equal(d.sync.state.pending, true); assert.match(d.sync.state.status, /尚未同步/);
  f.server.offline = false; await d.sync.sync({ manual: true });
  assert.equal(d.sync.state.pending, false); assert.equal(f.server.rows.size, 1);
});

test('a lost upload response retries its exact mutation and ciphertext once', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.connect(f.link);
  let failed = false; f.server.afterPut = async () => { if (!failed) { failed = true; throw new TypeError('connection lost'); } };
  const saved = await d.sync.saveBook(input());
  assert.equal(d.sync.state.pending, true);
  await d.sync.sync({ manual: true });
  const puts = f.server.calls.filter((call) => call.method === 'PUT');
  assert.equal(puts.length, 2); assert.equal(puts[0].body, puts[1].body);
  assert.equal(f.server.rows.get(saved.cloudBookId).version, 1); assert.equal(d.sync.state.pending, false);
});

test('editing while an upload is pending keeps later content and rebases its version', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.connect(f.link);
  const entered = deferred(), release = deferred(); let stopped = false;
  f.server.afterPut = async () => { if (!stopped) { stopped = true; entered.resolve(); await release.promise; } };
  const saving = d.sync.saveBook(input('原文', '原文。')); await entered.promise;
  const current = (await d.store.listBooks())[0];
  const editing = d.sync.saveBook({ ...current, text: '上傳途中修改。' });
  await new Promise((resolve) => setImmediate(resolve)); release.resolve();
  await Promise.all([saving, editing]);
  const final = (await d.store.listBooks())[0];
  assert.equal(final.text, '上傳途中修改。'); assert.equal(final.cloudVersion, 2);
  assert.equal(d.sync.state.pending, false);
  assert.equal((await decryptLibrary(f.server.rows.get(final.cloudBookId).envelope, f.key, webcrypto)).books[0].text, final.text);
});

test('concurrent writers preserve both changed articles after a version conflict', async () => {
  const f = await fixture(); const a = f.device(), b = f.device(); await a.sync.connect(f.link);
  await a.sync.saveBook(input()); await b.sync.connect(f.link);
  const firstA = (await a.store.listBooks())[0], firstB = (await b.store.listBooks())[0];
  await a.sync.saveBook({ ...firstA, text: '家人甲修改。' });
  const savedB = await b.sync.saveBook({ ...firstB, text: '家人乙修改。' });
  assert.match(savedB.title, /保留修改/); assert.equal(b.sync.state.conflict, true);
  await a.sync.sync({ manual: true });
  const articles = await a.store.listBooks();
  assert.ok(articles.some((book) => book.text === '家人甲修改。'));
  assert.ok(articles.some((book) => book.text === '家人乙修改。'));
  assert.equal(f.server.rows.size, 2);
});

test('shared deletion reaches another device and preserves unrelated local lessons', async () => {
  const f = await fixture(); const a = f.device(), b = f.device(); await a.sync.connect(f.link);
  const saved = await a.sync.saveBook(input()); await b.sync.connect(f.link);
  const local = await b.store.saveBook(input('私人裝置課文'));
  await a.sync.deleteBook(saved.id, { expectedVersion: saved.cloudVersion, expectedLocalRevision: saved.cloudLocalRevision });
  await b.sync.sync({ manual: true });
  assert.deepEqual((await b.store.listBooks()).map((book) => book.id), [local.id]);
});

test('disconnect during download cannot restore the remembered key', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.connect(f.link);
  const entered = deferred(), release = deferred(); const original = d.environment.fetch;
  d.environment.fetch = async (url, options) => { entered.resolve(); await release.promise; return original(url, options); };
  const updating = d.sync.sync({ manual: true }); await entered.promise;
  const disconnecting = d.sync.disconnect(); release.resolve();
  await Promise.all([updating, disconnecting]);
  assert.equal(d.metadata.record, null); assert.equal(d.sync.state.connected, false);
  assert.equal(d.sync.state.pairingURL, undefined);
});

test('disconnect retains downloaded lessons and makes them read-only until reconnected', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.connect(f.link);
  const saved = await d.sync.saveBook(input()); assert.equal(d.sync.canEdit(saved), true);
  await d.sync.disconnect(); assert.equal(d.sync.canEdit(saved), false);
  assert.equal((await d.store.getBook(saved.id)).text, saved.text);
  await assert.rejects(d.sync.saveBook({ ...saved, text: '沒有連接。' }), /連接/);
});

test('post-upload refresh failure does not claim an acknowledged lesson is pending', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.connect(f.link);
  f.server.getStatus = 503; const saved = await d.sync.saveBook(input());
  assert.equal(saved.cloudVersion, 1); assert.equal(d.sync.state.pending, false);
  assert.match(d.sync.state.status, /已保存到家庭書架/);
});

test('restore recently deleted returns a new shared lesson on every connected device', async () => {
  const f = await fixture(); const a = f.device(), b = f.device(); await a.sync.connect(f.link);
  const saved = await a.sync.saveBook(input('還原測試')); await b.sync.connect(f.link);
  await a.sync.deleteBook(saved.id);
  const [deleted] = await a.sync.listDeleted();
  const restored = await a.sync.restoreDeleted(deleted.trashId);
  assert.notEqual(restored.cloudBookId, saved.cloudBookId);
  assert.equal(restored.cloudVersion, 1); assert.equal(a.sync.state.pending, false);
  await b.sync.sync({ manual: true });
  const articles = await b.store.listBooks();
  assert.equal(articles.length, 1); assert.equal(articles[0].cloudBookId, restored.cloudBookId);
  assert.equal(articles[0].text, saved.text);
});

test('delete conflict retains the newer remote lesson and explains deletion was skipped', async () => {
  const f = await fixture(); const a = f.device(), b = f.device(); await a.sync.connect(f.link);
  const saved = await a.sync.saveBook(input()); await b.sync.connect(f.link);
  const stale = (await b.store.listBooks())[0];
  await a.sync.saveBook({ ...saved, text: '另一裝置的新課文。' });
  await b.sync.deleteBook(stale.id);
  assert.equal((await b.store.listBooks())[0].text, '另一裝置的新課文。');
  assert.equal(b.sync.state.conflict, true); assert.match(b.sync.state.status, /刪除未有套用/);
  assert.equal(b.sync.state.pending, false);
});
