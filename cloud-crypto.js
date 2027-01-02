import { validateFamilyKey } from './family-crypto.js';

const validId = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);

/** Only records written after a password session was verified can enable offline use. */
export function validateCloudConnection(value) {
  if (value?.mode !== 'cloud' || value.authentication !== 'password' || !validId(value.id) || !Number.isFinite(value.lastSynced) || value.lastSynced <= 0) return null;
  try { validateFamilyKey(value.key); } catch { return null; }
  return { mode: 'cloud', authentication: 'password', id: value.id, key: value.key, lastSynced: value.lastSynced };
}

export async function cloudKeyHash(key, crypto = globalThis.crypto) {
  validateFamilyKey(key);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function validateCloudSession(value, crypto = globalThis.crypto) {
  const failure = () => Object.assign(new Error('家庭登入資料不完整，請重新登入。原有課文已保留。'), { invalidSession: true });
  if (value?.authenticated !== true || !validId(value.id) || typeof value.keyHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.keyHash)) throw failure();
  try { validateFamilyKey(value.key); } catch { throw failure(); }
  if (value.keyHash !== await cloudKeyHash(value.key, crypto)) throw failure();
  return { mode: 'cloud', authentication: 'password', id: value.id, key: value.key };
}
