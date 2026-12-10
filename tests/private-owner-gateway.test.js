'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, rmdir } = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createOwnerGateway, startOwnerGateway } = require('../release-control/private-owner-gateway');

const ownerHeader = 'x-tos-owner-session';
const extensionOrigin = 'chrome-extension://dhpdilfffnlnjfpnpnngnonodjnaafeo';
const sessionPath = '/learning/session';
const clientPolicyHash = '512d03a28ab4dd534c72c88907f36c57452bc0be7562820006580b882837c1d4';
const configHash = 'e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af';
const targetSession = { configHash, releaseToken: 'private-session-fixture' };
const sessionBody = JSON.stringify({ provider: 'anthropic', clientPolicyHash });
const deploymentPorts = {
  ordinaryOrigin: 'https://tos-guardian-proxy.railway.internal:8080',
  privateOrigin: 'https://tos-guardian-private-session.railway.internal:8080',
};

function ownerConfig() {
  return { ownerCredential: randomBytes(32).toString('base64url'), ownerExpiresAt: new Date(Date.now() + 60_000).toISOString() };
}

function request(gateway, { path = sessionPath, method = 'POST', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(gateway, { path, method, headers, agent: false }, async res => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') });
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return 'http://127.0.0.1:' + server.address().port;
}

async function fixture(t, respondPrivate = (_, res) => res.end(JSON.stringify(targetSession)), ownerOptions = {}) {
  const ordinaryRequests = [];
  const privateRequests = [];

  function capture(calls, respond) {
    return http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = { method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      calls.push(request);
      respond(request, res);
    });
  }

  const ordinaryOrigin = await listen(t, capture(ordinaryRequests, (req, res) => {
    if (req.path === '/disconnect') return res.destroy();
    if (req.path === '/redirect') {
      res.writeHead(307, { location: '/original-target' });
      return res.end('continue');
    }
    if (req.path === '/empty') {
      res.writeHead(304, { etag: '"ordinary"' });
      return res.end();
    }
    res.writeHead(418, {
      'content-type': 'text/plain', 'cache-control': 'max-age=10', 'set-cookie': ['x=1', 'y=2'],
      connection: 'x-upstream-hop', 'x-upstream-hop': 'strip', [ownerHeader]: 'strip', 'content-length': 8,
    });
    res.end('ordinary');
  }));
  const privateOrigin = await listen(t, capture(privateRequests, respondPrivate));
  const upstreams = { ordinaryOrigin, privateOrigin, loopbackTestOnly: true };
  const overrides = typeof ownerOptions === 'function' ? ownerOptions(upstreams) : ownerOptions;
  const config = { ...ownerConfig(), ...upstreams, ...overrides };
  const gateway = await listen(t, createOwnerGateway(config));
  const ownerHeaders = { [ownerHeader]: config.ownerCredential, 'content-type': 'application/json', origin: extensionOrigin };
  const ownerRequest = (overrides = {}) => request(gateway, { headers: ownerHeaders, body: sessionBody, ...overrides });
  return { gateway, ownerHeaders, ownerRequest, ordinaryRequests, privateRequests };
}

test('routes marked sessions for both providers and returns only the pinned session', async t => {
  const { ownerRequest, ownerHeaders, privateRequests, ordinaryRequests } = await fixture(t, (_, res) => {
    res.writeHead(200, { 'cache-control': 'public', 'set-cookie': 'private=yes', 'x-private': 'hidden' });
    res.end(JSON.stringify({ ...targetSession, unexpected: 'hidden' }));
  });

  for (const provider of ['anthropic', 'openai']) {
    const result = await ownerRequest({
      headers: {
        ...ownerHeaders, host: 'wrong.invalid', connection: 'x-remove, ' + ownerHeader,
        'x-remove': 'hop', 'x-forwarded-host': 'wrong.invalid', authorization: ownerHeaders[ownerHeader],
      },
      body: JSON.stringify({ provider, clientPolicyHash }),
    });
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(result.text), targetSession);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(result.headers['x-private'], undefined);
    assert.equal(result.headers['set-cookie'], undefined);
    const forwarded = privateRequests.at(-1);
    assert.equal(forwarded.method, 'POST');
    assert.equal(forwarded.path, sessionPath);
    assert.deepEqual(JSON.parse(forwarded.body), { provider, clientPolicyHash });
    for (const name of [ownerHeader, 'x-remove', 'x-forwarded-host', 'authorization']) {
      assert.equal(forwarded.headers[name], undefined);
    }
    assert.notEqual(forwarded.headers.host, 'wrong.invalid');
    assert.ok(!JSON.stringify(forwarded).includes(ownerHeaders[ownerHeader]));
  }
  assert.equal(privateRequests.length, 2);
  assert.equal(ordinaryRequests.length, 0);
});

test('rejects malformed or out-of-scope marked traffic before either upstream', async t => {
  const { ownerRequest, ownerHeaders, ordinaryRequests, privateRequests } = await fixture(t);
  for (const credential of ['', 'invalid', randomBytes(32).toString('base64url'), [ownerHeaders[ownerHeader], ownerHeaders[ownerHeader]]]) {
    const result = await ownerRequest({ headers: { ...ownerHeaders, [ownerHeader]: credential } });
    assert.equal(result.status, 401);
    assert.deepEqual(JSON.parse(result.text), { error: 'invalid_owner_session' });
  }
  const manyHeaders = Array.from({ length: 2100 }, () => ['x', 'v']).flat();
  manyHeaders.push('host', '127.0.0.1', ownerHeader, 'invalid');
  assert.equal((await ownerRequest({ headers: manyHeaders })).status, 401);
  assert.equal((await ownerRequest({ headers: { trailer: ownerHeader, 'transfer-encoding': 'chunked' } })).status, 401);

  for (const path of [sessionPath + '?extra=1', sessionPath + '/', '/learning/%73ession', '//learning/session',
    'http://example.invalid' + sessionPath, '/analyze', '/document/fetch', '/community/feedback']) {
    assert.equal((await ownerRequest({ path })).status, 403, path);
  }
  for (const method of ['GET', 'OPTIONS', 'PUT']) {
    assert.equal((await ownerRequest({ method, body: undefined })).status, 403, method);
  }
  for (const origin of ['', 'null', 'https://example.invalid', extensionOrigin + '/', [extensionOrigin, extensionOrigin]]) {
    assert.equal((await ownerRequest({ headers: { ...ownerHeaders, origin } })).status, 403);
  }
  const { origin: omitted, ...noOrigin } = ownerHeaders;
  assert.equal((await ownerRequest({ headers: noOrigin })).status, 403);
  for (const body of [
    '{broken', 'null', '[]', '{}',
    JSON.stringify({ provider: 'ollama', clientPolicyHash }),
    JSON.stringify({ provider: 'Anthropic', clientPolicyHash }),
    JSON.stringify({ provider: 'anthropic', clientPolicyHash: 'a'.repeat(64) }),
    JSON.stringify({ provider: 'anthropic', clientPolicyHash, configHash }),
  ]) {
    assert.equal((await ownerRequest({ body })).status, 400, body);
  }
  assert.equal((await ownerRequest({ headers: { ...ownerHeaders, 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await ownerRequest({ headers: { ...ownerHeaders, 'content-encoding': 'gzip' } })).status, 415);
  assert.equal((await ownerRequest({ body: 'a'.repeat(1025) })).status, 413);
  assert.equal((await ownerRequest({
    headers: { ...ownerHeaders, 'transfer-encoding': 'chunked' }, body: 'a'.repeat(1025),
  })).status, 413);
  assert.equal(ordinaryRequests.length, 0);
  assert.equal(privateRequests.length, 0);
});

test('a loopback harness can bind a real fixture extension ID', async t => {
  const fixtureOrigin = 'chrome-extension://' + 'a'.repeat(32);
  const { ownerRequest, ownerHeaders, ordinaryRequests, privateRequests } = await fixture(t, undefined, {
    loopbackTestExtensionOrigin: fixtureOrigin,
  });
  assert.equal((await ownerRequest()).status, 403);
  assert.equal((await ownerRequest({ headers: { ...ownerHeaders, origin: fixtureOrigin } })).status, 200);
  assert.equal(ordinaryRequests.length, 0);
  assert.equal(privateRequests.length, 1);
});

test('checks expiry for requests and before exposing a private session response', async t => {
  const started = Date.now();
  const clock = t.mock.method(Date, 'now', () => started);
  const { ownerRequest, ordinaryRequests, privateRequests } = await fixture(t, (_, res) => {
    clock.mock.mockImplementation(() => started + 60_000);
    res.end(JSON.stringify(targetSession));
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await ownerRequest()).status, 401);
  }
  assert.equal(privateRequests.length, 1);
  assert.equal(ordinaryRequests.length, 0);
});

test('serves ordinary traffic on restart after the expired credential file is removed', async t => {
  const { gateway, ordinaryRequests, privateRequests } = await fixture(t, undefined, {
    ownerCredential: undefined,
    ownerExpiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  const response = await request(gateway, { headers: {
    [ownerHeader]: randomBytes(32).toString('base64url'), origin: extensionOrigin, 'content-type': 'application/json',
  }, body: sessionBody });
  assert.equal(response.status, 401);
  assert.equal((await request(gateway, { body: sessionBody })).status, 418);
  assert.equal(ordinaryRequests.length, 1);
  assert.equal(privateRequests.length, 0);
});

test('preserves ordinary status, body, redirect, cache, query, and multiple end-to-end headers', async t => {
  const { gateway, ordinaryRequests, privateRequests } = await fixture(t);
  assert.equal((await request(gateway, { body: sessionBody })).status, 418);
  assert.equal((await request(gateway, { path: '/analyze', body: 'analyze' })).status, 418);
  const ordinary = await request(gateway, {
    method: 'GET', path: '/other?x=%2F%2f&x=2',
    headers: { 'transfer-encoding': 'chunked', connection: 'x-client-hop', 'x-client-hop': 'drop', 'x-normal': 'keep' },
    body: 'ordinary GET body',
  });
  assert.equal(ordinary.status, 418);
  assert.equal(ordinary.text, 'ordinary');
  assert.equal(ordinary.headers['cache-control'], 'max-age=10');
  assert.deepEqual(ordinary.headers['set-cookie'], ['x=1', 'y=2']);
  assert.equal(ordinary.headers['x-upstream-hop'], undefined);
  assert.equal(ordinary.headers[ownerHeader], undefined);
  assert.equal(ordinaryRequests[2].path, '/other?x=%2F%2f&x=2');
  assert.equal(ordinaryRequests[2].body, 'ordinary GET body');
  assert.equal(ordinaryRequests[2].headers['x-client-hop'], undefined);
  assert.equal(ordinaryRequests[2].headers['x-normal'], 'keep');
  const redirect = await request(gateway, { method: 'GET', path: '/redirect' });
  assert.equal(redirect.status, 307);
  assert.equal(redirect.headers.location, '/original-target');
  assert.equal(redirect.text, 'continue');
  const empty = await request(gateway, { method: 'GET', path: '/empty' });
  assert.equal(empty.status, 304);
  assert.equal(empty.headers.etag, '"ordinary"');
  assert.equal(empty.text, '');
  const head = await request(gateway, { method: 'HEAD', path: '/head' });
  assert.equal(head.status, 418);
  assert.equal(head.headers['content-length'], '8');
  assert.equal(head.text, '');
  assert.equal((await request(gateway, { path: 'http://example.invalid/' })).status, 400);
  const unavailable = await request(gateway, { method: 'GET', path: '/disconnect' });
  assert.equal(unavailable.status, 502);
  assert.deepEqual(JSON.parse(unavailable.text), { error: 'ordinary_upstream_unavailable' });
  assert.equal(ordinaryRequests.length, 7);
  assert.equal(privateRequests.length, 0);
});

test('suppresses private upstream redirects, error details, invalid pins and incomplete or oversized responses', async t => {
  let response;
  const { ownerRequest, ordinaryRequests, privateRequests } = await fixture(t, (req, res) => response(req, res));
  const privateDetails = 'internal fixture details';
  const cases = [
    [503, (_, res) => res.writeHead(503).end(privateDetails)],
    [502, (req, res) => res.writeHead(302, { location: 'http://' + req.headers.host + '/redirect' }).end(privateDetails)],
    [502, (_, res) => res.writeHead(201).end(JSON.stringify(targetSession))],
    [502, (_, res) => res.writeHead(400).end(privateDetails)],
    [502, (_, res) => res.destroy()],
    [502, (_, res) => { res.writeHead(200, { 'content-length': 1000 }).write('{"releaseToken":'); setImmediate(() => res.destroy()); }],
    [502, (_, res) => res.end('not JSON')],
    [502, (_, res) => res.end(JSON.stringify({ ...targetSession, configHash: 'a'.repeat(64) }))],
    [502, (_, res) => res.end(JSON.stringify({ ...targetSession, releaseToken: ' ' }))],
    [502, (_, res) => res.end(JSON.stringify({ configHash }))],
    [502, (_, res) => res.end(JSON.stringify({ ...targetSession, padding: 'a'.repeat(17 * 1024) }))],
  ];
  for (const [status, responder] of cases) {
    response = responder;
    const result = await ownerRequest();
    assert.equal(result.status, status);
    assert.equal(result.headers.location, undefined);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.ok(!result.text.includes(privateDetails));
    assert.ok(!result.text.includes(targetSession.releaseToken));
  }
  assert.equal(ordinaryRequests.length, 0);
  assert.equal(privateRequests.length, cases.length);
});

test('ordinary traffic stays available when owner configuration disables the marked route', async t => {
  for (const overrides of [
    { ownerCredential: undefined },
    { ownerCredential: 'a'.repeat(43) },
    { ownerCredential: randomBytes(32).toString('hex') },
    { ownerExpiresAt: undefined },
    { ownerExpiresAt: '2026-02-30T00:00:00Z' },
    { ownerExpiresAt: new Date(Date.now() + 16 * 60_000).toISOString() },
    { ownerExpiresAt: new Date(Date.now() + 60_000).toISOString().replace('Z', '+00:00') },
    { privateOrigin: undefined },
    { privateOrigin: 'http://example.invalid' },
    { privateOrigin: 'http://127.0.0.1:8080/learning/session' },
    { privateOrigin: 'http://127.0.0.1:8080/?' },
    { privateOrigin: 'http://user@127.0.0.1:8080' },
    { privateOrigin: 'https://127.0.0.1:8080' },
    ({ ordinaryOrigin }) => ({ privateOrigin: ordinaryOrigin }),
    { loopbackTestExtensionOrigin: 'https://example.invalid' },
  ]) {
    const { gateway, ordinaryRequests, privateRequests } = await fixture(t, undefined, overrides);
    const marked = await request(gateway, { headers: {
      [ownerHeader]: randomBytes(32).toString('base64url'), origin: extensionOrigin, 'content-type': 'application/json',
    }, body: sessionBody });
    assert.equal(marked.status, 503);
    assert.deepEqual(JSON.parse(marked.text), { error: 'private_session_unavailable' });
    assert.equal(marked.headers['cache-control'], 'no-store');
    assert.equal((await request(gateway, { body: sessionBody })).status, 418);
    assert.equal(ordinaryRequests.length, 1);
    assert.equal(privateRequests.length, 0);
  }
});

test('configured listener starts with a missing mounted key and signals the disabled route once', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'tos-owner-gateway-'));
  t.after(() => rmdir(temp));
  const reservation = http.createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const listenPort = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));

  const disabled = [];
  const server = startOwnerGateway({
    ...deploymentPorts,
    listenPort,
    ownerExpiresAt: ownerConfig().ownerExpiresAt,
    ownerCredentialFile: path.join(temp, 'missing'),
  }, state => disabled.push(state));
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await request('http://127.0.0.1:' + listenPort, { headers: { [ownerHeader]: 'marked' } });
    assert.equal(response.status, 503);
  }
  assert.deepEqual(disabled, ['invalid']);
});

test('ordinary destination and listener boundaries remain required at startup', () => {
  const config = { ...ownerConfig(), ...deploymentPorts };
  assert.ok(createOwnerGateway(config) instanceof http.Server);
  assert.ok(createOwnerGateway({
    ...config, privateMeshHttp: true,
    privateOrigin: config.privateOrigin.replace('https:', 'http:'),
    ordinaryOrigin: config.ordinaryOrigin.replace('https:', 'http:'),
  }) instanceof http.Server);
  const invalid = [
    { ordinaryOrigin: undefined },
    { ordinaryOrigin: config.privateOrigin },
    { ordinaryOrigin: config.ordinaryOrigin.replace('https:', 'http:') },
    { ordinaryOrigin: 'http://example.invalid', privateMeshHttp: true },
    { loopbackTestOnly: true, ordinaryOrigin: 'http://localhost:8080' },
    { loopbackTestOnly: true, ordinaryOrigin: 'http://127.1:8080' },
  ];
  for (const override of invalid) {
    assert.throws(() => createOwnerGateway({ ...config, ...override }), /Invalid ordinary gateway upstream/);
  }
  assert.throws(() => startOwnerGateway({ listenHost: '0.0.0.0', listenPort: 8080 }), /Invalid listener address/);
  assert.throws(() => startOwnerGateway({ listenHost: '::', listenPort: 8080 }), /Invalid listener address/);
  assert.throws(() => startOwnerGateway({ listenHost: 'localhost', listenPort: 8080 }), /Invalid listener address/);
});
