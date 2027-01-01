import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';

test('preview serves the complete module graph while keeping deployment and private files out', async (t) => {
  const oldHost = process.env.STUDY_HOST, oldPort = process.env.STUDY_PORT;
  process.env.STUDY_HOST = '127.0.0.1'; process.env.STUDY_PORT = '0';
  let server;
  try { ({ server } = await import('../server.mjs')); } finally {
    if (oldHost === undefined) delete process.env.STUDY_HOST; else process.env.STUDY_HOST = oldHost;
    if (oldPort === undefined) delete process.env.STUDY_PORT; else process.env.STUDY_PORT = oldPort;
  }
  t.after(() => new Promise((resolve) => server.close(resolve)));
  if (!server.listening) await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const visited = new Set();
  async function inspect(path) {
    if (visited.has(path)) return;
    visited.add(path);
    const response = await fetch(origin + path);
    assert.equal(response.status, 200, 'Missing runtime module ' + path);
    assert.match(response.headers.get('Content-Type'), /javascript/);
    const source = await response.text();
    for (const match of source.matchAll(/(?:import|export)\s[^;]*?from\s*['"](\.[^'"]+)['"]/g)) {
      await inspect(new URL(match[1], origin + path).pathname);
    }
  }
  await inspect('/app.js');
  for (const path of ['/cloud-config.js', '/cloud-sync.js', '/cloud-crypto.js']) assert.ok(visited.has(path));
  assert.match(await (await fetch(origin + '/cloud-config.js')).text(), /CLOUD_ENABLED = false/);
  assert.equal((await fetch(origin + '/')).status, 200);
  for (const path of ['/.family-sync.json', '/.cloud-family.json', '/.dev.vars', '/.wrangler/config/default.toml', '/cloud-worker.mjs', '/cloud-schema.sql', '/build-cloud.mjs', '/wrangler.jsonc', '/family-library.json']) {
    assert.equal((await fetch(origin + path)).status, 404, path);
  }
});
