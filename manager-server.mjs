import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createPairingURL, decryptLibrary, encryptLibrary, newFamilyKey, validateFamilyKey, validateFamilyLibrary } from './family-crypto.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const OWNER = 'reshiku96';
const REPO = 'reshiku96/study-voice-lab';
const TARGET = `/repos/${REPO}`;
const SITE = 'https://reshiku96.github.io/study-voice-lab/';
const DATA_PATH = 'family-library.json';
const MAX_BODY = 6 * 1024 * 1024;
const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ...['app.js', 'speech-utils.js', 'reader.js', 'storage.js', 'family-crypto.js', 'family-sync.js', 'cloud-config.js', 'cloud-sync.js', 'cloud-crypto.js', 'text-normalization.js', 'qr-code.js', 'vendor/qrcode.mjs', 'sw.js'].map((name) => [`/${name}`, [name, 'text/javascript; charset=utf-8']]),
  ['/characters.svg', ['characters.svg', 'image/svg+xml']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json; charset=utf-8']],
  ...['touch-icon.png', 'icon-192.png', 'icon-512.png'].map((name) => [`/${name}`, [name, 'image/png']]),
]);

export class ManagerError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const conflict = () => new ManagerError(409, '雲端書架或程式已經更新，未有覆蓋任何內容。請先保留草稿，再重新載入。');
const sourceMismatch = () => new ManagerError(409, 'GitHub 上的程式或書架與這台電腦的發布記錄不同。請保留草稿，先在電腦核對發布版本後再繼續。只重新載入課文暫時無法解決。');
const githubFailure = () => new ManagerError(502, '暫時未能連接 GitHub，請保留課文並稍後再試。');
const copy = (value) => structuredClone(value);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const credentialUnavailable = () => new ManagerError(401, '未能取得這台電腦已儲存的 GitHub 授權，可能需要重新登入 GitHub。課文仍然保留。');
const BUNDLED_PYTHON = 'C:/Program Files/WindowsApps/OpenAI.CodexPrimaryRuntime.v26-1221-1159-0_26.1221.1159.0_x64__3k8sg7r9htsxt/dependencies/python/python.exe';

async function atomicWrite(path, value, mode = 0o600) {
  const temporary = `${path}.tmp-${randomUUID()}`;
  await writeFile(temporary, value, { encoding: 'utf8', mode, flag: 'wx' });
  await rename(temporary, path);
}

export function fileConfigStore(root = ROOT) {
  const path = resolve(root, '.family-sync.json');
  const marker = resolve(root, '.pages-head');
  return {
    async read() { try { return JSON.parse(await readFile(path, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw new ManagerError(500, '未能讀取本機家庭設定，請保留原檔並重試。'); } },
    async save(value) { await atomicWrite(path, JSON.stringify(value, null, 2) + '\n'); },
    async readHead() { try { return (await readFile(marker, 'utf8')).trim(); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } },
    async saveHead(head) { await atomicWrite(marker, head + '\n'); },
  };
}

/** A short-lived, nonce-authenticated loopback channel keeps credentials in memory. */
export async function readCredentialViaPython({ root = ROOT, launch = spawn, timeoutMs = 25000, pythonPaths } = {}) {
  const candidates = pythonPaths || [process.env.STUDY_PYTHON, resolve(dirname(process.execPath), '../../python/python.exe'), BUNDLED_PYTHON];
  const python = candidates.find((path) => typeof path === 'string' && path && existsSync(path));
  if (!python || !existsSync(resolve(root, 'manager-credential.py'))) throw credentialUnavailable();
  const nonce = newFamilyKey();
  let child;
  let timeout;
  let settle;
  let finished = false;
  const result = new Promise((accept, reject) => {
    settle = (error, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      error ? reject(error) : accept(value);
    };
  });
  const server = createServer(async (request, response) => {
    const reply = (status) => { response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); response.end('{}'); };
    const port = server.address()?.port;
    if (request.method !== 'POST' || request.url !== '/credential' || request.headers.host !== '127.0.0.1:' + port || request.headers.origin || !equalToken(request.headers['x-study-nonce'], nonce)) { request.resume(); reply(403); return; }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) { request.resume(); reply(415); return; }
    let length = 0;
    const chunks = [];
    let oversized = false;
    request.on('data', (chunk) => {
      if (oversized) return;
      length += chunk.length;
      if (length > 65536) { oversized = true; reply(413); settle(credentialUnavailable()); return; }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (oversized) return;
      let value;
      try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { reply(400); settle(credentialUnavailable()); return; }
      if (value?.username !== OWNER || typeof value.token !== 'string' || !/^[!-~]{1,16384}$/.test(value.token)) { reply(400); settle(credentialUnavailable()); return; }
      reply(200); settle(null, value.token);
    });
    request.on('error', () => settle(credentialUnavailable()));
  });
  server.requestTimeout = 25000;
  server.headersTimeout = 5000;
  try {
    await new Promise((accept, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', accept);
    });
    server.on('error', () => settle(credentialUnavailable()));
    timeout = setTimeout(() => settle(credentialUnavailable()), timeoutMs);
    try {
      child = launch(python, [resolve(root, 'manager-credential.py'), '--port', String(server.address().port), '--nonce', nonce], {
        cwd: root, windowsHide: true, stdio: 'ignore', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', PYTHONIOENCODING: 'utf-8' },
      });
      child.on('error', () => settle(credentialUnavailable()));
      child.on('close', () => { if (!finished) settle(credentialUnavailable()); });
    } catch { settle(credentialUnavailable()); }
    return await result;
  } catch { throw credentialUnavailable(); }
  finally {
    clearTimeout(timeout);
    if (child && !child.killed) child.kill();
    server.close();
    server.closeAllConnections();
  }
}

export async function readGitHubCredential(root = ROOT, run = spawnSync, bridgeOptions = {}) {
  let result;
  try {
    // Synchronous capture uses Windows anonymous pipes. Some restricted Windows
    // hosts reject the named pipes used by asynchronous stdio capture.
    result = run('git', ['-c', 'credential.interactive=false', 'credential-manager', 'get', '--no-ui'], {
      cwd: root, windowsHide: true, encoding: 'utf8', timeout: 25000, maxBuffer: 1024 * 1024,
      input: `protocol=https\nhost=github.com\nusername=${OWNER}\n\n`,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    });
  } catch (error) {
    if (error.code === 'EPERM') return readCredentialViaPython({ root, ...bridgeOptions });
    throw credentialUnavailable();
  }
  if (result.error?.code === 'EPERM') return readCredentialViaPython({ root, ...bridgeOptions });
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') throw credentialUnavailable();
  const fields = Object.fromEntries(result.stdout.split(/\r?\n/).filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  if (fields.username !== OWNER || !fields.password) throw credentialUnavailable();
  return fields.password;
}

/** GitHub credentials remain inside this process and are never returned to a browser. */
export async function createGitHubClient({ root = ROOT, credentialProvider = readGitHubCredential, fetch = globalThis.fetch } = {}) {
  const token = await credentialProvider(root);
  const request = async (path, method = 'GET', data) => {
    if (!(path === '/user' || path === TARGET || path.startsWith(TARGET + '/'))) throw new ManagerError(500, 'GitHub 目的地設定不正確。');
    let response;
    try {
      response = await fetch('https://api.github.com' + path, { method, redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { 'User-Agent': 'study-family-manager', Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      });
    } catch { throw githubFailure(); }
    if (!response.ok) {
      if (response.status === 404) throw new ManagerError(404, 'GitHub 找不到指定的書架檔案。');
      if ([409, 422].includes(response.status)) throw conflict();
      if ([401, 403].includes(response.status)) throw new ManagerError(401, 'GitHub 授權未能使用，可能需要重新登入或稍後再試。課文仍然保留。');
      throw githubFailure();
    }
    try { const body = await response.text(); if (body.length > 12 * 1024 * 1024) throw new Error(); return JSON.parse(body || '{}'); }
    catch { throw githubFailure(); }
  };
  if ((await request('/user')).login !== OWNER) throw new ManagerError(401, '目前 GitHub 帳戶與家庭書架的帳戶不同。');
  return request;
}

function checkedConfig(config) {
  if (!object(config) || config.version !== 1 || typeof config.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(config.id)) throw new ManagerError(500, '本機家庭設定格式不正確，請保留原檔。');
  try { validateFamilyKey(config.key); } catch { throw new ManagerError(500, '本機家庭鑰匙格式不正確，請保留原檔。'); }
  return { version: 1, id: config.id, key: config.key };
}

export function createFamilyManager({ root = ROOT, configStore = fileConfigStore(root), github, makeGitHubClient = () => createGitHubClient({ root }) } = {}) {
  let config;
  let current;
  let initialization;
  let publishing = false;
  let client = github;
  const csrf = newFamilyKey();
  const pairingURL = () => createPairingURL(SITE, config);

  async function load() {
    const saved = await configStore.read();
    if (!config) {
      if (saved) config = checkedConfig(saved);
      else {
        const created = { version: 1, id: randomUUID(), key: newFamilyKey() };
        // The key is durable before it is displayed or any encrypted data is sent.
        await configStore.save(created);
        config = created;
      }
    }
    if (!client) client = await makeGitHubClient();
    const details = await client(TARGET);
    if (details.full_name !== REPO || details.default_branch !== 'main' || !details.permissions?.push || !Number.isSafeInteger(details.owner?.id)) throw new ManagerError(403, '請檢查家庭書架的 GitHub 專案和寫入權限。');
    if (details.has_pages) {
      const pages = await client(TARGET + '/pages');
      if (pages.source?.branch !== 'main' || pages.source?.path !== '/') throw new ManagerError(409, 'GitHub Pages 發布來源已改變，請先檢查程式設定。');
    }
    const latest = await client(TARGET + '/commits/main');
    const marker = await configStore.readHead();
    if (typeof latest.sha !== 'string' || !/^[0-9a-f]{40}$/.test(latest.sha) || typeof latest.commit?.tree?.sha !== 'string') throw githubFailure();
    if (!marker || latest.sha !== marker) throw sourceMismatch();
    let remote = null;
    try { remote = await client(TARGET + '/contents/' + DATA_PATH + '?ref=main'); }
    catch (error) { if (error.status !== 404) throw error; }
    let library = { id: config.id, revision: 0, books: [] };
    if (remote) {
      let encoded = remote.content;
      if (remote.encoding !== 'base64' || !encoded) {
        const blob = await client(TARGET + '/git/blobs/' + remote.sha);
        if (blob.encoding !== 'base64') throw githubFailure();
        encoded = blob.content;
      }
      if (typeof encoded !== 'string' || encoded.length > 9 * 1024 * 1024) throw new ManagerError(413, '雲端家庭課文超出支援的大小。原有資料已保留。');
      let envelope;
      try { const bytes = Buffer.from(encoded.replace(/\s/g, ''), 'base64'); if (bytes.length > MAX_BODY) throw new Error(); envelope = JSON.parse(bytes.toString('utf8')); }
      catch { throw new ManagerError(400, '雲端書架格式不正確，原有資料已保留。'); }
      if (envelope.id !== config.id) throw new ManagerError(409, '這台電腦的家庭設定與雲端書架不同，請保留原有配對設定。未有覆蓋雲端課文。');
      try { library = await decryptLibrary(envelope, config.key); }
      catch { throw new ManagerError(400, '未能解鎖雲端家庭書架，請保留原有配對設定。原有課文已保留。'); }
    }
    current = { library, head: latest.sha, tree: latest.commit.tree.sha, remoteSha: remote?.sha || null, details };
  }

  async function initialize(refresh = false) {
    if (publishing && refresh) throw conflict();
    if (refresh) {
      current = null;
      if (!github) client = null;
    }
    if (current) return;
    if (!initialization) initialization = load().finally(() => { initialization = null; });
    await initialization;
  }

  return {
    csrf,
    async session({ refresh = false } = {}) {
      await initialize(refresh);
      return { csrf, id: config.id, revision: current.library.revision, pairingURL: pairingURL(), hasLibrary: Boolean(current.remoteSha), pending: false };
    },
    async library() { await initialize(); return copy(current.library); },
    async publish(input) {
      if (publishing) throw conflict();
      publishing = true;
      try {
        await initialize();
        if (!object(input) || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision !== current.library.revision) throw conflict();
        let next;
        try { next = validateFamilyLibrary({ id: config.id, revision: current.library.revision + 1, books: input.books }); }
        catch { throw new ManagerError(400, '課文資料格式不正確或超出支援大小，原有內容已保留。'); }
        const latest = await client(TARGET + '/commits/main');
        const marker = await configStore.readHead();
        if (!marker || latest.sha !== marker) throw sourceMismatch();
        if (latest.sha !== current.head) throw conflict();
        // Check the file independently before constructing a commit. Git ref update
        // below also rejects a concurrent branch update after this check.
        let remote = null;
        try { remote = await client(TARGET + '/contents/' + DATA_PATH + '?ref=main'); }
        catch (error) { if (error.status !== 404) throw error; }
        if ((remote?.sha || null) !== current.remoteSha) throw conflict();
        const envelope = await encryptLibrary(next, config.key);
        const tree = await client(TARGET + '/git/trees', 'POST', { base_tree: current.tree, tree: [{ path: DATA_PATH, mode: '100644', type: 'blob', content: JSON.stringify(envelope) + '\n' }] });
        const identity = { name: OWNER, email: `${current.details.owner.id}+${OWNER}@users.noreply.github.com` };
        const commit = await client(TARGET + '/git/commits', 'POST', { message: `Update encrypted family library (${next.revision})`, tree: tree.sha, parents: [current.head], author: identity, committer: identity });
        let updated;
        try { updated = await client(TARGET + '/git/refs/heads/main', 'PATCH', { sha: commit.sha, force: false }); }
        catch (error) {
          // A lost HTTP response can follow a successful ref update. Confirm
          // this exact commit before asking the parent to retry a publication.
          let confirmed = false;
          try { confirmed = (await client(TARGET + '/commits/main')).sha === commit.sha; } catch { /* A later refresh can retry safely. */ }
          if (!confirmed) throw error;
          updated = { object: { sha: commit.sha } };
        }
        if (updated.object?.sha !== commit.sha) throw githubFailure();
        current = { ...current, library: next, head: commit.sha, tree: tree.sha, remoteSha: tree.tree?.find((entry) => entry.path === DATA_PATH)?.sha || null };
        let warning;
        try { await configStore.saveHead(commit.sha); }
        catch { warning = '課文已發布，但未能更新本機發布記錄。再次發布前請檢查 .pages-head。'; }
        // The Git tree response normally includes its entries. A follow-up query
        // recovers the blob SHA if GitHub omitted them. A query failure cannot
        // turn a successful publication into an apparent failed save.
        if (!current.remoteSha) {
          try { current.remoteSha = (await client(TARGET + '/contents/' + DATA_PATH + '?ref=main')).sha; }
          catch { warning ||= '課文已發布，請重新載入管理頁以繼續發布。'; }
        }
        return { id: config.id, revision: next.revision, commit: commit.sha, pairingURL: pairingURL(), ...(warning ? { warning } : {}) };
      } finally { publishing = false; }
    },
  };
}

function readJSON(request) {
  return new Promise((accept, reject) => {
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) { reject(new ManagerError(415, '請以 JSON 格式儲存課文。')); request.resume(); return; }
    const chunks = [];
    let length = 0;
    let failed = false;
    request.on('data', (chunk) => {
      if (failed) return;
      length += chunk.length;
      if (length > MAX_BODY) { failed = true; reject(new ManagerError(413, '這次課文資料太大，請保留內容後減少篇數再試。')); return; }
      chunks.push(chunk);
    });
    request.on('end', () => { if (failed) return; try { accept(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new ManagerError(400, '無法讀取課文資料，原有內容已保留。')); } });
    request.on('error', () => reject(new ManagerError(400, '傳送未能完成，請保留課文後重試。')));
  });
}

const equalToken = (left, right) => {
  if (typeof left !== 'string' || !/^[A-Za-z0-9_-]+$/.test(left) || left.length !== right.length) return false;
  return timingSafeEqual(Buffer.from(left), Buffer.from(right));
};

/** Fixed loopback service. Tests may listen on an ephemeral loopback port. */
export function createManagerServer({ root = ROOT, manager = createFamilyManager({ root }) } = {}) {
  const server = createServer(async (request, response) => {
    const address = server.address();
    const origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 4174}`;
    const headers = {
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' https://api.github.com; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    };
    const json = (status, value) => { response.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' }); response.end(JSON.stringify(value)); };
    try {
      if (request.headers.host !== origin.slice(7) || (request.headers.origin && request.headers.origin !== origin) || request.headers['sec-fetch-site'] === 'cross-site') throw new ManagerError(403, '只可從這台電腦的管理頁使用家庭同步。');
      const url = new URL(request.url, origin);
      if (url.origin !== origin) throw new ManagerError(403, '管理頁來源不正確。');
      if (url.pathname.startsWith('/api/')) {
        const session = url.pathname === '/api/manager/session';
        if (!session && !equalToken(request.headers['x-study-token'], manager.csrf)) throw new ManagerError(403, '管理連線已失效，請保留草稿並重新開啟管理頁。');
        if (session && request.method === 'GET') return json(200, await manager.session({ refresh: url.searchParams.get('refresh') === '1' }));
        if (url.pathname === '/api/manager/library' && request.method === 'GET') return json(200, await manager.library());
        if (url.pathname === '/api/manager/publish' && request.method === 'POST') {
          if (request.headers.origin !== origin) throw new ManagerError(403, '請從這台電腦的管理頁發布課文。');
          return json(200, await manager.publish(await readJSON(request)));
        }
        throw new ManagerError(404, '找不到這個管理操作。');
      }
      if (!['GET', 'HEAD'].includes(request.method)) throw new ManagerError(405, '這個操作未獲支援。');
      const file = STATIC_FILES.get(url.pathname);
      if (!file) throw new ManagerError(404, '找不到頁面。');
      let body;
      try { body = await readFile(resolve(root, file[0])); } catch { throw new ManagerError(404, '檔案尚未準備好。'); }
      response.writeHead(200, { ...headers, 'Content-Type': file[1] });
      response.end(request.method === 'HEAD' ? undefined : body);
    } catch (error) {
      // Never return stack traces, request bodies, credentials or pairing keys.
      const safe = error instanceof ManagerError ? error : new ManagerError(500, '未能完成家庭同步，原有課文已保留。請稍後再試。');
      if (!response.headersSent) json(safe.status, { error: safe.message });
      else response.end();
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  return server;
}

function openManager() {
  const url = 'http://127.0.0.1:4174/';
  let child;
  if (process.platform === 'win32') child = spawn('cmd.exe', ['/d', '/c', 'start', '', url], { detached: true, windowsHide: true, stdio: 'ignore' });
  else if (process.platform === 'darwin') child = spawn('open', [url], { detached: true, stdio: 'ignore' });
  else child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
  child.on('error', () => { console.log('請在瀏覽器開啟 http://127.0.0.1:4174/'); });
  child.unref();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createManagerServer();
  server.on('error', (error) => {
    console.error(error.code === 'EADDRINUSE' ? '家庭管理工具已開啟，請前往 http://127.0.0.1:4174/' : '未能開啟家庭管理工具，請稍後再試。');
    if (error.code === 'EADDRINUSE' && process.argv.includes('--open')) openManager();
    process.exitCode = error.code === 'EADDRINUSE' ? 0 : 1;
  });
  server.listen(4174, '127.0.0.1', () => {
    console.log('家庭課文管理已開啟 http://127.0.0.1:4174/');
    console.log('完成管理後可以關閉這個視窗。iPad 會直接從 GitHub 取得已發布的加密課文。');
    if (process.argv.includes('--open')) openManager();
  });
}
