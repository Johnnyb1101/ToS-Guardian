import base64
import concurrent.futures
import hashlib
import hmac
import http.server
import json
import os
import pathlib
import secrets
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid

ARCHIVE_HASH = 'aea17d48af7c39e5090f14797731c6fdcefa5bc5de20a6c20bbb30ab7129fb08'
MANIFEST = 'sha256:03ea83c81a47b1f85df69fa2b194445d4854ec6a6c319c5387833521baf28deb'
COMMIT = '6b818e7a13f0f8575d20bc4a5df9b01521c90edf'
send_lock = threading.Lock()


def send(message):
    with send_lock:
        print(json.dumps(message), flush=True)


def command(*args):
    subprocess.run(args, check=True, stdout=subprocess.DEVNULL)


def unpack(archive, umoci, temp):
    layout = temp / 'layout'
    layout.mkdir()
    with archive.open('rb') as source:
        assert hashlib.file_digest(source, 'sha256').hexdigest() == ARCHIVE_HASH
        source.seek(0)
        with tarfile.open(fileobj=source) as tar:
            tar.extractall(layout, filter='data')
    index_file = layout / 'index.json'
    index = json.loads(index_file.read_bytes())
    manifest = next(item for item in index['manifests'] if item['digest'] == MANIFEST)
    manifest.setdefault('annotations', {})['org.opencontainers.image.ref.name'] = 'candidate'
    index['manifests'] = [manifest]
    index_file.write_text(json.dumps(index))
    bundle = temp / 'bundle'
    command(umoci, 'unpack', '--image', str(layout) + ':candidate', bundle)
    return bundle


def run(archive, umoci, runc, temp):
    assert os.geteuid() == 0
    command('mount', '--make-rprivate', '/')
    command('ip', 'link', 'set', 'lo', 'up')
    interfaces = [line.split(':')[0].strip() for line in pathlib.Path('/proc/net/dev').read_text().splitlines()[2:]]
    assert interfaces == ['lo'] and not subprocess.check_output(['ip', 'route', 'show']).strip()
    settings = json.loads(sys.stdin.readline())
    bundle = unpack(archive, umoci, temp)
    config_file = bundle / 'config.json'
    config = json.loads(config_file.read_bytes())
    assert config['process']['cwd'] == '/app'
    sdk = json.loads((bundle / 'rootfs/app/node_modules/@supabase/supabase-js/package.json').read_bytes())
    assert sdk['version'] == '2.119.0'
    identity = {'archiveSha256': ARCHIVE_HASH, 'manifestDigest': MANIFEST, 'commit': COMMIT,
                'supabaseJs': sdk['version'], 'interfaces': interfaces}
    replies = {}

    class Relay(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            ident = uuid.uuid4().hex
            future = concurrent.futures.Future()
            replies[ident] = future
            try:
                headers = {name: self.headers[name] for name in [
                    'apikey', 'authorization', 'accept', 'accept-profile', 'content-profile', 'x-client-info'
                ] if name in self.headers}
                send({'kind': 'relay', 'id': ident, 'path': self.path, 'headers': headers})
                response = future.result(timeout=15)
                payload = base64.b64decode(response['bytes'])
                self.send_response(response['status'])
                if response['contentType']:
                    self.send_header('Content-Type', response['contentType'])
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
            finally:
                replies.pop(ident)

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Relay)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    proxy_port = 18483
    receipt_secret = secrets.token_urlsafe(32)
    environment = settings['environment']
    env = dict(value.split('=', 1) for value in config['process']['env'])
    assert not any(any(marker in name for marker in ['SECRET', 'TOKEN', 'PASSWORD', 'CREDENTIAL', 'API_KEY'])
                   for name in env)
    env.update(PORT=str(proxy_port), SUPABASE_URL=f'http://127.0.0.1:{server.server_port}',
               SUPABASE_SECRET_KEY=settings['apiKey'], RELEASE_ENVIRONMENT=environment,
               RELEASE_CLIENT_POLICY_HASH=settings['clientPolicyHash'], SHARED_CACHE_DISABLED='1',
               CACHE_RECEIPT_SECRET=receipt_secret, NPM_CONFIG_CACHE='/tmp/npm-cache')
    config['process'].update(env=[f'{key}={value}' for key, value in env.items()],
                             terminal=False, noNewPrivileges=True)
    config['root']['readonly'] = True
    config['linux']['namespaces'] = [ns for ns in config['linux']['namespaces'] if ns['type'] != 'network']
    if not any(mount['destination'] == '/tmp' for mount in config['mounts']):
        config['mounts'].append({'destination': '/tmp', 'type': 'tmpfs', 'source': 'tmpfs',
                                 'options': ['nosuid', 'nodev', 'mode=1777', 'size=32m']})
    config_file.write_text(json.dumps(config))
    runtime = [runc, '--root', temp / 'runc-state']
    name = 'pinned-session-' + uuid.uuid4().hex[:12]
    log_path = temp / 'proxy.log'

    def request_session(message):
        started = time.time_ns() // 1_000_000
        request = urllib.request.Request(f'http://127.0.0.1:{proxy_port}/learning/session',
                                         json.dumps(message['body']).encode(),
                                         {'Content-Type': 'application/json'})
        try:
            response = urllib.request.urlopen(request, timeout=18)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            body = json.loads(response.read(16384))
            claims = None
            if 'releaseToken' in body:
                encoded, signature = body.pop('releaseToken').split('.')
                mac = hmac.digest(receipt_secret.encode(),
                                  f'tos-guardian:release-session:v2:{environment}:{encoded}'.encode(), 'sha256')
                assert hmac.compare_digest(base64.urlsafe_b64encode(mac).decode().rstrip('='), signature)
                claims = json.loads(base64.urlsafe_b64decode(encoded + '=' * (-len(encoded) % 4)))
                assert started + 3_600_000 <= claims['exp'] <= time.time_ns() // 1_000_000 + 3_600_000
            send({'kind': 'result', 'id': message['id'],
                  'response': {'status': response.status, 'body': body, 'tokenClaims': claims}})

    with log_path.open('wb') as log:
        process = subprocess.Popen(runtime + ['run', '--bundle', bundle, name], stdin=subprocess.DEVNULL,
                                   stdout=log, stderr=log)
        try:
            for _ in range(150):
                if process.poll() is not None:
                    raise RuntimeError(log_path.read_text()[-2000:])
                try:
                    with socket.create_connection(('127.0.0.1', proxy_port), 0.1):
                        break
                except OSError:
                    time.sleep(0.1)
            else:
                raise RuntimeError('Pinned runtime did not start')
            send({'kind': 'ready', 'identity': identity})
            executor = concurrent.futures.ThreadPoolExecutor(max_workers=1)
            for line in sys.stdin:
                message = json.loads(line)
                if message['kind'] == 'relayResult':
                    replies[message['id']].set_result(message)
                else:
                    assert message['kind'] == 'request'
                    future = executor.submit(request_session, message)
                    future.add_done_callback(lambda done, ident=message['id']: report_error(done, ident))
            executor.shutdown(wait=True)
        finally:
            subprocess.run(runtime + ['kill', name, 'KILL'], capture_output=True)
            process.wait(timeout=8)
            subprocess.run(runtime + ['delete', '--force', name], capture_output=True)
            server.shutdown()
            server.server_close()


def report_error(future, ident):
    if future.exception() is not None:
        send({'kind': 'requestError', 'id': ident, 'error': f'Pinned session request failed: {future.exception()!r}'})


with tempfile.TemporaryDirectory(prefix='pinned-session-') as directory:
    archive, umoci, runc = map(pathlib.Path, sys.argv[1:])
    run(archive, umoci, runc, pathlib.Path(directory))
