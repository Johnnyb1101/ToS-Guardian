'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { verifyReleaseBuilds } = require('../tools/client-release-builds');
const { bodyHash } = require('../tools/final-corpus-lib');

function inputWith(file) {
  const arm = { releaseFile: file, extensionDir: file, imageArchive: file };
  return { v: 1, baseline: { ...arm }, candidate: { ...arm },
    extensionRepo: file, proxyRepo: file, ociMeasurement: file };
}

function tempDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tos-client-release-builds-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('release preflight rejects caller-supplied identity pins', async () => {
  const input = inputWith(process.execPath);
  input.candidate.configHash = '0'.repeat(64);
  await assert.rejects(verifyReleaseBuilds(input), /Exact release build inputs/);
});

test('release preflight rejects relative paths', async () => {
  const input = inputWith(process.execPath);
  input.baseline.imageArchive = './baseline-runtime.oci.tar';
  await assert.rejects(verifyReleaseBuilds(input), /absolute local paths/);
});

test('release preflight rejects a substituted OCI inventory before reading builds', async t => {
  const file = path.join(tempDirectory(t), 'measurement.json');
  fs.writeFileSync(file, '{}');
  await assert.rejects(verifyReleaseBuilds(inputWith(file)), /OCI inventory digest differs/);
});

const retainedInput = process.env.TOS_OFFLINE_CLIENT_BUILD_INPUT;
if (retainedInput) {
  const input = JSON.parse(fs.readFileSync(retainedInput, 'utf8').replace(/^\uFEFF/, ''));

  test('retained releases, builds and migration bytes verify while out-of-scope behavior blocks readiness', async () => {
    const receipt = await verifyReleaseBuilds(input);
    assert.equal(receipt.hash, bodyHash(receipt));
    assert.equal(receipt.ready, false);
    assert.deepEqual(receipt.blockers.map(blocker => blocker.path), ['background.js', 'evaluator.js', 'tosUtils.js']);
    assert.equal(receipt.baseline.extension.files.length, 20);
    assert.equal(receipt.candidate.extension.files.length, 21);
    assert.equal(receipt.migrationManifest.files.length, 9);
    assert.equal(receipt.migrationManifest.hash, receipt.candidate.release.config.policy.versions.migrationManifest);
    assert.equal(receipt.candidate.release.config.policy.versions.pipeline, receipt.candidate.extension.policyHash);
    assert.equal(receipt.changes.proxyFiles.length, 4);
    assert.equal(receipt.changes.proxyPackages.length, 9);
  });

  test('retained release preflight rejects an exact valid config on the wrong side', async () => {
    const swapped = { ...input, baseline: { ...input.baseline, releaseFile: input.candidate.releaseFile } };
    await assert.rejects(verifyReleaseBuilds(swapped), /baseline release did not verify: release configHash differs/);
  });

  test('retained release preflight rejects modified shipped files', async t => {
    const extensionDir = path.join(tempDirectory(t), 'extension');
    fs.cpSync(input.baseline.extensionDir, extensionDir, { recursive: true });
    fs.appendFileSync(path.join(extensionDir, 'LICENSE-NOTICE'), 'Unpinned file');
    const tampered = { ...input, baseline: { ...input.baseline, extensionDir } };
    await assert.rejects(verifyReleaseBuilds(tampered), /Chrome build files differ/);
  });

  test('retained release preflight rejects the candidate archive in the baseline slot', async () => {
    const swapped = { ...input, baseline: { ...input.baseline, imageArchive: input.candidate.imageArchive } };
    await assert.rejects(verifyReleaseBuilds(swapped), /OCI archive size differs/);
  });
}
