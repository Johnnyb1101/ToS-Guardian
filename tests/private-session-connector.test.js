'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { createConnectorHandler, startConnector } = require('../release-control/private-session-connector');

const target = 'e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af';
const environment = 'production-govuk-owner';
const query = (table, fields) => '/rest/v1/' + table + '?' + new URLSearchParams(fields);
const pointer = query('learning_active_releases', {
  select: 'environment,generation,config_hash,head_hash,halted', environment: 'eq.' + environment,
});
const release = query('learning_releases', { config_hash: 'eq.' + target, select: 'release' });

async function fixture(t, reader) {
  const apiKey = crypto.randomBytes(32).toString('hex');
  const server = http.createServer(createConnectorHandler({ apiKey, reader }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const headers = { apikey: apiKey, authorization: 'Bearer ' + apiKey, 'accept-profile': 'public' };
  function request(path, { method = 'GET', headers: overrides = {} } = {}) {
    return new Promise((resolve, reject) => {
      const all = { ...headers, ...overrides };
      for (const key of Object.keys(all)) if (all[key] === null) delete all[key];
      const req = http.request({ method, path, host: '127.0.0.1', port: server.address().port, headers: all, agent: false }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, cache: res.headers['cache-control'], body: JSON.parse(Buffer.concat(chunks)) }));
      });
      req.on('error', reject);
      req.end();
    });
  }
  return { apiKey, request };
}

test('serves the two pinned projections with SDK-compatible arrays, including an absent pointer', async t => {
  const calls = [];
  const stored = { release: { configHash: target } };
  const { request } = await fixture(t, {
    readPointer() { calls.push('pointer'); return []; },
    readRelease() { calls.push('release'); return [stored]; },
  });
  assert.deepEqual(await request(pointer), { status: 200, cache: 'no-store', body: [] });
  assert.deepEqual(await request(release), { status: 200, cache: 'no-store', body: [stored] });
  assert.deepEqual(calls, ['pointer', 'release']);
});

test('rejects unsupported requests before any database read', async t => {
  let reads = 0;
  const count = () => { reads++; return []; };
  const { apiKey, request } = await fixture(t, { readPointer: count, readRelease: count });
  for (const overrides of [
    { apikey: null }, { authorization: null }, { apikey: 'incorrect' }, { authorization: 'Bearer incorrect' },
    { authorization: apiKey }, { authorization: ['Bearer ' + apiKey, 'Bearer ' + apiKey] },
    { apikey: [apiKey, apiKey] },
  ]) {
    assert.equal((await request(pointer, { headers: overrides })).status, 401);
  }
  for (const url of [
    pointer.replace(environment, 'production'), release.replace(target, 'a'.repeat(64)),
    release.replace('select=release', 'select=*'), release + '&limit=1',
    release + '&select=release', release.replace('config_hash', 'wrong'), '/rest/v1/learning_release_events',
    '/rest/v1/rpc/activate_learning_release', '/auth/v1/token',
  ]) assert.equal((await request(url)).status, 404, url);
  assert.equal((await request(release, { method: 'POST' })).status, 405);
  assert.equal((await request(pointer, { headers: { 'accept-profile': 'other' } })).status, 400);
  assert.equal((await request(pointer, { headers: { 'content-profile': 'public' } })).status, 400);
  assert.equal(reads, 0);
});

test('database errors fail closed and do not expose connection details', async t => {
  const { request } = await fixture(t, {
    readPointer() { throw new Error('database error with internal details'); },
    readRelease() { return []; },
  });
  assert.deepEqual(await request(pointer), { status: 503, cache: 'no-store', body: { error: 'reader_unavailable' } });
  assert.equal((await request(release)).status, 200);
});

test('CLI listener refuses public or wildcard addresses before loading secrets', () => {
  for (const listenHost of ['0.0.0.0', '::', '8.8.8.8', '2001:4860:4860::8888']) {
    assert.throws(() => startConnector({ listenHost, listenPort: 8443 }), /Invalid listener address/);
  }
});

test('reader and credentials are mandatory at startup', () => {
  assert.throws(() => createConnectorHandler({ apiKey: 'short', reader: {} }), /credential/);
  assert.throws(() => createConnectorHandler({ apiKey: 'a'.repeat(64) }), /reader required/);
});
