'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const PROXY = 'https://tos-guardian-proxy-production.up.railway.app';
const CONTROL_HOST = 'agreement-fixture.guardian-offline-lab.com';
const sha = value => createHash('sha256').update(value).digest('hex');
const cleanHTML = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function write(directory, file, bytes) {
  fs.writeFileSync(path.join(directory, file), bytes, { flag: 'wx' });
  return { file, sha256: sha(bytes) };
}

async function until(check, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await delay(120);
  }
  throw new Error('Timed out waiting for ' + label);
}

function connect(socket, workerLog) {
  let seq = 0;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const packet = JSON.parse(event.data);
    if (packet.method === 'Runtime.consoleAPICalled') {
      workerLog.push(packet.params.args.map(arg => arg.value ?? arg.description).join(' '));
    }
    const waiter = pending.get(packet.id);
    if (!waiter) return;
    pending.delete(packet.id);
    clearTimeout(waiter.timeout);
    if (packet.error) waiter.reject(new Error(waiter.method + ' ' + JSON.stringify(packet.error)));
    else waiter.resolve(packet.result);
  });
  return (method, params = {}, sessionId) => {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Chrome debugging timed out on ' + method));
      }, 10000);
      pending.set(id, { method, resolve, reject, timeout });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  };
}

const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server.address().port));
});

function agreement(site, policy) {
  const title = site === 'loopback' ? 'GOV.UK policy click test' : 'GOV.UK offline agreement fixture';
  const details = site === 'loopback' ? '<p>This local button makes no agreement and submits no form.</p>' : '';
  return { title,
    html: '<!doctype html><html lang="en"><meta charset="utf-8"><title>' + title + '</title><main><h1>' + title +
      '</h1><p>Review the <a href="' + policy + '">GOV.UK Terms and Conditions</a>.</p>' + details +
      '<button type="button" onclick="window.originalHandlerRuns=(window.originalHandlerRuns||0)+1">I Agree</button></main></html>' };
}

async function runBrowser(options, pins, proxy, directory, input) {
  const { site, provider, scenario, policy, expectedSourceSha256, analyzerText, criticText } = input;
  fs.mkdirSync(directory);
  const routes = [];
  const deniedRequests = [];
  const workerLog = [];
  const errors = [];
  const host = site === 'loopback' ? '127.0.0.1' : CONTROL_HOST;
  const route = site === 'loopback' ? '/govuk-policy' : '/fixture';
  const { title, html } = agreement(site, policy);
  let sourceFile;
  let origin;
  let socket;
  let chrome;
  let chromeClosed;
  let fixtureUrl;
  let cdp;
  const temporaryRoot = fs.realpathSync(os.tmpdir());
  const profile = fs.mkdtempSync(path.join(temporaryRoot, 'offline-client-chrome-'));
  const deny = http.createServer((req, res) => {
    deniedRequests.push({ method: req.method, target: req.url });
    res.writeHead(403).end();
  });
  deny.on('connect', (req, connection) => {
    deniedRequests.push({ method: 'CONNECT', target: req.url });
    connection.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  deny.on('connection', connection => connection.on('error', () => {}));
  const gateway = http.createServer(async (req, res) => {
    try {
      if (req.url === route && req.headers.host.startsWith(host + ':') && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html);
        return;
      }
      if (req.url === '/favicon.ico') {
        res.writeHead(204).end();
        return;
      }
      assert.equal(req.headers.host, '127.0.0.1:' + gateway.address().port);
      if (req.method === 'POST') assert.equal(req.headers.origin, origin);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      const body = raw.length ? JSON.parse(raw) : {};
      const sequence = routes.length + 1;
      const row = { sequence, method: req.method, path: req.url, origin: req.headers.origin,
        operation: body.operation, transport: 'pinned-proxy',
        request: write(directory, sequence + '-browser-request.json', raw.length ? raw : Buffer.from('{}')),
        requestFields: Object.keys(body).sort(), releaseHeaderSha256: req.headers['x-release-token'] ?
          sha(req.headers['x-release-token']) : undefined,
        sourceSha256: body.documentText || body.sourceText ? sha(body.documentText || body.sourceText) : undefined };
      routes.push(row);
      let result;
      if (req.url === '/fetch-document') {
        assert.equal(req.method, 'POST');
        assert.equal(body.url, policy);
        row.transport = 'saved-document';
        const document = pins.source.toString().split('\n').map(line => '<p>' + cleanHTML(line) + '</p>').join('\n');
        result = { status: 200, bytes: Buffer.from(JSON.stringify({ method: 'saved-offline-text', text: document })).toString('base64') };
      } else {
        if (row.operation === 'analyzer') {
          assert.equal(row.sourceSha256, expectedSourceSha256);
          sourceFile = write(directory, 'exact-analyzer-document.txt', body.documentText);
        }
        if (req.url === '/learning/session') await delay(450);
        const headers = {};
        if (req.headers.origin) headers.Origin = req.headers.origin;
        if (req.headers['x-release-token']) headers['X-Release-Token'] = req.headers['x-release-token'];
        result = await proxy.ask('request', { route: req.url, method: req.method, body, headers });
      }
      const bytes = Buffer.from(result.bytes, 'base64');
      row.status = result.status;
      row.response = write(directory, sequence + '-browser-response.json', bytes);
      res.writeHead(result.status, { 'content-type': 'application/json' }).end(bytes);
    } catch (error) {
      errors.push(String(error));
      res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'local_fixture_error' }));
    }
  });
  try {
    await proxy.ask('scenario', { name: scenario, provider, analyzerText, criticText });
    const [port, denyPort] = await Promise.all([listen(gateway, site === 'loopback' ? 52362 : 0), listen(deny)]);
    fixtureUrl = 'http://' + host + ':' + port + route;
    chrome = spawn(options.chrome, [
      '--headless=new', '--remote-debugging-port=0', '--enable-unsafe-extension-debugging',
      '--user-data-dir=' + profile, '--disable-background-networking', '--disable-component-update',
      '--disable-sync', '--disable-crash-reporter', '--disable-breakpad', '--no-first-run',
      '--disable-default-apps', '--disable-quic', '--disable-features=MediaRouter,OptimizationHints,AutofillServerCommunication',
      '--proxy-server=http://127.0.0.1:' + denyPort, '--proxy-bypass-list=' + host + ';127.0.0.1',
      '--host-resolver-rules=' + (site === 'loopback' ? '' : 'MAP ' + host + ' 127.0.0.1, ') + 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--window-size=1280,1000', 'about:blank',
    ], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
    chromeClosed = new Promise(resolve => chrome.once('close', resolve));
    chrome.on('error', error => errors.push(error.message));
    const address = await until(() => {
      if (errors.length) throw Error(errors.join('\n'));
      try {
        const lines = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
        if (/^\d+$/.test(lines[0]) && /^\/devtools\/browser\/[a-f0-9-]+$/.test(lines[1])) return lines;
      } catch (error) {
        // Windows can hold this file exclusively while Chrome publishes its debugging port.
        if (error.code !== 'ENOENT' && error.code !== 'EBUSY') throw error;
      }
    }, 'Chrome debugging port');
    assert.match(address[0], /^\d+$/);
    assert.match(address[1], /^\/devtools\/browser\/[a-f0-9-]+$/);
    socket = new WebSocket('ws://127.0.0.1:' + address[0] + address[1]);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    cdp = connect(socket, workerLog);
    const version = await cdp('Browser.getVersion');
    const installed = await cdp('Extensions.loadUnpacked', { path: options.extension });
    origin = 'chrome-extension://' + installed.id;
    const findTarget = async predicate => (await cdp('Target.getTargets')).targetInfos.find(predicate);
    const attach = async target => (await cdp('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
    const evaluate = async (session, expression) => {
      const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, session);
      if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const worker = await until(() => findTarget(target => target.type === 'service_worker' &&
      target.url === origin + '/background.js'), 'extension service worker');
    const workerSession = await attach(worker);
    await cdp('Runtime.enable', {}, workerSession);
    const installFixture = async (expectedOrigin, localPort, selectedProvider) => {
      const real = globalThis.fetch.bind(globalThis);
      globalThis.fetch = (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.url);
        if (url.protocol === 'chrome-extension:') return real(input, init);
        if (url.origin !== expectedOrigin) return Promise.reject(new Error('Offline fetch denied: ' + url.origin));
        return real('http://127.0.0.1:' + localPort + url.pathname + url.search, init);
      };
      await chrome.storage.local.set({ selectedProvider });
      return { policyHash: await clientPolicyHash(), version: chrome.runtime.getManifest().version,
        provider: (await chrome.storage.local.get('selectedProvider')).selectedProvider };
    };
    const installedFacts = await evaluate(workerSession, '(' + installFixture.toString() + ')(' +
      [PROXY, port, provider].map(value => JSON.stringify(value)).join(',') + ')');
    assert.equal(installedFacts.policyHash, pins.extension.policyHash);
    assert.equal(installedFacts.provider, provider);
    const page = await until(() => findTarget(target => target.type === 'page' && target.url === 'about:blank'), 'fixture tab');
    const pageSession = await attach(page);
    const screenshot = async name => {
      const { data } = await cdp('Page.captureScreenshot', { format: 'png' }, pageSession);
      return write(directory, name + '.png', Buffer.from(data, 'base64'));
    };
    const overlay = async () => {
      const { root } = await cdp('DOM.getDocument', { depth: -1, pierce: true }, pageSession);
      const find = node => {
        if (node.attributes?.some((value, index) => index % 2 && node.attributes[index - 1] === 'id' && value === 'tg-summary')) return node;
        for (const child of [...node.children || [], ...node.shadowRoots || []]) {
          const found = find(child);
          if (found) return found;
        }
      };
      const found = find(root);
      if (!found) return null;
      const { object } = await cdp('DOM.resolveNode', { backendNodeId: found.backendNodeId }, pageSession);
      const readOverlay = function () {
        const visibleText = selector => this.querySelector(selector)?.innerText || '';
        return { text: this.innerText, visible: this.getClientRects().length > 0,
          bottomLine: visibleText('.tg-bottomline'), risk: visibleText('.tg-risk'),
          confidence: visibleText('.tg-confidence-note'), warning: visibleText('.tg-eval-warning'),
          sections: [...this.querySelectorAll('.tg-category-title')].map(title => ({
            heading: title.innerText.replace(/^[^A-Z]+/, ''),
            text: title.nextElementSibling?.querySelector('p')?.innerText || '',
          })) };
      };
      return (await cdp('Runtime.callFunctionOn', {
        objectId: object.objectId, functionDeclaration: readOverlay.toString(), returnByValue: true,
      }, pageSession)).result.value;
    };
    await cdp('Page.navigate', { url: fixtureUrl }, pageSession);
    await until(() => evaluate(pageSession, 'document.title === ' + JSON.stringify(title)), 'fixture page');
    const box = await evaluate(pageSession, 'document.querySelector("button").getBoundingClientRect().toJSON()');
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp('Input.dispatchMouseEvent', {
        type, x: box.x + box.width / 2, y: box.y + box.height / 2, button: 'left', clickCount: 1,
      }, pageSession);
    }
    const loading = await until(async () => {
      const view = await overlay();
      return view?.text.includes('Analyzing this agreement') && view;
    }, 'loading overlay');
    const final = await until(async () => {
      if (errors.length) throw Error(errors.join('\n'));
      const view = await overlay();
      if (scenario === 'mismatch') return view?.text.includes('could not verify the current analysis configuration') && view;
      return view?.confidence && view;
    }, 'final overlay (' + scenario + ')', 35000);
    const image = await screenshot('final');
    const underlyingHandlerRuns = await evaluate(pageSession, 'window.originalHandlerRuns || 0');
    await delay(400);
    assert.deepEqual(errors, []);
    const evidence = await proxy.ask('evidence');
    const providerCalls = evidence.providerCalls.map(({ request, response, ...call }) => ({
      ...call,
      request: write(directory, call.stage + '-provider-request.json', Buffer.from(request, 'base64')),
      response: write(directory, call.stage + '-provider-response.json', Buffer.from(response, 'base64')),
    }));
    return { scenario, chromeVersion: version.product, extensionId: installed.id, installed: installedFacts,
      fixtureUrl, freshProfile: true, loading, overlay: final, screenshot: image, underlyingHandlerRuns,
      routes, providerCalls, databaseReads: evidence.databaseReads, sourceFile, deniedRequests, workerLog };
  } catch (error) {
    write(directory, 'failure.json', JSON.stringify({ fixtureUrl, scenario, errors, error: error.stack, routes, workerLog, deniedRequests }, null, 2));
    throw error;
  } finally {
    if (cdp) await cdp('Browser.close').catch(() => {});
    socket?.close();
    if (chrome && chrome.exitCode === null) chrome.kill();
    if (chromeClosed) {
      const timeout = AbortSignal.timeout(3000);
      await Promise.race([chromeClosed, new Promise(resolve => timeout.addEventListener('abort', resolve, { once: true }))]);
    }
    const resolvedProfile = fs.realpathSync(profile);
    assert.equal(path.dirname(resolvedProfile), temporaryRoot);
    assert.ok(path.basename(resolvedProfile).startsWith('offline-client-chrome-'));
    fs.rmSync(resolvedProfile, { recursive: true, maxRetries: 3, retryDelay: 150 });
    gateway.closeAllConnections();
    gateway.close();
    deny.closeAllConnections();
    deny.close();
  }
}

module.exports = { runBrowser };
