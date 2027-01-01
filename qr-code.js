import { qrcode } from './vendor/qrcode.mjs';
import { parsePairingHash } from './family-crypto.js';

/** The private link is encoded locally. Only numeric QR module paths enter SVG. */
export function pairingQRCode(value) {
  const invalid = () => new Error('未能產生配對二維碼，請使用電腦管理頁提供的完整連結。');
  if (typeof value !== 'string' || value.length > 1024) throw invalid();
  let url;
  try { url = new URL(value); } catch { throw invalid(); }
  if (url.origin !== 'https://reshiku96.github.io' || url.pathname !== '/study-voice-lab/' || url.search || url.username || url.password || !parsePairingHash(url.hash)) throw invalid();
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
