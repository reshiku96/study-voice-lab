"""Return one stored GitHub credential to the parent over its loopback channel."""
import argparse
import http.client
import json
import os
from pathlib import Path
import re
import subprocess

OWNER = 'reshiku96'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', required=True, type=int)
    parser.add_argument('--nonce', required=True)
    args = parser.parse_args()
    if not 1 <= args.port <= 65535 or not re.fullmatch(r'[A-Za-z0-9_-]{43}', args.nonce):
        return 1
    payload = {'error': 'unavailable'}
    try:
        result = subprocess.run(
            ['git', '-c', 'credential.interactive=false', 'credential-manager', 'get', '--no-ui'],
            input=f'protocol=https\nhost=github.com\nusername={OWNER}\n\n'.encode('ascii'),
            capture_output=True, timeout=20, cwd=Path(__file__).resolve().parent,
            env=dict(os.environ, GIT_TERMINAL_PROMPT='0', GCM_INTERACTIVE='never'),
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        if result.returncode == 0 and len(result.stdout) <= 1024 * 1024:
            fields = dict(line.split(b'=', 1) for line in result.stdout.splitlines() if b'=' in line)
            token = fields.get(b'password', b'').decode('ascii')
            if fields.get(b'username') == OWNER.encode('ascii') and re.fullmatch(r'[!-~]{1,16384}', token):
                payload = {'username': OWNER, 'token': token}
    except (OSError, subprocess.SubprocessError, UnicodeError, ValueError):
        pass
    # Host and destination are fixed. Only the parent's ephemeral port varies.
    connection = http.client.HTTPConnection('127.0.0.1', args.port, timeout=4)
    try:
        connection.request('POST', '/credential', json.dumps(payload).encode('utf-8'),
                           {'Content-Type': 'application/json', 'X-Study-Nonce': args.nonce})
        response = connection.getresponse()
        response.read(1024)
        return 0 if response.status == 200 else 1
    except (OSError, http.client.HTTPException):
        return 1
    finally:
        connection.close()


if __name__ == '__main__':
    raise SystemExit(main())
