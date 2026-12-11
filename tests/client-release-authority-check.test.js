'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { digest } = require('../tools/final-corpus-lib');
const { probePinnedAuthority, checkDiagnosticEvidence } = require('../tools/client-release-authority-check');

const configHash = 'e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af';
const release = { configHash };
function unitEvidence(extra = {}) {
  const body = {
    phase: 'client-release-offline', configHash, diagnosticOnly: true,
    evaluationPassed: false, promotionEligible: false, unitTest: true, ...extra,
  };
  return { ...body, evidenceHash: digest(body) };
}

test('every diagnostic field is covered by its digest', () => {
  const evidence = unitEvidence();
  assert.doesNotThrow(() => checkDiagnosticEvidence(release, evidence));
  for (const modified of [{ ...evidence, unitTest: false }, { ...evidence, evidenceHash: undefined }]) {
    assert.throws(() => checkDiagnosticEvidence(release, modified), /evidence hash mismatch/);
  }
});

test('local probe requires the diagnostic phase and all three diagnostic flags even after rehashing', () => {
  for (const changed of [{ phase: 'unrecognized' }, { evaluationPassed: true }, { promotionEligible: true }, { diagnosticOnly: false }]) {
    assert.throws(() => checkDiagnosticEvidence(release, unitEvidence(changed)), /diagnostic-only/);
  }
});

test('local probe requires both release and evidence to name the pinned target', () => {
  assert.throws(() => checkDiagnosticEvidence({ configHash: '0'.repeat(64) }, unitEvidence()), /Wrong target/);
  assert.throws(() => checkDiagnosticEvidence(release, unitEvidence({ configHash: '1'.repeat(64) })), /Wrong target/);
});

test('substituting local package bytes fails before the verifier can be loaded', () => {
  assert.throws(() => probePinnedAuthority({
    proxyRepo: __dirname, tldtsBundle: __filename, release, evidence: unitEvidence(),
  }), /Pinned verifier dependency differs/);
});
