import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash, randomBytes, pbkdf2Sync } from 'node:crypto';
import { fetchFamily, MAX_BOOKS, MAX_ENVELOPE_BYTES, MAX_LIBRARY_BYTES, PASSWORD_ITERATIONS, SESSION_SECONDS } from '../cloud-worker.mjs';
import { newFamilyKey, encryptLibrary, decryptLibrary } from '../family-crypto.js';
import { LibraryStore } from '../storage.js';
import { CloudSync } from '../cloud-sync.js';

const origin = 'https://family.example';
const hash = (value) => createHash('sha256').update(value).digest('hex');
const book = (id = 'lesson-1') => ({ id, title: '家庭課文', text: '今天，我們一起閱讀。', character: 'dandy', createdAt: 1, updatedAt: 2 });

class D1Database {
  constructor() {
    this.database = new DatabaseSync(':memory:');
    this.database.exec(readFileSync(new URL('../cloud-schema.sql', import.meta.url), 'utf8'));
    this.failAt = null;
  }
  prepare(sql) {
    const owner = this;
    return {
      sql, values: [],
      bind(...values) { this.values = values; return this; },
      execute() {
        const statement = owner.database.prepare(this.sql);
        const results = statement.all(...this.values).map((row) => ({ ...row }));
        return { success: true, results };
      },
      async all() { return this.execute(); },
    };
  }
  async batch(statements) {
    if (this.beforeBatch) { const before = this.beforeBatch; this.beforeBatch = null; await before(statements); }
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map((statement, index) => {
        if (this.failAt === index) { this.failAt = null; throw new Error('Synthetic database failure with private details'); }
        return statement.execute();
      });
      this.database.exec('COMMIT');
      return results;
    } catch (error) { this.database.exec('ROLLBACK'); throw error; }
  }
}
function fixture() {
  const access = randomBytes(32).toString('base64url'), key = newFamilyKey(), token = randomBytes(32).toString('base64url');
  const password = 'synthetic-' + randomBytes(12).toString('hex'), salt = randomBytes(16);
  const db = new D1Database();
  db.database.prepare('INSERT INTO family_auth (singleton, password_salt, password_hash, iterations, version, updated_at) VALUES (1, ?, ?, ?, 1, ?)')
    .run(salt.toString('base64url'), pbkdf2Sync(password, salt, PASSWORD_ITERATIONS, 32, 'sha256').toString('hex'), PASSWORD_ITERATIONS, Date.now());
  db.database.prepare('INSERT INTO family_sessions (token_hash, auth_version, created_at, expires_at) VALUES (?, 1, ?, ?)').run(hash(token), Date.now(), Date.now() + SESSION_SECONDS * 1000);
  const env = { FAMILY_ID: 'family-1', FAMILY_ENCRYPTION_KEY: key, FAMILY_ACCESS_HASH: hash(access), FAMILY_KEY_HASH: hash(key), LIBRARY_DB: db, ASSETS: { fetch: async () => new Response('static asset', { headers: { 'Content-Type': 'text/plain' } }) } };
  const jar = cookieJar(env, '__Host-study_session=' + token);
  const request = (path, { method = 'GET', value, body, headers = {}, authorized = true, sameOrigin = true } = {}) => jar.fetch(origin + path, {
    method, ...(value === undefined && body === undefined ? {} : { body: body ?? JSON.stringify(value) }),
    headers: { ...(!authorized ? { Cookie: '' } : {}), ...(['PUT', 'DELETE', 'POST'].includes(method) ? { 'Content-Type': 'application/json', ...(sameOrigin ? { Origin: origin } : {}) } : {}), ...headers },
  });
  const encrypted = (id = 'lesson-1', version = 1, contents = book(id)) => encryptLibrary({ id: env.FAMILY_ID, revision: version, books: [contents] }, key);
  const mutation = async (id = 'lesson-1', baseVersion = 0, mutationId = 'mutation-1') => ({ baseVersion, mutationId, envelope: await encrypted(id, baseVersion + 1) });
  return { env, db, access, key, password, token, jar, request, encrypted, mutation };
}
function cookieJar(env, initialCookie = '') {
  let value = initialCookie;
  return {
    get value() { return value; },
    async fetch(url, options = {}) {
      const headers = new Headers(options.headers);
      if (!headers.has('Cookie') && value) headers.set('Cookie', value);
      const response = await fetchFamily(new Request(url, { ...options, headers }), env);
      const received = response.headers.get('Set-Cookie');
      if (received) value = received.split(';', 1)[0];
      return response;
    },
  };
}
function browser(f) {
  const jar = cookieJar(f.env);
  const request = (path, { method = 'GET', value, headers = {}, sameOrigin = true } = {}) => jar.fetch(origin + path, {
    method, ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    headers: { ...(['POST', 'PUT', 'DELETE'].includes(method) ? { 'Content-Type': 'application/json', ...(sameOrigin ? { Origin: origin } : {}) } : {}), ...headers },
  });
  return { jar, request, login: (password = f.password) => request('/api/login', { method: 'POST', value: { password } }) };
}

test('password login issues an opaque secure session and keeps encryption keys behind authentication', async () => {
  const f = fixture(), device = browser(f);
  const unauthenticated = await device.request('/api/session');
  assert.equal(unauthenticated.status, 401);
  const failure = await unauthenticated.json();
  assert.equal(failure.authenticated, false); assert.equal(typeof failure.error, 'string');
  assert.equal('key' in failure, false);
  assert.equal((await device.login('synthetic-incorrect-password')).status, 401);
  assert.equal((await device.request('/api/session', { headers: { Authorization: 'Bearer ' + f.access } })).status, 401);
  const response = await device.login();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { authenticated: true, id: f.env.FAMILY_ID, key: f.key, keyHash: hash(f.key) });
  const setCookie = response.headers.get('Set-Cookie');
  for (const attribute of ['Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=' + SESSION_SECONDS]) assert.ok(setCookie.includes(attribute));
  assert.ok(!setCookie.includes('Domain='));
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const token = device.jar.value.split('=')[1];
  assert.equal(Buffer.from(token, 'base64url').length, 32);
  const stored = f.db.database.prepare('SELECT * FROM family_sessions WHERE token_hash = ?').get(hash(token));
  assert.equal(stored.auth_version, 1);
  assert.ok(!JSON.stringify(f.db.database.prepare('SELECT * FROM family_sessions').all()).includes(token));
  assert.equal((await device.request('/api/family')).status, 200);
  delete f.env.FAMILY_ACCESS_HASH;
  assert.equal((await device.request('/api/session')).status, 200);
});

test('session lookup slides its one-year expiry and rejects expired or ambiguous Cookies', async () => {
  const f = fixture(), device = browser(f);
  await device.login();
  const originalCookie = device.jar.value, tokenHash = hash(originalCookie.split('=')[1]), soon = Date.now() + 2000;
  f.db.database.prepare('UPDATE family_sessions SET expires_at = ? WHERE token_hash = ?').run(soon, tokenHash);
  const response = await device.request('/api/session');
  assert.equal(response.status, 200);
  assert.equal(device.jar.value, originalCookie);
  assert.ok(f.db.database.prepare('SELECT expires_at FROM family_sessions WHERE token_hash = ?').get(tokenHash).expires_at > soon);
  assert.equal((await device.request('/api/session', { headers: { Cookie: originalCookie + '; ' + originalCookie } })).status, 401);
  f.db.database.prepare('UPDATE family_sessions SET expires_at = ? WHERE token_hash = ?').run(Date.now() - 1, tokenHash);
  const expired = await device.request('/api/session');
  assert.equal(expired.status, 401); assert.equal(expired.headers.get('Set-Cookie'), null);
  assert.equal((await device.request('/api/family')).status, 401);
});

test('logout revokes only the current device and expires its Cookie', async () => {
  const f = fixture(), a = browser(f), b = browser(f);
  await a.login(); await b.login();
  const oldCookie = a.jar.value;
  const response = await a.request('/api/logout', { method: 'POST' });
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), { authenticated: false });
  assert.ok(response.headers.get('Set-Cookie').includes('Max-Age=0'));
  assert.equal((await a.request('/api/session')).status, 401);
  assert.equal((await a.request('/api/session', { headers: { Cookie: oldCookie } })).status, 401);
  assert.equal((await b.request('/api/session')).status, 200);
  assert.equal((await a.request('/api/logout', { method: 'POST' })).status, 200);
});

test('password changes rotate the current session, revoke other devices and retain ciphertext and key', async () => {
  const f = fixture(), a = browser(f), b = browser(f);
  const mutation = await f.mutation();
  await f.request('/api/books/lesson-1', { method: 'PUT', value: mutation });
  const before = f.db.database.prepare('SELECT * FROM family_auth').get();
  await a.login(); await b.login();
  const previousCookie = a.jar.value;
  const invalid = await a.request('/api/password', { method: 'POST', value: { currentPassword: 'synthetic-incorrect', newPassword: 'synthetic-new-password' } });
  assert.equal(invalid.status, 400);
  assert.equal((await a.request('/api/session')).status, 200);
  const response = await a.request('/api/password', { method: 'POST', value: { currentPassword: f.password, newPassword: 'synthetic-new-password' } });
  assert.equal(response.status, 200);
  const session = await response.json();
  assert.deepEqual(session, { authenticated: true, id: f.env.FAMILY_ID, key: f.key, keyHash: hash(f.key) });
  assert.notEqual(a.jar.value, previousCookie);
  const after = f.db.database.prepare('SELECT * FROM family_auth').get();
  assert.equal(after.version, before.version + 1);
  assert.notEqual(after.password_salt, before.password_salt); assert.notEqual(after.password_hash, before.password_hash);
  assert.equal(after.iterations, PASSWORD_ITERATIONS);
  assert.equal((await a.request('/api/session')).status, 200);
  assert.equal((await a.request('/api/session', { headers: { Cookie: previousCookie } })).status, 401);
  assert.equal((await b.request('/api/session')).status, 401);
  assert.equal((await b.login()).status, 401);
  assert.equal((await b.login('synthetic-new-password')).status, 200);
  const library = await (await a.request('/api/family')).json();
  assert.deepEqual(library.books[0].envelope, mutation.envelope);
  assert.deepEqual(await decryptLibrary(library.books[0].envelope, session.key), { id: f.env.FAMILY_ID, revision: 1, books: [book()] });
  const raw = JSON.stringify(f.db.database.prepare('SELECT * FROM family_auth').all());
  assert.ok(!raw.includes(f.password)); assert.ok(!raw.includes('synthetic-new-password')); assert.ok(!raw.includes(f.key));
});

test('passwords accept four digits, spaces and up to 128 characters exactly as supplied', async () => {
  const f = fixture(), device = browser(f);
  await device.login();
  let currentPassword = f.password;
  for (const newPassword of ['4826', '  synthetic 密碼  ', '😊'.repeat(128)]) {
    assert.equal((await device.request('/api/password', { method: 'POST', value: { currentPassword, newPassword } })).status, 200);
    assert.equal((await browser(f).login(newPassword)).status, 200);
    if (newPassword.trim() !== newPassword) assert.equal((await browser(f).login(newPassword.trim())).status, 401);
    currentPassword = newPassword;
  }
  for (const password of ['', 'a'.repeat(129), null, 1234]) assert.equal((await browser(f).login(password)).status, 400);
  for (const newPassword of ['', 'a'.repeat(129), null, 1234]) assert.equal((await device.request('/api/password', { method: 'POST', value: { currentPassword, newPassword } })).status, 400);
  assert.equal((await device.request('/api/login', { method: 'POST', value: { password: currentPassword, extra: true } })).status, 400);
});

test('authentication endpoints require same-origin JSON and reject cross-site session reads', async () => {
  const f = fixture();
  for (const [path, value] of [
    ['/api/login', { password: f.password }], ['/api/logout', {}], ['/api/password', { currentPassword: f.password, newPassword: 'synthetic-next' }],
  ]) {
    assert.equal((await f.request(path, { method: 'POST', value, sameOrigin: false })).status, 403);
    assert.equal((await f.request(path, { method: 'POST', value, headers: { Origin: 'https://elsewhere.example' } })).status, 403);
    assert.equal((await f.request(path, { method: 'POST', value, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await f.request(path, { method: 'POST', value, headers: { 'Content-Type': 'text/plain' } })).status, 415);
  }
  assert.equal((await f.request('/api/session', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await f.request('/api/session', { headers: { Origin: 'https://elsewhere.example' } })).status, 403);
  f.env.FAMILY_ENCRYPTION_KEY = newFamilyKey();
  const response = await f.request('/api/session');
  assert.equal(response.status, 503);
  assert.ok(!(await response.text()).includes(f.env.FAMILY_ENCRYPTION_KEY));
});

test('a login that races with a password change cannot create an old-version session', async () => {
  const f = fixture(), device = browser(f);
  f.db.beforeBatch = async () => {
    assert.equal((await f.request('/api/password', { method: 'POST', value: { currentPassword: f.password, newPassword: 'synthetic-race-winner' } })).status, 200);
  };
  const response = await device.login();
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('Set-Cookie'), null);
  assert.equal(f.db.database.prepare('SELECT COUNT(*) count FROM family_sessions WHERE auth_version <> 2').get().count, 0);
  assert.equal((await device.login('synthetic-race-winner')).status, 200);
});

test('session renewal racing with a password change cannot revive the revoked session', async () => {
  const f = fixture(), previousCookie = f.jar.value;
  f.db.beforeBatch = async () => {
    assert.equal((await f.request('/api/password', { method: 'POST', value: { currentPassword: f.password, newPassword: 'synthetic-renewal-winner' } })).status, 200);
  };
  const response = await f.request('/api/session');
  assert.equal(response.status, 401); assert.equal(response.headers.get('Set-Cookie'), null);
  assert.equal((await f.request('/api/session', { headers: { Cookie: previousCookie } })).status, 401);
  assert.equal((await f.request('/api/session')).status, 200);
  assert.equal(f.db.database.prepare('SELECT COUNT(*) count FROM family_sessions').get().count, 1);
});

test('a concurrent password change wins once and a failed transaction preserves existing sessions', async () => {
  const f = fixture();
  const before = f.db.database.prepare('SELECT * FROM family_auth').get(), originalCookie = f.jar.value;
  f.db.failAt = 1;
  const failed = await f.request('/api/password', { method: 'POST', value: { currentPassword: f.password, newPassword: 'synthetic-failed' } });
  assert.equal(failed.status, 503); assert.ok(!(await failed.text()).includes('Synthetic'));
  assert.deepEqual(f.db.database.prepare('SELECT * FROM family_auth').get(), before);
  assert.equal(f.jar.value, originalCookie); assert.equal((await f.request('/api/session')).status, 200);
  f.db.beforeBatch = async () => {
    assert.equal((await f.request('/api/password', { method: 'POST', value: { currentPassword: f.password, newPassword: 'synthetic-change-winner' } })).status, 200);
  };
  const stale = await f.request('/api/password', { method: 'POST', value: { currentPassword: f.password, newPassword: 'synthetic-stale' } });
  assert.equal(stale.status, 401); assert.equal(stale.headers.get('Set-Cookie'), null);
  assert.equal((await f.request('/api/session')).status, 200);
  assert.equal((await browser(f).login('synthetic-stale')).status, 401);
  assert.equal((await browser(f).login('synthetic-change-winner')).status, 200);
});

test('cloud library requires its Cookie session and configured family keys', async () => {
  const f = fixture();
  assert.equal((await f.request('/api/family', { authorized: false })).status, 401);
  assert.equal((await f.request('/api/family', { authorized: false, headers: { Authorization: 'Bearer ' + f.access } })).status, 401);
  assert.equal((await f.request('/api/family', { headers: { Cookie: '__Host-study_session=' + randomBytes(32).toString('base64url') } })).status, 401);
  assert.equal((await f.request('/api/family', { headers: { Cookie: '__Host-study_session=' + 'a'.repeat(43) } })).status, 401);
  assert.equal((await f.request('/api/family', { headers: { Origin: 'https://other.example' } })).status, 403);
  assert.equal((await f.request('/api/family', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  for (const field of ['FAMILY_ID', 'FAMILY_ENCRYPTION_KEY', 'FAMILY_KEY_HASH', 'LIBRARY_DB']) {
    const old = f.env[field]; delete f.env[field];
    assert.equal((await f.request('/api/family')).status, 503); f.env[field] = old;
  }
});

test('cloud library starts empty and exposes the key verifier only to its family', async () => {
  const f = fixture(), response = await f.request('/api/family');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { id: 'family-1', keyHash: hash(f.key), books: [], deleted: [] });
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
});

test('cloud saves per-lesson ciphertext and the client can decrypt it unchanged', async () => {
  const f = fixture(), mutation = await f.mutation();
  const saved = await f.request('/api/books/lesson-1', { method: 'PUT', value: mutation });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { id: 'lesson-1', version: 1, mutationId: 'mutation-1', deleted: false });
  const library = await (await f.request('/api/family')).json();
  assert.equal(library.books.length, 1);
  assert.deepEqual(library.books[0], { id: 'lesson-1', version: 1, envelope: mutation.envelope });
  assert.deepEqual(await decryptLibrary(library.books[0].envelope, f.key), { id: 'family-1', revision: 1, books: [book()] });
  const raw = JSON.stringify(f.db.database.prepare('SELECT * FROM family_books').all());
  assert.ok(!raw.includes(book().title));
  assert.ok(!raw.includes(book().text));
  assert.ok(!raw.includes(f.key));
  assert.ok(!raw.includes(f.access));
});

test('two devices can add different lessons without replacing the entire shelf', async () => {
  const f = fixture();
  const a = await f.mutation('lesson-a', 0, 'mutation-a'), b = await f.mutation('lesson-b', 0, 'mutation-b');
  const responses = await Promise.all([f.request('/api/books/lesson-a', { method: 'PUT', value: a }), f.request('/api/books/lesson-b', { method: 'PUT', value: b })]);
  assert.ok(responses.every((response) => response.status === 200));
  assert.deepEqual((await (await f.request('/api/family')).json()).books.map((item) => item.id), ['lesson-a', 'lesson-b']);
});

test('concurrent edits reject stale versions and preserve the committed lesson', async () => {
  const f = fixture();
  await f.request('/api/books/lesson-1', { method: 'PUT', value: await f.mutation() });
  const first = await f.mutation('lesson-1', 1, 'mutation-first'), stale = await f.mutation('lesson-1', 1, 'mutation-stale');
  assert.equal((await f.request('/api/books/lesson-1', { method: 'PUT', value: first })).status, 200);
  assert.equal((await f.request('/api/books/lesson-1', { method: 'PUT', value: stale })).status, 409);
  const result = await (await f.request('/api/family')).json();
  assert.equal(result.books[0].version, 2);
  assert.deepEqual(result.books[0].envelope, first.envelope);
  assert.equal(f.db.database.prepare('SELECT COUNT(*) count FROM family_mutations').get().count, 2);
});

test('retries are idempotent before and after later edits', async () => {
  const f = fixture(), value = await f.mutation();
  const first = await (await f.request('/api/books/lesson-1', { method: 'PUT', value })).json();
  assert.deepEqual(await (await f.request('/api/books/lesson-1', { method: 'PUT', value })).json(), first);
  const second = await f.mutation('lesson-1', 1, 'mutation-2');
  await f.request('/api/books/lesson-1', { method: 'PUT', value: second });
  assert.deepEqual(await (await f.request('/api/books/lesson-1', { method: 'PUT', value })).json(), first);
  const result = await (await f.request('/api/family')).json();
  assert.equal(result.books[0].version, 2);
  assert.deepEqual(result.books[0].envelope, second.envelope);
  assert.equal(f.db.database.prepare('SELECT COUNT(*) count FROM family_mutations').get().count, 2);
});

test('reusing a mutation for different contents or another lesson cannot write', async () => {
  const f = fixture(), original = await f.mutation();
  await f.request('/api/books/lesson-1', { method: 'PUT', value: original });
  assert.equal((await f.request('/api/books/lesson-1', { method: 'PUT', value: await f.mutation() })).status, 409);
  assert.equal((await f.request('/api/books/lesson-2', { method: 'PUT', value: await f.mutation('lesson-2') })).status, 409);
  const result = await (await f.request('/api/family')).json();
  assert.equal(result.books.length, 1);
  assert.deepEqual(result.books[0].envelope, original.envelope);
});

test('deletion creates a versioned tombstone and restoration uses its next version', async () => {
  const f = fixture();
  await f.request('/api/books/lesson-1', { method: 'PUT', value: await f.mutation() });
  const value = { baseVersion: 1, mutationId: 'delete-1' };
  const deletion = await f.request('/api/books/lesson-1', { method: 'DELETE', value });
  assert.equal(deletion.status, 200);
  assert.deepEqual(await deletion.json(), { id: 'lesson-1', version: 2, mutationId: 'delete-1', deleted: true });
  assert.equal((await f.request('/api/books/lesson-1', { method: 'DELETE', value })).status, 200);
  assert.deepEqual(await (await f.request('/api/family')).json(), { id: 'family-1', keyHash: hash(f.key), books: [], deleted: [{ id: 'lesson-1', version: 2 }] });
  assert.equal((await f.request('/api/books/lesson-1', { method: 'PUT', value: await f.mutation('lesson-1', 1, 'stale-recreation') })).status, 409);
  assert.equal((await f.request('/api/books/lesson-1', { method: 'PUT', value: await f.mutation('lesson-1', 2, 'restore-1') })).status, 200);
  assert.equal((await (await f.request('/api/family')).json()).books[0].version, 3);
});

test('failed atomic write rolls back both the lesson and the idempotency record', async () => {
  const f = fixture(), value = await f.mutation();
  f.db.failAt = 1;
  const response = await f.request('/api/books/lesson-1', { method: 'PUT', value });
  assert.equal(response.status, 503);
  assert.ok(!(await response.text()).includes('Synthetic'));
  assert.equal(f.db.database.prepare('SELECT COUNT(*) count FROM family_books').get().count, 0);
  assert.equal(f.db.database.prepare('SELECT COUNT(*) count FROM family_mutations').get().count, 0);
  assert.equal((await f.request('/api/books/lesson-1', { method: 'PUT', value })).status, 200);
});

test('writes require the same origin and JSON without granting CORS', async () => {
  const f = fixture(), value = await f.mutation();
  for (const options of [
    { sameOrigin: false },
    { headers: { Origin: 'https://other.example' } },
    { headers: { 'Sec-Fetch-Site': 'cross-site' } },
  ]) assert.equal((await f.request('/api/books/lesson-1', { method: 'PUT', value, ...options })).status, 403);
  assert.equal((await f.request('/api/books/lesson-1', { method: 'PUT', value, headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await f.request('/api/books/lesson-1', { method: 'PUT', body: '{invalid' })).status, 400);
  const preflight = await f.request('/api/books/lesson-1', { method: 'OPTIONS', authorized: false });
  assert.equal(preflight.status, 401);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal(f.db.database.prepare('SELECT COUNT(*) count FROM family_books').get().count, 0);
});

test('malformed versions, IDs and envelope metadata never reach storage', async () => {
  const f = fixture(), valid = await f.mutation();
  const samples = [null, [], {}, { ...valid, baseVersion: -1 }, { ...valid, baseVersion: 0.5 }, { ...valid, baseVersion: Number.MAX_SAFE_INTEGER }, { ...valid, mutationId: '../bad' }, { ...valid, extra: true }];
  for (const changes of [
    { id: 'another-family' }, { revision: 4 }, { version: 2 }, { algorithm: 'AES-CBC' }, { format: 'wrong-format' },
    { iv: 'A'.repeat(15) }, { iv: 'a'.repeat(16) }, { ciphertext: 'short' }, { ciphertext: valid.envelope.ciphertext + '=' }, { extra: true },
  ]) samples.push({ ...valid, envelope: { ...valid.envelope, ...changes } });
  // Any 16-character canonical base64url value is a valid 12-byte nonce.
  samples.splice(samples.findIndex((sample) => sample?.envelope?.iv === 'a'.repeat(16)), 1);
  for (const value of samples) assert.equal((await f.request('/api/books/lesson-1', { method: 'PUT', value })).status, 400);
  for (const path of ['/api/books/bad%2Fid', '/api/books/a%5Cb', '/api/books/a%2eb', '/api/books/lesson-1?other=true']) assert.ok((await f.request(path, { method: 'PUT', value: valid })).status >= 400);
  assert.equal((await f.request('/api/books/missing', { method: 'DELETE', value: { baseVersion: 0, mutationId: 'missing-delete' } })).status, 400);
  assert.equal(f.db.database.prepare('SELECT COUNT(*) count FROM family_books').get().count, 0);
});

test('oversize requests and envelopes cannot fill the database', async () => {
  const f = fixture(), valid = await f.mutation();
  assert.equal((await f.request('/api/books/lesson-1', { method: 'PUT', body: 'x'.repeat(MAX_ENVELOPE_BYTES + 1025) })).status, 413);
  const envelope = { ...valid.envelope, ciphertext: Buffer.alloc(MAX_ENVELOPE_BYTES).toString('base64url') };
  assert.equal((await f.request('/api/books/lesson-1', { method: 'PUT', value: { ...valid, envelope } })).status, 413);
  assert.equal(f.db.database.prepare('SELECT COUNT(*) count FROM family_books').get().count, 0);
});

test('book count quota is enforced atomically while existing lessons remain editable', async () => {
  const f = fixture();
  const add = f.db.database.prepare('INSERT INTO family_books(id, version, envelope, deleted, updated_at) VALUES (?, 1, ?, 0, 1)');
  for (let index = 0; index < MAX_BOOKS; index += 1) add.run('book-' + index, '{}');
  assert.equal((await f.request('/api/books/new-book', { method: 'PUT', value: await f.mutation('new-book', 0, 'quota-new') })).status, 413);
  assert.equal((await f.request('/api/books/book-0', { method: 'PUT', value: await f.mutation('book-0', 1, 'quota-edit') })).status, 200);
  assert.equal(f.db.database.prepare('SELECT COUNT(*) count FROM family_books').get().count, MAX_BOOKS);
});

test('total ciphertext quota allows shrinking or deleting existing content', async () => {
  const f = fixture();
  f.db.database.prepare('INSERT INTO family_books(id, version, envelope, deleted, updated_at) VALUES (?, 1, ?, 0, 1)').run('large', ' '.repeat(MAX_LIBRARY_BYTES));
  assert.equal((await f.request('/api/books/new-book', { method: 'PUT', value: await f.mutation('new-book', 0, 'quota-new') })).status, 413);
  assert.equal((await f.request('/api/books/large', { method: 'DELETE', value: { baseVersion: 1, mutationId: 'remove-large' } })).status, 200);
  assert.equal((await f.request('/api/books/new-book', { method: 'PUT', value: await f.mutation('new-book', 0, 'quota-retry') })).status, 200);
});

test('root loads index internally without a redirect and preserves request details', async () => {
  const f = fixture(), seen = [];
  f.env.ASSETS.fetch = async (request) => {
    seen.push({ url: request.url, method: request.method, accept: request.headers.get('Accept') });
    return new Response('asset body', { headers: { 'Content-Type': 'text/html' } });
  };
  const root = await f.request('/?check=1', { authorized: false, headers: { Accept: 'text/html' } });
  assert.equal(root.status, 200);
  assert.equal(root.headers.get('Location'), null);
  assert.equal(await root.text(), 'asset body');
  const head = await f.request('/', { method: 'HEAD', authorized: false });
  assert.equal(await head.text(), '');
  await f.request('/index.html', { authorized: false });
  await f.request('/app.js', { authorized: false });
  assert.deepEqual(seen, [
    { url: origin + '/index.html?check=1', method: 'GET', accept: 'text/html' },
    { url: origin + '/index.html', method: 'HEAD', accept: null },
    { url: origin + '/index.html', method: 'GET', accept: null },
    { url: origin + '/app.js', method: 'GET', accept: null },
  ]);
});

test('only the explicit static shell is public and it receives defensive headers', async () => {
  const f = fixture();
  for (const path of ['/', '/index.html', '/app.js', '/cloud-sync.js', '/cloud-config.js', '/cloud-crypto.js', '/vendor/qrcode.mjs', '/vendor/qrcode-LICENSE.txt', '/sw.js']) {
    const response = await f.request(path, { authorized: false });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer');
    assert.ok(response.headers.get('Content-Security-Policy').includes("connect-src 'self'"));
  }
  for (const path of ['/.family-sync.json', '/.cloud-family.json', '/.dev.vars', '/.wrangler/config/default.toml', '/wrangler.jsonc', '/cloud-schema.sql', '/manager-server.mjs', '/tests/cloud-worker.test.mjs', '/family-library.json', '/unknown']) {
    assert.equal((await f.request(path, { authorized: false })).status, 404);
  }
  assert.equal((await f.request('/app.js', { method: 'POST', authorized: false })).status, 405);
  const head = await f.request('/sw.js', { method: 'HEAD', authorized: false });
  assert.equal(await head.text(), '');
  assert.equal(head.headers.get('Cache-Control'), 'no-cache');
});

test('unknown API methods and routes never fall through to the static binding', async () => {
  const f = fixture();
  let calls = 0; f.env.ASSETS.fetch = async () => { calls += 1; return new Response('wrong'); };
  for (const options of [
    ['/api', {}], ['/api/unknown', {}], ['/api/family', { method: 'POST', value: {} }], ['/api/books/lesson-1', {}],
  ]) assert.equal((await f.request(...options)).status, 404);
  assert.equal(calls, 0);
});

class ClientLibrary extends LibraryStore {
  constructor() { super(); this.current = { version: 1, books: [], settings: {} }; this.tail = Promise.resolve(); }
  transaction(write, update) {
    const operation = this.tail.then(() => {
      const state = structuredClone(this.current), result = update(state);
      if (write) this.current = state;
      return structuredClone(result);
    });
    this.tail = operation.catch(() => {}); return operation;
  }
}
function clientDevice(f) {
  const store = new ClientLibrary(), metadata = { value: null, async get() { return structuredClone(this.value); }, async set(value) { this.value = structuredClone(value); }, async clear() { this.value = null; } };
  const jar = cookieJar(f.env);
  const environment = {
    location: new URL(origin + '/'), crypto: globalThis.crypto, navigator: { onLine: true },
    fetch: (url, options = {}) => jar.fetch(url, { ...options, headers: { ...options.headers, ...(['POST', 'PUT', 'DELETE'].includes(options.method) ? { Origin: origin } : {}) } }),
  };
  return { store, environment, metadata, jar, sync: new CloudSync({ environment, store, metadata }) };
}

test('real cloud client and SQLite Worker interoperate across two devices and conflicting edits', async () => {
  const f = fixture(), a = clientDevice(f), b = clientDevice(f);
  await a.sync.login(f.password);
  const saved = await a.sync.saveBook({ title: '全家共讀', text: '  今天，一起閱讀。\n𠮷😊', character: 'dandy', originalText: '  今天，一起閱讀。\n𠮷😊原字' });
  assert.equal(saved.cloudVersion, 1); assert.equal(a.sync.state.pending, false);
  await b.sync.login(f.password);
  const other = (await b.store.listBooks())[0];
  assert.equal(other.text, saved.text); assert.equal(other.originalText, saved.originalText);
  await a.sync.saveBook({ ...saved, text: '第一部裝置修改。' });
  await b.sync.saveBook({ ...other, text: '第二部裝置修改。' });
  await a.sync.sync({ manual: true });
  const books = await a.store.listBooks();
  assert.equal(books.length, 2);
  assert.ok(books.some((item) => item.text === '第一部裝置修改。'));
  assert.ok(books.some((item) => item.text === '第二部裝置修改。' && item.title.endsWith('（保留修改）')));
  assert.equal(f.db.database.prepare('SELECT COUNT(*) count FROM family_books').get().count, 2);
});

test('real cloud client logs out and changes the shared password through the Worker', async () => {
  const f = fixture(), a = clientDevice(f), b = clientDevice(f);
  await a.sync.login(f.password); await b.sync.login(f.password);
  const saved = await a.sync.saveBook({ title: '保留課文', text: '登入測試課文。', character: 'dandy' });
  const changed = 'synthetic-client-change-' + randomBytes(12).toString('hex');
  await a.sync.changePassword(f.password, changed);
  assert.equal(a.sync.state.connected, true);
  await assert.rejects(b.sync.sync({ manual: true }), /登入已失效/);
  assert.equal(b.sync.state.loginRequired, true);
  await b.sync.login(changed);
  assert.equal((await b.store.listBooks())[0].text, saved.text);
  await a.sync.logout();
  assert.equal(a.sync.state.loginRequired, true);
  assert.equal((await a.store.getBook(saved.id)).text, saved.text);
  await assert.rejects(a.sync.login(f.password), /密碼不正確/);
  await a.sync.login(changed);
  assert.equal(a.sync.state.connected, true);
});

test('real client retry after a lost response retains a subsequent edit from another device', async () => {
  const f = fixture(), a = clientDevice(f), b = clientDevice(f);
  await a.sync.login(f.password);
  const saved = await a.sync.saveBook({ title: '共同課文', text: '原文。', character: 'dandy' });
  const fetch = a.environment.fetch; let fail = true;
  a.environment.fetch = async (url, options) => {
    const response = await fetch(url, options);
    if (options?.method === 'PUT' && fail) { fail = false; throw new TypeError('lost response'); }
    return response;
  };
  await a.sync.saveBook({ ...saved, text: '已上傳但回報遺失。' });
  assert.equal(a.sync.state.pending, true);
  await b.sync.login(f.password);
  await b.sync.saveBook({ ...(await b.store.listBooks())[0], text: '其他裝置後來更新的全文。' });
  await a.sync.sync({ manual: true });
  const latest = (await a.store.listBooks())[0];
  assert.equal(latest.text, '其他裝置後來更新的全文。');
  assert.equal(latest.cloudVersion, 3); assert.equal(a.sync.state.pending, false);
  assert.equal((await a.store.listBooks()).length, 1);
});
