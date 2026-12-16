'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { AUTHORIZATION_PURPOSE, strictCanonicalJson } = require('../tools/sites-lib');
const { assessRecovery } = require('../tools/model-migration-recovery');
const { makeBuilds } = require('./model-migration-fixtures');

const { builds, artifacts } = makeBuilds();
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const approvalKey = publicKey.export({ format: 'pem', type: 'spki' });
const environment = 'fixture';
const now = '2027-01-13T23:59:59.999Z';
const active = { environment, generation: 2, configHash: builds.candidate.release.configHash, headHash: 'd'.repeat(64), halted: false };
const assess = overrides => assessRecovery(builds, artifacts, { environment, now, active, ...overrides });

function signedContext(target, source, overrides = {}) {
  const { configHash } = builds[target].release;
  const prior = { ...active, configHash: builds[source].release.configHash };
  const payload = {
    v: 2, kind: 'release-activation', authorizationId: 'fixture_0123456789', action: 'rollback',
    environment, configHash, expectedGeneration: prior.generation, expectedHeadHash: prior.headHash,
    expectedConfigHash: prior.configHash, issuedAt: '2027-01-13T23:50:00Z', expiresAt: '2027-01-14T00:10:00Z',
    evidence: { phase: 'step2-final', configHash, evidenceHash: 'a'.repeat(64), protocolHash: 'b'.repeat(64),
      corpusHash: 'c'.repeat(64), evaluationPassed: true, promotionEligible: true, diagnosticOnly: false },
    ...overrides
  };
  const signature = crypto.sign(null, Buffer.from(AUTHORIZATION_PURPOSE + strictCanonicalJson(payload)), privateKey).toString('base64');
  return { active: prior, approvalKey, authorizations: { [target]: { payload, signature } } };
}

test('recovery distinguishes missing, halted, invalid, unknown and current state without assuming approval', () => {
  assert.equal(assess().baseline.approval, 'missing');
  assert.equal(assess().candidate.state, 'already-active');
  assert.equal(assess({ active: null }).baseline.state, 'missing-active-state');
  assert.equal(assess({ active: { ...active, halted: true } }).baseline.state, 'halted');
  assert.equal(assess({ active: { ...active, configHash: 'a'.repeat(64) } }).baseline.state, 'unexpected-source');
  for (const change of [{ generation: 0 }, { headHash: '' }, { halted: undefined }, { environment: 'elsewhere' }]) {
    assert.equal(assess({ active: { ...active, ...change } }).baseline.state, 'invalid-active-state');
  }
  for (const change of [{ now: undefined }, { now: '2027-02-30T00:00:00Z' }, { environment: '' }]) {
    assert.throws(() => assess(change), /timestamp|environment/);
  }
  assert.throws(() => assessRecovery(builds, { ...artifacts, baseline: artifacts.candidate }, { now, environment, active }), /artifact/);
});

test('a matching signed rollback binding in either direction remains diagnostic only', () => {
  for (const [target, source] of [['baseline', 'candidate'], ['candidate', 'baseline']]) {
    const context = signedContext(target, source);
    const report = assess(context);
    assert.equal(report[target].state, 'opposite-active');
    assert.equal(report[target].approval, 'matching-signed-binding');
    assert.equal(report.sourceArchivesMatch, false);
    const malformed = structuredClone(context);
    malformed.authorizations[target].signature += ' ';
    assert.equal(assess(malformed)[target].approval, 'invalid');
    assert.equal(report[source].state, 'already-active');
    assert.equal(report.deploymentAllowed, false);
    assert.equal(report.diagnosticOnly, true);
    assert.equal(report.evaluationPassed, false);
    assert.equal(report.promotionEligible, false);
    assert.equal(assess({ ...context, approvalKey: undefined })[target].approval, 'missing-key');
  }
});

test('the baseline cutoff is inclusive even with a matching proof', () => {
  const cutoff = '2027-01-14T00:00:00Z';
  const report = assess({ ...signedContext('baseline', 'candidate'), now: cutoff });
  assert.equal(report.baseline.support, 'past-cutoff');
  assert.equal(report.baseline.approval, 'unchecked');
  assert.equal(report.deploymentAllowed, false);
  assert.equal(assess({ ...signedContext('candidate', 'baseline'), now: cutoff }).candidate.approval, 'matching-signed-binding');
});

test('only a fresh rollback signature bound to this destination, source, target and step2-final can match', () => {
  for (const change of [{ action: 'activate' }, { expectedGeneration: 1 }, { expectedHeadHash: 'a'.repeat(64) },
    { expectedConfigHash: 'a'.repeat(64) }, { configHash: active.configHash }, { environment: 'other' },
    { expiresAt: now }, { issuedAt: '2027-01-14T00:00:00Z' }, { evidence: { phase: 'maintenance-final' } }]) {
    assert.equal(assess(signedContext('baseline', 'candidate', change)).baseline.approval, 'invalid');
  }
  const context = signedContext('baseline', 'candidate');
  assert.equal(assess({ ...context, approvalKey: privateKey.export({ format: 'pem', type: 'pkcs8' }) }).baseline.approval, 'invalid');
  assert.equal(assess({ ...context, active: { ...active, halted: true } }).baseline.approval, 'unchecked');
  context.authorizations.baseline.signature = '';
  assert.equal(assess(context).baseline.approval, 'invalid');
});
