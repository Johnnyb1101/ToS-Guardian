'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { canonicalJson, digest, seal } = require('./final-corpus-lib');
const { captureBuild } = require('./maintenance-build-inventory');
const { localPaths } = require('./maintenance-local-path');
const { parseUnambiguousJson } = require('./maintenance-observed-live-transport');
const { checkRelease } = require('./sites-lib');

const PINS = {
  baseline: {
    configHash: '2afe5ea938fe138ee68f2880bfcd3d65131431a49c5da121e81955dfddaab085',
    extensionCommit: '5c155e61cb6d3d4a8ca8b4f5d25059dd561a3464',
    extensionFilesHash: '07a0bb98b4501e3040c6b80b75ac6394341746ec4421093e2af3282ca139da14',
    proxyCommit: 'e0f9b2b6540bb13e066b94076aa2f1307fcf3b53',
    archive: {
      sha256: '9853c094c3bef3e1804e7dd3f9fec79ac93f905851eb14c1ca493c7b24adad23',
      bytes: 264314880,
      manifestDigest: 'sha256:d5c7e2dd54837955a270990824505a3734eab19a9bd0a272a91e66a1491a2024',
    },
  },
  candidate: {
    configHash: 'e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af',
    extensionCommit: '68fa43f32c287f1edce6665df0303c35ff34a226',
    extensionFilesHash: '1eba6db163e450aee190547cf80e36b154cff1fdc06ad0f49be04b090cd1039a',
    proxyCommit: '6b818e7a13f0f8575d20bc4a5df9b01521c90edf',
    archive: {
      sha256: 'aea17d48af7c39e5090f14797731c6fdcefa5bc5de20a6c20bbb30ab7129fb08',
      bytes: 264284160,
      manifestDigest: 'sha256:03ea83c81a47b1f85df69fa2b194445d4854ec6a6c319c5387833521baf28deb',
    },
  },
};
// Retained, byte-pinned Checkpoint C OCI inventories. Only their image identities
// and inventories apply here. Their requests, replays and candidate release are
// historical measurements for a different client policy.
const OCI_MEASUREMENT_SHA256 = 'b915f613082403fdf2458a9f2bbe7affb9a87e5efa51eaa62693e3383c1ee147';
const POLICY_FILES = [
  'vendor/tldts-7.4.8.umd.min.js', 'tosUtils.js', 'evaluator.js', 'critic.js',
  'siteDatabase.js', 'episode.js', 'community.js', 'orchestrator.js', 'background.js',
  'content.js', 'manifest.json',
];
const CLIENT_VERSIONS = ['evaluator', 'excerpt', 'pipeline'];
const RELEASE_FIELDS = ['evaluator', 'excerpt', 'migrationManifest', 'pipeline', 'serverPipeline'];
const PROXY_FILES = ['index.js', 'package-lock.json', 'package.json', 'release-policy.js'];
const TERMS_COMMIT = 'cbfcc9728441667ed2e4479702660930ce5a3c9c';
const CLIENT_CHANGE_SCOPE = {
  'LICENSE': {
    commit: '11f94ce81de2d4a0213071afd8b12d5f5b68d0a0', scope: 'notice',
    behavior: 'Adds the MIT license notice to the package.',
  },
  'background.js': {
    commit: TERMS_COMMIT, scope: 'outside-critic-fix',
    behavior: 'Changes the Analyzer prompt used by local Ollama. Anthropic and OpenAI send source text and use the proxy prompt.',
  },
  'evaluator.js': {
    commit: TERMS_COMMIT, scope: 'outside-critic-fix',
    behavior: 'Excludes the optional Other Important Terms section from privacy scoring and retrieval-failure detection.',
  },
  'orchestrator.js': {
    commit: PINS.candidate.extensionCommit, scope: 'critic-fix',
    behavior: 'Preserves the signed Critic pin on pages without a shared-cache key, including after escalation.',
  },
  'tosUtils.js': {
    commit: TERMS_COMMIT, scope: 'outside-critic-fix',
    behavior: 'Recognizes, isolates and renders the optional Other Important Terms section in browser summaries.',
  },
};

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const utf8 = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const normalText = bytes => utf8(bytes).replace(/\r\n?/g, '\n');
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function requireMatch(actual, expected, message) {
  if (canonicalJson(actual) !== canonicalJson(expected)) throw new Error(message);
}

function readJson(file, expectedSha) {
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.size > 4 * 1024 * 1024) throw new Error('Invalid release build JSON file');
  const bytes = fs.readFileSync(file);
  if (expectedSha && sha256(bytes) !== expectedSha) throw new Error('Retained OCI inventory digest differs from the pinned measurement');
  return parseUnambiguousJson(utf8(bytes));
}

function runReader(command, args, label, extra = {}) {
  const result = spawnSync(command, args, {
    timeout: 20000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, ...extra,
  });
  if (result.error || result.status !== 0) throw new Error(label + ' could not be read locally');
  return result.stdout;
}

function gitSources(repo, commit, names) {
  const specs = names.map(name => commit + ':' + name);
  const output = runReader('git', ['--no-replace-objects', '-C', repo, 'cat-file', '--batch'], 'Pinned Git source', {
    input: specs.join('\n') + '\n',
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
  });
  let offset = 0;
  const sources = new Map();
  for (const name of names) {
    const lineEnd = output.indexOf(10, offset);
    const header = /^[a-f0-9]{40} blob (\d+)$/.exec(output.toString('ascii', offset, lineEnd));
    if (lineEnd < offset || !header) throw new Error('Expected pinned Git blob for ' + name);
    const next = lineEnd + 1 + Number(header[1]);
    if (output[next] !== 10) throw new Error('Incomplete pinned Git blob for ' + name);
    sources.set(name, output.subarray(lineEnd + 1, next));
    offset = next + 1;
  }
  if (offset !== output.length) throw new Error('Unexpected pinned Git source output');
  return sources;
}

function measureClient(directory, repo, pin, release) {
  const { files } = captureBuild(directory);
  if (digest(files) !== pin.extensionFilesHash) throw new Error('Chrome build files differ from the pinned inventory');
  const sources = gitSources(repo, pin.extensionCommit, files.map(file => file.path));
  const gitFiles = files.map(file => {
    const installed = fs.readFileSync(path.join(directory, file.path));
    if (installed.length !== file.bytes || sha256(installed) !== file.sha256) throw new Error('Chrome build bytes changed during measurement');
    const source = sources.get(file.path);
    const matches = file.path.endsWith('.png') ? installed.equals(source) : normalText(installed) === normalText(source);
    if (!matches) throw new Error('Chrome build file differs from pinned source: ' + file.path);
    return { path: file.path, bytes: source.length, sha256: sha256(source) };
  });
  const manifest = parseUnambiguousJson(utf8(sources.get('manifest.json')));
  const policyHash = sha256(JSON.stringify(POLICY_FILES.map(file => [file, normalText(sources.get(file))])));
  if (manifest.version !== '1.4.0' || CLIENT_VERSIONS.some(key => release.config.policy.versions[key] !== policyHash)) {
    throw new Error('Chrome build version or policy hash differs from the release');
  }
  return { extension: { commit: pin.extensionCommit, version: manifest.version, policyHash, files }, gitFiles };
}

async function verifyArchive(file, pin) {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.size !== pin.bytes) throw new Error('OCI archive size differs from its pin');
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== pin.sha256) throw new Error('OCI archive SHA-256 differs from its pin');
  const readEntry = entry => runReader('tar', ['-xOf', file, entry], 'Pinned OCI entry');
  const index = parseUnambiguousJson(utf8(readEntry('index.json')));
  const descriptor = index.manifests?.[0];
  const mediaType = 'application/vnd.oci.image.manifest.v1+json';
  if (index.schemaVersion !== 2 || index.manifests?.length !== 1 ||
      descriptor?.digest !== pin.manifestDigest || descriptor.mediaType !== mediaType ||
      descriptor.platform?.os !== 'linux' || descriptor.platform?.architecture !== 'amd64') {
    throw new Error('OCI archive index differs from its pinned image');
  }
  const manifest = readEntry('blobs/' + pin.manifestDigest.replace(':', '/'));
  if (manifest.length !== descriptor.size || 'sha256:' + sha256(manifest) !== pin.manifestDigest) {
    throw new Error('OCI manifest bytes differ from their pin');
  }
  return { ...pin };
}

function measureProxy(repo, pin, release, retained) {
  requireMatch(retained.image, pin.archive, 'Retained OCI measurement names a different archive');
  const { files, packages } = retained.inventory;
  const sources = gitSources(repo, pin.proxyCommit, files.map(file => file.path));
  for (const file of files) {
    const bytes = sources.get(file.path);
    const matches = value => value.length === file.bytes && sha256(value) === file.sha256;
    // The retained rebuild used Windows checkout bytes for text files.
    const checkout = () => Buffer.from(normalText(bytes).replace(/\n/g, '\r\n'));
    const convertedAtCheckout = /\.(js|json|sql|psql)$/.test(file.path) || file.path === 'test-fixtures/smoke.pdf';
    if (file.kind !== 'file' || (!matches(bytes) && (!convertedAtCheckout || !matches(checkout())))) {
      throw new Error('Retained OCI file differs from pinned proxy source: ' + file.path);
    }
  }

  const migrations = [...sources].filter(([name]) => /^migrations\/[^/]+\.(sql|psql)$/.test(name))
    .map(([name, bytes]) => {
      const normalized = normalText(bytes);
      // The legacy proxy fingerprints this exact JSON field order.
      return { bytes: Buffer.byteLength(normalized), path: name, sha256: sha256(normalized) };
    }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const migrationManifest = { files: migrations, hash: sha256(JSON.stringify({ files: migrations })) };
  // These are the exact runtime source inputs release-policy.js measures.
  const serverNames = [...sources.keys()].filter(name => /^[^/]+\.js$/.test(name) &&
    !/\.test\.js$|fixtures|\.sample\./.test(name)).concat(['package.json', 'package-lock.json']).sort();
  const serverPipeline = sha256(JSON.stringify(serverNames.map(name => [name, sha256(normalText(sources.get(name)))])));
  const versions = release.config.policy.versions;
  const migrationHashes = new Map(migrations.map(file => [file.path, file.sha256]));
  if (serverPipeline !== versions.serverPipeline ||
      migrationHashes.get('migrations/0006_release_activation.sql') !== versions.storageSchema ||
      migrationHashes.get('migrations/20261030040050_baseline_bootstrap.sql') !== versions.baselineSchema ||
      (pin === PINS.candidate && migrationManifest.hash !== versions.migrationManifest)) {
    throw new Error('Proxy runtime source or migration manifest differs from the exact release');
  }
  return { files, packages, migrationManifest };
}

function changesByPath(before, after) {
  const left = new Map(before.map(file => [file.path, file]));
  const right = new Map(after.map(file => [file.path, file]));
  return [...new Set([...left.keys(), ...right.keys()])].sort()
    .map(path => ({ path, before: left.get(path) || null, after: right.get(path) || null }))
    .filter(change => canonicalJson(change.before) !== canonicalJson(change.after));
}

function measureReleaseFields(baseline, candidate) {
  const policyOutsideVersions = ({ config }) => {
    const { versions, ...policy } = config.policy;
    return { ...config, policy };
  };
  requireMatch(policyOutsideVersions(baseline), policyOutsideVersions(candidate), 'Unexpected release configuration change outside versions');
  const before = baseline.config.policy.versions;
  const after = candidate.config.policy.versions;
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    .filter(key => before[key] !== after[key]);
  requireMatch(changed, RELEASE_FIELDS, 'Unexpected release version fingerprints');
  return changed.map(key => ({ path: 'policy.versions.' + key, before: before[key] ?? null, after: after[key] ?? null }));
}

async function verifyReleaseBuilds(input) {
  const arms = ['baseline', 'candidate'];
  const armFields = ['releaseFile', 'extensionDir', 'imageArchive'];
  if (!exact(input, ['v', ...arms, 'extensionRepo', 'proxyRepo', 'ociMeasurement']) || input.v !== 1 ||
      arms.some(arm => !exact(input[arm], armFields))) {
    throw new Error('Exact release build inputs are required');
  }
  const locations = [...arms.flatMap(arm => armFields.map(field => input[arm][field])),
    input.extensionRepo, input.proxyRepo, input.ociMeasurement];
  if (locations.some(file => typeof file !== 'string' || !path.isAbsolute(file))) {
    throw new Error('Release build inputs must use absolute local paths');
  }
  if (process.platform === 'win32') localPaths(locations);

  const measurements = readJson(input.ociMeasurement, OCI_MEASUREMENT_SHA256);
  const builds = {};
  for (const arm of arms) {
    const pin = PINS[arm];
    const { releaseFile, extensionDir, imageArchive } = input[arm];
    const record = readJson(releaseFile);
    const release = exact(record, ['release']) ? record.release : record;
    const check = checkRelease(release, pin.configHash);
    if (!check.valid) throw new Error(arm + ' release did not verify: ' + check.reason);
    const client = measureClient(extensionDir, input.extensionRepo, pin, release);
    const runtime = measureProxy(input.proxyRepo, pin, release, measurements[arm]);
    const archive = await verifyArchive(imageArchive, pin.archive);
    builds[arm] = { identity: { release, extension: client.extension, proxy: { commit: pin.proxyCommit, archive } },
      gitFiles: client.gitFiles, runtime };
  }

  const { baseline, candidate } = builds;
  requireMatch(baseline.runtime.migrationManifest, candidate.runtime.migrationManifest, 'Migration source bytes unexpectedly changed');
  const extensionFiles = changesByPath(baseline.gitFiles, candidate.gitFiles).map(change => ({
    ...change, ...CLIENT_CHANGE_SCOPE[change.path],
  }));
  requireMatch(extensionFiles.map(change => change.path), Object.keys(CLIENT_CHANGE_SCOPE), 'Unexplained Chrome runtime file changes');
  const changedPaths = new Set(extensionFiles.map(change => change.path));
  const extensionLineEndings = changesByPath(baseline.identity.extension.files, candidate.identity.extension.files)
    .filter(change => !changedPaths.has(change.path));
  const proxyFiles = changesByPath(baseline.runtime.files, candidate.runtime.files);
  requireMatch(proxyFiles.map(change => change.path), PROXY_FILES, 'Unexplained proxy runtime file changes');
  const blockers = extensionFiles.filter(change => change.scope === 'outside-critic-fix').map(change => ({
    code: 'client-change-outside-critic-fix', path: change.path, commit: change.commit, behavior: change.behavior,
  }));
  return seal({
    v: 1,
    kind: 'offline-client-release-builds',
    ready: blockers.length === 0,
    blockers,
    baseline: baseline.identity,
    candidate: candidate.identity,
    changes: {
      releaseFields: measureReleaseFields(baseline.identity.release, candidate.identity.release),
      extensionFiles,
      extensionLineEndings,
      proxyFiles,
      proxyPackages: changesByPath(baseline.runtime.packages, candidate.runtime.packages),
    },
    migrationManifest: candidate.runtime.migrationManifest,
  });
}

module.exports = { verifyReleaseBuilds };
