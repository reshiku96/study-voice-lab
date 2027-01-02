import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { LibraryStore } from '../storage.js';
import { CloudSync } from '../cloud-sync.js';
import { validateCloudSession, validateCloudConnection, cloudKeyHash } from '../cloud-crypto.js';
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
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const input = (title = '課文', text = '完整課文。') => ({ title, text, character: 'dandy' });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

async function fixture() {
  const id = webcrypto.randomUUID(), key = newFamilyKey(webcrypto);
  const password = 'test-' + webcrypto.randomUUID();
  const keyHash = await cloudKeyHash(key, webcrypto), rows = new Map(), mutations = new Map(), sessions = new Set();
  const authenticated = () => ({ authenticated: true, id, key, keyHash });
  const server = { id, key, keyHash, rows, calls: [], sessions, password, offline: false, afterPut: null, beforePut: null, getStatus: 200, sessionStatus: 200, sessionOverride: null,
    async handle(address, options = {}, cookie = '') {
      server.calls.push({ address, method: options.method || 'GET', headers: { ...options.headers }, credentials: options.credentials, body: options.body });
      assert.equal(options.credentials, 'same-origin');
      assert.equal('Authorization' in options.headers, false);
      if (server.offline) throw new TypeError('offline');
      const url = new URL(address);
      if (['POST', 'PUT', 'DELETE'].includes(options.method)) assert.equal(options.headers['Content-Type'], 'application/json');
      const body = options.body ? JSON.parse(options.body) : null;
      const startSession = () => { const token = webcrypto.randomUUID(); sessions.add(token); return json(server.sessionOverride || authenticated(), 200, { 'Set-Cookie': 'test_session=' + token + '; HttpOnly; Secure; SameSite=Strict; Path=/' }); };
      if (url.pathname === '/api/login') {
        if (body.password !== server.password) return json({ authenticated: false }, 401);
        return startSession();
      }
      if (url.pathname === '/api/logout') { sessions.delete(cookie); return json({ authenticated: false }, 200, { 'Set-Cookie': 'test_session=; Max-Age=0; HttpOnly; Secure; SameSite=Strict; Path=/' }); }
      if (!sessions.has(cookie)) return json({ authenticated: false }, 401);
      if (url.pathname === '/api/session') return json(server.sessionOverride || authenticated(), server.sessionStatus);
      if (url.pathname === '/api/password') {
        if (body.currentPassword !== server.password) return json({ error: 'incorrect current password' }, 400);
        server.password = body.newPassword; sessions.clear(); return startSession();
      }
      if (url.pathname === '/api/family') return json({ id, keyHash, books: [...rows.values()].filter((row) => !row.deleted).map(({ id, version, envelope }) => ({ id, version, envelope })), deleted: [...rows.values()].filter((row) => row.deleted).map(({ id, version }) => ({ id, version })) }, server.getStatus);
      const remoteId = url.pathname.split('/').pop(), deleted = options.method === 'DELETE';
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
  function device({ shared, metadata = new Metadata(), url = 'https://family.example/', session = { cookie: '' }, now, onStatus, onLibrary } = {}) {
    const location = new URL(url);
    const environment = { crypto: webcrypto, location, navigator: { onLine: true }, history: { replaceState(_state, _title, next) { location.href = new URL(next, location.href).href; } }, fetch: async (url, options) => {
      const response = await server.handle(url, options, session.cookie);
      const cookie = response.headers.get('Set-Cookie');
      if (cookie) session.cookie = cookie.split(';')[0].split('=')[1];
      return response;
    } };
    const store = new MemoryLibrary(shared); const sync = new CloudSync({ environment, store, metadata, now, onStatus, onLibrary });
    return { environment, store, metadata, sync, session };
  }
  return { id, key, keyHash, server, device, password };
}

test('a signed-out device checks its session and requires a password without enrolling local lessons', async () => {
  const f = await fixture(); const d = f.device();
  await d.store.saveBook(input('本機'));
  await d.sync.initialize();
  assert.equal(f.server.calls.length, 1); assert.equal(new URL(f.server.calls[0].address).pathname, '/api/session');
  assert.equal(d.sync.state.connected, false); assert.equal(d.sync.state.loginRequired, true);
  await d.sync.login(f.password);
  assert.equal((await d.store.getCloudOutbox(f.id)).length, 0); assert.equal((await d.store.listBooks()).length, 1);
});

test('login stores only verified connection metadata and refresh verifies its cookie before pulling', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.login(f.password);
  assert.equal(d.sync.state.connected, true); assert.equal(d.sync.state.loginRequired, false);
  assert.deepEqual(Object.keys(d.metadata.record).sort(), ['authentication', 'id', 'key', 'lastSynced', 'mode']);
  assert.equal(d.metadata.record.authentication, 'password'); assert.equal(d.metadata.record.key, f.key);
  assert.equal(JSON.stringify(d.metadata.record).includes(f.password), false);
  const calls = f.server.calls.length;
  const next = f.device({ shared: d.store.shared, metadata: d.metadata, session: d.session }); await next.sync.initialize();
  assert.equal(next.sync.state.connected, true);
  assert.deepEqual(f.server.calls.slice(calls).map((call) => new URL(call.address).pathname), ['/api/session', '/api/family']);
  for (const request of f.server.calls) {
    assert.equal(new URL(request.address).origin, 'https://family.example');
    assert.equal(JSON.stringify(request).includes(f.key), false);
    assert.equal(new URL(request.address).hash, '');
    assert.equal(request.headers.Authorization, undefined); assert.equal(request.credentials, 'same-origin');
  }
});

test('legacy private links and metadata cannot log in and the secret fragment is removed', async () => {
  const f = await fixture();
  const legacy = { mode: 'cloud', id: f.id, key: f.key, access: newFamilyKey(webcrypto), lastSynced: Date.now() };
  const d = f.device({ metadata: new Metadata(legacy), url: 'https://family.example/#' + new URLSearchParams({ family: legacy.id, key: legacy.key, access: legacy.access }) });
  await d.sync.initialize();
  assert.equal(d.environment.location.hash, ''); assert.equal(d.metadata.record, null);
  assert.equal(d.sync.state.loginRequired, true); assert.equal(d.sync.state.connected, false);
  assert.equal(d.sync.connect, undefined);
  assert.equal(f.server.calls.length, 1);
  await d.sync.login(f.password); assert.equal(d.sync.state.connected, true);
});

test('session id, encryption key and its hash must validate before any library request', async () => {
  const f = await fixture();
  const good = { authenticated: true, id: f.id, key: f.key, keyHash: f.keyHash };
  for (const bad of [{ ...good, id: '../invalid' }, { ...good, key: 'short' }, { ...good, key: newFamilyKey(webcrypto) }, { ...good, keyHash: '0'.repeat(64) }, { ...good, authenticated: false }]) {
    f.server.sessionOverride = bad; const d = f.device(); const count = f.server.calls.length;
    await assert.rejects(d.sync.login(f.password), /登入資料/);
    assert.equal(d.sync.state.connected, false); assert.equal(d.metadata.record, null);
    assert.equal(f.server.calls.length - count, 1);
  }
  assert.deepEqual(await validateCloudSession(good, webcrypto), { mode: 'cloud', authentication: 'password', id: f.id, key: f.key });
  assert.equal(validateCloudConnection({ mode: 'cloud', id: f.id, key: f.key, lastSynced: 1 }), null);
});

test('saving one device publishes ciphertext and another device reads the same article', async () => {
  const f = await fixture(); const first = f.device(), second = f.device();
  await first.sync.login(f.password); await second.sync.login(f.password);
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
  const f = await fixture(); const d = f.device(); await d.sync.login(f.password);
  f.server.offline = true;
  const saved = await d.sync.saveBook(input('離線保存'));
  assert.equal((await d.store.getBook(saved.id)).title, '離線保存');
  assert.equal(d.sync.state.pending, true); assert.match(d.sync.state.status, /尚未同步/);
  f.server.offline = false; await d.sync.sync({ manual: true });
  assert.equal(d.sync.state.pending, false); assert.equal(f.server.rows.size, 1);
});

test('a lost upload response retries its exact mutation and ciphertext once', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.login(f.password);
  let failed = false; f.server.afterPut = async () => { if (!failed) { failed = true; throw new TypeError('connection lost'); } };
  const saved = await d.sync.saveBook(input());
  assert.equal(d.sync.state.pending, true);
  await d.sync.sync({ manual: true });
  const puts = f.server.calls.filter((call) => call.method === 'PUT');
  assert.equal(puts.length, 2); assert.equal(puts[0].body, puts[1].body);
  assert.equal(f.server.rows.get(saved.cloudBookId).version, 1); assert.equal(d.sync.state.pending, false);
});

test('editing while an upload is pending keeps later content and rebases its version', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.login(f.password);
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
  const f = await fixture(); const a = f.device(), b = f.device(); await a.sync.login(f.password);
  await a.sync.saveBook(input()); await b.sync.login(f.password);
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
  const f = await fixture(); const a = f.device(), b = f.device(); await a.sync.login(f.password);
  const saved = await a.sync.saveBook(input()); await b.sync.login(f.password);
  const local = await b.store.saveBook(input('私人裝置課文'));
  await a.sync.deleteBook(saved.id, { expectedVersion: saved.cloudVersion, expectedLocalRevision: saved.cloudLocalRevision });
  await b.sync.sync({ manual: true });
  assert.deepEqual((await b.store.listBooks()).map((book) => book.id), [local.id]);
});

test('disconnect during download cannot restore the remembered key', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.login(f.password);
  const entered = deferred(), release = deferred(); const original = d.environment.fetch;
  d.environment.fetch = async (url, options) => { entered.resolve(); await release.promise; return original(url, options); };
  const updating = d.sync.sync({ manual: true }); await entered.promise;
  const disconnecting = d.sync.disconnect(); release.resolve();
  await Promise.all([updating, disconnecting]);
  assert.equal(d.metadata.record, null); assert.equal(d.sync.state.connected, false);
  assert.equal(d.sync.state.pairingURL, undefined);
});

test('disconnect retains downloaded lessons and makes them read-only until reconnected', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.login(f.password);
  const saved = await d.sync.saveBook(input()); assert.equal(d.sync.canEdit(saved), true);
  await d.sync.disconnect(); assert.equal(d.sync.canEdit(saved), false);
  assert.equal((await d.store.getBook(saved.id)).text, saved.text);
  await assert.rejects(d.sync.saveBook({ ...saved, text: '沒有連接。' }), /登入/);
});

test('post-upload refresh failure does not claim an acknowledged lesson is pending', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.login(f.password);
  f.server.getStatus = 503; const saved = await d.sync.saveBook(input());
  assert.equal(saved.cloudVersion, 1); assert.equal(d.sync.state.pending, false);
  assert.match(d.sync.state.status, /已保存到家庭書架/);
});

test('restore recently deleted returns a new shared lesson on every connected device', async () => {
  const f = await fixture(); const a = f.device(), b = f.device(); await a.sync.login(f.password);
  const saved = await a.sync.saveBook(input('還原測試')); await b.sync.login(f.password);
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
  const f = await fixture(); const a = f.device(), b = f.device(); await a.sync.login(f.password);
  const saved = await a.sync.saveBook(input()); await b.sync.login(f.password);
  const stale = (await b.store.listBooks())[0];
  await a.sync.saveBook({ ...saved, text: '另一裝置的新課文。' });
  await b.sync.deleteBook(stale.id);
  assert.equal((await b.store.listBooks())[0].text, '另一裝置的新課文。');
  assert.equal(b.sync.state.conflict, true); assert.match(b.sync.state.status, /刪除未有套用/);
  assert.equal(b.sync.state.pending, false);
});

test('passwords use their original characters and accept one through 128 characters', async () => {
  const f = await fixture(); const d = f.device();
  for (const password of [' ', 'x', '  synthetic 密碼  ', 'x'.repeat(128), '😊'.repeat(128)]) {
    f.server.password = password;
    await d.sync.login(password);
    const login = f.server.calls.filter((call) => new URL(call.address).pathname === '/api/login').at(-1);
    assert.equal(JSON.parse(login.body).password, password);
  }
  const count = f.server.calls.length;
  for (const invalid of ['', 'x'.repeat(129), null]) await assert.rejects(d.sync.login(invalid), /128/);
  assert.equal(f.server.calls.length, count);
  await assert.rejects(d.sync.login('synthetic-wrong-password'), /密碼不正確/);
  assert.equal(d.sync.state.loginRequired, true); assert.equal(d.sync.state.connected, false);
});

test('login and a remembered online refresh stay locked until the latest download finishes', async () => {
  const f = await fixture(); const d = f.device();
  const entered = deferred(), release = deferred(); const original = d.environment.fetch;
  d.environment.fetch = async (url, options) => {
    if (new URL(url).pathname === '/api/family') { entered.resolve(); await release.promise; }
    return original(url, options);
  };
  const loggingIn = d.sync.login(f.password); await entered.promise;
  assert.equal(d.sync.state.connected, false); assert.equal(d.sync.state.loginRequired, true); assert.equal(d.metadata.record, null);
  release.resolve(); await loggingIn;
  const nextEntered = deferred(), nextRelease = deferred();
  const next = f.device({ shared: d.store.shared, metadata: d.metadata, session: d.session }); const nextFetch = next.environment.fetch;
  next.environment.fetch = async (url, options) => {
    if (new URL(url).pathname === '/api/family') { nextEntered.resolve(); await nextRelease.promise; }
    return nextFetch(url, options);
  };
  const opening = next.sync.initialize(); await nextEntered.promise;
  assert.equal(next.sync.state.connected, false); assert.equal(next.sync.state.loginRequired, true);
  nextRelease.resolve(); await opening;
  assert.equal(next.sync.state.connected, true); assert.equal(next.sync.state.stale, false);
});

test('an expired remembered cookie requires login and retains downloaded lessons and outbox', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.login(f.password);
  f.server.offline = true; const saved = await d.sync.saveBook(input('待上傳')); f.server.offline = false;
  f.server.sessions.clear();
  const next = f.device({ shared: d.store.shared, metadata: d.metadata, session: d.session });
  await next.sync.initialize();
  assert.equal(next.sync.state.connected, false); assert.equal(next.sync.state.loginRequired, true);
  assert.equal(next.metadata.record, null); assert.equal(next.sync.canEdit(saved), false);
  assert.equal((await next.store.getBook(saved.id)).text, saved.text);
  assert.equal((await next.store.getCloudOutbox(f.id)).length, 1);
  await next.sync.login(f.password);
  assert.equal((await next.store.getCloudOutbox(f.id)).length, 0); assert.equal(f.server.rows.size, 1);
});

test('offline reopen allows only a previously verified password connection', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.login(f.password);
  const saved = await d.sync.saveBook(input('可離線'));
  const next = f.device({ shared: d.store.shared, metadata: d.metadata, session: d.session });
  const count = f.server.calls.length; next.environment.navigator.onLine = false;
  await next.sync.initialize();
  assert.equal(next.sync.state.connected, true); assert.equal(next.sync.state.loginRequired, false);
  assert.equal(next.sync.state.offline, true); assert.equal(next.sync.state.stale, true);
  assert.equal(next.sync.canEdit(saved), true); assert.equal(f.server.calls.length, count);
  assert.equal((await next.store.getBook(saved.id)).text, saved.text);
  const fresh = f.device(); fresh.environment.navigator.onLine = false; await fresh.sync.initialize();
  assert.equal(fresh.sync.state.loginRequired, true); assert.equal(fresh.sync.state.connected, false);
  const legacy = f.device({ metadata: new Metadata({ mode: 'cloud', id: f.id, key: f.key, access: newFamilyKey(webcrypto), lastSynced: Date.now() }) });
  legacy.environment.navigator.onLine = false; await legacy.sync.initialize();
  assert.equal(legacy.sync.state.loginRequired, true); assert.equal(legacy.metadata.record, null);
});

test('network and service failures preserve remembered local access with an explicit stale state', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.login(f.password);
  await d.sync.saveBook(input());
  for (const unavailable of ['network', 500, 503]) {
    f.server.offline = unavailable === 'network'; f.server.sessionStatus = typeof unavailable === 'number' ? unavailable : 200;
    const next = f.device({ shared: d.store.shared, metadata: d.metadata, session: d.session });
    const result = await next.sync.initialize();
    assert.equal(result.cached, true); assert.equal(next.sync.state.connected, true);
    assert.equal(next.sync.state.loginRequired, false); assert.equal(next.sync.state.stale, true);
    assert.equal(next.sync.state.offline, unavailable === 'network');
    assert.match(next.sync.state.status, /離線|尚未更新/);
  }
  f.server.offline = false; f.server.sessionStatus = 200;
  f.server.getStatus = 503;
  await assert.rejects(d.sync.sync({ manual: true }));
  assert.equal(d.sync.state.connected, true); assert.equal(d.sync.state.stale, true);
  const fresh = f.device(); f.server.offline = true; await fresh.sync.initialize();
  assert.equal(fresh.sync.state.connected, false); assert.equal(fresh.sync.state.loginRequired, true);
});

test('401 and 403 from a pull lock an active shelf and cannot become offline success', async () => {
  for (const status of [401, 403]) {
    const f = await fixture(); const d = f.device(); await d.sync.login(f.password);
    const saved = await d.sync.saveBook(input()); f.server.getStatus = status;
    await assert.rejects(d.sync.sync({ manual: true }), (error) => error.authentication === true);
    assert.equal(d.sync.state.connected, false); assert.equal(d.sync.state.loginRequired, true);
    assert.equal(d.sync.state.offline, false); assert.equal(d.metadata.record, null);
    assert.equal((await d.store.getBook(saved.id)).text, saved.text);
    await assert.rejects(d.sync.saveBook(input()), /登入/);
    const next = f.device({ shared: d.store.shared, metadata: d.metadata }); next.environment.navigator.onLine = false;
    await next.sync.initialize(); assert.equal(next.sync.state.loginRequired, true);
  }
});

test('changing a password retains this device and revokes other sessions until the new password logs in', async () => {
  const f = await fixture(); const a = f.device(), b = f.device();
  await a.sync.login(f.password); await b.sync.login(f.password);
  const saved = await a.sync.saveBook(input()); await b.sync.sync({ manual: true });
  await assert.rejects(a.sync.changePassword('wrong-current-test-password', 'new-test-password'), /目前/);
  assert.equal(a.sync.state.connected, true);
  const nextPassword = 'new-' + webcrypto.randomUUID();
  const before = structuredClone(a.metadata.record);
  await a.sync.changePassword(f.password, nextPassword);
  assert.equal(a.sync.state.connected, true); assert.equal(a.sync.state.loginRequired, false);
  assert.deepEqual(a.metadata.record, before);
  await a.sync.sync({ manual: true });
  await assert.rejects(b.sync.sync({ manual: true }), /登入已失效/);
  assert.equal(b.sync.state.connected, false); assert.equal(b.sync.state.loginRequired, true);
  assert.equal((await b.store.listBooks())[0].text, saved.text);
  await assert.rejects(b.sync.login(f.password), /密碼不正確/);
  await b.sync.login(nextPassword); assert.equal(b.sync.state.connected, true);
  assert.equal(JSON.stringify(a.metadata.record).includes(nextPassword), false);
});

test('logout revokes its cookie and removes connection metadata while preserving lessons and queued changes', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.login(f.password);
  const downloaded = await d.sync.saveBook(input('已下載'));
  f.server.offline = true; const pending = await d.sync.saveBook(input('未上傳')); f.server.offline = false;
  const cookie = d.session.cookie; await d.sync.logout();
  assert.equal(f.server.sessions.has(cookie), false); assert.equal(d.session.cookie, '');
  assert.equal(d.metadata.record, null); assert.equal(d.sync.state.loginRequired, true);
  assert.equal((await d.store.getBook(downloaded.id)).title, '已下載');
  assert.equal((await d.store.getBook(pending.id)).title, '未上傳');
  assert.equal((await d.store.getCloudOutbox(f.id)).length, 1);
  const next = f.device({ shared: d.store.shared, metadata: d.metadata, session: d.session }); await next.sync.initialize();
  assert.equal(next.sync.state.connected, false); assert.equal(next.sync.state.loginRequired, true);
  await next.sync.login(f.password); assert.equal((await next.store.getCloudOutbox(f.id)).length, 0);
});

test('manual foreground refresh bypasses cooldown and downloads a just-saved lesson', async () => {
  const f = await fixture(); const a = f.device({ now: () => 100 }), b = f.device({ now: () => 100 });
  await a.sync.login(f.password); await b.sync.login(f.password);
  await a.sync.saveBook(input('剛完成'));
  assert.equal((await b.store.listBooks()).length, 0);
  assert.deepEqual(await b.sync.sync(), { skipped: true });
  await b.sync.sync({ manual: true });
  assert.equal((await b.store.listBooks())[0].title, '剛完成');
});

test('an offline logout stays locked after reopening and revokes its old cookie when online', async () => {
  const f = await fixture(), d = f.device();
  await d.sync.login(f.password);
  const saved = await d.sync.saveBook(input('登出後保留'));
  const oldCookie = d.session.cookie;
  f.server.offline = true;
  await assert.rejects(d.sync.logout());
  assert.equal(d.metadata.record.authentication, 'logout-pending');
  assert.equal(f.server.sessions.has(oldCookie), true);
  const next = f.device({ shared: d.store.shared, metadata: d.metadata, session: d.session });
  next.environment.navigator.onLine = false;
  await next.sync.initialize();
  assert.equal(next.sync.state.connected, false);
  assert.equal(next.sync.state.loginRequired, true);
  assert.equal((await next.store.getBook(saved.id)).title, saved.title);
  f.server.offline = false;
  const online = f.device({ shared: d.store.shared, metadata: d.metadata, session: d.session });
  const calls = f.server.calls.length;
  await online.sync.initialize();
  assert.deepEqual(f.server.calls.slice(calls).map(call => new URL(call.address).pathname), ['/api/logout']);
  assert.equal(f.server.sessions.has(oldCookie), false);
  assert.equal(online.sync.state.connected, false);
  assert.equal(online.metadata.record, null);
  await online.sync.login(f.password);
  assert.equal(online.sync.state.connected, true);
});

test('an invalid password-change session response locks the shelf without deleting lessons', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.login(f.password);
  const saved = await d.sync.saveBook(input());
  f.server.sessionOverride = { authenticated: true, id: f.id, key: newFamilyKey(webcrypto), keyHash: f.keyHash };
  await assert.rejects(d.sync.changePassword(f.password, 'changed-test-password'), /登入資料/);
  assert.equal(d.sync.state.connected, false); assert.equal(d.sync.state.loginRequired, true);
  assert.equal(d.metadata.record, null); assert.equal((await d.store.getBook(saved.id)).text, saved.text);
});

test('logout during a failed remembered initialization cannot reopen its cached shelf', async () => {
  const f = await fixture(); const d = f.device(); await d.sync.login(f.password);
  const next = f.device({ shared: d.store.shared, metadata: d.metadata, session: d.session });
  const entered = deferred(), release = deferred(); const original = next.environment.fetch;
  next.environment.fetch = async (url, options) => {
    if (new URL(url).pathname === '/api/session') { entered.resolve(); await release.promise; throw new TypeError('offline'); }
    return original(url, options);
  };
  const initializing = next.sync.initialize(); await entered.promise;
  const states = []; next.sync.onStatus = (state) => states.push(state);
  const loggingOut = next.sync.logout(); release.resolve(); await Promise.all([initializing, loggingOut]);
  assert.equal(next.metadata.record, null); assert.equal(next.sync.state.connected, false);
  assert.equal(next.sync.state.loginRequired, true); assert.equal(states.some((state) => state.connected), false);
});
