import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { FamilySync } from '../family-sync.js';
import { createPairingURL, encryptLibrary, newFamilyKey } from '../family-crypto.js';

const PAGE = 'https://reshiku96.github.io/study-voice-lab/';
const MANAGER = 'http://127.0.0.1:4174/';
const duplicate = (value) => structuredClone(value);
const publishedContents = (books) => books.map(({ id, title, text, character, createdAt, updatedAt, originalText }) => ({
  id, title, text, character, createdAt, updatedAt, ...(typeof originalText === 'string' ? { originalText } : {}),
}));
const lesson = (id = 'shared-one', text = '完整課文。') => ({
  id, title: '家庭課文', text, character: 'dandy', createdAt: 1, updatedAt: 2,
});
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
});

class MemoryMetadata {
  constructor(value = null) { this.value = duplicate(value); this.writes = []; this.clears = 0; }
  async get() { return duplicate(this.value); }
  async set(value) { this.value = duplicate(value); this.writes.push(duplicate(value)); }
  async clear() { this.value = null; this.clears += 1; }
}

class MemoryStore {
  constructor(books = []) { this.books = duplicate(books); this.applied = []; this.replaced = []; }
  async listBooks() { return duplicate(this.books); }
  async applyFamilyLibrary(library) {
    this.applied.push(duplicate(library));
    this.books = [
      ...this.books.filter((book) => book.familyId !== library.id),
      ...library.books.map((book) => ({ ...book, familyId: library.id, sourceBookId: book.id })),
    ];
    return { revision: library.revision, count: library.books.length };
  }
  async replaceManagerLibrary({ books, expectedBooks }) {
    if (expectedBooks !== undefined && JSON.stringify(publishedContents(this.books)) !== JSON.stringify(publishedContents(expectedBooks))) {
      throw new Error('電腦課文在載入期間已有修改，原有草稿已保留。');
    }
    this.books = duplicate(books); this.replaced.push(duplicate(books));
    return { count: books.length };
  }
}

function environment(url, handler) {
  const location = new URL(url);
  const calls = [];
  const histories = [];
  return {
    crypto: webcrypto, location, navigator: { onLine: true },
    history: { replaceState(state, title, next) {
      histories.push({ state, title, next });
      location.href = new URL(next, location.href).href;
    } },
    async fetch(input, options = {}) {
      const address = new URL(typeof input === 'string' ? input : input.url, location.href).href;
      calls.push({ url: address, options: duplicate(options) });
      return handler(address, options, calls.length);
    },
    calls, histories,
  };
}

async function readerFixture(options = {}) {
  const id = options.id || webcrypto.randomUUID();
  const key = options.key || newFamilyKey(webcrypto);
  const library = { id, revision: 1, books: [lesson()], ...options.library };
  const envelope = await encryptLibrary(library, key, webcrypto);
  const pairingURL = createPairingURL(PAGE, { id, key });
  const metadata = options.metadata || new MemoryMetadata({ mode: 'reader', id, key });
  const store = options.store || new MemoryStore([lesson('device-local', '保留本機課文。')]);
  const env = environment(options.url || PAGE, options.handler || (() => json(envelope)));
  let time = 1000000;
  const sync = new FamilySync({ environment: env, store, metadata, now: () => time });
  return { id, key, library, envelope, pairingURL, metadata, store, env, sync, advance(ms) { time += ms; } };
}

function managerFixture() {
  const id = webcrypto.randomUUID();
  const key = newFamilyKey(webcrypto);
  const token = 'loopback-session-token';
  const cloud = { library: { id, revision: 1, books: [lesson()] }, publishStatus: 200 };
  const metadata = new MemoryMetadata();
  const store = new MemoryStore();
  const env = environment(MANAGER, (address, options) => {
    const url = new URL(address);
    if (url.pathname === '/api/manager/session') {
      return json({ csrf: token, id, revision: cloud.library.revision, pairingURL: createPairingURL(PAGE, { id, key }), hasLibrary: true });
    }
    if (url.pathname === '/api/manager/library') return json(cloud.library);
    if (url.pathname === '/api/manager/publish') {
      if (cloud.publishStatus !== 200) return json({ error: cloud.publishError || 'publish failed' }, cloud.publishStatus);
      const input = JSON.parse(options.body);
      cloud.library = { id, revision: cloud.library.revision + 1, books: input.books };
      return json({ id, revision: cloud.library.revision });
    }
    throw new Error('unexpected manager endpoint');
  });
  const sync = new FamilySync({ environment: env, store, metadata });
  return { id, key, token, cloud, metadata, store, env, sync };
}

function assertNoReaderSecretRequests(env, key) {
  assert.ok(env.calls.length > 0);
  for (const call of env.calls) {
    assert.equal(JSON.stringify(call).includes(key), false, 'pairing key stays out of requests');
    const address = new URL(call.url);
    assert.equal(address.protocol, 'https:');
    assert.equal(address.hash, '');
    assert.equal(address.searchParams.has('key'), false);
    const headers = new Headers(call.options.headers);
    assert.equal(headers.has('Authorization'), false);
    assert.equal(call.options.credentials === 'include', false);
    assert.equal(call.options.body, undefined);
    assert.equal(call.options.method || 'GET', 'GET');
  }
}

test('an unpaired iPad starts without a network request or GitHub login', async () => {
  const metadata = new MemoryMetadata();
  const store = new MemoryStore([lesson('existing')]);
  const env = environment(PAGE, () => { throw new Error('unexpected network'); });
  const sync = new FamilySync({ environment: env, metadata, store });
  await sync.initialize();
  assert.equal(sync.state.mode, 'standalone');
  assert.equal(env.calls.length, 0);
  assert.equal(store.books[0].id, 'existing');
});

test('a pairing link is remembered once, stripped from history and never sent to GitHub', async () => {
  const fixture = await readerFixture({ metadata: new MemoryMetadata() });
  fixture.env.location.href = fixture.pairingURL;
  await fixture.sync.initialize();
  assert.equal(fixture.sync.state.mode, 'reader');
  assert.equal(fixture.sync.state.id, fixture.id);
  assert.equal(fixture.metadata.value.id, fixture.id);
  assert.equal(fixture.metadata.value.key, fixture.key);
  assert.equal(fixture.env.location.hash, '');
  assert.ok(fixture.env.histories.length > 0);
  assert.equal(fixture.store.applied.length, 1);
  assert.ok(fixture.store.books.some((book) => book.id === 'device-local'));
  assert.equal(JSON.stringify(fixture.sync.state).includes(fixture.key), false);
  assertNoReaderSecretRequests(fixture.env, fixture.key);
});

test('a later visit reuses saved pairing without asking for GitHub credentials', async () => {
  const fixture = await readerFixture();
  await fixture.sync.initialize();
  const nextEnvironment = environment(PAGE, () => json(fixture.envelope));
  const next = new FamilySync({ environment: nextEnvironment, metadata: fixture.metadata, store: fixture.store });
  await next.initialize();
  assert.equal(next.state.mode, 'reader');
  assert.equal(next.state.id, fixture.id);
  assertNoReaderSecretRequests(nextEnvironment, fixture.key);
});

test('a GitHub contents wrapper is decoded without following its download URL', async () => {
  const fixture = await readerFixture();
  fixture.env.fetch = async (input, options) => {
    fixture.env.calls.push({ url: String(input), options: duplicate(options) });
    return json({
      encoding: 'base64',
      content: Buffer.from(JSON.stringify(fixture.envelope)).toString('base64'),
      download_url: 'https://unrelated.example/private-request',
    });
  };
  await fixture.sync.initialize();
  assert.equal(fixture.env.calls.length, 1);
  assert.equal(fixture.store.applied.length, 1);
  assert.equal(new URL(fixture.env.calls[0].url).hostname, 'api.github.com');
  assertNoReaderSecretRequests(fixture.env, fixture.key);
});

test('a wrong replacement key rejects without changing the old pairing or shelf', async () => {
  const fixture = await readerFixture();
  await fixture.sync.initialize();
  const beforeMetadata = duplicate(fixture.metadata.value);
  const beforeBooks = duplicate(fixture.store.books);
  const wrongKey = newFamilyKey(webcrypto);
  const wrongURL = createPairingURL(PAGE, { id: fixture.id, key: wrongKey });
  await assert.rejects(fixture.sync.connect(wrongURL));
  assert.deepEqual(fixture.metadata.value, beforeMetadata);
  assert.deepEqual(fixture.store.books, beforeBooks);
  assert.equal(fixture.sync.state.id, fixture.id);
  assertNoReaderSecretRequests(fixture.env, wrongKey);
});

test('a bad new pairing fragment keeps the remembered family connected after startup fails', async () => {
  const fixture = await readerFixture();
  const remembered = duplicate(fixture.metadata.value);
  const localBooks = duplicate(fixture.store.books);
  const wrongKey = newFamilyKey(webcrypto);
  fixture.env.location.href = createPairingURL(PAGE, { id: fixture.id, key: wrongKey });
  await assert.rejects(fixture.sync.initialize());
  assert.equal(fixture.env.location.hash, '');
  assert.equal(fixture.sync.state.mode, 'reader');
  assert.equal(fixture.sync.state.connected, true);
  assert.equal(fixture.sync.state.id, fixture.id);
  assert.deepEqual(fixture.metadata.value, remembered);
  assert.deepEqual(fixture.store.books, localBooks);
  assert.equal(fixture.store.applied.length, 0);
  await fixture.sync.sync({ manual: true });
  assert.equal(fixture.store.applied.length, 1);
  assert.equal(fixture.metadata.value.key, fixture.key);
  assertNoReaderSecretRequests(fixture.env, wrongKey);
});

test('a pairing for another family cannot apply this repository payload', async () => {
  const fixture = await readerFixture();
  await fixture.sync.initialize();
  const beforeBooks = duplicate(fixture.store.books);
  const beforeMetadata = duplicate(fixture.metadata.value);
  const wrongFamily = createPairingURL(PAGE, { id: webcrypto.randomUUID(), key: fixture.key });
  await assert.rejects(fixture.sync.connect(wrongFamily));
  assert.deepEqual(fixture.store.books, beforeBooks);
  assert.deepEqual(fixture.metadata.value, beforeMetadata);
});

test('offline startup keeps the saved pairing and all previously available lessons', async () => {
  const fixture = await readerFixture({ handler: () => { throw new Error('offline'); } });
  const before = duplicate(fixture.store.books);
  const connection = duplicate(fixture.metadata.value);
  await assert.rejects(fixture.sync.initialize());
  assert.deepEqual(fixture.store.books, before);
  assert.deepEqual(fixture.metadata.value, connection);
  assert.equal(fixture.sync.state.id, fixture.id);
  assert.equal(fixture.store.applied.length, 0);
});

test('a failed first pairing clears its secret fragment and keeps local lessons', async () => {
  const fixture = await readerFixture({ metadata: new MemoryMetadata(), handler: () => json({ message: 'rate limited' }, 429) });
  fixture.env.location.href = fixture.pairingURL;
  const before = duplicate(fixture.store.books);
  await assert.rejects(fixture.sync.initialize());
  assert.equal(fixture.env.location.hash, '');
  assert.equal(fixture.metadata.value, null);
  assert.deepEqual(fixture.store.books, before);
});

test('automatic refresh has a sixty-second cooldown and manual refresh can bypass it', async () => {
  const fixture = await readerFixture();
  await fixture.sync.initialize();
  assert.equal(fixture.env.calls.length, 1);
  fixture.advance(59000);
  assert.deepEqual(await fixture.sync.sync(), { skipped: true });
  assert.equal(fixture.env.calls.length, 1);
  await fixture.sync.sync({ manual: true });
  assert.equal(fixture.env.calls.length, 2);
  fixture.advance(60000);
  await fixture.sync.sync();
  assert.equal(fixture.env.calls.length, 3);
});

test('a refresh already in flight prevents a duplicate concurrent download', async () => {
  const fixture = await readerFixture();
  await fixture.sync.initialize();
  const gate = deferred();
  fixture.env.fetch = async (input, options) => {
    fixture.env.calls.push({ url: String(input), options: duplicate(options) });
    await gate.promise;
    return json(fixture.envelope);
  };
  const pending = fixture.sync.sync({ manual: true });
  const duplicateRequest = fixture.sync.sync({ manual: true });
  await Promise.resolve();
  assert.equal(fixture.env.calls.length, 2);
  gate.resolve();
  assert.deepEqual(await pending, await duplicateRequest);
});

test('disconnect removes the remembered key while keeping downloaded lessons', async () => {
  const fixture = await readerFixture();
  await fixture.sync.initialize();
  const before = duplicate(fixture.store.books);
  await fixture.sync.disconnect();
  assert.equal(fixture.metadata.value, null);
  assert.equal(fixture.sync.state.mode, 'standalone');
  assert.deepEqual(fixture.store.books, before);
  const calls = fixture.env.calls.length;
  await fixture.sync.sync({ manual: true });
  assert.equal(fixture.env.calls.length, calls);
});

test('a late download cannot restore pairing after disconnect', async () => {
  const fixture = await readerFixture();
  await fixture.sync.initialize();
  const gate = deferred();
  fixture.env.fetch = async () => { await gate.promise; return json(fixture.envelope); };
  const pending = fixture.sync.sync({ manual: true });
  const disconnected = fixture.sync.disconnect();
  gate.resolve();
  await Promise.all([pending, disconnected]);
  assert.equal(fixture.metadata.value, null);
  assert.equal(fixture.sync.state.mode, 'standalone');
});

test('disconnect during a library write cannot restore the remembered key', async () => {
  const fixture = await readerFixture();
  await fixture.sync.initialize();
  const enteredWrite = deferred();
  const finishWrite = deferred();
  const apply = fixture.store.applyFamilyLibrary.bind(fixture.store);
  fixture.store.applyFamilyLibrary = async (library) => {
    enteredWrite.resolve();
    await finishWrite.promise;
    return apply(library);
  };
  const pending = fixture.sync.sync({ manual: true });
  await enteredWrite.promise;
  const disconnected = fixture.sync.disconnect();
  finishWrite.resolve();
  await Promise.all([pending, disconnected]);
  assert.equal(fixture.metadata.value, null);
  assert.equal(fixture.sync.state.mode, 'standalone');
});

test('disconnect waits for an in-flight pairing metadata write before clearing its key', async () => {
  const fixture = await readerFixture();
  await fixture.sync.initialize();
  const enteredWrite = deferred();
  const finishWrite = deferred();
  const save = fixture.metadata.set.bind(fixture.metadata);
  fixture.metadata.set = async (value) => {
    enteredWrite.resolve();
    await finishWrite.promise;
    return save(value);
  };
  const pending = fixture.sync.sync({ manual: true });
  await enteredWrite.promise;
  const disconnected = fixture.sync.disconnect();
  assert.deepEqual(await fixture.sync.sync({ manual: true }), { skipped: true });
  await assert.rejects(fixture.sync.connect(fixture.pairingURL));
  finishWrite.resolve();
  await Promise.all([pending, disconnected]);
  assert.equal(fixture.metadata.value, null);
  assert.equal(fixture.sync.state.mode, 'standalone');
});

test('disconnect during a first pairing prevents its key from being remembered', async () => {
  const fixture = await readerFixture({ metadata: new MemoryMetadata() });
  const enteredWrite = deferred();
  const finishWrite = deferred();
  const apply = fixture.store.applyFamilyLibrary.bind(fixture.store);
  fixture.store.applyFamilyLibrary = async (library) => {
    enteredWrite.resolve();
    await finishWrite.promise;
    return apply(library);
  };
  const pending = fixture.sync.connect(fixture.pairingURL);
  await enteredWrite.promise;
  const disconnected = fixture.sync.disconnect();
  finishWrite.resolve();
  await Promise.all([pending, disconnected]);
  assert.equal(fixture.metadata.value, null);
  assert.equal(fixture.sync.state.mode, 'standalone');
});

test('a new computer manager adopts its published library through the protected local API', async () => {
  const fixture = managerFixture();
  await fixture.sync.initialize();
  assert.equal(fixture.sync.state.mode, 'manager');
  assert.equal(fixture.sync.state.revision, 1);
  assert.equal(fixture.sync.state.pending, false);
  assert.equal(fixture.sync.state.conflict, false);
  assert.deepEqual(fixture.store.books, fixture.cloud.library.books);
  assert.equal(fixture.store.replaced.length, 1);
  assert.equal(fixture.metadata.value.revision, 1);
  const libraryRequest = fixture.env.calls.find((call) => new URL(call.url).pathname === '/api/manager/library');
  assert.equal(new Headers(libraryRequest.options.headers).get('X-Study-Token'), fixture.token);
  assert.equal(JSON.stringify(fixture.sync.state).includes(fixture.token), false);
});

test('publishing sends the expected revision and updates its remembered published state', async () => {
  const fixture = managerFixture();
  await fixture.sync.initialize();
  fixture.store.books[0].text = '電腦修改的課文。';
  fixture.store.books[0].anchor = 10;
  fixture.store.books[0].lastReadAt = 123;
  fixture.store.books[0].key = 'never-publish-extra-fields';
  await fixture.sync.markDraft(fixture.store.books);
  assert.equal(fixture.sync.state.pending, true);
  const result = await fixture.sync.publish(fixture.store.books);
  assert.deepEqual(result, { id: fixture.id, revision: 2 });
  const published = fixture.env.calls.find((call) => call.options.method === 'POST');
  assert.equal(new URL(published.url).pathname, '/api/manager/publish');
  assert.equal(new Headers(published.options.headers).get('X-Study-Token'), fixture.token);
  const payload = JSON.parse(published.options.body);
  assert.equal(payload.expectedRevision, 1);
  assert.equal(payload.books[0].text, '電腦修改的課文。');
  assert.equal('anchor' in payload.books[0], false);
  assert.equal('lastReadAt' in payload.books[0], false);
  assert.equal('key' in payload.books[0], false);
  assert.equal(fixture.metadata.value.revision, 2);
  assert.equal(fixture.sync.state.pending, false);
  assert.equal(fixture.store.replaced.length, 1, 'publishing does not replace current drafts');
});

test('a failed publish retains computer drafts and the last confirmed revision', async () => {
  const fixture = managerFixture();
  await fixture.sync.initialize();
  fixture.store.books[0].text = '仍未成功發布的課文。';
  const draft = duplicate(fixture.store.books);
  const savedMetadata = duplicate(fixture.metadata.value);
  fixture.cloud.publishStatus = 500;
  await assert.rejects(fixture.sync.publish(fixture.store.books));
  assert.deepEqual(fixture.store.books, draft);
  assert.deepEqual(fixture.metadata.value, savedMetadata);
  assert.equal(fixture.sync.state.revision, 1);
  assert.equal(fixture.sync.state.pending, true);
  assert.equal(fixture.sync.state.busy, false);
});

test('a publish conflict keeps drafts until explicit reload adopts the newer library', async () => {
  const fixture = managerFixture();
  await fixture.sync.initialize();
  fixture.store.books[0].text = '尚未發布的本機草稿。';
  const draft = duplicate(fixture.store.books);
  fixture.cloud.library = { id: fixture.id, revision: 2, books: [lesson('remote-new', '另一部電腦發布的課文。')] };
  fixture.cloud.publishStatus = 409;
  await assert.rejects(fixture.sync.publish(draft));
  assert.equal(fixture.sync.state.conflict, true);
  assert.deepEqual(fixture.store.books, draft);
  const requests = fixture.env.calls.length;
  await assert.rejects(fixture.sync.publish(draft));
  assert.equal(fixture.env.calls.length, requests, 'the conflict prevents another publish');
  await fixture.sync.reloadManager();
  assert.ok(fixture.env.calls.some((call) => new URL(call.url).searchParams.get('refresh') === '1'));
  assert.deepEqual(fixture.store.books, fixture.cloud.library.books);
  assert.equal(fixture.sync.state.revision, 2);
  assert.equal(fixture.sync.state.pending, false);
  assert.equal(fixture.sync.state.conflict, false);
});

test('reopening the computer manager preserves unpublished drafts without another hydration', async () => {
  const fixture = managerFixture();
  await fixture.sync.initialize();
  fixture.store.books[0].text = '重新開啟仍然保留的草稿。';
  const draft = duplicate(fixture.store.books);
  const replacements = fixture.store.replaced.length;
  const next = new FamilySync({ environment: fixture.env, store: fixture.store, metadata: fixture.metadata });
  await next.initialize();
  assert.equal(next.state.pending, true);
  assert.equal(next.state.conflict, false);
  assert.deepEqual(fixture.store.books, draft);
  assert.equal(fixture.store.replaced.length, replacements);
});

test('a newer remote library cannot silently overwrite unpublished computer drafts', async () => {
  const fixture = managerFixture();
  await fixture.sync.initialize();
  fixture.store.books[0].text = '家長正在整理的草稿。';
  const draft = duplicate(fixture.store.books);
  fixture.cloud.library = { id: fixture.id, revision: 2, books: [lesson('new-remote')] };
  const next = new FamilySync({ environment: fixture.env, store: fixture.store, metadata: fixture.metadata });
  await next.initialize();
  assert.equal(next.state.conflict, true);
  assert.equal(next.state.pending, true);
  assert.deepEqual(fixture.store.books, draft);
  assert.equal(fixture.metadata.value.revision, 1);
});

test('other loopback hosts and ports do not activate the computer management API', async () => {
  for (const url of ['http://localhost:4174/', 'http://127.0.0.1:4173/', 'https://127.0.0.1:4174/']) {
    const env = environment(url, () => { throw new Error('unexpected local API'); });
    const sync = new FamilySync({ environment: env, store: new MemoryStore(), metadata: new MemoryMetadata() });
    await sync.initialize();
    assert.equal(sync.state.mode, 'standalone');
    assert.equal(env.calls.length, 0);
  }
});

test('a local draft edited in another tab while publishing remains pending after success', async () => {
  const fixture = managerFixture();
  await fixture.sync.initialize();
  fixture.store.books[0].text = '這次送出的課文。';
  const publishedSnapshot = duplicate(fixture.store.books);
  const gate = deferred(), entered = deferred();
  const fetch = fixture.env.fetch;
  fixture.env.fetch = async (input, options) => {
    if (new URL(input, MANAGER).pathname === '/api/manager/publish') {
      entered.resolve(); await gate.promise;
    }
    return fetch(input, options);
  };
  const publishing = fixture.sync.publish(publishedSnapshot);
  await entered.promise;
  fixture.store.books[0].text = '另一個分頁剛剛修改的新草稿。';
  gate.resolve(); await publishing;
  assert.equal(fixture.cloud.library.books[0].text, '這次送出的課文。');
  assert.equal(fixture.store.books[0].text, '另一個分頁剛剛修改的新草稿。');
  assert.equal(fixture.sync.state.revision, 2);
  assert.equal(fixture.sync.state.pending, true);
  assert.match(fixture.sync.state.status, /較新的草稿/);
  const reopened = new FamilySync({ environment: fixture.env, store: fixture.store, metadata: fixture.metadata });
  await reopened.initialize();
  assert.equal(reopened.state.pending, true);
  assert.equal(reopened.state.conflict, false);
});

test('a draft changed during manager reload rejects its replacement instead of losing that edit', async () => {
  const fixture = managerFixture();
  await fixture.sync.initialize();
  const metadataBefore = duplicate(fixture.metadata.value);
  fixture.cloud.library = { id: fixture.id, revision: 2, books: [lesson('remote-new')] };
  const gate = deferred(), entered = deferred();
  const fetch = fixture.env.fetch;
  fixture.env.fetch = async (input, options) => {
    if (new URL(input, MANAGER).pathname === '/api/manager/library') { entered.resolve(); await gate.promise; }
    return fetch(input, options);
  };
  const reloading = fixture.sync.reloadManager();
  await entered.promise;
  fixture.store.books[0].text = '載入途中新增的草稿內容。';
  const draft = duplicate(fixture.store.books);
  gate.resolve();
  await assert.rejects(reloading, /載入期間已有修改/);
  assert.deepEqual(fixture.store.books, draft);
  assert.deepEqual(fixture.metadata.value, metadataBefore);
  assert.equal(fixture.sync.state.busy, false);
});

test('a local GitHub authorization error reaches the parent without removing saved drafts', async () => {
  const fixture = managerFixture();
  await fixture.sync.initialize();
  fixture.store.books[0].text = '重新授權前仍保存的課文。';
  const draft = duplicate(fixture.store.books);
  fixture.cloud.publishStatus = 401;
  fixture.cloud.publishError = 'GitHub 授權已失效，請重新登入。';
  await assert.rejects(fixture.sync.publish(draft), /GitHub 授權已失效，請重新登入。/);
  assert.equal(fixture.sync.state.status, fixture.cloud.publishError);
  assert.deepEqual(fixture.store.books, draft);
  assert.equal(fixture.metadata.value.revision, 1);
  assert.equal(fixture.sync.state.pending, true);
});
