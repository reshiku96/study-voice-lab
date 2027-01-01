import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { networkInterfaces } from 'node:os';

const files = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/speech-utils.js': ['speech-utils.js', 'text/javascript; charset=utf-8'],
  '/reader.js': ['reader.js', 'text/javascript; charset=utf-8'],
  '/storage.js': ['storage.js', 'text/javascript; charset=utf-8'],
  '/family-crypto.js': ['family-crypto.js', 'text/javascript; charset=utf-8'],
  '/family-sync.js': ['family-sync.js', 'text/javascript; charset=utf-8'],
  '/cloud-config.js': ['cloud-config.js', 'text/javascript; charset=utf-8'],
  '/cloud-sync.js': ['cloud-sync.js', 'text/javascript; charset=utf-8'],
  '/cloud-crypto.js': ['cloud-crypto.js', 'text/javascript; charset=utf-8'],
  '/text-normalization.js': ['text-normalization.js', 'text/javascript; charset=utf-8'],
  '/qr-code.js': ['qr-code.js', 'text/javascript; charset=utf-8'],
  '/vendor/qrcode.mjs': ['vendor/qrcode.mjs', 'text/javascript; charset=utf-8'],
  '/characters.svg': ['characters.svg', 'image/svg+xml'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/touch-icon.png': ['touch-icon.png', 'image/png'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
};
const host = process.env.STUDY_HOST || '0.0.0.0';
const port = Number(process.env.STUDY_PORT || 4173);
export const server = createServer(async (request, response) => {
  if (!['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const file = files[pathname];
  if (!file) {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('找不到頁面');
    return;
  }
  try {
    const body = await readFile(fileURLToPath(new URL(file[0], import.meta.url)));
    response.writeHead(200, {
      'Content-Type': file[1],
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(request.method === 'HEAD' ? undefined : body);
  } catch {
    response.writeHead(404).end('檔案尚未準備好');
  }
});
server.listen(port, host, () => {
  console.log(`電腦預覽：http://localhost:${port}`);
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        console.log(`同一 Wi-Fi 的 iPad 初步測試：http://${entry.address}:${port}`);
      }
    }
  }
  console.log('區域網絡 HTTP 僅供初測；正式離線測試請使用 GitHub Pages HTTPS。');
});
