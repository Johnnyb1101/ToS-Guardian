'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { digest } = require('./final-corpus-lib');
const { localPaths } = require('./maintenance-local-path');

const PROXY_COMMIT = '6b818e7a13f0f8575d20bc4a5df9b01521c90edf';
const TARGET = 'e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af';
const CONTROL = '2afe5ea938fe138ee68f2880bfcd3d65131431a49c5da121e81955dfddaab085';
const ENVIRONMENT = 'offline-client-release-rehearsal';
const SOURCE_SHA256 = Object.freeze({
  'release-authorization.js': '4d2ed936f960bd8fae35b6e3f3310edf537e5d2ad865c98dea09d1325fb79b71',
  'release-config.js': '07c2982fe544b193ba5b645208470a60b7488f08876823b37bc699fad145918b',
  'ledgerSigning.js': '0453fc4845272325ddf641bbd5c4f8846d458fe3493693db3559994b6d55aac7',
  'docType.js': '9ac07ed43ca20627c1ab75fd8545a02408e4c19add29f1fb53d97ba9f8598758',
  'siteValidation.js': 'ee5b09dbf34f6c1ebba5b57a73658ce642b50a4483129663d7b1c9b47319a038',
  'package-lock.json': '720827754eda7c9535b9d0cb6337cd3fab6dc361e89a1a643e285833a706d1ce',
});
const TLDTS = Object.freeze({
  package: 'tldts', version: '7.5.4', path: 'app/node_modules/tldts/dist/cjs/index.js',
  bytes: 198943, sha256: 'fe13dd80bd8a22347f3bf886e9487f3fd057cdac2d39a207a26d0e4a92eed3a3',
  originImage: 'sha256:03ea83c81a47b1f85df69fa2b194445d4854ec6a6c319c5387833521baf28deb',
  originLayer: 'sha256:e38766653cdc55726713ed04b8fa5618d0b48d5f5cc51a0fc832dac0c27129cb',
});

function verifiedText(name, bytes, expectedHash) {
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== expectedHash) {
    throw new Error(`Pinned verifier dependency differs: ${name}`);
  }
  return bytes.toString('utf8');
}

function loadPinnedVerifier(proxyRepo, tldtsBundle) {
  if (process.platform === 'win32') [proxyRepo, tldtsBundle] = localPaths([proxyRepo, tldtsBundle]);
  const stat = fs.statSync(tldtsBundle);
  if (!stat.isFile() || stat.size !== TLDTS.bytes) throw new Error(`Pinned verifier dependency differs: ${TLDTS.path}`);
  const bundle = verifiedText(TLDTS.path, fs.readFileSync(tldtsBundle), TLDTS.sha256);
  const sources = new Map([['tldts', bundle]]);
  // Read Git objects directly. Never import the proxy working tree or its installed packages.
  for (const [file, hash] of Object.entries(SOURCE_SHA256)) {
    const bytes = execFileSync('git', [
      '--no-replace-objects', '-c', 'protocol.allow=never', 'cat-file', 'blob', `${PROXY_COMMIT}:${file}`,
    ], { cwd: proxyRepo, windowsHide: true, timeout: 10000, env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
    } });
    sources.set(file, verifiedText(file, bytes, hash));
  }
  if (JSON.parse(sources.get('package-lock.json')).packages['node_modules/tldts'].version !== TLDTS.version) {
    throw new Error('Pinned verifier lockfile and bundled dependency differ');
  }

  const modules = new Map();
  function load(name) {
    if (modules.has(name)) return modules.get(name).exports;
    if (!sources.has(name) || name === 'package-lock.json') throw new Error('Unexpected pinned verifier module');
    const module = { exports: {} };
    modules.set(name, module);
    function localRequire(specifier) {
      if (specifier === 'crypto' || specifier === 'node:crypto') return crypto;
      if (specifier === 'tldts') return load('tldts');
      if (/^\.\/[A-Za-z-]+$/.test(specifier)) return load(specifier.slice(2) + '.js');
      throw new Error(`Unexpected dependency in pinned verifier: ${specifier}`);
    }
    const run = vm.compileFunction(sources.get(name), ['module', 'exports', 'require'], { filename: name });
    run(module, module.exports, localRequire);
    return module.exports;
  }
  return { authority: load('release-authorization.js'), ledger: load('ledgerSigning.js'), config: load('release-config.js') };
}

function checkDiagnosticEvidence(release, evidence) {
  if (release?.configHash !== TARGET || evidence?.configHash !== TARGET) throw new Error('Wrong target for pinned verifier');
  if (evidence.phase !== 'client-release-offline' || evidence.diagnosticOnly !== true ||
      evidence.promotionEligible !== false || evidence.evaluationPassed !== false) {
    throw new Error('Expected diagnostic-only client-release evidence');
  }
  const { evidenceHash, ...body } = evidence;
  if (evidenceHash !== digest(body)) throw new Error('Diagnostic evidence hash mismatch');
}

function probePinnedAuthority({ proxyRepo, tldtsBundle, release, evidence }) {
  checkDiagnosticEvidence(release, evidence);
  const { authority, ledger, config } = loadPinnedVerifier(proxyRepo, tldtsBundle);
  const checked = config.validateRelease(release);
  if (!checked.valid) throw new Error(`Pinned release validation failed: ${checked.reason}`);

  // This is a disposable in-memory key and simulated pointer. Nothing is sent or persisted.
  const signer = ledger.createSigner(ledger.generateKeyPair().privateKey);
  const now = new Date();
  const active = {
    environment: ENVIRONMENT, generation: 1, configHash: CONTROL,
    headHash: digest({ environment: ENVIRONMENT, generation: 1, simulated: true }),
  };
  // The pinned endpoint takes an evidence commitment, not the raw browser report.
  const commitment = {
    phase: evidence.phase, configHash: evidence.configHash, evidenceHash: evidence.evidenceHash,
    protocolHash: evidence.protocolHash, corpusHash: evidence.corpusHash,
    evaluationPassed: evidence.evaluationPassed, promotionEligible: evidence.promotionEligible,
    diagnosticOnly: evidence.diagnosticOnly
  };
  for (const field of ['protocolHash', 'corpusHash']) {
    if (!/^[a-f0-9]{64}$/.test(commitment[field])) throw new Error('Missing diagnostic ' + field);
  }
  const payload = {
    v: 2, kind: 'release-activation', action: 'activate', environment: ENVIRONMENT,
    authorizationId: crypto.randomBytes(24).toString('hex'), configHash: TARGET,
    expectedGeneration: active.generation, expectedConfigHash: active.configHash, expectedHeadHash: active.headHash,
    issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60000).toISOString(), evidence: commitment,
  };
  const sign = p => ({ payload: p, signature: signer.sign(authority.authorizationMessage(p)) });
  const options = { trustedKey: signer.publicKey, environment: ENVIRONMENT, release, active, now, allowBootstrap: false };
  function inspect(authorization, pointer = active) {
    const signatureValid = ledger.verifySignature(signer.publicKey, authority.authorizationMessage(authorization.payload), authorization.signature);
    const result = authority.verifyAuthorization(authorization, { ...options, active: pointer });
    return { signatureValid, accepted: result.valid, reason: result.reason || null };
  }
  const signed = sign(payload);
  const missing = { ...payload };
  delete missing.evidence;
  const changedHash = (evidence.evidenceHash[0] === '0' ? '1' : '0') + evidence.evidenceHash.slice(1);
  const cases = {
    signedDiagnostic: inspect(signed),
    missingEvidence: inspect(sign(missing)),
    alteredEvidence: inspect({ ...signed, payload: { ...payload, evidence: { ...commitment, evidenceHash: changedHash } } }),
    wrongGeneration: inspect(signed, { ...active, generation: active.generation + 1 }),
    unsigned: inspect({ payload }),
  };
  return {
    phase: 'pinned-offline-activation-check', environment: ENVIRONMENT, simulatedActive: active,
    targetConfigHash: TARGET, evidenceHash: evidence.evidenceHash, commitment, productionAuthorized: false,
    verifierAcceptedDiagnostic: cases.signedDiagnostic.accepted, cases,
    provenance: { proxyCommit: PROXY_COMMIT, gitFileSha256: { ...SOURCE_SHA256 }, dependency: { ...TLDTS }, node: process.version },
  };
}

module.exports = { probePinnedAuthority, checkDiagnosticEvidence };
