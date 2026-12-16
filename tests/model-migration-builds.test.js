'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const test = require('node:test');
const { validateBuilds } = require('../tools/model-migration-builds');
const { checkRelease, releaseConfigHash } = require('../tools/sites-lib');
const releases = require('./fixtures/model-migration-releases.json');
const { makeBuilds } = require('./model-migration-fixtures');

function describeArtifact(artifact) {
  return { bytes: artifact.length, sha256: createHash('sha256').update(artifact).digest('hex') };
}

test('accepts the two exact releases and rehashed distinct artifacts without modifying the inputs', () => {
  const { builds, artifacts } = makeBuilds();
  const before = structuredClone(builds);
  assert.equal(validateBuilds(builds, artifacts).sourceArchivesMatch, false);
  assert.deepEqual(builds, before);
});

test('rejects swapped releases and mismatched commit pins', () => {
  const { builds, artifacts } = makeBuilds();
  builds.baseline.release = builds.candidate.release;
  assert.throws(() => validateBuilds(builds, artifacts), /pinned baseline release/);
  builds.baseline.release = structuredClone(releases.baseline);
  builds.candidate.commit = builds.baseline.commit;
  assert.throws(() => validateBuilds(builds, artifacts), /candidate commit/);
});

test('rejects malformed release envelopes and validly rehashed policy drift', () => {
  const proof = { ...releases.candidate, extra: true };
  const bad = makeBuilds();
  bad.builds.candidate.release = proof;
  assert.throws(() => validateBuilds(bad.builds, bad.artifacts), /pinned candidate release/);

  for (const drift of [
    policy => { policy.models.openai.jury = policy.models.openai.default; },
    policy => { policy.models.anthropic.default = policy.models.anthropic.escalated; },
    policy => { policy.cache.shared = 'enabled'; },
    policy => { policy.versions.pipeline = 'a'.repeat(64); },
    policy => { policy.versions.escalation = releases.baseline.config.policy.versions.escalation; },
    policy => { policy.promptHashes.analyzer = 'a'.repeat(64); }
  ]) {
    const { builds, artifacts } = makeBuilds();
    const { release } = builds.candidate;
    drift(release.config.policy);
    release.configHash = releaseConfigHash(release.config);
    assert.ok(checkRelease(release).valid);
    assert.throws(() => validateBuilds(builds, artifacts), /pinned candidate release/);
  }
});

test('requires exact descriptors and recomputes the digest of each Buffer', () => {
  const { builds, artifacts } = makeBuilds();
  assert.throws(() => validateBuilds({ ...builds, extra: null }, artifacts), /build fields/);
  assert.throws(() => validateBuilds(builds, { ...artifacts, extra: null }), /artifact fields/);
  builds.baseline.path = 'baseline.zip';
  assert.throws(() => validateBuilds(builds, artifacts), /baseline build fields/);
  delete builds.baseline.path;
  const binding = builds.baseline.artifact;
  builds.baseline.artifact = { ...binding, path: 'baseline.zip' };
  assert.throws(() => validateBuilds(builds, artifacts), /artifact binding fields/);
  builds.baseline.artifact = { ...binding, bytes: binding.bytes + 1 };
  assert.throws(() => validateBuilds(builds, artifacts), /artifact size or digest/);
  builds.baseline.artifact = binding;
  assert.throws(() => validateBuilds(builds, { ...artifacts, baseline: new Uint8Array(artifacts.baseline) }), /Expected a Buffer/);
  artifacts.baseline[0] ^= 1;
  assert.throws(() => validateBuilds(builds, artifacts), /Unexpected baseline artifact digest/);
});

test('rejects equal content and out-of-range artifact lengths', () => {
  const { builds, artifacts } = makeBuilds();
  artifacts.candidate = Buffer.from(artifacts.baseline);
  builds.candidate.artifact = describeArtifact(artifacts.candidate);
  assert.throws(() => validateBuilds(builds, artifacts), /must be distinct/);

  artifacts.candidate = Buffer.alloc(0);
  builds.candidate.artifact = describeArtifact(artifacts.candidate);
  assert.throws(() => validateBuilds(builds, artifacts), /artifact size or digest/);

  artifacts.candidate = Buffer.allocUnsafeSlow(256 * 1024 * 1024 + 1);
  builds.candidate.artifact = { bytes: artifacts.candidate.length, sha256: '0'.repeat(64) };
  assert.throws(() => validateBuilds(builds, artifacts), /artifact size or digest/);
});
