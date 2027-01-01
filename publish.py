"""Test locally. Add --publish to release the static app to GitHub Pages."""
import argparse
import base64
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parent
OWNER = 'reshiku96'
REPO = f'{OWNER}/study-voice-lab'
TARGET = f'/repos/{REPO}'
SOURCE = {'branch': 'main', 'path': '/'}
FILES = ('index.html', 'app.js', 'styles.css', 'speech-utils.js', 'reader.js', 'storage.js',
         'family-crypto.js', 'family-sync.js', 'cloud-config.js', 'cloud-sync.js', 'cloud-crypto.js', 'text-normalization.js',
         'qr-code.js', 'vendor/qrcode.mjs', 'vendor/qrcode-LICENSE.txt',
         'characters.svg', 'manifest.webmanifest', 'icon.svg', 'touch-icon.png',
         'icon-192.png', 'icon-512.png', 'sw.js', '.nojekyll',
         'README.md', 'PLAN.md', 'package.json', 'server.mjs', 'manager-server.mjs', 'manager-credential.py',
         '管理課文.cmd', 'publish.py', '.gitignore', 'build-cloud.mjs', 'cloud-worker.mjs', 'cloud-schema.sql', 'wrangler.jsonc',
         'tests/app.test.mjs', 'tests/app-runtime.test.mjs', 'tests/reader.test.mjs',
         'tests/storage.test.mjs', 'tests/speech-utils.test.mjs', 'tests/sw.test.mjs',
         'tests/family-crypto.test.mjs', 'tests/family-sync.test.mjs',
         'tests/manager-server.test.mjs', 'tests/text-normalization.test.mjs',
         'tests/qr-code.test.mjs',
         'tests/cloud-storage.test.mjs', 'tests/cloud-sync.test.mjs', 'tests/cloud-worker.test.mjs', 'tests/build-cloud.test.mjs', 'tests/server.test.mjs',
         'tests/publish.test.py')
BINARY_FILES = frozenset(('touch-icon.png', 'icon-192.png', 'icon-512.png'))
LAST_RELEASE = ROOT / '.pages-head'
INITIAL_HEAD = '04e06637afe8f77597462eef39c2b38352098b6e'
VERSION = re.compile(r'(?<=const CACHE_NAMESPACE = "study-voice-lab-v)\d+(?=";)')


def prepare():
    files = {}
    for name in FILES:
        path = ROOT / name
        if not path.is_file() or path.resolve() != path:
            raise SystemExit(f'Expected a regular local file: {name}')
        files[name] = path.read_bytes()
    worker = files['sw.js'].decode('utf-8')
    if files['.nojekyll'] or len(VERSION.findall(worker)) != 1:
        raise SystemExit('Check .nojekyll and the service worker version field.')
    # Include worker-only changes without hashing the generated version itself.
    files['sw.js'] = VERSION.sub('0', worker).encode('utf-8')
    digest = hashlib.sha256()
    for name, content in sorted(files.items()):
        encoded_name = name.encode('utf-8')
        digest.update(len(encoded_name).to_bytes(4, 'big'))
        digest.update(encoded_name)
        digest.update(len(content).to_bytes(8, 'big'))
        digest.update(content)
    version = str(int.from_bytes(digest.digest()[:8], 'big'))
    files['sw.js'] = VERSION.sub(version, worker).encode('utf-8')
    return files, version


def github_client():
    # Credentials stay in memory and are sent only to the official GitHub API.
    result = subprocess.run(
        ['git', '-c', 'credential.interactive=false', 'credential-manager', 'get', '--no-ui'],
        input=f'protocol=https\nhost=github.com\nusername={OWNER}\n\n'.encode(),
        capture_output=True, timeout=25, cwd=ROOT,
        env=dict(os.environ, GIT_TERMINAL_PROMPT='0', GCM_INTERACTIVE='never'))
    login = dict(line.split(b'=', 1) for line in result.stdout.splitlines() if b'=' in line)
    if result.returncode or login.get(b'username') != OWNER.encode() or not login.get(b'password'):
        raise SystemExit('The project account is unavailable in Git Credential Manager.')

    def request(path, method='GET', data=None):
        conn = http.client.HTTPSConnection('api.github.com', timeout=30)
        try:
            conn.request(method, path, json.dumps(data).encode() if data is not None else None,
                         {'User-Agent': 'study-voice-lab-publisher', 'Accept': 'application/vnd.github+json',
                          'Content-Type': 'application/json', 'Authorization': b'Bearer ' + login[b'password']})
            response = conn.getresponse()
            if not 200 <= response.status < 300:
                raise SystemExit(f'GitHub {method} {path} failed (HTTP {response.status}). Check before retrying.')
            return json.loads(response.read() or b'{}')
        finally:
            conn.close()

    if request('/user')['login'] != OWNER:
        raise SystemExit('Unexpected GitHub account.')
    return request


def publish(files, message):
    gh = github_client()
    details = gh(TARGET)
    if details['full_name'] != REPO or not details['permissions']['push'] or details['default_branch'] != 'main':
        raise SystemExit('Check repository, branch and write access.')
    if details['has_pages'] and gh(TARGET + '/pages').get('source') != SOURCE:
        raise SystemExit('Pages source changed. Check it before releasing.')
    latest = gh(TARGET + '/commits/main')
    head = latest['sha']
    expected = LAST_RELEASE.read_text().strip() if LAST_RELEASE.exists() else INITIAL_HEAD
    if head != expected:
        raise SystemExit(f'Remote main changed to {head}. Review it before publishing.')
    base = latest['commit']['tree']['sha']
    entries = []
    for name in FILES:
        entry = {'path': name, 'mode': '100644', 'type': 'blob'}
        if name in BINARY_FILES:
            blob = gh(TARGET + '/git/blobs', 'POST', {
                'content': base64.b64encode(files[name]).decode('ascii'), 'encoding': 'base64'})
            entry['sha'] = blob['sha']
        else:
            entry['content'] = files[name].decode('utf-8')
        entries.append(entry)
    # Keep the current remote tree so a source release preserves the separately
    # published encrypted family-library.json. Local family settings are never
    # read, uploaded, or used to replace that remote data file.
    tree = gh(TARGET + '/git/trees', 'POST', {'base_tree': base, 'tree': entries})
    if tree['sha'] != base:
        identity = {'name': OWNER, 'email': f"{details['owner']['id']}+{OWNER}@users.noreply.github.com"}
        commit = gh(TARGET + '/git/commits', 'POST', {'message': message, 'tree': tree['sha'],
                    'parents': [head], 'author': identity, 'committer': identity})
        updated = gh(TARGET + '/git/refs/heads/main', 'PATCH', {'sha': commit['sha'], 'force': False})
        head = updated['object']['sha']
        LAST_RELEASE.write_text(head + '\n', encoding='ascii')
        print('Published commit', head, flush=True)
    else:
        print('Already up to date:', head)
    if not details['has_pages']:
        gh(TARGET + '/pages', 'POST', {'source': SOURCE, 'build_type': 'legacy'})
    site = gh(TARGET + '/pages')
    print('GitHub Pages:', site.get('html_url'), site.get('status'), site.get('source'))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--publish', action='store_true', help='Update main and enable Pages if needed.')
    parser.add_argument('--message', default='Update the iPad reading library')
    args = parser.parse_args()
    files, version = prepare()
    worker = ROOT / 'sw.js'
    if args.publish and worker.read_bytes() != files['sw.js']:
        worker.write_bytes(files['sw.js'])
    print('Release files:', ', '.join(FILES), '\nCache version:', version, flush=True)
    subprocess.run(['node', '--test', '--test-isolation=none', 'tests/*.test.mjs'], cwd=ROOT, check=True)
    if args.publish:
        if files != prepare()[0] or worker.read_bytes() != files['sw.js']:
            raise SystemExit('Files changed during tests. Test again.')
        publish(files, args.message)


if __name__ == '__main__':
    main()
