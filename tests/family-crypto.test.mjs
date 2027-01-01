import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { newFamilyKey, validateFamilyKey, validateFamilyLibrary, encryptLibrary, decryptLibrary, createPairingURL, parsePairingHash } from '../family-crypto.js';

const lesson = { id: 'book-1', title: '家庭課文', text: '今天，我去公園。\n小明向我揮手。', character: 'pebble', createdAt: 1, updatedAt: 2 };
const library = () => ({ id: 'family-1', revision: 1, books: [{ ...lesson }] });

test('family keys are portable 32-byte base64url strings', () => {
  const key = newFamilyKey(webcrypto);
  assert.match(key, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(key, 'base64url').length, 32);
  assert.equal(validateFamilyKey(key), key);
  assert.notEqual(newFamilyKey(), key);
  for (const value of [undefined, '', 'a', key + '=', key.slice(1), '*'.repeat(43)]) assert.throws(() => validateFamilyKey(value));
});

test('family encryption round trips Unicode using native WebCrypto', async () => {
  const value = library();
  value.books[0].text += '\n撃／擊 𠵱 👨‍👩‍👧‍👦 é';
  value.books[0].originalText = '原文撃。';
  const key = newFamilyKey();
  const envelope = await encryptLibrary(value, key);
  assert.equal(envelope.format, 'study-family-library');
  assert.equal(envelope.algorithm, 'AES-GCM');
  assert.equal(Buffer.from(envelope.iv, 'base64url').length, 12);
  assert.ok(!JSON.stringify(envelope).includes('家庭課文'));
  assert.ok(!JSON.stringify(envelope).includes(value.books[0].text));
  assert.deepEqual(await decryptLibrary(JSON.parse(JSON.stringify(envelope)), key, webcrypto), value);
  const again = await encryptLibrary(value, key);
  assert.notEqual(again.iv, envelope.iv);
  assert.notEqual(again.ciphertext, envelope.ciphertext);
});

test('decryption rejects wrong keys and invalid authenticated metadata', async () => {
  const key = newFamilyKey();
  const envelope = await encryptLibrary(library(), key);
  await assert.rejects(decryptLibrary(envelope, newFamilyKey()));
  await assert.rejects(decryptLibrary({ ...envelope, id: 'another-family' }, key));
  await assert.rejects(decryptLibrary({ ...envelope, revision: 2 }, key));
  for (const edit of [{ version: 2 }, { algorithm: 'AES-CBC' }, { iv: '' }, { ciphertext: '' }, { revision: -1 }, { id: '../private' }]) {
    await assert.rejects(decryptLibrary({ ...envelope, ...edit }, key));
  }
});

test('only lesson fields are encrypted and no local reading settings enter the payload', async () => {
  const value = library();
  value.settings = { language: 'cmn' };
  Object.assign(value.books[0], { anchor: 7, lastReadAt: 99, familyId: 'other', key: newFamilyKey() });
  const clean = validateFamilyLibrary(value);
  assert.deepEqual(clean, library());
  assert.equal(value.books[0].anchor, 7);
  const key = newFamilyKey();
  assert.deepEqual(await decryptLibrary(await encryptLibrary(value, key), key), clean);
});

test('family payload validation is atomic and accepts a published empty shelf', () => {
  assert.deepEqual(validateFamilyLibrary({ id: 'family-1', revision: 0, books: [] }), { id: 'family-1', revision: 0, books: [] });
  const cases = [
    null, { ...library(), revision: NaN }, { ...library(), revision: Number.MAX_SAFE_INTEGER + 1 },
    { ...library(), books: [{ ...lesson, text: '' }] },
    { ...library(), books: [{ ...lesson, title: '' }] },
    { ...library(), books: [{ ...lesson, character: 'other' }] },
    { ...library(), books: [{ ...lesson, updatedAt: -1 }] },
    { ...library(), books: [{ ...lesson, originalText: null }] },
    { ...library(), books: [lesson, lesson] },
    { ...library(), books: [{ ...lesson, id: '../private' }] },
    { ...library(), books: Array.from({ length: 501 }, (_, i) => ({ ...lesson, id: 'book-' + i })) },
    { ...library(), books: [{ ...lesson, text: '字'.repeat(1000001) }] },
  ];
  for (const value of cases) assert.throws(() => validateFamilyLibrary(value));
});

test('pairing data stays in a fragment with a strict parse and no credentials', () => {
  const data = { id: 'family-1', key: newFamilyKey() };
  const url = new URL(createPairingURL('https://example.test/study/', data));
  assert.equal(url.search, '');
  assert.equal(url.pathname, '/study/');
  assert.deepEqual(parsePairingHash(url.hash), data);
  assert.deepEqual(parsePairingHash(url.hash.slice(1)), data);
  for (const value of ['', '#reader', '#family=x', url.hash + '&key=' + data.key, url.hash + '&other=x', '#family=../x&key=' + data.key, '#family=x&key=invalid']) assert.equal(parsePairingHash(value), null);
  assert.throws(() => createPairingURL('javascript:alert(1)', data));
  assert.throws(() => createPairingURL('https://user:password@example.test', data));
});
