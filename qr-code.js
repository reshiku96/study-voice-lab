import { qrcode } from './vendor/qrcode.mjs';
import { parsePairingHash, validateFamilyKey } from './family-crypto.js';

/** The private link is encoded locally. Only numeric QR module paths enter SVG. */
export function pairingQRCode(value, { origin } = {}) {
  const invalid = () => new Error('未能產生配對二維碼，請使用電腦管理頁提供的完整連結。');
  if (typeof value !== 'string' || value.length > 1024) throw invalid();
  let url;
  try { url = new URL(value); } catch { throw invalid(); }
  if (url.search || url.username || url.password) throw invalid();
  if (origin !== undefined) {
    let expected;
    try { expected = new URL(origin); } catch { throw invalid(); }
    const local = expected.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(expected.hostname);
    if (expected.origin !== origin || (expected.protocol !== 'https:' && !local) || url.origin !== origin || url.pathname !== '/') throw invalid();
    const fields = new URLSearchParams(url.hash.slice(1));
    if ([...fields].length !== 3 || ['family', 'key', 'access'].some((name) => fields.getAll(name).length !== 1) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(fields.get('family') || '')) throw invalid();
    try { validateFamilyKey(fields.get('key')); validateFamilyKey(fields.get('access')); } catch { throw invalid(); }
  } else if (url.origin !== 'https://reshiku96.github.io' || url.pathname !== '/study-voice-lab/' || !parsePairingHash(url.hash)) throw invalid();
  const code = qrcode(0, 'M');
  code.addData(url.href, 'Byte');
  code.make();
  const count = code.getModuleCount();
  const extent = count + 8;
  const paths = [];
  for (let row = 0; row < count; row += 1) {
    for (let column = 0; column < count; column += 1) {
      if (code.isDark(row, column)) paths.push(`M${column + 4},${row + 4}h1v1h-1z`);
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${extent} ${extent}" width="280" height="280" shape-rendering="crispEdges"><rect width="${extent}" height="${extent}" fill="white"/><path d="${paths.join('')}" fill="black"/></svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}
