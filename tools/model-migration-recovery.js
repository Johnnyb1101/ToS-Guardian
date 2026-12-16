'use strict';

const { validateBuilds } = require('./model-migration-builds');
const { checkAuthorization, normalizePem } = require('./sites-lib');
const { isHash } = require('./final-corpus-lib');
const { FLAGS } = require('./maintenance-evaluation-lib');

const BASELINE_CUTOFF = Date.parse('2027-01-14T00:00:00Z');

function sourceState(active, environment, targetHash, sourceHash) {
  if (active == null) return 'missing-active-state';
  if (active.environment !== environment || !Number.isSafeInteger(active.generation) || active.generation < 1 ||
      !isHash(active.headHash) || !isHash(active.configHash) || typeof active.halted !== 'boolean') return 'invalid-active-state';
  if (active.halted) return 'halted';
  if (active.configHash === targetHash) return 'already-active';
  return active.configHash === sourceHash ? 'opposite-active' : 'unexpected-source';
}

// A matching binding cannot establish live state, unused approval or provider availability.
function bindingStatus(proof, release, state, support, { approvalKey, environment, active, now }) {
  if (!proof) return 'missing';
  if (!approvalKey) return 'missing-key';
  if (state !== 'opposite-active' || support === 'past-cutoff') return 'unchecked';
  if (!normalizePem(approvalKey).startsWith('-----BEGIN PUBLIC KEY-----')) return 'invalid';
  if (proof.payload?.action !== 'rollback' || proof.payload?.evidence?.phase !== 'step2-final') return 'invalid';
  if (typeof proof.signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(proof.signature) ||
      Buffer.from(proof.signature, 'base64').toString('base64') !== proof.signature) return 'invalid';
  const check = checkAuthorization(proof, release, approvalKey, { environment, active, now });
  return check.valid ? 'matching-signed-binding' : 'invalid';
}

function assessRecovery(builds, artifacts, context = {}) {
  const { sourceArchivesMatch } = validateBuilds(builds, artifacts);
  const { now, environment, active, authorizations } = context;
  if (typeof now !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(now) ||
      !Number.isFinite(Date.parse(now)) || new Date(now).toISOString() !== now.replace(/(:\d\d)Z$/, '$1.000Z')) {
    throw Error('Recovery requires a valid UTC timestamp (now)');
  }
  if (typeof environment !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(environment)) throw Error('Invalid recovery environment');

  function assess(target, source) {
    const { release } = builds[target];
    const state = sourceState(active, environment, release.configHash, builds[source].release.configHash);
    const support = target === 'baseline' && Date.parse(now) >= BASELINE_CUTOFF ? 'past-cutoff' : 'no-known-cutoff-reached';
    const approval = bindingStatus(authorizations?.[target], release, state, support, context);
    return { configHash: release.configHash, state, support, approval };
  }

  return { kind: 'model-migration-recovery', ...FLAGS, deploymentAllowed: false, sourceArchivesMatch,
    baseline: assess('baseline', 'candidate'), candidate: assess('candidate', 'baseline') };
}

module.exports = { assessRecovery };
