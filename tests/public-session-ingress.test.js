'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, rmdir, unlink, writeFile } = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createOwnerGateway } = require('../release-control/private-owner-gateway');
const { createPublicSessionIngress, startPublicSessionIngress } = require('../release-control/public-session-ingress');

const ownerHeader = 'x-tos-owner-session';
const ownerCredential = Buffer.alloc(32, 42).toString('base64url');
const extensionOrigin = 'chrome-extension://dhpdilfffnlnjfpnpnngnonodjnaafeo';
const sessionPath = '/learning/session';
const clientPolicyHash = '512d03a28ab4dd534c72c88907f36c57452bc0be7562820006580b882837c1d4';
const configHash = 'e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af';
const ownerHeaders = {
  [ownerHeader]: ownerCredential,
  'content-type': 'application/json',
  origin: extensionOrigin,
};
const privateSentinel = 'private-response-fixture';
const ownerResponse = { configHash, releaseToken: 'private-session-token-fixture' };
const meshOrdinaryOrigin = 'http://tos-guardian-ordinary-proxy.railway.internal:3000';
const localOrdinaryOrigin = 'http://127.0.0.1:3000';

function sessionBody(provider = 'anthropic') {
  return JSON.stringify({ provider, clientPolicyHash });
}

function request(origin, { path = sessionPath, method = 'POST', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(origin, {
      path, method, headers, agent: false, signal: AbortSignal.timeout(5000),
    }, async res => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(body);
  });
}

function close(server) {
  return new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

async function listen(t, server, host = '127.0.0.1') {
  server.listen(0, host);
  await once(server, 'listening');
  t.after(() => server.listening && close(server));
  return 'http://' + (host === '::1' ? '[::1]' : host) + ':' + server.address().port;
}

function capture(requests, respond) {
  return http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const record = { method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
    requests.push(record);
    respond(record, res);
  });
}

function sendPrivate(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json',
    'x-private': privateSentinel,
    'set-cookie': 'private=' + privateSentinel,
    ...(status === 307 ? { location: '/' + privateSentinel } : {}),
  });
  res.end(JSON.stringify({ ...body, extra: privateSentinel }));
}

async function fixture(t, { ownerExpiresAt = new Date(Date.now() + 60_000).toISOString(), respondPrivate,
  respondGateway, ingressHost } = {}) {
  const ordinaryRequests = [];
  const privateRequests = [];
  const gatewayRequests = [];
  const ordinaryOrigin = await listen(t, capture(ordinaryRequests, (_, res) => {
    res.writeHead(202, {
      'content-type': 'text/plain',
      'cache-control': 'max-age=10',
      'x-ordinary': 'preserved',
      'set-cookie': ['first=1; Path=/', 'second=2; Path=/'],
    });
    res.end('ordinary response');
  }));
  const privateOrigin = await listen(t, capture(privateRequests,
    respondPrivate || ((_, res) => sendPrivate(res, 200, ownerResponse))));
  const gateway = respondGateway ? capture([], respondGateway) : createOwnerGateway({
    ordinaryOrigin, privateOrigin, ownerCredential, ownerExpiresAt, loopbackTestOnly: true,
  });
  gateway.prependListener('request', req => gatewayRequests.push(req.headers));
  const gatewayOrigin = await listen(t, gateway);
  const ingress = createPublicSessionIngress({ ordinaryOrigin, gatewayOrigin, loopbackTestOnly: true });
  const origin = await listen(t, ingress, ingressHost);
  return {
    ordinaryRequests, privateRequests, gatewayRequests,
    takeGatewayOffline: () => close(gateway),
    ordinaryRequest: overrides => request(origin, { body: sessionBody(), ...overrides }),
    ownerRequest: overrides => request(origin, { headers: ownerHeaders, body: sessionBody(), ...overrides }),
  };
}

function assertOrdinaryResponse(response) {
  assert.equal(response.status, 202);
  assert.equal(response.body, 'ordinary response');
  assert.equal(response.headers['content-type'], 'text/plain');
  assert.equal(response.headers['cache-control'], 'max-age=10');
  assert.equal(response.headers['x-ordinary'], 'preserved');
  assert.deepEqual(response.headers['set-cookie'], ['first=1; Path=/', 'second=2; Path=/']);
}

function assertRejected(response, label) {
  assert.ok(response.status >= 400 && response.status < 600, label + ' returned ' + response.status);
  assert.equal(response.headers.location, undefined, label);
  assert.equal(response.headers['set-cookie'], undefined, label);
  assert.equal(response.headers['x-private'], undefined, label);
  assert.ok(!response.body.includes(privateSentinel), label);
  assert.ok(!response.body.includes(ownerResponse.releaseToken), label);
  assert.ok(!response.body.includes(ownerCredential), label);
  assert.ok(!response.body.includes('releaseToken'), label);
}

test('preserves ordinary session and non-session traffic and the original client address', async t => {
  const { ordinaryRequest, ordinaryRequests, gatewayRequests, privateRequests } = await fixture(t, { ingressHost: '::1' });
  const forwardedFor = '203.0.113.12, 198.51.100.14';
  assertOrdinaryResponse(await ordinaryRequest({ headers: {
    origin: extensionOrigin,
    'content-type': 'application/json',
    host: 'public-ingress.example.invalid',
    'x-forwarded-host': 'unrelated.example.invalid',
    'x-forwarded-for': forwardedFor,
    cookie: 'ordinary=fixture',
  } }));
  assertOrdinaryResponse(await ordinaryRequest({ path: '/analyze?source=%2F&source=2', body: 'ordinary request' }));

  assert.equal(ordinaryRequests.length, 2);
  const [session, other] = ordinaryRequests;
  assert.equal(session.method, 'POST');
  assert.equal(session.path, sessionPath);
  assert.equal(session.body, sessionBody());
  assert.equal(session.headers.origin, extensionOrigin);
  assert.equal(session.headers.host, 'public-ingress.example.invalid');
  assert.equal(session.headers.cookie, 'ordinary=fixture');
  assert.equal(session.headers['x-forwarded-for'], '198.51.100.14');
  assert.equal(other.method, 'POST');
  assert.equal(other.path, '/analyze?source=%2F&source=2');
  assert.equal(other.body, 'ordinary request');
  assert.equal(other.headers['x-forwarded-for'], '::1');
  assert.equal(gatewayRequests.length, 0);
  assert.equal(privateRequests.length, 0);
});

test('routes both marked providers and shares only the required inputs and response fields', async t => {
  const { ownerRequest, ordinaryRequests, gatewayRequests, privateRequests } = await fixture(t);
  const unrelated = {
    cookie: 'owner-cookie=fixture',
    authorization: 'Bearer unrelated-fixture',
    'x-unrelated': 'request-sentinel',
    'x-forwarded-host': 'unrelated.example.invalid',
    'x-forwarded-for': '198.51.100.15',
  };
  for (const provider of ['anthropic', 'openai']) {
    const response = await ownerRequest({ headers: { ...ownerHeaders, ...unrelated }, body: sessionBody(provider) });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), ownerResponse);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['set-cookie'], undefined);
    assert.equal(response.headers['x-private'], undefined);

    const gatewayHeaders = gatewayRequests.at(-1);
    assert.equal(gatewayHeaders[ownerHeader], ownerCredential);
    assert.equal(gatewayHeaders.origin, extensionOrigin);
    const forwarded = privateRequests.at(-1);
    assert.equal(forwarded.method, 'POST');
    assert.equal(forwarded.path, sessionPath);
    assert.deepEqual(JSON.parse(forwarded.body), { provider, clientPolicyHash });
    assert.equal(forwarded.headers[ownerHeader], undefined);
    assert.equal(forwarded.headers.origin, undefined);
    assert.ok(!JSON.stringify(forwarded).includes(ownerCredential));
    for (const header of Object.keys(unrelated)) {
      assert.equal(gatewayHeaders[header], undefined, header);
      assert.equal(forwarded.headers[header], undefined, header);
    }
  }
  assert.equal(gatewayRequests.length, 2);
  assert.equal(privateRequests.length, 2);
  assert.equal(ordinaryRequests.length, 0);
});

test('rejects marked requests outside the owner session scope before either backend', async t => {
  const { ownerRequest, ordinaryRequests, privateRequests } = await fixture(t);
  const trailerHeaders = { trailer: ownerHeader, 'transfer-encoding': 'chunked', 'content-type': 'application/json' };
  const lateMarkerHeaders = Array.from({ length: 2100 }, () => ['x', 'v']).flat();
  lateMarkerHeaders.push('host', '127.0.0.1', ownerHeader, 'invalid');
  const cases = [
    ['empty credential', { headers: { ...ownerHeaders, [ownerHeader]: '' } }],
    ['wrong credential', { headers: { ...ownerHeaders, [ownerHeader]: Buffer.alloc(32, 43).toString('base64url') } }],
    ['duplicate marker', { headers: { ...ownerHeaders, [ownerHeader]: [ownerCredential, ownerCredential] } }],
    ['marker after many headers', { headers: lateMarkerHeaders }],
    ['connection lists the marker', { headers: { ...ownerHeaders, [ownerHeader]: 'invalid', connection: ownerHeader } }],
    ['declared marker trailer', { headers: { ...trailerHeaders, origin: extensionOrigin } }],
    ['declared marker trailer with valid credential', { headers: { ...ownerHeaders, ...trailerHeaders } }],
    ['wrong method', { method: 'GET', body: undefined }],
    ['wrong path', { path: '/analyze' }],
    ['query', { path: sessionPath + '?provider=anthropic' }],
    ['wrong origin', { headers: { ...ownerHeaders, origin: 'https://example.invalid' } }],
  ];
  for (const [label, options] of cases) {
    assertRejected(await ownerRequest(options), label);
    assert.equal(ordinaryRequests.length, 0, label);
    assert.equal(privateRequests.length, 0, label);
  }
});

test('rejects a marked request after the owner window expires', async t => {
  const { ownerRequest, privateRequests, ordinaryRequests } = await fixture(t, {
    ownerExpiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  assertRejected(await ownerRequest(), 'expired owner window');
  assert.equal(privateRequests.length, 0);
  assert.equal(ordinaryRequests.length, 0);
});

test('rejects connection-specific marker and origin fields at the public ingress', async t => {
  const { ownerRequest, ordinaryRequests, gatewayRequests, privateRequests } = await fixture(t);
  const cases = [
    ['valid marker nominated by connection', { ...ownerHeaders, connection: ownerHeader }],
    ['marker named only in connection', { connection: ownerHeader, 'content-type': 'application/json', origin: extensionOrigin }],
    ['origin nominated by connection', { ...ownerHeaders, connection: 'origin' }],
  ];
  for (const [label, headers] of cases) {
    assertRejected(await ownerRequest({ headers }), label);
    assert.equal(gatewayRequests.length, 0, label);
    assert.equal(privateRequests.length, 0, label);
    assert.equal(ordinaryRequests.length, 0, label);
  }
});

test('continues ordinary traffic without falling back on a marked request while the gateway is down', async t => {
  const { ownerRequest, ordinaryRequest, ordinaryRequests, privateRequests, takeGatewayOffline } = await fixture(t);
  await takeGatewayOffline();
  assertRejected(await ownerRequest(), 'gateway offline');
  assert.equal(privateRequests.length, 0);
  assert.equal(ordinaryRequests.length, 0);
  assertOrdinaryResponse(await ordinaryRequest());
  assert.equal(ordinaryRequests.length, 1);
});

test('rejects unsafe session responses without falling back or exposing upstream data', async t => {
  const responses = [
    ['wrong hash', 200, { ...ownerResponse, configHash: 'a'.repeat(64) }],
    ['empty token', 200, { ...ownerResponse, releaseToken: '' }],
    ['redirect', 307, ownerResponse],
  ];
  for (const [label, status, payload] of responses) {
    await t.test(label + ' from the private backend', async t => {
      const { ownerRequest, ordinaryRequests, privateRequests } = await fixture(t, {
        respondPrivate: (_, res) => sendPrivate(res, status, payload),
      });
      assertRejected(await ownerRequest(), label);
      assert.equal(privateRequests.length, 1);
      assert.equal(ordinaryRequests.length, 0);
    });
    await t.test(label + ' from the gateway', async t => {
      const { ownerRequest, ordinaryRequests, privateRequests, gatewayRequests } = await fixture(t, {
        respondGateway: (_, res) => sendPrivate(res, status, payload),
      });
      assertRejected(await ownerRequest(), label);
      assert.equal(gatewayRequests.length, 1);
      assert.equal(privateRequests.length, 0);
      assert.equal(ordinaryRequests.length, 0);
    });
  }
});

test('starts a local listener with either approved ordinary upstream without making an upstream request', async t => {
  const outbound = t.mock.method(http, 'request', () => assert.fail('Startup contacted an upstream'));
  const reservation = http.createServer();
  await listen(t, reservation);
  const listenPort = reservation.address().port;
  await close(reservation);
  for (const ordinaryOrigin of [meshOrdinaryOrigin, localOrdinaryOrigin]) {
    const server = startPublicSessionIngress({ listenPort, ordinaryOrigin });
    t.after(() => server.listening && close(server));
    await once(server, 'listening');
    assert.equal(server.address().address, '127.0.0.1');
    assert.equal(server.address().port, listenPort);
    await close(server);
  }
  assert.equal(outbound.mock.callCount(), 0);
});

test('rejects an external upstream, a self-loop and a nonloopback plaintext listener', () => {
  const config = { listenPort: 3033, ordinaryOrigin: meshOrdinaryOrigin };
  assert.throws(() => startPublicSessionIngress({ ...config, ordinaryOrigin: 'http://example.invalid:3000' }),
    /invalid public ingress upstreams/i);
  assert.throws(() => startPublicSessionIngress({ ...config, ordinaryOrigin: localOrdinaryOrigin, listenPort: 3000 }),
    /invalid public ingress listener/i);
  assert.throws(() => startPublicSessionIngress({ ...config, listenHost: '0.0.0.0' }),
    /invalid public ingress listener/i);
});

test('rejects gateway overrides, test mode and malformed JSON in the CLI configuration', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'public-ingress-cli-'));
  const entrypoint = require.resolve('../release-control/public-session-ingress');
  const file = path.join(directory, 'ingress.json');
  t.after(async () => {
    await unlink(file);
    await rmdir(directory);
  });
  const config = { listenPort: 3033, ordinaryOrigin: meshOrdinaryOrigin };
  const sentinel = 'do-not-print-configuration-content';
  const cases = [
    JSON.stringify({ ...config, gatewayOrigin: 'http://127.0.0.1:4044' }),
    JSON.stringify({ ...config, loopbackTestOnly: true }),
    sentinel,
  ];
  for (const contents of cases) {
    await writeFile(file, contents);
    const result = spawnSync(process.execPath, [entrypoint, file], { encoding: 'utf8', timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /check its configuration/i);
    assert.ok(!result.stderr.includes(sentinel));
  }
});
