import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { qrcode } from '../vendor/qrcode.mjs';
import { pairingQRCode } from '../qr-code.js';

// This synthetic all-zero key is a public fixture and is never used for a family.
const url = 'https://reshiku96.github.io/study-voice-lab/#family=family-test&key=' + 'A'.repeat(43);
const decode = (uri) => decodeURIComponent(uri.slice(uri.indexOf(',') + 1));

test('vendored QR output matches the fixed pairing matrix fixture', () => {
  const code = qrcode(0, 'M'); code.addData(url, 'Byte'); code.make();
  assert.equal(code.getModuleCount(), 45);
  let matrix = '';
  for (let row = 0; row < code.getModuleCount(); row++) {
    for (let column = 0; column < code.getModuleCount(); column++) matrix += code.isDark(row, column) ? '1' : '0';
    matrix += '|';
  }
  assert.equal(createHash('sha256').update(matrix).digest('hex'), '387d96bb8e642e5925a79d94764af762dd213eecce687a13dd22aa68b28a4f42');
  const finder = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111'];
  for (const [rowOffset, columnOffset] of [[0, 0], [0, 38], [38, 0]]) {
    for (let row = 0; row < 7; row++) for (let column = 0; column < 7; column++) assert.equal(code.isDark(row + rowOffset, column + columnOffset), finder[row][column] === '1');
  }
});

test('pairing QR renders exactly the matrix with a four-module quiet border', () => {
  const uri = pairingQRCode(url);
  assert.ok(uri.startsWith('data:image/svg+xml;charset=utf-8,'));
  const svg = decode(uri);
  assert.ok(svg.includes('viewBox="0 0 53 53"'));
  const paths = Array.from(svg.matchAll(/M([0-9]+),([0-9]+)h1v1h-1z/g), ([, x, y]) => [Number(x), Number(y)]);
  assert.ok(paths.length > 500);
  const cells = new Set(paths.map(([x, y]) => x + ',' + y));
  assert.equal(cells.size, paths.length);
  assert.ok(paths.every(([x, y]) => x >= 4 && y >= 4 && x < 49 && y < 49));
  const code = qrcode(0, 'M'); code.addData(url, 'Byte'); code.make();
  for (let row = 0; row < 45; row++) for (let column = 0; column < 45; column++) assert.equal(cells.has((column + 4) + ',' + (row + 4)), code.isDark(row, column));
  assert.ok(!svg.includes(url));
  assert.ok(!svg.includes('family-test'));
  assert.ok(!/<(?:script|image|foreignObject)|(?:href|onload|onclick)=|https:\/\//i.test(svg));
  assert.equal(pairingQRCode(url), uri);
});

test('pairing QR rejects other origins, paths and malformed secret data', () => {
  const invalid = [undefined, null, {}, '', 'not a URL', 'javascript:alert(1)',
    url.replace('https:', 'http:'), url.replace('reshiku96.github.io', 'example.test'),
    url.replace('/study-voice-lab/', '/other/'), url.replace('/#', '/?external=1#'),
    url.replace('https://', 'https://user:password@'),
    url.replace('family-test', '../secret'), url.replace('&key=', '&other='),
    url + '&duplicate=1', url.slice(0, -1), url + '<script>alert(1)</script>',
  ];
  for (const value of invalid) assert.throws(() => pairingQRCode(value));
});

test('the local QR bundle retains its pinned upstream identity and MIT license', async () => {
  const source = await readFile(new URL('../vendor/qrcode.mjs', import.meta.url), 'utf8');
  const license = await readFile(new URL('../vendor/qrcode-LICENSE.txt', import.meta.url), 'utf8');
  assert.ok(source.startsWith('// Vendored from kazuhikoarase/qrcode-generator commit 83b7e8fe3fddd3b0368dbafd6ce56995bd25e3c8'));
  assert.equal(createHash('sha256').update(source).digest('hex'), '1fa72b2b1286d0d624b6389e1a2a61ae935d27528dffa1fadb72f4981de02fab');
  assert.match(license, /Copyright \(c\) 2009 Kazuhiko Arase/);
  assert.match(license, /Permission is hereby granted/);
});
