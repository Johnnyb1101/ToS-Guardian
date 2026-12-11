'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { runBrowser } = require('./chrome.cjs');

const CONFIG = 'e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af';
const BASELINE = '2afe5ea938fe138ee68f2880bfcd3d65131431a49c5da121e81955dfddaab085';
const CLIENT_COMMIT = '68fa43f32c287f1edce6665df0303c35ff34a226';
const CLIENT_POLICY = '512d03a28ab4dd534c72c88907f36c57452bc0be7562820006580b882837c1d4';
const PROXY_COMMIT = '6b818e7a13f0f8575d20bc4a5df9b01521c90edf';
const ARCHIVE = 'aea17d48af7c39e5090f14797731c6fdcefa5bc5de20a6c20bbb30ab7129fb08';
const MANIFEST = 'sha256:03ea83c81a47b1f85df69fa2b194445d4854ec6a6c319c5387833521baf28deb';
const SOURCE = '2ef1dccd6c790f8b56d075b645a35b3abacb7c5e0b6cf7711a61fa1379c3f706';
const ANALYZER_SOURCE = '68ca84a9151e67a9a444de0fd10dd844eaa724b3d984e3456f380ae4a20719e3';
const HISTORIC_RESPONSE = '914c740a8ed1a0d5638a45e6fb736054e67d634818c5612cc495ac3e641930af';
const POLICY = 'https://www.gov.uk/help/terms-conditions';
const POLICY_FILES = [
  'vendor/tldts-7.4.8.umd.min.js', 'tosUtils.js', 'evaluator.js', 'critic.js', 'siteDatabase.js',
  'episode.js', 'community.js', 'orchestrator.js', 'background.js', 'content.js', 'manifest.json',
];
const analyzerText = [
  '🧭 BOTTOM LINE', 'GOV.UK disputes go exclusively to the courts of England and Wales.', '', '🧭 RISK LEVEL', 'Moderate', '',
  '📥 WHAT THEY COLLECT', '- **Privacy and cookies** GOV.UK collects information under its privacy and cookie policies. This document gives no data categories.', '',
  '🔴 DATA SELLING & SHARING', '- **Law enforcement** GOV.UK reports attacks and attempts at unauthorised access.', '',
  '🔴 OPT-OUT RIGHTS', 'Not covered in this document.', '',
  '📋 HOW TO OPT OUT RIGHT NOW', 'Not covered in this document.', '',
  '🟡 AUTO-RENEWAL & BILLING', 'Not covered in this document.', '',
  '🟢 DATA DELETION RIGHTS', 'Not covered in this document.',
].join('\n');
const criticText = JSON.stringify({
  dataCollection: 'grounded', dataSelling: 'grounded', optOutRights: 'skipped',
  howToOptOut: 'skipped', autoRenewal: 'skipped', dataDeletion: 'skipped', flags: [],
});
const sha = value => createHash('sha256').update(value).digest('hex');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const write = (directory, file, bytes) => {
  fs.writeFileSync(path.join(directory, file), bytes, { flag: 'wx' });
  return { file, sha256: sha(bytes) };
};
const writeJSON = (directory, file, data) => write(directory, file, JSON.stringify(data, null, 2));
const sorted = value => Array.isArray(value) ? value.map(sorted) :
  value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
const releaseHash = config => sha(JSON.stringify(sorted({ v: 2, config })));

function windowsAsWsl(file) {
  assert.match(file, /^[A-Za-z]:[\\/]/, 'The WSL worker and archive require local drive paths');
  return '/mnt/' + file[0].toLowerCase() + file.slice(2).replaceAll('\\', '/');
}

async function startProxy(options, pins) {
  const worker = windowsAsWsl(path.join(__dirname, 'proxy-fixture.py'));
  const child = spawn('wsl.exe', ['-d', options.distribution, '-u', 'root', '--',
    'unshare', '--net', '--mount', '--pid', '--mount-proc', '--fork', '--kill-child=TERM',
    '/usr/bin/env', '-i', 'PATH=/usr/sbin:/usr/bin:/bin',
    '/usr/bin/python3', '-I', worker, windowsAsWsl(options.archive), options.umoci, options.runc],
  { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const ready = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const pending = new Map();
  let stderr = '';
  let seq = 0;
  let closing = false;
  function fail(error) {
    ready.reject(error);
    for (const waiter of pending.values()) waiter.reject(error);
  }
  child.stderr.on('data', bytes => { stderr = (stderr + bytes.toString()).slice(-6000); });
  child.once('error', fail);
  child.stdin.on('error', fail);
  child.once('close', code => {
    if (!closing || code !== 0) fail(new Error('Offline proxy worker exited ' + code + ' ' + stderr));
    closed.resolve(code);
  });
  const send = data => child.stdin.write(JSON.stringify(data) + '\n');
  readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
    try {
      const message = JSON.parse(line);
      if (message.kind === 'ready') {
        ready.resolve(message.image);
        return;
      }
      assert.equal(message.kind, 'result');
      const waiter = pending.get(message.id);
      assert.ok(waiter);
      waiter.resolve(message);
    } catch (error) {
      fail(error);
    }
  });
  async function close() {
    if (closing) return;
    closing = true;
    if (!child.stdin.destroyed) child.stdin.end();
    const timer = setTimeout(() => child.kill(), 15000);
    try {
      assert.equal(await closed.promise, 0, stderr);
    } finally {
      clearTimeout(timer);
    }
  }
  function ask(kind, fields = {}) {
    const id = ++seq;
    const waiter = Promise.withResolvers();
    const timer = setTimeout(() => waiter.reject(new Error('Offline proxy worker timed out on ' + kind)), 25000);
    pending.set(id, waiter);
    send({ kind, id, ...fields });
    return waiter.promise.finally(() => {
      clearTimeout(timer);
      pending.delete(id);
    });
  }
  send({ kind: 'init', archiveSha256: ARCHIVE, manifestDigest: MANIFEST, runtimeCommit: PROXY_COMMIT,
    clientPolicyHash: CLIENT_POLICY, baseline: pins.baselineRelease, target: pins.targetRelease });
  const timer = setTimeout(() => ready.reject(new Error('Pinned image startup timed out')), 100000);
  try {
    return { runtime: await ready.promise, ask, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function loadPins(options, output) {
  const baselineRelease = read(options.baseline);
  const targetRelease = read(options.target).release;
  assert.equal(releaseHash(baselineRelease.config), BASELINE);
  assert.equal(baselineRelease.configHash, BASELINE);
  assert.equal(releaseHash(targetRelease.config), CONFIG);
  assert.equal(targetRelease.configHash, CONFIG);
  assert.equal(targetRelease.config.policy.versions.pipeline, CLIENT_POLICY);
  const installedFiles = POLICY_FILES.map(file => [file, fs.readFileSync(path.join(options.extension, file))]);
  const fingerprint = sha(JSON.stringify(installedFiles.map(([file, bytes]) =>
    [file, new TextDecoder().decode(bytes).replace(/\r\n?/g, '\n')])));
  assert.equal(fingerprint, CLIENT_POLICY);
  const extension = { commit: CLIENT_COMMIT, policyHash: fingerprint,
    files: installedFiles.map(([file, bytes]) => ({ file, sha256: sha(bytes) })) };
  const source = fs.readFileSync(options.source);
  assert.equal(sha(source), SOURCE);
  const historicResponse = fs.readFileSync(options.historicResponse);
  assert.equal(sha(historicResponse), HISTORIC_RESPONSE);
  const historicClick = read(options.historicClick);
  assert.equal(historicClick.ui.policySummaryRendered, false);
  assert.equal(historicClick.railway.analysisRequests, 0);
  assert.equal(historicClick.railway.http[0].status, 503);
  const historicReplay = read(options.historicReplay);
  assert.equal(historicReplay.observedError, 'Smoke analyzer summary is incomplete');
  assert.equal(historicReplay.validationControls.original, 'rejected');
  assert.equal(historicReplay.providerCalls, 0);
  return { baselineRelease, targetRelease, extension, source,
    release: { configHash: CONFIG, baselineConfigHash: BASELINE,
      targetRecord: write(output, 'target-release.json', fs.readFileSync(options.target)),
      baselineRecord: write(output, 'baseline-release.json', fs.readFileSync(options.baseline)) },
    sourceIdentity: { policyUrl: POLICY, exactAnalyzerSha256: ANALYZER_SOURCE,
      savedPolicy: write(output, 'saved-policy.txt', source) },
    historicNegative: {
      click: write(output, 'historic-failed-click.json', fs.readFileSync(options.historicClick)),
      providerResponse: write(output, 'historic-failed-provider-response.json', historicResponse),
      deterministicReplay: write(output, 'historic-failed-response-replay.json', fs.readFileSync(options.historicReplay)),
    } };
}

async function main(options) {
  const output = options.output;
  fs.mkdirSync(output);
  const pins = loadPins(options, output);
  const cells = [];
  for (const site of ['loopback', 'registrable']) {
    for (const provider of ['anthropic', 'openai']) {
      const name = site + '-' + provider;
      console.log('Running ' + name);
      const directory = path.join(output, name);
      fs.mkdirSync(directory);
      const proxy = await startProxy(options, pins);
      try {
        const scenarios = {};
        for (const scenario of ['mismatch', 'match', 'incompleteCritic']) {
          console.log('  ' + scenario);
          scenarios[scenario] = await runBrowser(options, pins, proxy, path.join(directory, scenario), {
            site, provider, scenario, policy: POLICY, expectedSourceSha256: ANALYZER_SOURCE, analyzerText,
            criticText: scenario === 'incompleteCritic' ? '{"dataCollection":"grounded",' : criticText,
          });
        }
        await proxy.close();
        cells.push({ name, ...writeJSON(directory, 'browser-receipt.json', {
          fixtureOnly: true, site, provider, extension: pins.extension, runtime: proxy.runtime,
          configHash: CONFIG, source: pins.sourceIdentity, scenarios,
        }) });
      } finally {
        await proxy.close();
      }
    }
  }
  writeJSON(output, 'matrix-receipt.json', {
    version: 1, fixtureOnly: true, finishedAt: new Date().toISOString(), providerCalls: 0,
    extension: pins.extension, release: pins.release, source: pins.sourceIdentity,
    historicNegative: pins.historicNegative, cells,
  });
}

if (require.main === module) {
  const { parseArgs } = require('node:util');
  const paths = ['archive', 'extension', 'chrome', 'source', 'target', 'baseline', 'historicResponse', 'historicClick', 'historicReplay', 'output'];
  const settings = ['distribution', 'umoci', 'runc'];
  const { values } = parseArgs({ options: Object.fromEntries([...paths, ...settings].map(name => [name, { type: 'string' }])) });
  for (const name of [...paths, ...settings]) assert.ok(values[name], 'Missing --' + name);
  for (const name of paths) values[name] = path.resolve(values[name]);
  main(values).catch(error => { console.error(error); process.exitCode = 1; });
}
