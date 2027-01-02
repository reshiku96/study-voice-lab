const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const encoder = new TextEncoder();
export const PASSWORD_ITERATIONS = 100000;
export const SESSION_SECONDS = 365 * 24 * 60 * 60;
const SESSION_COOKIE = '__Host-study_session';
export const MAX_ENVELOPE_BYTES = 1536 * 1024;
export const MAX_LIBRARY_BYTES = 5 * 1024 * 1024;
export const MAX_BOOKS = 500;
const MAX_BODY_BYTES = MAX_ENVELOPE_BYTES + 1024;
const PUBLIC_PATHS = new Set([
  '/', '/index.html', '/app.js', '/styles.css', '/speech-utils.js', '/reader.js', '/storage.js',
  '/family-crypto.js', '/family-sync.js', '/cloud-sync.js', '/cloud-config.js', '/cloud-crypto.js',
  '/text-normalization.js', '/qr-code.js', '/vendor/qrcode.mjs', '/vendor/qrcode-LICENSE.txt', '/characters.svg',
  '/manifest.webmanifest', '/icon.svg', '/touch-icon.png', '/icon-192.png', '/icon-512.png', '/sw.js',
]);
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
class APIError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const invalid = () => new APIError(400, '課文資料格式不正確，原有內容已保留。');
const json = (status, value, extra = {}) => new Response(JSON.stringify(value), { status, headers: {
  ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra,
} });
const errorResponse = (error, authentication = false) => {
  const status = error instanceof APIError ? error.status : 503;
  const message = error instanceof APIError ? error.message : '家庭書架暫時未能連線，這部裝置的課文已保留，請稍後再試。';
  return json(status, { ...(authentication ? { authenticated: false } : {}), error: message });
};

async function digest(value) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
function base64url(value, bytes) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) return false;
  try {
    const decoded = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    return (bytes === undefined || decoded.length === bytes) && btoa(decoded).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') === value;
  } catch { return false; }
}
function equal(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}
async function configured(env) {
  if (!ID.test(env.FAMILY_ID || '') || !TOKEN.test(env.FAMILY_ENCRYPTION_KEY || '') || !base64url(env.FAMILY_ENCRYPTION_KEY, 32) || !/^[a-f0-9]{64}$/.test(env.FAMILY_KEY_HASH || '') || !env.LIBRARY_DB) {
    throw new APIError(503, '家庭書架尚未準備好，請稍後再試。');
  }
  if (!equal(await digest(env.FAMILY_ENCRYPTION_KEY), env.FAMILY_KEY_HASH)) throw new APIError(503, '家庭書架尚未準備好，請稍後再試。');
}
function checkOrigin(request, url) {
  const origin = request.headers.get('Origin');
  if ((origin && origin !== url.origin) || request.headers.get('Sec-Fetch-Site') === 'cross-site') {
    throw new APIError(403, '請從家庭書架網頁使用這個功能。');
  }
  if (['POST', 'PUT', 'DELETE'].includes(request.method) && origin !== url.origin) throw new APIError(403, '請從家庭書架網頁使用這個功能。');
}
function checkJSON(request) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get('Content-Type') || '')) {
    throw new APIError(415, '請使用家庭書架網頁儲存課文。');
  }
}
function sessionToken(request) {
  const values = (request.headers.get('Cookie') || '').split(';').map((value) => value.trim()).filter((value) => value.startsWith(SESSION_COOKIE + '='));
  if (values.length !== 1) return '';
  const token = values[0].slice(SESSION_COOKIE.length + 1);
  return TOKEN.test(token) && base64url(token, 32) ? token : '';
}
function cookie(token, seconds = SESSION_SECONDS) {
  return `${SESSION_COOKIE}=${token}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${seconds}`;
}
function randomToken(bytes = 32) {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function activeSessionSQL() {
  return `SELECT s.token_hash, s.auth_version, s.expires_at FROM family_sessions s
    JOIN family_auth a ON a.singleton = 1 AND a.version = s.auth_version
    WHERE s.token_hash = ? AND s.expires_at > ?`;
}
async function authorize(request, env) {
  const token = sessionToken(request);
  if (!token) throw new APIError(401, '請先輸入家庭密碼。');
  const tokenHash = await digest(token);
  const result = await env.LIBRARY_DB.prepare(activeSessionSQL()).bind(tokenHash, Date.now()).all();
  if (!result.success) throw new Error('Unavailable session');
  const session = result.results?.[0];
  if (!session) throw new APIError(401, '請先輸入家庭密碼。');
  return { ...session, token };
}
async function authentication(env) {
  const result = await env.LIBRARY_DB.prepare('SELECT password_salt, password_hash, iterations, version FROM family_auth WHERE singleton = 1').all();
  if (!result.success) throw new Error('Unavailable authentication');
  const auth = result.results?.[0];
  if (!auth || !base64url(auth.password_salt, 16) || !/^[a-f0-9]{64}$/.test(auth.password_hash || '') || !Number.isSafeInteger(auth.iterations) || auth.iterations < 1 || auth.iterations > PASSWORD_ITERATIONS || !Number.isSafeInteger(auth.version) || auth.version < 1) throw new APIError(503, '家庭書架尚未準備好，請稍後再試。');
  return auth;
}
function passwordValue(value) {
  return typeof value === 'string' && value.length > 0 && Array.from(value).length <= 128;
}
async function passwordHash(password, salt, iterations) {
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const decodedSalt = Uint8Array.from(atob(salt.replace(/-/g, '+').replace(/_/g, '/')), (character) => character.charCodeAt(0));
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: decodedSalt, iterations, hash: 'SHA-256' }, material, 256));
  return Array.from(bits, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
function authenticated(env, token) {
  return json(200, { authenticated: true, id: env.FAMILY_ID, key: env.FAMILY_ENCRYPTION_KEY, keyHash: env.FAMILY_KEY_HASH }, { 'Set-Cookie': cookie(token) });
}
async function login(request, env) {
  const input = await readBody(request);
  if (!object(input) || Object.keys(input).join(',') !== 'password' || !passwordValue(input.password)) throw new APIError(400, '請輸入 1 至 128 個字元的家庭密碼。');
  const auth = await authentication(env);
  if (!equal(await passwordHash(input.password, auth.password_salt, auth.iterations), auth.password_hash)) throw new APIError(401, '密碼不正確，請再試。');
  const token = randomToken(), tokenHash = await digest(token), now = Date.now();
  const results = await env.LIBRARY_DB.batch([
    env.LIBRARY_DB.prepare(`INSERT INTO family_sessions (token_hash, auth_version, created_at, expires_at)
      SELECT ?, version, ?, ? FROM family_auth WHERE singleton = 1 AND version = ? AND password_hash = ?`)
      .bind(tokenHash, now, now + SESSION_SECONDS * 1000, auth.version, auth.password_hash),
    env.LIBRARY_DB.prepare(activeSessionSQL()).bind(tokenHash, now),
  ]);
  if (results.some((result) => !result.success)) throw new Error('Unavailable login');
  if (!results[1].results?.length) throw new APIError(401, '密碼已更新，請使用最新密碼登入。');
  return authenticated(env, token);
}
async function resumeSession(request, env) {
  const session = await authorize(request, env), now = Date.now();
  const results = await env.LIBRARY_DB.batch([
    env.LIBRARY_DB.prepare(`UPDATE family_sessions SET expires_at = ? WHERE token_hash = ? AND expires_at > ?
      AND auth_version = (SELECT version FROM family_auth WHERE singleton = 1)`)
      .bind(now + SESSION_SECONDS * 1000, session.token_hash, now),
    env.LIBRARY_DB.prepare(activeSessionSQL()).bind(session.token_hash, now),
  ]);
  if (results.some((result) => !result.success)) throw new Error('Unavailable session');
  if (!results[1].results?.length) throw new APIError(401, '請先輸入家庭密碼。');
  return authenticated(env, session.token);
}
async function logout(request, env) {
  checkJSON(request);
  const token = sessionToken(request);
  if (token) {
    const result = await env.LIBRARY_DB.prepare('DELETE FROM family_sessions WHERE token_hash = ?').bind(await digest(token)).all();
    if (!result.success) throw new Error('Unavailable logout');
  }
  return json(200, { authenticated: false }, { 'Set-Cookie': cookie('', 0) });
}
async function changePassword(request, env) {
  const session = await authorize(request, env), input = await readBody(request);
  if (!object(input) || Object.keys(input).sort().join(',') !== 'currentPassword,newPassword' || !passwordValue(input.currentPassword) || !passwordValue(input.newPassword)) throw new APIError(400, '請輸入 1 至 128 個字元的家庭密碼。');
  const auth = await authentication(env);
  if (auth.version !== session.auth_version) throw new APIError(401, '請先輸入家庭密碼。');
  if (!equal(await passwordHash(input.currentPassword, auth.password_salt, auth.iterations), auth.password_hash)) throw new APIError(400, '目前密碼不正確，請再試。');
  const salt = randomToken(16), hash = await passwordHash(input.newPassword, salt, PASSWORD_ITERATIONS);
  const token = randomToken(), tokenHash = await digest(token), now = Date.now();
  const results = await env.LIBRARY_DB.batch([
    env.LIBRARY_DB.prepare(`UPDATE family_auth SET password_salt = ?, password_hash = ?, iterations = ?, version = version + 1, updated_at = ?
      WHERE singleton = 1 AND version = ? AND password_hash = ? AND EXISTS (
        SELECT 1 FROM family_sessions WHERE token_hash = ? AND auth_version = ? AND expires_at > ?)`)
      .bind(salt, hash, PASSWORD_ITERATIONS, now, auth.version, auth.password_hash, session.token_hash, auth.version, now),
    env.LIBRARY_DB.prepare(`INSERT INTO family_sessions (token_hash, auth_version, created_at, expires_at)
      SELECT ?, version, ?, ? FROM family_auth WHERE singleton = 1 AND version = ? AND password_hash = ?`)
      .bind(tokenHash, now, now + SESSION_SECONDS * 1000, auth.version + 1, hash),
    env.LIBRARY_DB.prepare('DELETE FROM family_sessions WHERE auth_version <> (SELECT version FROM family_auth WHERE singleton = 1)'),
    env.LIBRARY_DB.prepare(activeSessionSQL()).bind(tokenHash, now),
  ]);
  if (results.some((result) => !result.success)) throw new Error('Unavailable password change');
  if (!results[3].results?.length) throw new APIError(401, '密碼已更新，請使用最新密碼登入。');
  return authenticated(env, token);
}
async function readBody(request) {
  checkJSON(request);
  const size = request.headers.get('Content-Length');
  if (size !== null && (!/^\d+$/.test(size) || Number(size) > MAX_BODY_BYTES)) throw new APIError(413, '這篇課文太大，尚未上傳。');
  if (!request.body) throw invalid();
  const reader = request.body.getReader();
  let length = 0, chunks = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_BODY_BYTES) { await reader.cancel().catch(() => {}); throw new APIError(413, '這篇課文太大，尚未上傳。'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { throw invalid(); }
}
function mutationFrom(input, familyId, deleting) {
  if (!object(input) || !Number.isSafeInteger(input.baseVersion) || input.baseVersion < 0 || input.baseVersion >= Number.MAX_SAFE_INTEGER || !ID.test(input.mutationId || '')) throw invalid();
  const keys = Object.keys(input).sort().join(',');
  if (keys !== (deleting ? 'baseVersion,mutationId' : 'baseVersion,envelope,mutationId')) throw invalid();
  let envelope = null;
  if (!deleting) {
    const value = input.envelope;
    if (!object(value) || Object.keys(value).sort().join(',') !== 'algorithm,ciphertext,format,id,iv,revision,version' || value.format !== 'study-family-library' || value.version !== 1 || value.algorithm !== 'AES-GCM' || value.id !== familyId || value.revision !== input.baseVersion + 1 || !base64url(value.iv, 12) || typeof value.ciphertext !== 'string' || value.ciphertext.length < 22 || value.ciphertext.length > MAX_ENVELOPE_BYTES || !base64url(value.ciphertext)) throw invalid();
    envelope = JSON.stringify({ format: value.format, version: value.version, id: value.id, revision: value.revision, algorithm: value.algorithm, iv: value.iv, ciphertext: value.ciphertext });
    if (encoder.encode(envelope).length > MAX_ENVELOPE_BYTES) throw new APIError(413, '這篇課文太大，尚未上傳。');
  }
  return { baseVersion: input.baseVersion, mutationId: input.mutationId, envelope };
}

async function readLibrary(env) {
  const result = await env.LIBRARY_DB.prepare('SELECT id, version, envelope, deleted FROM family_books ORDER BY id').all();
  if (!result.success || !Array.isArray(result.results) || result.results.length > MAX_BOOKS) throw new Error('Unavailable library');
  const books = [], deleted = [];
  for (const row of result.results) {
    if (row.deleted) deleted.push({ id: row.id, version: row.version });
    else books.push({ id: row.id, version: row.version, envelope: JSON.parse(row.envelope) });
  }
  const response = json(200, { id: env.FAMILY_ID, keyHash: env.FAMILY_KEY_HASH, books, deleted });
  return response;
}
async function mutate(request, env, id) {
  const deleting = request.method === 'DELETE';
  const { baseVersion, mutationId, envelope } = mutationFrom(await readBody(request), env.FAMILY_ID, deleting);
  if (deleting && baseVersion === 0) throw invalid();
  const fingerprint = await digest(JSON.stringify([request.method, id, baseVersion, envelope]));
  const now = Date.now();
  // The quota check, compare-and-swap, idempotency record and row write are in
  // one D1 transaction. A concurrent request cannot interleave these statements.
  const result = await env.LIBRARY_DB.batch([
    env.LIBRARY_DB.prepare(`INSERT INTO family_mutations (mutation_id, book_id, fingerprint, result_version, deleted, created_at)
      SELECT ?, ?, ?, ?, ?, ?
      WHERE COALESCE((SELECT version FROM family_books WHERE id = ?), 0) = ?
        AND (? > 0 OR (SELECT COUNT(*) FROM family_books) < ?)
        AND COALESCE((SELECT SUM(length(envelope)) FROM family_books), 0)
          - COALESCE((SELECT length(envelope) FROM family_books WHERE id = ?), 0) + ? <= ?
      ON CONFLICT(mutation_id) DO NOTHING`)
      .bind(mutationId, id, fingerprint, baseVersion + 1, Number(deleting), now, id, baseVersion, baseVersion, MAX_BOOKS, id, envelope?.length || 0, MAX_LIBRARY_BYTES),
    env.LIBRARY_DB.prepare(`INSERT INTO family_books (id, version, envelope, deleted, updated_at)
      SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM family_mutations WHERE mutation_id = ? AND book_id = ? AND fingerprint = ?)
      ON CONFLICT(id) DO UPDATE SET version = excluded.version, envelope = excluded.envelope, deleted = excluded.deleted, updated_at = excluded.updated_at
      WHERE family_books.version = ?`)
      .bind(id, baseVersion + 1, envelope, Number(deleting), now, mutationId, id, fingerprint, baseVersion),
    env.LIBRARY_DB.prepare('SELECT book_id, fingerprint, result_version, deleted FROM family_mutations WHERE mutation_id = ?').bind(mutationId),
    env.LIBRARY_DB.prepare('SELECT version FROM family_books WHERE id = ?').bind(id),
  ]);
  if (result.some((entry) => !entry.success)) throw new Error('Unavailable write');
  const mutation = result[2].results?.[0];
  if (mutation && (mutation.book_id !== id || mutation.fingerprint !== fingerprint)) throw new APIError(409, '這次儲存的識別碼已有其他內容，輸入已保留，請再試。');
  if (!mutation) {
    const version = result[3].results?.[0]?.version || 0;
    if (version !== baseVersion) throw new APIError(409, '這篇課文已有家人修改，請保留目前輸入並取得最新版本。');
    throw new APIError(413, '家庭書架已達這個版本的容量上限，原有課文及目前輸入已保留。');
  }
  return json(200, { id, version: mutation.result_version, mutationId, deleted: Boolean(mutation.deleted) });
}

export async function fetchFamily(request, env) {
  let authenticationRoute = false;
  try {
    const url = new URL(request.url);
    if (/[%]2[fFeE]|[%]5[cC]|\\/.test(url.pathname)) throw new APIError(404, '找不到頁面。');
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      authenticationRoute = ['/api/session', '/api/login', '/api/logout', '/api/password'].includes(url.pathname);
      await configured(env);
      checkOrigin(request, url);
      if (url.search) throw invalid();
      if (url.pathname === '/api/session' && request.method === 'GET') return await resumeSession(request, env);
      if (url.pathname === '/api/login' && request.method === 'POST') return await login(request, env);
      if (url.pathname === '/api/logout' && request.method === 'POST') return await logout(request, env);
      if (url.pathname === '/api/password' && request.method === 'POST') return await changePassword(request, env);
      await authorize(request, env);
      if (url.pathname === '/api/family' && request.method === 'GET') return await readLibrary(env);
      const match = /^\/api\/books\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})$/.exec(url.pathname);
      if (match && ['PUT', 'DELETE'].includes(request.method)) {
        return await mutate(request, env, match[1]);
      }
      throw new APIError(404, '找不到這個家庭書架操作。');
    }
    if (!PUBLIC_PATHS.has(url.pathname)) throw new APIError(404, '找不到頁面。');
    if (!['GET', 'HEAD'].includes(request.method)) throw new APIError(405, '這個操作未獲支援。');
    if (!env.ASSETS?.fetch) throw new Error('Assets unavailable');
    let assetRequest = request;
    if (url.pathname === '/') {
      const assetURL = new URL(url);
      assetURL.pathname = '/index.html';
      assetRequest = new Request(assetURL, request);
    }
    const upstream = await env.ASSETS.fetch(assetRequest);
    const headers = new Headers(upstream.headers);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
    if (['/', '/index.html', '/sw.js', '/cloud-config.js'].includes(url.pathname)) headers.set('Cache-Control', 'no-cache');
    return new Response(request.method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers });
  } catch (error) { return errorResponse(error, authenticationRoute); }
}

export default { fetch: fetchFamily };
