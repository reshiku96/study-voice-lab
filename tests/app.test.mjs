import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { characters, shelfSlice, editorChanged, readingPreferences, decodeTextFile, backupFilename } from '../app.js';

// UI contracts and pure decisions. Real browser checks are recorded separately.
const read = (name) => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const html = read('index.html'), css = read('styles.css'), source = read('app.js');

test('formal shelf starts empty without inserting articles or reading legacy data', () => {
  assert.deepEqual(shelfSlice([]), { page: 0, count: 1, books: [] });
  assert.doesNotMatch(source, /localStorage|study-voice-lab-v1|DEMO_TEXT|fetch\(/);
  assert.match(html, /id="empty-shelf"[^>]*hidden/);
  assert.match(html, /id="book-grid"[^>]*><\/div>/);
  assert.doesNotMatch(html, /今天, 我去|小明笑著|第一課/);
});

test('shelf shows three real books per page without reordering input', () => {
  const books = Array.from({ length: 8 }, (_, id) => ({ id }));
  const snapshot = structuredClone(books);
  assert.deepEqual(shelfSlice(books, 0).books.map((b) => b.id), [0, 1, 2]);
  assert.deepEqual(shelfSlice(books, 1).books.map((b) => b.id), [3, 4, 5]);
  assert.deepEqual(shelfSlice(books, 99), { page: 2, count: 3, books: books.slice(6) });
  assert.equal(shelfSlice(books, -1).page, 0);
  assert.equal(shelfSlice(books, NaN).page, 0);
  assert.deepEqual(books, snapshot);
});

test('all six approved cover symbols exist in released artwork', () => {
  assert.deepEqual(characters, ['pebble', 'dandy', 'astro', 'sprout', 'shelly', 'vee']);
  const art = read('characters.svg');
  for (const character of characters) assert.ok(art.includes('id="ss-' + character + '"'));
});

test('unsaved input detection includes exact whitespace and cover changes', () => {
  const original = { title: '閱讀', text: ' 原文。\n', character: 'dandy' };
  assert.equal(editorChanged(original, { ...original }), false);
  for (const key of ['title', 'text', 'character']) assert.equal(editorChanged(original, { ...original, [key]: original[key] + ' ' }), true);
});

test('UTF-8 import preserves paragraphs, Unicode and surrounding spaces', () => {
  const text = '  𠮷仔😊，聽故事。\r\n\r\n最後一段。  ';
  assert.equal(decodeTextFile(new TextEncoder().encode(text)), text);
  assert.equal(decodeTextFile(Uint8Array.from([239, 187, 191, ...new TextEncoder().encode(text)])), text);
  assert.throws(() => decodeTextFile(Uint8Array.from([255, 254, 65, 0])), /UTF-8/);
});

test('reading preferences fit the controls and retain voice and buddy settings', () => {
  const input = { fontSize: 60, rate: 1.5, language: 'cmn', preferredVoices: { cmn: 'local-voice' }, showBuddy: false };
  assert.deepEqual(readingPreferences(input), { ...input, fontSize: 43, rate: 1.1 });
  assert.equal(input.fontSize, 60);
  const small = readingPreferences({ ...input, fontSize: 20, rate: 0.3 });
  assert.equal(small.fontSize, 23);
  assert.equal(small.rate, 0.5);
});

test('backup uses a safe local timestamp filename', () => {
  assert.equal(backupFilename(new Date(2026, 0, 2, 3, 4, 5)), '點讀書架-2026-01-02-030405.json');
  assert.doesNotMatch(backupFilename(), /[:/\\]/);
});

test('all static application controls exist exactly once', () => {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const [, id] of source.matchAll(/\$\('([^']+)'\)/g)) assert.ok(ids.includes(id), 'Missing control ' + id);
  for (const id of ['shelf-view', 'editor-view', 'reader-view', 'settings-view']) assert.ok(ids.includes(id));
  assert.match(html, /data-reader-text/);
  assert.match(html, /<span id="reader-buddy"/);
});

test('speech stays in the reader module with no cloud TTS or external resources', () => {
  assert.doesNotMatch(source, /SpeechSynthesisUtterance|\.speak\(|AudioContext|new Audio\(|api\.xiaomi|mimo/i);
  assert.doesNotMatch(html + css, /https?:\/\//);
  assert.match(source, /dependencies\.ReaderController \|\| ReaderController/);
  assert.match(source, /new Reader\(/);
  assert.match(source, /reader\.close\(\)/);
});

test('CSS uses stable columns and inline characters for natural punctuation', () => {
  for (const required of ['column-count:1', 'column-gap:60px', 'column-fill:auto', 'white-space:pre-wrap', '.sentence,.letter{display:inline', '100dvh']) assert.ok(css.includes(required));
  assert.match(html, /name="viewport"[^>]*viewport-fit=cover/);
  assert.doesNotMatch(html, /user-scalable=no|maximum-scale=1/);
  assert.ok(css.includes('height:calc(100vh - 48px);height:calc(100dvh - 48px)'));
  assert.match(css, /reading-text\[data-layout=vertical\].*column-count:auto/);
  assert.match(css, /reading-text\[data-layout=vertical\]::after\{content:'';display:block;height:var\(--reader-page-height\)/);
});

test('confirmations, editor errors and voice refresh feedback are wired', () => {
  assert.match(html, /<dialog id="confirm-dialog"/);
  assert.match(html, /id="editor-error"[^>]*role="alert"/);
  assert.match(html, /id="voice-status"[^>]*role="status"/);
  for (const required of ['store.inspectBackup(input)', 'store.importBackup(input)', 'dialog.showModal()', 'store.savePosition(id, anchor, expectedText)']) assert.ok(source.includes(required));
});

test('cloud UI keeps ordinary saving and provides a single shared password login', () => {
  assert.match(html, /id="save-book"[^>]*>儲存<\/button>/);
  // HTML maxlength counts UTF-16 units. Validation counts at most 128 Unicode characters.
  assert.match(html, /id="login-password"[^>]*type="password"[^>]*minlength="1"[^>]*maxlength="256"/);
  assert.match(html, /id="login-submit"[^>]*>登入</);
  assert.match(html, /登入後會記住這部裝置/);
  assert.doesNotMatch(html + source, /cloud-pairing|cloud-sharing|show-cloud-pairing/);
  const login = html.slice(html.indexOf('<section id="login-view"'), html.indexOf('<section id="shelf-view"'));
  assert.equal(login.split('<input ').length - 1, 1);
  assert.doesNotMatch(login, /type="(?:email|text)"|value=|帳號|account|二維碼|QR/);
  for (const name of ['shelf', 'editor', 'reader', 'settings']) assert.match(html, new RegExp('id="' + name + '-view"[^>]*hidden'));
  for (const id of ['current-password', 'new-password', 'confirm-password', 'logout']) assert.ok(html.includes('id="' + id + '"'));
  assert.match(source, /其他裝置需要重新登入/);
  assert.match(source, /family\.saveBook\(toSave, \{ expectedVersion: editorCloudVersion, expectedLocalRevision: editorLocalRevision \}\)/);
  assert.match(source, /family\.deleteBook\(book\.id, \{ expectedVersion: book\.cloudVersion, expectedLocalRevision: book\.cloudLocalRevision \}\)/);
  assert.doesNotMatch(html, /儲存並同步/);
});
