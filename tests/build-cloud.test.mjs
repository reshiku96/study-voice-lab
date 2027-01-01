import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import vm from 'node:vm';
import { CLOUD_ASSETS, prepareCloud, buildCloud } from '../build-cloud.mjs';

async function fixture(context) {
  const root = await mkdtemp(join(tmpdir(), 'study-cloud-build-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  for (const file of CLOUD_ASSETS) {
    const destination = join(root, file);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, await readFile(new URL('../' + file, import.meta.url)));
  }
  return root;
}
async function listFiles(root, prefix = '') {
  const result = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const name = prefix + entry.name;
    if (entry.isDirectory()) result.push(...await listFiles(join(root, entry.name), name + '/'));
    else result.push(name);
  }
  return result.sort();
}
function workerContext(source) {
  const listeners = new Map(), calls = { cached: [], put: [], fetched: [] }, entries = new Map();
  vm.runInNewContext(source, {
    URL, Request, Set,
    self: { registration: { scope: 'https://family.example/' }, addEventListener: (name, listener) => listeners.set(name, listener), skipWaiting: async () => {}, clients: { claim: async () => {} } },
    caches: { open: async () => ({ addAll: async (requests) => { for (const request of requests) { calls.cached.push(request.url); entries.set(request.url, { url: request.url, marker: 'cached' }); } }, match: async (value) => entries.get(typeof value === 'string' ? value : value.url), put: async (url) => { calls.put.push(url); } }), keys: async () => [] },
    fetch: async (request) => { calls.fetched.push(request.url); throw new Error('Offline fixture'); },
  });
  return { listeners, calls };
}

test('cloud build publishes only the explicit runtime list and enables cloud mode in output', async (context) => {
  const source = await fixture(context);
  const privateMarker = 'SYNTHETIC_PRIVATE_CONFIGURATION_NEVER_UPLOAD';
  await writeFile(join(source, '.family-sync.json'), privateMarker);
  await writeFile(join(source, '.cloud-family.json'), privateMarker);
  await writeFile(join(source, '.dev.vars'), privateMarker);
  await writeFile(join(source, 'backup.json'), privateMarker);
  const result = await buildCloud(source);
  assert.deepEqual(await listFiles(result.output), [...CLOUD_ASSETS, '.assetsignore'].sort());
  assert.equal(await readFile(join(result.output, 'cloud-config.js'), 'utf8'), 'export const CLOUD_ENABLED = true;\n');
  assert.match(await readFile(join(source, 'cloud-config.js'), 'utf8'), /CLOUD_ENABLED = false/);
  assert.match(await readFile(join(result.output, 'vendor/qrcode-LICENSE.txt'), 'utf8'), /Permission is hereby granted/);
  for (const file of CLOUD_ASSETS) assert.equal((await readFile(join(result.output, file))).includes(Buffer.from(privateMarker)), false);
  const ignore = await readFile(join(result.output, '.assetsignore'), 'utf8');
  assert.equal(ignore.split('\n')[0], '*');
  assert.deepEqual(ignore.trim().split('\n').slice(1).sort(), ['!vendor/', ...CLOUD_ASSETS.map((file) => '!' + file)].sort());
});

test('cloud cache version is deterministic and includes binary and worker changes', async (context) => {
  const source = await fixture(context);
  const first = await prepareCloud(source), again = await prepareCloud(source);
  assert.equal(first.version, again.version); assert.match(first.version, /^\d+$/);
  const oldWorker = await readFile(join(source, 'sw.js'), 'utf8');
  await writeFile(join(source, 'sw.js'), oldWorker.replace(/study-voice-lab-v\d+/, 'study-voice-lab-v123456'));
  assert.equal((await prepareCloud(source)).version, first.version);
  await writeFile(join(source, 'sw.js'), oldWorker + '\n// New offline implementation\n');
  const workerChange = await prepareCloud(source); assert.notEqual(workerChange.version, first.version);
  await writeFile(join(source, 'icon-192.png'), Buffer.from([1, 2, 3, 4]));
  assert.notEqual((await prepareCloud(source)).version, workerChange.version);
});

test('cloud build refuses stale files in its public output before overwriting runtime', async (context) => {
  const source = await fixture(context), output = join(source, 'cloud-dist');
  await mkdir(output); await writeFile(join(output, 'app.js'), 'untouched prior app');
  await writeFile(join(output, 'private-backup.json'), 'synthetic private fixture');
  await assert.rejects(buildCloud(source), /Unexpected file/);
  assert.equal(await readFile(join(output, 'app.js'), 'utf8'), 'untouched prior app');
});

test('cloud build refuses directories in place of source runtime files and duplicate cache versions', async (context) => {
  const source = await fixture(context);
  const worker = await readFile(join(source, 'sw.js'), 'utf8');
  await writeFile(join(source, 'sw.js'), worker + '\nconst CACHE_NAMESPACE = "study-voice-lab-v1";\n');
  await assert.rejects(prepareCloud(source), /one numeric cache version/);
  await writeFile(join(source, 'sw.js'), worker);
  await rm(join(source, 'cloud-config.js')); await mkdir(join(source, 'cloud-config.js'));
  await assert.rejects(prepareCloud(source), /regular public asset/);
});

test('cloud offline shell contains every built runtime and never intercepts family API requests', async (context) => {
  const source = await fixture(context); const { files } = await prepareCloud(source);
  const { listeners, calls } = workerContext(files.get('sw.js').toString('utf8'));
  let installed; listeners.get('install')({ waitUntil(value) { installed = value; } }); await installed;
  const expected = CLOUD_ASSETS.filter((file) => file !== 'sw.js' && file !== 'vendor/qrcode-LICENSE.txt').map((file) => 'https://family.example/' + file).sort();
  assert.deepEqual(calls.cached.sort(), expected);
  for (const url of ['https://family.example/api/family', 'https://family.example/api/books/article', 'https://family.example/.family-sync.json']) {
    let intercepted = false;
    listeners.get('fetch')({ request: { method: 'GET', mode: 'cors', url }, respondWith() { intercepted = true; } });
    assert.equal(intercepted, false, url);
  }
  let offlinePage;
  listeners.get('fetch')({ request: { method: 'GET', mode: 'navigate', url: 'https://family.example/' }, respondWith(value) { offlinePage = value; } });
  assert.equal((await offlinePage).marker, 'cached');
  assert.deepEqual(calls.put, []); assert.deepEqual(calls.fetched, []);
});

test('cloud build can safely repeat into its own output directory', async (context) => {
  const source = await fixture(context); const first = await buildCloud(source), next = await buildCloud(source);
  assert.equal(first.version, next.version); assert.equal(next.count, CLOUD_ASSETS.length);
  assert.equal(next.output, resolve(source, 'cloud-dist'));
});
