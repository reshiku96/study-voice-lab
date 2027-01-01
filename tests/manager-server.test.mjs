import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { EventEmitter } from 'node:events';
import { request as httpRequest } from 'node:http';
import { newFamilyKey, decryptLibrary, encryptLibrary } from '../family-crypto.js';
import { ManagerError, createFamilyManager, createManagerServer, createGitHubClient, readGitHubCredential, readCredentialViaPython } from '../manager-server.mjs';

const TARGET = '/repos/reshiku96/study-voice-lab';
const HEAD = '1'.repeat(40);
const TREE = '2'.repeat(40);
const SHA = '3'.repeat(40);
const NEXT = '4'.repeat(40);
const NEXTTREE = '5'.repeat(40);
const NEXTSHA = '6'.repeat(40);
const book = { id: 'book-1', title: '測試課文', text: '今天，我去公園。', character: 'pebble', createdAt: 1, updatedAt: 2 };

function fixture({ remote, head = HEAD, marker = HEAD, config, failSave = false } = {}) {
  const state = { config: config === undefined ? { version: 1, id: 'family-1', key: newFamilyKey() } : config, head, marker, remote, reads: 0, writes: [], calls: [], savedHeads: [], failPublish: false };
  const store = {
    async read() { state.reads++; return structuredClone(state.config); },
    async save(value) { if (failSave) throw new Error('disk unavailable'); state.config = structuredClone(value); },
    async readHead() { return state.marker; },
    async saveHead(value) { state.marker = value; state.savedHeads.push(value); },
  };
  const github = async (path, method = 'GET', value) => {
    state.calls.push({ path, method, value: structuredClone(value) });
    if (path === TARGET) return { full_name: 'reshiku96/study-voice-lab', default_branch: 'main', permissions: { push: true }, has_pages: true, owner: { id: 1234 } };
    if (path === TARGET + '/pages') return { source: { branch: 'main', path: '/' } };
    if (path === TARGET + '/commits/main') return { sha: state.head, commit: { tree: { sha: state.head === HEAD ? TREE : NEXTTREE } } };
    if (path === TARGET + '/contents/family-library.json?ref=main') {
      if (!state.remote) throw new ManagerError(404, 'missing');
      return { sha: state.head === HEAD ? SHA : NEXTSHA, encoding: 'base64', content: Buffer.from(JSON.stringify(state.remote)).toString('base64') };
    }
    if (path === TARGET + '/git/trees' && method === 'POST') {
      state.writes.push(value);
      return { sha: NEXTTREE, tree: [{ path: 'family-library.json', sha: NEXTSHA }] };
    }
    if (path === TARGET + '/git/commits' && method === 'POST') { state.writes.push(value); return { sha: NEXT }; }
    if (path === TARGET + '/git/refs/heads/main' && method === 'PATCH') {
      if (state.failPublish) throw new ManagerError(409, 'concurrent update');
      state.writes.push(value); state.head = NEXT;
      state.remote = JSON.parse(state.writes.find((entry) => entry.base_tree).tree[0].content);
      return { object: { sha: NEXT } };
    }
    throw new Error('Unexpected GitHub request ' + method + ' ' + path);
  };
  return { state, store, github, manager: createFamilyManager({ configStore: store, github }) };
}

test('manager reuses the saved family and initializes GitHub once per session', async () => {
  const { manager, state } = fixture();
  const first = await manager.session();
  const second = await manager.session();
  assert.deepEqual(second, first);
  assert.equal(first.id, 'family-1');
  assert.equal(first.revision, 0);
  assert.equal(first.hasLibrary, false);
  assert.equal(first.pending, false);
  assert.ok(first.pairingURL.startsWith('https://reshiku96.github.io/study-voice-lab/#family=family-1&key='));
  assert.deepEqual(await manager.library(), { id: 'family-1', revision: 0, books: [] });
  assert.equal(state.calls.filter((entry) => entry.path === TARGET).length, 1);
  await manager.session({ refresh: true });
  assert.equal(state.calls.filter((entry) => entry.path === TARGET).length, 2);
});

test('manager persists a new family key before returning pairing details', async () => {
  const { manager, state } = fixture({ config: null });
  const session = await manager.session();
  assert.equal(state.config.id, session.id);
  assert.ok(session.pairingURL.includes(state.config.key));
  const failed = fixture({ config: null, failSave: true });
  await assert.rejects(failed.manager.session());
  await assert.rejects(failed.manager.session());
  assert.equal(failed.state.config, null);
  assert.equal(failed.state.calls.length, 0);
});

test('manager publishes only ciphertext and preserves the existing repository tree', async () => {
  const { manager, state } = fixture();
  await manager.session();
  const result = await manager.publish({ expectedRevision: 0, books: [{ ...book, anchor: 4 }] });
  assert.equal(result.revision, 1);
  assert.equal(result.commit, NEXT);
  assert.deepEqual(state.savedHeads, [NEXT]);
  const tree = state.writes[0];
  assert.equal(tree.base_tree, TREE);
  assert.equal(tree.tree.length, 1);
  assert.equal(tree.tree[0].path, 'family-library.json');
  const envelope = JSON.parse(tree.tree[0].content);
  assert.ok(!tree.tree[0].content.includes(book.text));
  assert.deepEqual(await decryptLibrary(envelope, state.config.key), { id: 'family-1', revision: 1, books: [book] });
  assert.deepEqual(state.writes[1].parents, [HEAD]);
  assert.deepEqual(state.writes[2], { sha: NEXT, force: false });
  assert.equal((await manager.library()).revision, 1);
});

test('manager loads existing encrypted lessons without changing the family key', async () => {
  const config = { version: 1, id: 'family-1', key: newFamilyKey() };
  const remote = await encryptLibrary({ id: config.id, revision: 7, books: [book] }, config.key);
  const { manager, state } = fixture({ config, remote });
  assert.equal((await manager.session()).revision, 7);
  assert.equal((await manager.session()).hasLibrary, true);
  assert.deepEqual((await manager.library()).books, [book]);
  assert.equal(state.config.key, config.key);
});

test('manager refuses unknown repository head and unseen family revisions', async () => {
  await assert.rejects(fixture({ head: NEXT }).manager.session(), (error) => error.status === 409 && /發布記錄/.test(error.message) && /先在電腦核對/.test(error.message));
  const { manager, state } = fixture();
  await manager.session();
  await assert.rejects(manager.publish({ expectedRevision: 9, books: [book] }), (error) => error.status === 409);
  assert.equal(state.writes.length, 0);
  state.head = NEXT;
  await assert.rejects(manager.publish({ expectedRevision: 0, books: [book] }), (error) => error.status === 409);
  assert.equal(state.writes.length, 0);
});

test('manager rejects changed encrypted file SHA and a concurrent branch update', async () => {
  const value = fixture();
  await value.manager.session();
  value.state.remote = { any: 'unseen file' };
  await assert.rejects(value.manager.publish({ expectedRevision: 0, books: [book] }), (error) => error.status === 409);
  assert.equal(value.state.writes.length, 0);
  const concurrent = fixture();
  await concurrent.manager.session();
  concurrent.state.failPublish = true;
  await assert.rejects(concurrent.manager.publish({ expectedRevision: 0, books: [book] }), (error) => error.status === 409);
  assert.equal((await concurrent.manager.library()).revision, 0);
  assert.deepEqual(concurrent.state.savedHeads, []);
});

test('manager does not overwrite another family or malformed remote data', async () => {
  const remote = await encryptLibrary({ id: 'other-family', revision: 1, books: [book] }, newFamilyKey());
  await assert.rejects(fixture({ remote }).manager.session(), (error) => error.status === 409);
  const value = fixture();
  await value.manager.session();
  await assert.rejects(value.manager.publish({ expectedRevision: 0, books: [{ ...book, text: '' }] }), (error) => error.status === 400);
  assert.equal(value.state.writes.length, 0);
});

test('a successful cloud publication is reported even if its local marker cannot save', async () => {
  const value = fixture();
  value.store.saveHead = async () => { throw new Error('disk full'); };
  await value.manager.session();
  const result = await value.manager.publish({ expectedRevision: 0, books: [book] });
  assert.equal(result.revision, 1);
  assert.ok(result.warning);
  assert.equal(value.state.head, NEXT);
});

test('manager confirms a successful commit when the branch update response is lost', async () => {
  const value = fixture();
  const github = async (path, method, body) => {
    const result = await value.github(path, method, body);
    if (path.endsWith('/git/refs/heads/main')) throw new ManagerError(502, 'lost response');
    return result;
  };
  const manager = createFamilyManager({ configStore: value.store, github });
  await manager.session();
  const result = await manager.publish({ expectedRevision: 0, books: [book] });
  assert.equal(result.commit, NEXT);
  assert.equal(result.revision, 1);
  assert.deepEqual(value.state.savedHeads, [NEXT]);
});

async function serve(t, manager) {
  const server = createManagerServer({ manager });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((accept) => server.close(accept)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('loopback HTTP API requires a same-origin request and CSRF token', async (t) => {
  const fixtureValue = fixture();
  const base = await serve(t, fixtureValue.manager);
  const sessionResponse = await fetch(base + '/api/manager/session');
  const session = await sessionResponse.json();
  assert.equal(sessionResponse.status, 200);
  assert.equal(sessionResponse.headers.get('cache-control'), 'no-store');
  assert.equal(sessionResponse.headers.get('access-control-allow-origin'), null);
  const without = await fetch(base + '/api/manager/library');
  assert.equal(without.status, 403);
  const valid = await fetch(base + '/api/manager/library', { headers: { 'X-Study-Token': session.csrf } });
  assert.equal(valid.status, 200);
  const crossOrigin = await fetch(base + '/api/manager/session', { headers: { Origin: 'https://untrusted.example' } });
  assert.equal(crossOrigin.status, 403);
  const crossSite = await fetch(base + '/api/manager/session', { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(crossSite.status, 403);
  const noOrigin = await fetch(base + '/api/manager/publish', { method: 'POST', headers: { 'X-Study-Token': session.csrf, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedRevision: 0, books: [book] }) });
  assert.equal(noOrigin.status, 403);
  const result = await fetch(base + '/api/manager/publish', { method: 'POST', headers: { Origin: base, 'X-Study-Token': session.csrf, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedRevision: 0, books: [book] }) });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).revision, 1);
});

test('HTTP Host checks resist a different hostname and private files never serve', async (t) => {
  const base = await serve(t, fixture().manager);
  const wrongHost = await new Promise((accept, reject) => {
    const request = httpRequest(base + '/api/manager/session', { headers: { Host: 'attacker.example' } }, (response) => { response.resume(); response.once('end', () => accept(response.statusCode)); });
    request.once('error', reject); request.end();
  });
  assert.equal(wrongHost, 403);
  for (const path of ['/.family-sync.json', '/.git/config', '/publish.py', '/manager-server.mjs', '/..%2f.family-sync.json', '/family-library.json', '/.cloud-family.json', '/.dev.vars', '/cloud-worker.mjs', '/cloud-schema.sql', '/wrangler.jsonc', '/build-cloud.mjs']) {
    const response = await fetch(base + path);
    assert.equal(response.status, 404, path);
  }
  assert.equal((await fetch(base + '/')).status, 200);
  assert.equal((await fetch(base + '/family-crypto.js')).status, 200);
  for (const path of ['/cloud-config.js', '/cloud-sync.js', '/cloud-crypto.js']) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('Content-Type'), /javascript/);
    if (path === '/cloud-config.js') assert.match(await response.text(), /CLOUD_ENABLED = false/);
  }
  assert.equal((await fetch(base + '/qr-code.js')).status, 200);
  assert.equal((await fetch(base + '/vendor/qrcode.mjs')).status, 200);
  assert.equal((await fetch(base + '/vendor/qrcode-LICENSE.txt')).status, 404);
});

test('HTTP errors exclude exception details and reject invalid request bodies', async (t) => {
  const value = fixture();
  const base = await serve(t, value.manager);
  const session = await (await fetch(base + '/api/manager/session')).json();
  const headers = { Origin: base, 'X-Study-Token': session.csrf, 'Content-Type': 'application/json' };
  const invalid = await fetch(base + '/api/manager/publish', { method: 'POST', headers, body: '{' });
  assert.equal(invalid.status, 400);
  const tooLarge = await fetch(base + '/api/manager/publish', { method: 'POST', headers, body: ' '.repeat(6 * 1024 * 1024 + 1) });
  assert.equal(tooLarge.status, 413);
  const noJSON = await fetch(base + '/api/manager/publish', { method: 'POST', headers: { ...headers, 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(noJSON.status, 415);
  value.manager.library = async () => { throw new Error('private key should never appear ' + session.pairingURL); };
  const error = await fetch(base + '/api/manager/library', { headers: { 'X-Study-Token': session.csrf } });
  const response = await error.text();
  assert.equal(error.status, 500);
  assert.ok(!response.includes(session.pairingURL));
  assert.ok(!response.includes('private key'));
});

test('GitHub client keeps credentials in its process and limits destination to this repository', async () => {
  const calls = [];
  let credentialsRead = 0;
  const client = await createGitHubClient({ credentialProvider: async () => { credentialsRead++; return 'synthetic-token'; }, fetch: async (url, options) => { calls.push({ url, options }); return new Response(JSON.stringify(url.endsWith('/user') ? { login: 'reshiku96' } : { ok: true })); } });
  await client(TARGET);
  await client(TARGET + '/commits/main');
  assert.equal(credentialsRead, 1);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.url.startsWith('https://api.github.com/')));
  assert.ok(calls.every((call) => call.options.headers.Authorization === 'Bearer synthetic-token'));
  await assert.rejects(client('https://untrusted.example/token'));
  await assert.rejects(client('/repos/another/project'));
  assert.equal(calls.length, 3);
});

test('normal credential capture is bounded, hidden and noninteractive', async () => {
  let called = false;
  const run = (executable, args, options) => {
    called = true;
    assert.equal(executable, 'git');
    assert.deepEqual(args, ['-c', 'credential.interactive=false', 'credential-manager', 'get', '--no-ui']);
    assert.equal(options.windowsHide, true);
    assert.equal(options.timeout, 25000);
    assert.equal(options.maxBuffer, 1024 * 1024);
    assert.equal(options.env.GCM_INTERACTIVE, 'never');
    assert.ok(options.input.includes('username=reshiku96'));
    return { status: 0, stdout: 'username=reshiku96\npassword=synthetic-token\n' };
  };
  assert.equal(await readGitHubCredential(undefined, run), 'synthetic-token');
  assert.equal(called, true);
  for (const run of [() => { throw Object.assign(new Error('sensitive detail'), { code: 'ENOENT' }); }, () => ({ status: 1, stderr: 'sensitive detail' }), () => ({ status: 0, stdout: 'username=another\npassword=synthetic-token\n' })]) {
    await assert.rejects(readGitHubCredential(undefined, run), (error) => error.status === 401 && !error.message.includes('sensitive') && !error.message.includes('synthetic'));
  }
});

function bridgeLaunch(action) {
  return (python, args, options) => {
    assert.equal(options.stdio, 'ignore');
    assert.equal(options.windowsHide, true);
    const port = Number(args[args.indexOf('--port') + 1]);
    const nonce = args[args.indexOf('--nonce') + 1];
    assert.match(nonce, /^[A-Za-z0-9_-]{43}$/);
    const child = new EventEmitter(); child.killed = false;
    child.kill = () => { child.killed = true; };
    queueMicrotask(() => { action({ port, nonce, child }).catch((error) => child.emit('error', error)); });
    return child;
  };
}

test('Python credential bridge accepts only its nonce, fixed Host and parent channel', async () => {
  let rejected = 0;
  const launch = bridgeLaunch(async ({ port, nonce }) => {
    const url = 'http://127.0.0.1:' + port + '/credential';
    const body = JSON.stringify({ username: 'reshiku96', token: 'synthetic-bridge-token' });
    const headers = { 'Content-Type': 'application/json', 'X-Study-Nonce': nonce };
    const wrongNonce = await fetch(url, { method: 'POST', headers: { ...headers, 'X-Study-Nonce': 'A'.repeat(43) }, body });
    assert.equal(wrongNonce.status, 403); rejected++;
    assert.equal(wrongNonce.headers.get('access-control-allow-origin'), null);
    assert.ok(!(await wrongNonce.text()).includes('synthetic'));
    const wrongOrigin = await fetch(url, { method: 'POST', headers: { ...headers, Origin: 'https://untrusted.example' }, body });
    assert.equal(wrongOrigin.status, 403); rejected++;
    const wrongHost = await new Promise((accept, reject) => {
      const request = httpRequest(url, { method: 'POST', headers: { ...headers, Host: 'untrusted.example' } }, (response) => { response.resume(); response.once('end', () => accept(response.statusCode)); });
      request.once('error', reject); request.end(body);
    });
    assert.equal(wrongHost, 403); rejected++;
    await fetch(url, { method: 'POST', headers, body });
  });
  const token = await readCredentialViaPython({ launch, pythonPaths: [process.execPath], timeoutMs: 2000 });
  assert.equal(token, 'synthetic-bridge-token');
  assert.equal(rejected, 3);
});

test('Python bridge safely times out, kills the helper and rejects oversized responses', async () => {
  let timedOutChild;
  const timeoutLaunch = bridgeLaunch(async ({ child }) => { timedOutChild = child; });
  await assert.rejects(readCredentialViaPython({ launch: timeoutLaunch, pythonPaths: [process.execPath], timeoutMs: 20 }), (error) => error.status === 401);
  assert.equal(timedOutChild.killed, true);
  const launch = bridgeLaunch(async ({ port, nonce }) => {
    await fetch('http://127.0.0.1:' + port + '/credential', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Study-Nonce': nonce }, body: 'A'.repeat(65537) });
  });
  await assert.rejects(readCredentialViaPython({ launch, pythonPaths: [process.execPath], timeoutMs: 2000 }), (error) => error.status === 401 && !error.message.includes('AAAA'));
});

test('an EPERM capture failure uses the private bridge without interactive login', async () => {
  const launch = bridgeLaunch(async ({ port, nonce }) => {
    await fetch('http://127.0.0.1:' + port + '/credential', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Study-Nonce': nonce }, body: JSON.stringify({ username: 'reshiku96', token: 'synthetic-fallback-token' }) });
  });
  const run = () => ({ status: null, error: { code: 'EPERM' } });
  assert.equal(await readGitHubCredential(undefined, run, { launch, pythonPaths: [process.execPath], timeoutMs: 2000 }), 'synthetic-fallback-token');
});
