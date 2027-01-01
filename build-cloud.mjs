import { readFile, writeFile, mkdir, lstat, readdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

// Only this list can enter the public Cloudflare assets directory.
export const CLOUD_ASSETS = Object.freeze([
  'index.html', 'app.js', 'styles.css', 'speech-utils.js', 'reader.js', 'storage.js',
  'family-crypto.js', 'family-sync.js', 'cloud-config.js', 'cloud-sync.js', 'cloud-crypto.js',
  'text-normalization.js', 'qr-code.js', 'vendor/qrcode.mjs', 'vendor/qrcode-LICENSE.txt', 'characters.svg',
  'manifest.webmanifest', 'icon.svg', 'touch-icon.png', 'icon-192.png', 'icon-512.png', 'sw.js',
]);
const root = dirname(fileURLToPath(import.meta.url));
const workerVersion = /(?<=^const CACHE_NAMESPACE = "study-voice-lab-v)\d+(?=";$)/gm;

async function regularDirectory(path) {
  if (!(await lstat(path)).isDirectory()) throw new Error('Expected a regular public assets directory.');
}

export async function prepareCloud(source = root) {
  await regularDirectory(source);
  const files = new Map();
  for (const name of CLOUD_ASSETS) {
    const path = resolve(source, name);
    if (dirname(path) !== resolve(source)) await regularDirectory(dirname(path));
    if (!(await lstat(path)).isFile()) throw new Error('Expected a regular public asset ' + name);
    files.set(name, await readFile(path));
  }
  files.set('cloud-config.js', Buffer.from('export const CLOUD_ENABLED = true;\n'));
  const worker = files.get('sw.js').toString('utf8');
  if ([...worker.matchAll(workerVersion)].length !== 1) throw new Error('The service worker must have one numeric cache version.');
  files.set('sw.js', Buffer.from(worker.replace(workerVersion, '0')));
  const hash = createHash('sha256');
  for (const [name, data] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    hash.update(name).update('\0').update(String(data.length)).update('\0').update(data);
  }
  const version = hash.digest().readBigUInt64BE().toString();
  files.set('sw.js', Buffer.from(worker.replace(workerVersion, version)));
  return { files, version };
}

export async function buildCloud(source = root) {
  const output = resolve(source, 'cloud-dist');
  const { files, version } = await prepareCloud(source);
  // A dedicated explicit directory prevents credentials or backups being served.
  await mkdir(output, { recursive: true });
  await regularDirectory(output);
  const allowed = new Set([...files.keys(), '.assetsignore']);
  // Refuse stale or linked files before overwriting anything. The allowlist is
  // enforced on disk as well as in Wrangler's upload exclusions.
  async function checkOutput(directory, prefix = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory() && [...allowed].some((file) => file.startsWith(name + '/'))) await checkOutput(resolve(directory, entry.name), name + '/');
      else if (!entry.isFile() || !allowed.has(name)) throw new Error('Unexpected file in the public assets directory. Move it outside cloud-dist before building.');
    }
  }
  await checkOutput(output);
  for (const [name, data] of files) {
    const destination = resolve(output, name);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, data);
  }
  await writeFile(resolve(output, '.assetsignore'), '*\n!vendor/\n' + [...files.keys()].map((name) => '!' + name).join('\n') + '\n');
  return { output, version, count: files.size };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await buildCloud()));
}
