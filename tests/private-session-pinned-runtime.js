'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const readline = require('node:readline');

function wslPath(file) {
  const absolute = path.resolve(file);
  assert.match(absolute, /^[A-Za-z]:[\\/]/);
  return '/mnt/' + absolute[0].toLowerCase() + absolute.slice(2).replaceAll('\\', '/');
}

async function withPinnedSessionProxy({
  connectorOrigin, apiKey, environment, clientPolicyHash, archive, distribution, umoci, runc
}, check) {
  const origin = new URL(connectorOrigin);
  assert.equal(origin.href, `http://127.0.0.1:${origin.port}/`);
  assert.match(apiKey, /^[0-9a-f]{64}$/);
  assert.ok(distribution && path.posix.isAbsolute(umoci) && path.posix.isAbsolute(runc));
  const child = spawn('wsl.exe', ['-d', distribution, '-u', 'root', '--exec',
    'unshare', '--net', '--mount', '--pid', '--mount-proc', '--fork', '--kill-child=TERM',
    '/usr/bin/env', '-i', 'PATH=/usr/sbin:/usr/bin:/bin',
    '/usr/bin/python3', '-I', wslPath(path.join(__dirname, 'private-session-pinned-worker.py')),
    wslPath(archive), umoci, runc], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const ready = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const pending = new Map();
  let stderr = '';
  let sequence = 0;
  let closing = false;
  const fail = error => {
    ready.reject(error);
    for (const waiter of pending.values()) waiter.reject(error);
  };
  const send = data => child.stdin.write(JSON.stringify(data) + '\n');
  child.once('error', fail);
  child.stdin.on('error', fail);
  child.stderr.on('data', bytes => { stderr = (stderr + bytes.toString()).slice(-4000); });
  child.once('close', code => {
    if (!closing || code !== 0) fail(new Error(`Pinned worker exited ${code}: ${stderr}`));
    closed.resolve(code);
  });
  readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', async line => {
    try {
      const message = JSON.parse(line);
      if (message.kind === 'ready') return ready.resolve(message.identity);
      if (message.kind === 'result') {
        assert.ok(pending.has(message.id));
        return pending.get(message.id).resolve(message.response);
      }
      if (message.kind === 'requestError') {
        assert.ok(pending.has(message.id));
        return pending.get(message.id).reject(new Error(message.error));
      }
      assert.equal(message.kind, 'relay');
      try {
        assert.match(message.path, /^\/rest\/v1\/learning_(?:active_releases|releases)\?/);
        const response = await fetch(new URL(message.path, origin), {
          headers: message.headers, redirect: 'error', signal: AbortSignal.timeout(10000)
        });
        send({ kind: 'relayResult', id: message.id, status: response.status,
          contentType: response.headers.get('content-type'),
          bytes: Buffer.from(await response.arrayBuffer()).toString('base64') });
      } catch (error) {
        send({ kind: 'relayResult', id: message.id, status: 502,
          contentType: 'application/json', bytes: Buffer.from('{}').toString('base64') });
        throw error;
      }
    } catch (error) { fail(error); }
  });
  const startupTimer = setTimeout(() => fail(new Error('Pinned runtime startup timed out')), 90000);
  try {
    send({ apiKey, environment, clientPolicyHash });
    const identity = await ready.promise;
    clearTimeout(startupTimer);
    const session = async ({ provider, policyHash = clientPolicyHash }) => {
      const id = ++sequence;
      const waiter = Promise.withResolvers();
      pending.set(id, waiter);
      const timer = setTimeout(() => waiter.reject(new Error('Pinned session request timed out')), 25000);
      try {
        send({ kind: 'request', id, body: { provider, clientPolicyHash: policyHash } });
        return await waiter.promise;
      } finally {
        clearTimeout(timer);
        pending.delete(id);
      }
    };
    return await check(session, identity);
  } finally {
    clearTimeout(startupTimer);
    closing = true;
    if (!child.stdin.destroyed) child.stdin.end();
    const killTimer = setTimeout(() => child.kill(), 15000);
    try {
      assert.equal(await closed.promise, 0, stderr);
    } finally { clearTimeout(killTimer); }
  }
}

module.exports = { withPinnedSessionProxy };
