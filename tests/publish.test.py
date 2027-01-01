"""Offline release tests. These tests never use credentials or contact GitHub."""
import base64
from contextlib import ExitStack, redirect_stdout
import importlib.util
import io
import posixpath
from pathlib import Path
import re
import unittest
from unittest import mock


PROJECT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('reading_app_publisher', PROJECT / 'publish.py')
publisher = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(publisher)
PNG_HEADER = b'\x89PNG\r\n\x1a\n'


class MemoryPath:
    """The small Path interface used by prepare, backed entirely by bytes."""
    def __init__(self, files, name=''):
        self.files = files
        self.name = name

    def __truediv__(self, name):
        return MemoryPath(self.files, name)

    def is_file(self):
        return self.name in self.files

    def resolve(self):
        return self

    def read_bytes(self):
        return self.files[self.name]

    def write_bytes(self, content):
        self.files[self.name] = content
        return len(content)

    def unlink(self):
        del self.files[self.name]


class ReleaseFixture(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = MemoryPath({})
        for name in publisher.FILES:
            if name == '.nojekyll':
                content = b''
            elif name == 'sw.js':
                content = b'const CACHE_NAMESPACE = "study-voice-lab-v123";\n// worker body\n'
            elif name in publisher.BINARY_FILES:
                content = PNG_HEADER + bytes([0, 255, 128]) + name.encode('ascii')
            else:
                content = ('閱讀書架 ' + name).encode('utf-8')
            (self.root / name).write_bytes(content)
        self.stack.enter_context(mock.patch.object(publisher, 'ROOT', self.root))
        self.network = self.stack.enter_context(mock.patch.object(
            publisher.http.client, 'HTTPSConnection',
            side_effect=AssertionError('Release tests must never access the network')))
        self.subprocess = self.stack.enter_context(mock.patch.object(
            publisher.subprocess, 'run',
            side_effect=AssertionError('Release tests must never request credentials or spawn commands')))

    def tearDown(self):
        self.network.assert_not_called()
        self.subprocess.assert_not_called()


class PrepareTests(ReleaseFixture):
    def test_release_manifest_covers_every_browser_module_import(self):
        pending = ['app.js']
        inspected = set()
        while pending:
            name = pending.pop()
            if name in inspected:
                continue
            inspected.add(name)
            self.assertIn(name, publisher.FILES, 'Missing browser module ' + name)
            source = (PROJECT / name).read_text(encoding='utf-8')
            for dependency in re.findall(r'''(?:import|export)\s[^;]*?from\s*['"](\.[^'"]+)['"]''', source):
                pending.append(posixpath.normpath(posixpath.join(posixpath.dirname(name), dependency)))
        self.assertTrue({'cloud-config.js', 'cloud-sync.js', 'cloud-crypto.js'}.issubset(inspected))
        self.assertIn('CLOUD_ENABLED = false', (PROJECT / 'cloud-config.js').read_text(encoding='utf-8'))

    def test_release_manifest_contains_reader_and_all_artwork(self):
        required = {'reader.js', 'storage.js', 'characters.svg', 'touch-icon.png',
                    'icon-192.png', 'icon-512.png', 'family-crypto.js',
                    'family-sync.js', 'cloud-config.js', 'cloud-sync.js', 'cloud-crypto.js',
                    'text-normalization.js', 'qr-code.js', 'vendor/qrcode.mjs'}
        self.assertTrue(required.issubset(publisher.FILES))
        self.assertEqual(set(publisher.BINARY_FILES),
                         {'touch-icon.png', 'icon-192.png', 'icon-512.png'})
        self.assertEqual(len(publisher.FILES), len(set(publisher.FILES)))

    def test_repository_includes_maintenance_sources_without_private_artifacts(self):
        required = {'README.md', 'PLAN.md', 'package.json', 'server.mjs', 'manager-server.mjs', '管理課文.cmd', 'publish.py',
                    '.gitignore', 'tests/app.test.mjs', 'tests/app-runtime.test.mjs',
                    'tests/reader.test.mjs', 'tests/storage.test.mjs',
                    'tests/speech-utils.test.mjs', 'tests/sw.test.mjs',
                    'tests/family-crypto.test.mjs', 'tests/family-sync.test.mjs',
                    'tests/manager-server.test.mjs', 'tests/text-normalization.test.mjs',
                    'vendor/qrcode-LICENSE.txt', 'tests/qr-code.test.mjs',
                    'build-cloud.mjs', 'cloud-worker.mjs', 'cloud-schema.sql', 'wrangler.jsonc',
                    'tests/cloud-storage.test.mjs', 'tests/cloud-sync.test.mjs', 'tests/cloud-worker.test.mjs', 'tests/build-cloud.test.mjs', 'tests/server.test.mjs',
                    'tests/publish.test.py'}
        self.assertTrue(required.issubset(publisher.FILES))
        self.assertNotIn('.pages-head', publisher.FILES)
        for name in ['.family-sync.json', '.family-sync.lock', 'family-library.json', '.cloud-family.json', '.cloud-family-private.json',
                     '.dev.vars', '.env', '.wrangler', 'cloud-dist']:
            self.assertNotIn(name, publisher.FILES)
        for name in publisher.FILES:
            self.assertNotIn('test-results', name)
            self.assertNotIn('backup', name.lower())
            if 'qr' in name.lower():
                self.assertIn(name, {'qr-code.js', 'vendor/qrcode.mjs', 'vendor/qrcode-LICENSE.txt', 'tests/qr-code.test.mjs'})
            self.assertNotIn('mimo', name.lower())
            self.assertNotIn('.tmp-', name.lower())
        worker = (PROJECT / 'sw.js').read_text(encoding='utf-8')
        for name in required:
            self.assertNotIn('"' + name + '"', worker,
                             'Maintenance sources must stay outside the offline shell')

    def test_prepare_is_deterministic_and_preserves_original_bytes(self):
        original_worker = (self.root / 'sw.js').read_bytes()
        files, version = publisher.prepare()
        self.assertEqual((files, version), publisher.prepare())
        self.assertTrue(version.isdecimal())
        self.assertTrue(all(isinstance(content, bytes) for content in files.values()))
        self.assertIn(('study-voice-lab-v' + version).encode('ascii'), files['sw.js'])
        self.assertEqual((self.root / 'sw.js').read_bytes(), original_worker)
        for name in publisher.BINARY_FILES:
            self.assertEqual(files[name], (self.root / name).read_bytes())
            self.assertTrue(files[name].startswith(PNG_HEADER))

    def test_prepare_ignores_private_family_config_and_locally_staged_data(self):
        original = publisher.prepare()
        (self.root / '.family-sync.json').write_bytes(b'PRIVATE FAMILY KEY MUST STAY LOCAL')
        (self.root / '.family-sync.json.tmp-private').write_bytes(b'PRIVATE TEMPORARY KEY')
        (self.root / '.family-sync.lock').write_bytes(b'private lock metadata')
        (self.root / 'family-library.json').write_bytes(b'not source-release data')
        (self.root / '.cloud-family.json').write_bytes(b'PRIVATE CLOUD FAMILY KEY')
        (self.root / '.cloud-family-private.json').write_bytes(b'PRIVATE CLOUD FAMILY LINK')
        (self.root / '.dev.vars').write_bytes(b'PRIVATE CLOUDFLARE SECRET')
        self.assertEqual(publisher.prepare(), original)
        self.assertFalse(any(b'PRIVATE' in content for content in original[0].values()))

    def test_generated_cache_version_does_not_change_its_own_digest(self):
        files, version = publisher.prepare()
        (self.root / 'sw.js').write_bytes(files['sw.js'])
        self.assertEqual(publisher.prepare(), (files, version))
        (self.root / 'sw.js').write_bytes(
            files['sw.js'].replace(version.encode('ascii'), b'99999999999999999999'))
        self.assertEqual(publisher.prepare(), (files, version))

    def test_binary_and_worker_changes_each_update_cache_version(self):
        _, original = publisher.prepare()
        icon = self.root / 'icon-192.png'
        icon.write_bytes(icon.read_bytes() + b'\x00\xff')
        _, changed_icon = publisher.prepare()
        self.assertNotEqual(original, changed_icon)
        worker = self.root / 'sw.js'
        worker.write_bytes(worker.read_bytes() + b'// changed worker\n')
        self.assertNotEqual(changed_icon, publisher.prepare()[1])

    def test_missing_required_resource_rejects_release(self):
        (self.root / 'storage.js').unlink()
        with self.assertRaisesRegex(SystemExit, 'regular local file: storage.js'):
            publisher.prepare()

    def test_invalid_nojekyll_and_cache_version_reject_release(self):
        (self.root / '.nojekyll').write_bytes(b'unexpected content')
        with self.assertRaisesRegex(SystemExit, 'Check .nojekyll'):
            publisher.prepare()
        (self.root / '.nojekyll').write_bytes(b'')
        (self.root / 'sw.js').write_bytes(b'// missing cache namespace')
        with self.assertRaisesRegex(SystemExit, 'service worker version field'):
            publisher.prepare()


class PublishTests(ReleaseFixture):
    def setUp(self):
        super().setUp()
        self.files, _ = publisher.prepare()
        self.head = 'a' * 40
        self.base = 'b' * 40
        self.tree = 'c' * 40
        self.commit = 'd' * 40
        self.pages_source = dict(publisher.SOURCE)
        self.calls = []
        self.blobs = {}
        self.last_release = mock.Mock()
        self.last_release.exists.return_value = True
        self.last_release.read_text.return_value = self.head + '\n'
        self.stack.enter_context(mock.patch.object(publisher, 'LAST_RELEASE', self.last_release))
        self.stack.enter_context(mock.patch.object(publisher, 'github_client', return_value=self.github))
        self.stack.enter_context(redirect_stdout(io.StringIO()))

    def github(self, path, method='GET', data=None):
        self.calls.append((path, method, data))
        if path == publisher.TARGET:
            return {'full_name': publisher.REPO, 'permissions': {'push': True},
                    'default_branch': 'main', 'has_pages': True, 'owner': {'id': 123}}
        if path.endswith('/pages') and method == 'GET':
            return {'source': self.pages_source, 'status': 'built',
                    'html_url': 'https://example.invalid/reading/'}
        if path.endswith('/commits/main') and method == 'GET':
            return {'sha': self.head, 'commit': {'tree': {'sha': self.base}}}
        if path.endswith('/git/blobs') and method == 'POST':
            self.assertEqual(data['encoding'], 'base64')
            content = base64.b64decode(data['content'], validate=True)
            blob_id = f'{len(self.blobs) + 1:040d}'
            self.blobs[blob_id] = content
            return {'sha': blob_id}
        if path.endswith('/git/trees') and method == 'POST':
            return {'sha': self.tree}
        if path.endswith('/git/commits') and method == 'POST':
            return {'sha': self.commit}
        if path.endswith('/git/refs/heads/main') and method == 'PATCH':
            return {'object': {'sha': self.commit}}
        self.fail(f'Unexpected mock GitHub request {method} {path}')

    def release(self):
        publisher.publish(self.files, 'Test the reading library release')

    def test_binary_blobs_round_trip_and_text_tree_content_stays_utf8(self):
        self.release()
        self.assertCountEqual(self.blobs.values(),
                              [self.files[name] for name in publisher.BINARY_FILES])
        tree_calls = [data for path, method, data in self.calls
                      if path.endswith('/git/trees') and method == 'POST']
        self.assertEqual(len(tree_calls), 1)
        self.assertEqual(tree_calls[0]['base_tree'], self.base)
        entries = {entry['path']: entry for entry in tree_calls[0]['tree']}
        self.assertEqual(set(entries), set(publisher.FILES))
        for name, entry in entries.items():
            self.assertEqual(entry['mode'], '100644')
            self.assertEqual(entry['type'], 'blob')
            if name in publisher.BINARY_FILES:
                self.assertNotIn('content', entry)
                self.assertEqual(self.blobs[entry['sha']], self.files[name])
            else:
                self.assertNotIn('sha', entry)
                self.assertEqual(entry['content'].encode('utf-8'), self.files[name])

    def test_release_keeps_parent_history_and_updates_head_without_force(self):
        self.release()
        commit_data = next(data for path, _, data in self.calls
                           if path.endswith('/git/commits'))
        self.assertEqual(commit_data['parents'], [self.head])
        self.assertEqual(commit_data['tree'], self.tree)
        self.assertEqual(commit_data['message'], 'Test the reading library release')
        update_data = next(data for path, _, data in self.calls
                           if path.endswith('/git/refs/heads/main'))
        self.assertEqual(update_data, {'sha': self.commit, 'force': False})
        self.last_release.write_text.assert_called_once_with(
            self.commit + '\n', encoding='ascii')

    def test_source_release_preserves_remote_family_payload_through_base_tree(self):
        self.release()
        tree = next(data for path, method, data in self.calls
                    if path.endswith('/git/trees') and method == 'POST')
        self.assertEqual(tree['base_tree'], self.base)
        self.assertNotIn('family-library.json', {entry['path'] for entry in tree['tree']})
        self.assertFalse(any(entry.get('sha', True) is None for entry in tree['tree']))
        self.assertFalse(any('family-sync.json' in entry['path'] for entry in tree['tree']))

    def test_unexpected_remote_head_rejects_before_any_write(self):
        self.last_release.read_text.return_value = 'e' * 40
        with self.assertRaisesRegex(SystemExit, 'Remote main changed'):
            self.release()
        self.assertTrue(all(method == 'GET' for _, method, _ in self.calls))
        self.last_release.write_text.assert_not_called()

    def test_changed_pages_source_rejects_before_any_write(self):
        self.pages_source = {'branch': 'another-branch', 'path': '/docs'}
        with self.assertRaisesRegex(SystemExit, 'Pages source changed'):
            self.release()
        self.assertTrue(all(method == 'GET' for _, method, _ in self.calls))
        self.last_release.write_text.assert_not_called()

    def test_unchanged_tree_does_not_create_commit_or_update_head(self):
        self.tree = self.base
        self.release()
        self.assertFalse(any(path.endswith('/git/commits') or
                             path.endswith('/git/refs/heads/main')
                             for path, _, _ in self.calls))
        self.last_release.write_text.assert_not_called()


if __name__ == '__main__':
    unittest.main(verbosity=2)
