const FORMAT = 'study-family-library';
const VERSION = 1;
const CHARACTERS = ['pebble', 'dandy', 'astro', 'sprout', 'shelly', 'vee'];
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_BYTES = 4 * 1024 * 1024;
const encoder = new TextEncoder();
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const failure = () => new Error('家庭書架資料格式不正確，未有更改課文。');

function encode(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decode(value, length) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) throw failure();
  let bytes;
  try { bytes = Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (letter) => letter.charCodeAt(0)); }
  catch { throw failure(); }
  if ((length !== undefined && bytes.length !== length) || encode(bytes) !== value) throw failure();
  return bytes;
}

function cryptoFrom(crypto) {
  if (!crypto?.subtle || typeof crypto.getRandomValues !== 'function') throw new Error('這個瀏覽器無法開啟加密家庭書架，請使用較新的 Safari。');
  return crypto;
}

export function newFamilyKey(crypto = globalThis.crypto) {
  return encode(cryptoFrom(crypto).getRandomValues(new Uint8Array(32)));
}

export function validateFamilyKey(key) { decode(key, 32); return key; }

/** Copy only published lesson fields. Device settings, positions and keys stay local. */
export function validateFamilyLibrary(value) {
  if (!object(value) || typeof value.id !== 'string' || !ID.test(value.id) || !Number.isSafeInteger(value.revision) || value.revision < 0 || !Array.isArray(value.books) || value.books.length > 500) throw failure();
  const seen = new Set();
  const books = value.books.map((book) => {
    if (!object(book) || typeof book.id !== 'string' || !ID.test(book.id) || seen.has(book.id) || typeof book.title !== 'string' || !book.title.trim() || book.title.length > 500 || typeof book.text !== 'string' || !book.text.trim() || book.text.length > 1000000 || !CHARACTERS.includes(book.character)) throw failure();
    if (['createdAt', 'updatedAt'].some((field) => !Number.isFinite(book[field]) || book[field] < 0)) throw failure();
    if ('originalText' in book && (typeof book.originalText !== 'string' || book.originalText.length > 1000000)) throw failure();
    seen.add(book.id);
    const result = { id: book.id, title: book.title.trim(), text: book.text, character: book.character, createdAt: book.createdAt, updatedAt: book.updatedAt };
    if (typeof book.originalText === 'string' && book.originalText !== book.text) result.originalText = book.originalText;
    return result;
  });
  const result = { id: value.id, revision: value.revision, books };
  if (encoder.encode(JSON.stringify(result)).length > MAX_BYTES) throw new Error('家庭課文總量超過這個版本可發布的大小，原有資料已保留。');
  return result;
}

const additionalData = ({ id, revision }) => encoder.encode(`${FORMAT}\n${VERSION}\n${id}\n${revision}`);

export async function encryptLibrary(value, key, crypto = globalThis.crypto) {
  const library = validateFamilyLibrary(value);
  const provider = cryptoFrom(crypto);
  const imported = await provider.subtle.importKey('raw', decode(key, 32), 'AES-GCM', false, ['encrypt']);
  const iv = provider.getRandomValues(new Uint8Array(12));
  const encrypted = await provider.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: additionalData(library), tagLength: 128 }, imported, encoder.encode(JSON.stringify(library)));
  return { format: FORMAT, version: VERSION, id: library.id, revision: library.revision, algorithm: 'AES-GCM', iv: encode(iv), ciphertext: encode(new Uint8Array(encrypted)) };
}

export async function decryptLibrary(envelope, key, crypto = globalThis.crypto) {
  if (!object(envelope) || envelope.format !== FORMAT || envelope.version !== VERSION || envelope.algorithm !== 'AES-GCM' || typeof envelope.id !== 'string' || !ID.test(envelope.id) || !Number.isSafeInteger(envelope.revision) || envelope.revision < 0 || typeof envelope.ciphertext !== 'string' || envelope.ciphertext.length > Math.ceil((MAX_BYTES + 16) * 4 / 3)) throw failure();
  const provider = cryptoFrom(crypto);
  let value;
  try {
    const imported = await provider.subtle.importKey('raw', decode(key, 32), 'AES-GCM', false, ['decrypt']);
    const decrypted = await provider.subtle.decrypt({ name: 'AES-GCM', iv: decode(envelope.iv, 12), additionalData: additionalData(envelope), tagLength: 128 }, imported, decode(envelope.ciphertext));
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decrypted));
  } catch { throw new Error('未能解鎖家庭書架，請檢查配對連結。原有課文已保留。'); }
  const result = validateFamilyLibrary(value);
  if (result.id !== envelope.id || result.revision !== envelope.revision) throw failure();
  return result;
}

export function createPairingURL(base, { id, key }) {
  if (typeof id !== 'string' || !ID.test(id)) throw failure();
  validateFamilyKey(key);
  const url = new URL(base);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw failure();
  url.hash = new URLSearchParams({ family: id, key }).toString();
  return url.href;
}

export function parsePairingHash(hash) {
  if (typeof hash !== 'string' || hash.length > 1024) return null;
  const values = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  if (Array.from(values).length !== 2 || values.getAll('family').length !== 1 || values.getAll('key').length !== 1) return null;
  const id = values.get('family');
  const key = values.get('key');
  if (!id || !ID.test(id)) return null;
  try { validateFamilyKey(key); } catch { return null; }
  return { id, key };
}
