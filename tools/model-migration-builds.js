'use strict';

const { createHash } = require('node:crypto');
const C = require('./final-corpus-lib');
const { checkRelease } = require('./sites-lib');

// SHA-256 of git -c tar.umask=0002 archive --format=tar <full commit>.
// These pins identify source trees, not the resulting hosted images.
const PINS = {
  baseline: {
    commit: '72ffcedd9070956f078f815e00d4ee5699479ddc',
    sourceArchive: '3ccd6924c7d7183a4c46e5293a49942a1cd742900097eb3be516ec11fd74266d',
    configHash: 'e4104622cfe40f3dc6dc9424141877640f7a4f37f9879cc217b584b9aaf1b7e8',
    openai: { default: 'gpt-4o-mini', escalated: 'gpt-4o', jury: 'gpt-4o' }
  },
  candidate: {
    commit: '01d4ca236d388d5bb0ddce0e31dde5c66366273c',
    sourceArchive: 'aa7f163ec59926d2c409de2b96921a45304583563dc542fba0f73f9cc643c350',
    configHash: 'e933b3dcbe3cfe2f00fa6f3f6771ee6320a1775d0cadda36ce36e668f275c1a9',
    openai: { default: 'gpt-6-luna', escalated: 'gpt-6.2-sol', jury: 'gpt-6.2-sol' }
  }
};

const ANTHROPIC = { default: 'claude-sonnet-4-6', escalated: 'claude-opus-4-8', jury: 'claude-opus-5' };
const ARMS = ['baseline', 'candidate'];
const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024;
// Measure the actual view even if the Buffer has a shadowing property.
const byteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength').get;

function requireExactFields(value, fields, label) {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
    Reflect.ownKeys(value).length !== fields.length ||
    !fields.every(field => {
      const descriptor = Object.getOwnPropertyDescriptor(value, field);
      return descriptor?.enumerable && Object.hasOwn(descriptor, 'value');
    })) {
    throw new Error('Invalid ' + label + ' fields');
  }
}

function validateBuilds(builds, artifacts) {
  requireExactFields(builds, ARMS, 'build');
  requireExactFields(artifacts, ARMS, 'artifact');
  const configs = {};
  const artifactHashes = new Set();

  for (const arm of ARMS) {
    const build = builds[arm];
    const pin = PINS[arm];
    requireExactFields(build, ['commit', 'release', 'artifact'], arm + ' build');
    requireExactFields(build.artifact, ['sha256', 'bytes'], arm + ' artifact binding');
    if (build.commit !== pin.commit) throw new Error('Unexpected ' + arm + ' commit');

    const release = JSON.parse(C.canonicalJson(build.release));
    const checked = checkRelease(release, pin.configHash);
    if (!checked.valid) throw new Error('Invalid pinned ' + arm + ' release: ' + checked.reason);
    const { policy } = release.config;
    configs[arm] = release.config;
    if (C.canonicalJson(policy.models) !== C.canonicalJson({ anthropic: ANTHROPIC, openai: pin.openai })) {
      throw new Error('Unexpected ' + arm + ' model map');
    }
    if (policy.cache?.shared !== 'disabled') throw new Error('Shared cache must be disabled');
    const { escalation, serverPipeline, pipeline, excerpt, evaluator } = policy.versions;
    if (![escalation, serverPipeline, pipeline].every(C.isHash) || excerpt !== pipeline || evaluator !== pipeline) {
      throw new Error('Invalid ' + arm + ' runtime fingerprints');
    }

    const artifact = artifacts[arm];
    if (!Buffer.isBuffer(artifact)) throw new Error('Expected a Buffer for ' + arm + ' artifact');
    const size = byteLength.call(artifact);
    if (size === 0 || size > MAX_ARTIFACT_BYTES || size !== build.artifact.bytes || !C.isHash(build.artifact.sha256)) {
      throw new Error('Invalid ' + arm + ' artifact size or digest');
    }
    const sha256 = createHash('sha256').update(artifact).digest('hex');
    if (sha256 !== build.artifact.sha256) throw new Error('Unexpected ' + arm + ' artifact digest');
    artifactHashes.add(sha256);
  }

  if (artifactHashes.size !== ARMS.length) throw new Error('Build artifacts must be distinct');

  const { baseline, candidate } = configs;
  const next = candidate.policy.versions;
  const previous = baseline.policy.versions;
  if (next.escalation === previous.escalation || next.serverPipeline === previous.serverPipeline) {
    throw new Error('Expected both server runtime fingerprints to change');
  }
  baseline.policy.models.openai = PINS.candidate.openai;
  previous.escalation = next.escalation;
  previous.serverPipeline = next.serverPipeline;
  if (C.canonicalJson(baseline) !== C.canonicalJson(candidate)) throw new Error('Unexpected change beyond the model migration');
  return { sourceArchivesMatch: ARMS.every(arm => builds[arm].artifact.sha256 === PINS[arm].sourceArchive) };
}

module.exports = { validateBuilds };
