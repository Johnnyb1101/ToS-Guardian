'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createOwnerGateway } = require('../release-control/private-owner-gateway.js');
const { policyForOwner } = require('../release-control/owner-chrome-helper/export-policy.cjs');
const { connect, listen, until } = require('./private-owner-chrome-harness.cjs');

const sessionPath = '/learning/session';
const ownerHeader = 'x-tos-owner-session';
const policyName = 'HttpHeaderInjection';
const clientPolicyHash = '512d03a28ab4dd534c72c88907f36c57452bc0be7562820006580b882837c1d4';
const configHash = 'e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af';
const releaseToken = 'offline-fixture-release-token';
const fingerprintFiles = [
  'vendor/tldts-7.4.8.umd.min.js', 'tosUtils.js', 'evaluator.js', 'critic.js',
  'siteDatabase.js', 'episode.js', 'community.js', 'orchestrator.js', 'background.js',
  'content.js', 'manifest.json',
];

function sha(value) {
  return createHash('sha256').update(value).digest('hex');
}

function inspectDist(directory) {
  const sources = fingerprintFiles.map(file => [file,
    fs.readFileSync(path.join(directory, file), 'utf8').replace(/\r\n?/g, '\n')]);
  const manifest = JSON.parse(sources.at(-1)[1]);
  assert.equal(manifest.version, '1.4.0');
  assert.equal(sha(JSON.stringify(sources)), clientPolicyHash, 'Pinned extension policy hash mismatch');
  const entries = fs.readdirSync(directory, { recursive: true, withFileTypes: true });
  const tree = entries.filter(entry => !entry.isDirectory()).map(entry => {
    assert.ok(entry.isFile(), 'Pinned extension directory cannot contain links');
    const file = path.join(entry.parentPath, entry.name);
    return [path.relative(directory, file).split(path.sep).join('/'), sha(fs.readFileSync(file))];
  }).sort(([left], [right]) => left.localeCompare(right, 'en'));
  return { version: manifest.version, treeSha256: sha(JSON.stringify(tree)) };
}

async function checkPinnedWorker(cdp, extensionId, gatewayOrigin, marked) {
  const phase = marked ? 'marked' : 'unmarked';
  const worker = await until(async () => (await cdp('Target.getTargets')).targetInfos.find(target =>
    target.type === 'service_worker' && target.url === 'chrome-extension://' + extensionId + '/background.js'),
  'pinned extension service worker');
  const { sessionId } = await cdp('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
  console.error('Pinned worker ' + phase + ': enabling runtime');
  await cdp('Runtime.enable', {}, sessionId, 15000);

  async function evaluate(label, expression, timeout) {
    console.error('Pinned worker ' + phase + ': ' + label);
    const evaluated = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true },
      sessionId, timeout);
    if (evaluated.exceptionDetails) {
      const text = evaluated.exceptionDetails.exception?.className || evaluated.exceptionDetails.text;
      throw new Error('Pinned worker ' + phase + ': ' + label + ' failed (' + text + ')');
    }
    return evaluated.result.value;
  }
  const extensionVersion = await evaluate('checking helper availability',
    '[chrome.runtime.getManifest().version, typeof clientPolicyHash, typeof proxyFetch]', 15000);
  assert.deepEqual(extensionVersion, ['1.4.0', 'function', 'function']);
  const runtimeHash = await evaluate('hashing extension assets', 'clientPolicyHash()', 30000);
  assert.equal(runtimeHash, clientPolicyHash);
  const run = async function (url, hash, expectedConfigHash, expectedFixtureToken) {
    const response = await proxyFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'anthropic', clientPolicyHash: hash }),
      signal: AbortSignal.timeout(15000),
    });
    const body = await response.json();
    return { version: chrome.runtime.getManifest().version, clientPolicyHash: hash, status: response.status,
      routedPrivate: body.configHash === expectedConfigHash && body.releaseToken === expectedFixtureToken,
      routedOrdinary: body.ordinary === true };
  };
  const argumentsJson = [gatewayOrigin + sessionPath, runtimeHash, configHash, releaseToken].map(value => JSON.stringify(value));
  const result = await evaluate('calling proxyFetch on the loopback gateway', '(' + run + ')(' + argumentsJson.join(',') + ')',
    20000);
  assert.deepEqual(result, { version: '1.4.0', clientPolicyHash, status: 200,
    routedPrivate: marked, routedOrdinary: !marked });
  return result;
}

function json(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks));
}

function guestPolicy(action, policy) {
  const guards = [
    '$ErrorActionPreference = "Stop"',
    'if ([Security.Principal.WindowsIdentity]::GetCurrent().Name -notmatch "\\\\WDAGUtilityAccount$") { exit 71 }',
    '$key = "HKCU:\\Software\\Policies\\Google\\Chrome"',
    '$name = "HttpHeaderInjection"',
  ];
  const commands = {
    check: ['if (Test-Path -LiteralPath $key) {', '  if ((Get-Item -LiteralPath $key).GetValueNames() -contains $name) { exit 72 }', '}'],
    install: [
      'if (-not (Test-Path -LiteralPath $key)) {',
      '  [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Software\\Policies\\Google\\Chrome").Dispose()',
      '}',
      'if ((Get-Item -LiteralPath $key).GetValueNames() -contains $name) { exit 72 }',
      '$value = [Console]::In.ReadToEnd()',
      'New-ItemProperty -LiteralPath $key -Name $name -PropertyType String -Value $value | Out-Null',
    ],
    remove: ['Remove-ItemProperty -LiteralPath $key -Name $name'],
  };
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    [...guards, ...commands[action]].join('\r\n')], {
    input: policy,
    encoding: 'utf8',
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
    timeout: 10000,
  });
  assert.equal(result.status, 0, 'Guest Chrome policy operation failed (' + action + '). Status ' + result.status);
}

function writeExtension(directory, name, receiver) {
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name,
    version: '1.0',
    host_permissions: ['http://127.0.0.1/*'],
    background: { service_worker: 'worker.js' },
  }));
  fs.writeFileSync(path.join(directory, 'start.html'),
    '<!doctype html><meta charset="utf-8"><script src="start.js"></script>');
  fs.writeFileSync(path.join(directory, 'start.js'), [
    'const receiver = ' + JSON.stringify(receiver) + ';',
    'const command = Object.fromEntries(new URLSearchParams(location.search));',
    'async function run() {',
    '  let result;',
    '  try { result = await chrome.runtime.sendMessage(command); }',
    '  catch { result = { error: "fixture worker message failed" }; }',
    '  await fetch(receiver, { method: "POST", body: JSON.stringify({caseId: command.caseId, ...result}) });',
    '}',
    'run();',
  ].join('\n'));
  fs.writeFileSync(path.join(directory, 'worker.js'), [
    'const clientPolicyHash = ' + JSON.stringify(clientPolicyHash) + ';',
    'const releaseToken = ' + JSON.stringify(releaseToken) + ';',
    'const configHash = ' + JSON.stringify(configHash) + ';',
    'chrome.runtime.onMessage.addListener((command, sender, reply) => {',
    '  if (sender.id !== chrome.runtime.id) return false;',
    '  run(command).then(reply, () => reply({ error: "fixture fetch failed" }));',
    '  return true;',
    '});',
    'async function run(command) {',
    '  const url = new URL(command.url);',
    '  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new Error("Non-loopback fixture");',
    '  const options = { method: command.method };',
    '  if (options.method === "POST") {',
    '    options.headers = { "Content-Type": "application/json" };',
    '    options.body = JSON.stringify({ provider: "anthropic", clientPolicyHash });',
    '  }',
    '  const response = await fetch(url, options);',
    '  const body = await response.json();',
    '  return {',
    '    status: response.status,',
    '    privateResponse: body.configHash === configHash && body.releaseToken === releaseToken,',
    '    ordinaryResponse: body.ordinary === true,',
    '    gatewayRefusal: body.error === "owner_session_out_of_scope",',
    '    leaked: body.leaked,',
    '  };',
    '}',
  ].join('\n'));
}

async function withChrome(chromeExe, profile, denyPort, test, hostNames = []) {
  const allowedHosts = new Set(['owner-route.test', 'sibling.owner-route.test']);
  assert.ok(Array.isArray(hostNames) && hostNames.every(host => allowedHosts.has(host)),
    'Chrome fixture hostname must be an approved local stand-in');
  const bypass = ['127.0.0.1', ...hostNames].join(';');
  const resolver = [...hostNames.map(host => 'MAP ' + host + ' 127.0.0.1'),
    'MAP * ~NOTFOUND', 'EXCLUDE 127.0.0.1'].join(', ');
  const chrome = spawn(chromeExe, [
    '--headless=new', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    '--enable-unsafe-extension-debugging', '--user-data-dir=' + profile,
    '--no-first-run', '--disable-default-apps', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--disable-crash-reporter', '--disable-breakpad',
    '--disable-quic', '--disable-features=MediaRouter,OptimizationHints,AutofillServerCommunication',
    '--proxy-server=http://127.0.0.1:' + denyPort, '--proxy-bypass-list=' + bypass,
    '--host-resolver-rules=' + resolver, 'about:blank',
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let diagnostic = '';
  chrome.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-2000); });
  chrome.once('error', error => { diagnostic = error.message; });
  const closed = new Promise(resolve => chrome.once('close', resolve));
  let socket;
  let cdp;
  try {
    const [port, route] = await until(() => {
      if (chrome.exitCode !== null) throw Error('Chrome exited with status ' + chrome.exitCode + '\n' + diagnostic);
      try {
        const lines = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
        if (/^\d+$/.test(lines[0]) && /^\/devtools\/browser\/[a-f0-9-]+$/.test(lines[1])) return lines;
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'EBUSY') throw error;
      }
    }, 'Chrome launch');
    socket = new WebSocket('ws://127.0.0.1:' + port + route);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    // This connection installs fixtures, opens tabs, and optionally calls the unmodified pinned worker.
    cdp = connect(socket);
    return await test(cdp);
  } finally {
    if (cdp && socket.readyState === WebSocket.OPEN) {
      await cdp('Browser.close').catch(() => {});
      await Promise.race([closed, delay(3000)]);
    }
    socket?.close();
    if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill();
    await closed;
  }
}

async function main() {
  assert.equal(process.platform, 'win32');
  assert.equal(process.argv[2], '--windows-sandbox', 'Run only in a disposable Windows Sandbox guest');
  assert.equal(process.env.USERNAME?.toLowerCase(), 'wdagutilityaccount', 'Refusing to use the host registry');
  const chromeExe = process.argv[3];
  assert.ok(chromeExe && path.isAbsolute(chromeExe) && fs.statSync(chromeExe).isFile(), 'Pass the guest Chrome executable path');
  const [distFlag, distArgument] = process.argv.slice(4);
  assert.ok(process.argv.length === 4 ||
    (process.argv.length === 6 && distFlag === '--pinned-dist' && path.isAbsolute(distArgument)),
  'An optional --pinned-dist must be an absolute path');
  const dist = distArgument === undefined ? undefined : fs.realpathSync(distArgument);
  const pinnedDist = dist ? inspectDist(dist) : undefined;
  guestPolicy('check');

  const temporaryParent = fs.realpathSync(os.tmpdir());
  const temporary = fs.mkdtempSync(path.join(temporaryParent, 'chrome-owner-policy-run-'));
  const ownerCredential = randomBytes(32).toString('base64url');
  const ownerExpiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
  const browserResults = new Map();
  const ordinaryCalls = [];
  const privateCalls = [];
  const errors = [];
  const ordinary = http.createServer((req, res) => {
    ordinaryCalls.push({ method: req.method, path: req.url, headerForwarded: ownerHeader in req.headers });
    req.resume();
    json(res, { ordinary: true });
  });
  const privateSession = http.createServer(async (req, res) => {
    try {
      privateCalls.push({ method: req.method, path: req.url, headerForwarded: ownerHeader in req.headers });
      assert.deepEqual(await readJson(req), { provider: 'anthropic', clientPolicyHash });
      json(res, { configHash, releaseToken });
    } catch {
      errors.push('Unexpected fixture private request');
      json(res, { error: 'fixture_private_error' }, 500);
    }
  });
  const receiver = http.createServer(async (req, res) => {
    if (req.url === sessionPath) return json(res, { ordinary: true, leaked: ownerHeader in req.headers });
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/result');
      assert.equal(ownerHeader in req.headers, false);
      const { caseId, error, status, privateResponse, ordinaryResponse, gatewayRefusal, leaked } = await readJson(req);
      browserResults.set(caseId, { error, status, privateResponse, ordinaryResponse, gatewayRefusal, leaked });
    } catch {
      errors.push('Fixture results request was invalid');
    }
    res.writeHead(204).end();
  });
  const deny = http.createServer((_, res) => res.writeHead(403).end());
  deny.on('connect', (_, socket) => {
    socket.on('error', () => {});
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  let gateway;
  let pinnedGateway;
  let installed = false;
  try {
    const [ordinaryPort, privatePort, receiverPort, denyPort] =
      await Promise.all([listen(ordinary), listen(privateSession), listen(receiver), listen(deny)]);
    const receiverOrigin = 'http://127.0.0.1:' + receiverPort;
    const ownerDirectory = path.join(temporary, 'owner');
    const foreignDirectory = path.join(temporary, 'foreign');
    writeExtension(ownerDirectory, 'Offline owner service worker', receiverOrigin + '/result');
    writeExtension(foreignDirectory, 'Offline unrelated service worker', receiverOrigin + '/result');

    let gatewayOrigin;
    let gatewayPort;
    let pinnedPort;
    let pinnedId;
    let pinnedGatewayOrigin;
    let version;
    const observed = {};
    const profile = name => path.join(temporary, name);
    async function check(cdp, extension, caseId, method, expected, url = gatewayOrigin + sessionPath) {
      const params = new URLSearchParams({ caseId, method, url });
      const target = await cdp('Target.createTarget', { url: 'chrome-extension://' + extension.id + '/start.html?' + params });
      const result = await until(() => {
        if (errors.length) throw new Error(errors.join('\n'));
        return browserResults.get(caseId);
      }, caseId);
      await cdp('Target.closeTarget', { targetId: target.targetId });
      assert.equal(result.error, undefined, caseId);
      assert.equal(result.status, expected.status, caseId);
      assert.equal(result.privateResponse, !!expected.privateResponse, caseId);
      assert.equal(result.ordinaryResponse, !!expected.ordinaryResponse, caseId);
      assert.equal(result.gatewayRefusal, !!expected.gatewayRefusal, caseId);
      if (expected.leaked !== undefined) assert.equal(result.leaked, expected.leaked, caseId);
      observed[caseId] = result;
    }

    const gatewayFor = extensionId =>
      createOwnerGateway({
        ownerCredential, ownerExpiresAt,
        privateOrigin: 'http://127.0.0.1:' + privatePort,
        ordinaryOrigin: 'http://127.0.0.1:' + ordinaryPort,
        loopbackTestOnly: true,
        loopbackTestExtensionOrigin: 'chrome-extension://' + extensionId,
      });
    await withChrome(chromeExe, profile('control'), denyPort, async cdp => {
      version = (await cdp('Browser.getVersion')).product;
      assert.ok(Number(/^Chrome\/(\d+)\./.exec(version)?.[1]) >= 152, 'HttpHeaderInjection needs Chrome 152+');
      const extension = await cdp('Extensions.loadUnpacked', { path: ownerDirectory });
      gateway = gatewayFor(extension.id);
      gatewayPort = await listen(gateway);
      gatewayOrigin = 'http://127.0.0.1:' + gatewayPort;
      await check(cdp, extension, 'unmarked-session', 'POST', { status: 200, ordinaryResponse: true });
      if (dist) {
        pinnedId = (await cdp('Extensions.loadUnpacked', { path: dist })).id;
        pinnedGateway = gatewayFor(pinnedId);
        pinnedPort = await listen(pinnedGateway);
        pinnedGatewayOrigin = 'http://127.0.0.1:' + pinnedPort;
        observed['unmarked-pinned-worker'] = await checkPinnedWorker(cdp, pinnedId, pinnedGatewayOrigin, false);
      }
    });

    const [ownerRule] = policyForOwner(ownerCredential, ownerExpiresAt);
    const productionAuthority = 'https://.tos-guardian-proxy-production.up.railway.app:443';
    assert.deepEqual(ownerRule.patterns, [productionAuthority + sessionPath]);
    const guestPatterns = [gatewayPort, pinnedPort].filter(Boolean).map(port =>
      ownerRule.patterns[0].replace(productionAuthority, 'http://.127.0.0.1:' + port));
    guestPolicy('install', JSON.stringify([{ ...ownerRule, patterns: guestPatterns }]));
    installed = true;
    await withChrome(chromeExe, profile('policy'), denyPort, async cdp => {
      const extension = await cdp('Extensions.loadUnpacked', { path: ownerDirectory });
      const foreign = await cdp('Extensions.loadUnpacked', { path: foreignDirectory });
      await check(cdp, extension, 'marked-owner-session', 'POST', { status: 200, privateResponse: true });
      await check(cdp, foreign, 'marked-foreign-origin', 'POST', { status: 403, gatewayRefusal: true });
      await check(cdp, extension, 'marked-get', 'GET', { status: 403, gatewayRefusal: true });
      await check(cdp, extension, 'marked-sibling', 'POST', { status: 403, gatewayRefusal: true }, gatewayOrigin + sessionPath + '-extra');
      await check(cdp, extension, 'unmarked-ordinary-path', 'POST', { status: 200, ordinaryResponse: true }, gatewayOrigin + '/v2/analyze');
      await check(cdp, extension, 'unmarked-other-port', 'POST', { status: 200, ordinaryResponse: true, leaked: false },
        receiverOrigin + sessionPath);
      if (dist) {
        assert.equal((await cdp('Extensions.loadUnpacked', { path: dist })).id, pinnedId);
        observed['marked-pinned-worker'] = await checkPinnedWorker(cdp, pinnedId, pinnedGatewayOrigin, true);
      }
    });
    guestPolicy('remove');
    installed = false;
    guestPolicy('check');
    await withChrome(chromeExe, profile('cleanup'), denyPort, async cdp => {
      const extension = await cdp('Extensions.loadUnpacked', { path: ownerDirectory });
      await check(cdp, extension, 'policy-removed-session', 'POST', { status: 200, ordinaryResponse: true });
    });
    assert.deepEqual(privateCalls, Array.from({ length: dist ? 2 : 1 }, () =>
      ({ method: 'POST', path: sessionPath, headerForwarded: false })));
    const ordinaryPaths = dist ? [sessionPath, sessionPath, '/v2/analyze', sessionPath] :
      [sessionPath, '/v2/analyze', sessionPath];
    assert.deepEqual(ordinaryCalls, ordinaryPaths.map(path =>
      ({ method: 'POST', path, headerForwarded: false })));
    if (dist) assert.deepEqual(inspectDist(dist), pinnedDist, 'Pinned extension bytes changed during the fixture');
    console.log(JSON.stringify({ browser: version, credential: 'omitted', pinnedDist: dist ? {
      ...pinnedDist, fixtureExtensionId: pinnedId, testDestination: 'loopback substituted in helper invocation',
    } : undefined, observed, privateCalls, ordinaryCalls }, null, 2));
  } finally {
    try {
      if (installed) guestPolicy('remove');
    } finally {
      for (const server of [gateway, pinnedGateway, ordinary, privateSession, receiver, deny]) {
        server?.closeAllConnections();
        server?.close();
      }
      const target = fs.realpathSync(temporary);
      assert.equal(path.dirname(target), temporaryParent);
      assert.match(path.basename(target), /^chrome-owner-policy-run-[a-z0-9]+$/i);
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    }
  }
}

module.exports = { guestPolicy, withChrome, checkPinnedWorker };

if (require.main === module) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
