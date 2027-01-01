import { validateFamilyKey } from './family-crypto.js';

const validId = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);

export function parseCloudPairingHash(hash) {
  if (typeof hash !== 'string' || hash.length > 1400) return null;
  const parameters = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  if (Array.from(parameters).length !== 3 || ['family', 'key', 'access'].some((field) => parameters.getAll(field).length !== 1)) return null;
  const id = parameters.get('family'), key = parameters.get('key'), access = parameters.get('access');
  if (!validId(id)) return null;
  try { validateFamilyKey(key); validateFamilyKey(access); } catch { return null; }
  return { id, key, access };
}

export function createCloudPairingURL(base, record) {
  const pairing = parseCloudPairingHash(new URLSearchParams({ family: record.id, key: record.key, access: record.access }).toString());
  if (!pairing) throw new Error('家庭連結資料不完整，請重新取得。');
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('家庭連結網址不正確。');
  url.hash = new URLSearchParams({ family: pairing.id, key: pairing.key, access: pairing.access }).toString();
  return url.href;
}

export async function cloudKeyHash(key, crypto = globalThis.crypto) {
  validateFamilyKey(key);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
