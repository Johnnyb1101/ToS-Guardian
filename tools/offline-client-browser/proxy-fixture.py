"""Run the retained proxy image with loopback-only fixture dependencies in WSL."""

import base64
import hashlib
import http.server
import json
import os
import pathlib
import secrets
import socket
import ssl
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid


SCOPE = 'offlinefixture'
PROVIDER = {
    'anthropic': ('api.anthropic.com', '/v1/messages', 'claude-sonnet-4-6'),
    'openai': ('api.openai.com', '/v1/chat/completions', 'gpt-4o-mini'),
}
LOCK = threading.Lock()


def wire(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()


def emit(value):
    with LOCK:
        sys.stdout.buffer.write(wire(value) + b'\n')
        sys.stdout.buffer.flush()


def command(*args):
    subprocess.run(args, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def sha(value):
    return hashlib.sha256(value).hexdigest()


def provider_response(provider, model, index, text, incomplete):
    if provider == 'anthropic':
        stop = 'max_tokens' if incomplete else 'end_turn'
        return stop, {
            'id': 'msg_offline_' + str(index), 'type': 'message', 'role': 'assistant', 'model': model,
            'content': [{'type': 'text', 'text': text}], 'stop_reason': stop, 'stop_sequence': None,
            'usage': {'input_tokens': 25, 'output_tokens': 12, 'cache_read_input_tokens': 3,
                      'cache_creation_input_tokens': 2},
        }
    stop = 'length' if incomplete else 'stop'
    return stop, {
        'id': 'chatcmpl-offline-' + str(index), 'object': 'chat.completion', 'created': 0, 'model': model,
        'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': text}, 'finish_reason': stop}],
        'usage': {'prompt_tokens': 28, 'completion_tokens': 12, 'total_tokens': 40,
                  'prompt_tokens_details': {'cached_tokens': 3}},
    }


def run(temp):
    command('mount', '--make-rprivate', '/')
    command('ip', 'link', 'set', 'lo', 'up')
    interfaces = sorted(line.split(':')[0].strip() for line in pathlib.Path('/proc/net/dev').read_text().splitlines()[2:])
    assert interfaces == ['lo']
    assert not subprocess.check_output(['ip', 'route', 'show']).strip()
    assert not subprocess.check_output(['ip', '-6', 'route', 'show', 'default']).strip()

    init = json.loads(sys.stdin.buffer.readline())
    assert init['kind'] == 'init'
    archive, umoci, runc = map(pathlib.Path, sys.argv[1:])
    for program in (umoci, runc):
        assert program.is_absolute() and program.is_file()
    fixture_key = secrets.token_urlsafe(32)
    provider_keys = {provider: secrets.token_urlsafe(32) for provider in PROVIDER}
    layout = temp / 'layout'
    layout.mkdir()
    with archive.open('rb') as src:
        measured = hashlib.file_digest(src, 'sha256').hexdigest()
        assert measured == init['archiveSha256']
        src.seek(0)
        with tarfile.open(fileobj=src, mode='r:') as tar:
            tar.extractall(layout, filter='data')
    idx = json.loads((layout / 'index.json').read_bytes())
    manifest = next(m for m in idx['manifests'] if m['digest'] == init['manifestDigest'])
    manifest.setdefault('annotations', {})['org.opencontainers.image.ref.name'] = 'candidate'
    idx['manifests'] = [manifest]
    (layout / 'index.json').write_bytes(wire(idx))
    bundle = temp / 'bundle'
    command(umoci, 'unpack', '--image', str(layout) + ':candidate', bundle)
    data = json.loads((bundle / 'config.json').read_bytes())
    assert data['process']['cwd'] == '/app'
    command('openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
            '-subj', '/CN=offline-fixture',
            '-addext', 'subjectAltName=DNS:api.anthropic.com,DNS:api.openai.com',
            '-keyout', temp / 'server.key', '-out', temp / 'fixture.crt')
    (temp / 'hosts').write_text('127.0.0.1 localhost api.anthropic.com api.openai.com\n')
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(temp / 'fixture.crt', temp / 'server.key')
    state = {'scenario': None, 'calls': [], 'databaseReads': []}

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def output(self, status, content):
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(content)))
            self.end_headers()
            self.wfile.write(content)

        def do_GET(self):
            if self.server.server_port == 443 or self.headers.get('apikey') != fixture_key:
                return self.output(403, b'{}')
            url = urllib.parse.urlsplit(self.path)
            query = urllib.parse.parse_qs(url.query)
            scenario = state['scenario']
            release = init['baseline'] if scenario['name'] == 'mismatch' else init['target']
            if url.path == '/rest/v1/learning_active_releases' and query == {
                'select': ['environment,generation,config_hash,head_hash,halted'], 'environment': ['eq.' + SCOPE],
            }:
                rows = [{'environment': SCOPE, 'generation': 1, 'config_hash': release['configHash'],
                         'head_hash': init['runtimeCommit'], 'halted': False}]
            elif url.path == '/rest/v1/learning_releases' and query == {
                'select': ['release'], 'config_hash': ['eq.' + release['configHash']],
            }:
                rows = [{'release': release}]
            else:
                return self.output(403, b'{}')
            state['databaseReads'].append({'path': url.path, 'configHash': release['configHash']})
            self.output(200, wire(rows))

        def do_POST(self):
            scenario = state['scenario']
            provider = scenario['provider']
            host, route, model = PROVIDER[provider]
            key_ok = (self.headers.get('x-api-key') == provider_keys[provider]
                      and self.headers.get('anthropic-version') == '2023-06-01') if provider == 'anthropic' else (
                          self.headers.get('Authorization') == 'Bearer ' + provider_keys[provider])
            if (self.server.server_port != 443 or self.path != route or self.headers.get('Host') != host
                    or not key_ok or scenario['name'] == 'mismatch'):
                return self.output(403, b'{}')
            length = int(self.headers['Content-Length'])
            assert 0 < length < 2_000_000
            raw = self.rfile.read(length)
            body = json.loads(raw)
            index = len(state['calls'])
            assert index < 2
            stage = ('analyzer', 'critic')[index]
            expected_roles = ['user'] if provider == 'anthropic' else ['system', 'user']
            assert [message['role'] for message in body['messages']] == expected_roles
            assert body['model'] == model
            assert body['max_tokens'] == (1200, 1000)[index]
            system = body['system'] if provider == 'anthropic' else body['messages'][0]['content']
            user = body['messages'][-1]['content']
            assert isinstance(system, str) and system and isinstance(user, str) and user
            incomplete = scenario['name'] == 'incompleteCritic' and stage == 'critic'
            content = scenario['analyzerText'] if stage == 'analyzer' else scenario['criticText']
            stop, output = provider_response(provider, model, index, content, incomplete)
            reply = wire(output)
            state['calls'].append({
                'provider': provider, 'stage': stage, 'host': host, 'path': route, 'model': model,
                'requestSha256': sha(raw), 'responseSha256': sha(reply), 'stopReason': stop,
                'systemSha256': sha(system.encode()), 'userSha256': sha(user.encode()),
                'request': base64.b64encode(raw).decode(), 'response': base64.b64encode(reply).decode(),
            })
            self.output(200, reply)

    db = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    provider = http.server.ThreadingHTTPServer(('127.0.0.1', 443), Handler)
    provider.socket = tls.wrap_socket(provider.socket, server_side=True)
    for server in (db, provider):
        threading.Thread(target=server.serve_forever, daemon=True).start()

    with socket.socket() as reserved:
        reserved.bind(('127.0.0.1', 0))
        proxy_port = reserved.getsockname()[1]
    env = dict(value.split('=', 1) for value in data['process']['env'])
    assert not any(any(part in name for part in ('SECRET', 'TOKEN', 'PASSWORD', 'CREDENTIAL', 'API_KEY'))
                   for name in env)
    env.update(PORT=str(proxy_port), SUPABASE_URL='http://127.0.0.1:' + str(db.server_port),
               SUPABASE_SECRET_KEY=fixture_key, RELEASE_ENVIRONMENT=SCOPE,
               RELEASE_CLIENT_POLICY_HASH=init['clientPolicyHash'], SHARED_CACHE_DISABLED='1',
               CACHE_RECEIPT_SECRET=secrets.token_urlsafe(32), ANTHROPIC_API_KEY=provider_keys['anthropic'],
               OPENAI_API_KEY=provider_keys['openai'], NODE_EXTRA_CA_CERTS='/etc/offline-fixture.crt',
               NPM_CONFIG_CACHE='/tmp/npm-cache')
    data['process'].update(env=[name + '=' + value for name, value in env.items()], terminal=False, noNewPrivileges=True)
    data['root']['readonly'] = True
    data['linux']['namespaces'] = [ns for ns in data['linux']['namespaces'] if ns['type'] != 'network']
    data['mounts'] = [mount for mount in data['mounts'] if mount['destination'] != '/etc/hosts']
    for src, dst in (('hosts', '/etc/hosts'), ('fixture.crt', '/etc/offline-fixture.crt')):
        data['mounts'].append({'type': 'bind', 'source': str(temp / src), 'destination': dst,
                               'options': ['rbind', 'ro', 'nosuid', 'nodev', 'noexec']})
    if not any(mount['destination'] == '/tmp' for mount in data['mounts']):
        data['mounts'].append({'type': 'tmpfs', 'source': 'tmpfs', 'destination': '/tmp',
                               'options': ['nosuid', 'nodev', 'mode=1777', 'size=32m']})
    (bundle / 'config.json').write_bytes(wire(data))
    runtime = [str(runc), '--root', str(temp / 'runc-state')]
    ident = 'offline-fixture-' + uuid.uuid4().hex[:12]
    proxy_log = temp / 'proxy.log'
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with proxy_log.open('wb') as log:
        process = subprocess.Popen(runtime + ['run', '--bundle', str(bundle), ident],
                                   stdin=subprocess.DEVNULL, stdout=log, stderr=log)
        try:
            for _ in range(150):
                if process.poll() is not None:
                    raise RuntimeError(proxy_log.read_text()[-3000:])
                try:
                    with socket.create_connection(('127.0.0.1', proxy_port), 0.1):
                        break
                except OSError:
                    time.sleep(0.1)
            else:
                raise RuntimeError('Pinned proxy startup timed out')
            emit({'kind': 'ready', 'image': {
                'commit': init['runtimeCommit'], 'archiveSha256': measured, 'manifestDigest': manifest['digest'],
                'networkInterfaces': interfaces, 'releaseStore': 'loopback read-only PostgREST fixture',
                'providerTransport': 'loopback TLS with process-local fixture CA',
            }})
            for line in sys.stdin.buffer:
                msg = json.loads(line)
                if msg['kind'] == 'close':
                    break
                if msg['kind'] == 'scenario':
                    state.update(scenario=msg, calls=[], databaseReads=[])
                    response = {}
                elif msg['kind'] == 'evidence':
                    response = {'providerCalls': state['calls'], 'databaseReads': state['databaseReads']}
                else:
                    assert msg['kind'] == 'request'
                    route, method = msg['route'], msg['method']
                    assert (method == 'POST' and (route in ('/learning/session', '/v2/analyze', '/write')
                                                  or route.startswith('/read/'))) or (
                                                      method == 'GET' and route.startswith('/site/'))
                    request = urllib.request.Request('http://127.0.0.1:' + str(proxy_port) + route,
                                                     method=method,
                                                     data=wire(msg['body']) if method == 'POST' else None,
                                                     headers={'Content-Type': 'application/json', **msg['headers']})
                    try:
                        result = opener.open(request, timeout=20)
                    except urllib.error.HTTPError as error:
                        result = error
                    with result:
                        body = result.read(2_000_001)
                        assert len(body) <= 2_000_000
                        response = {'status': result.status, 'bytes': base64.b64encode(body).decode()}
                emit({'kind': 'result', 'id': msg['id'], **response})
        finally:
            subprocess.run(runtime + ['kill', ident, 'KILL'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            process.wait(timeout=8)
            subprocess.run(runtime + ['delete', '--force', ident], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='offline-client-proxy-') as directory:
        run(pathlib.Path(directory))
