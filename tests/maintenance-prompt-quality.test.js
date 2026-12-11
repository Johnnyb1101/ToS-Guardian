'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const Q = require('../tools/maintenance-prompt-quality');
const { checkAnalyzerHeadings } = require('../tools/maintenance-prompt-quality-provider');
const F = require('../tools/maintenance-final-evidence');
const C = require('../tools/final-corpus-lib');
const { releaseConfigHash } = require('../tools/sites-lib');
const { readSources } = require('../tools/maintenance-prompt-quality-runner');
const { ANTHROPIC_INPUT_CHECK: anthropicInputCheck, createQualityFixture } = require('./maintenance-prompt-quality-fixtures');
const historicalPair = require('./maintenance-prompt-quality-observed-builds.json');
const materialPair = require('./maintenance-prompt-quality-material-builds.json');
const clausePair = require('./maintenance-prompt-quality-clause-builds.json');
const { offlineComparisonHash, classifierHash, candidate, additionalOfflineSources } =
  require('./maintenance-prompt-quality-opt-out-builds.json');
const optOutPair = { offlineComparisonHash, builds: { baseline: clausePair.builds.candidate, candidate } };

const fixture = createQualityFixture();
const guardedFixture = createQualityFixture(undefined, { checkAnthropicInput: true });
const guardedProtocol = guardedFixture.protocol;
assert.deepEqual(Q.validatePromptQualityProtocol(fixture.protocol), { valid: true, reasons: [] });
assert.equal(Object.hasOwn(fixture.protocol, 'anthropicInputCheck'), false);
assert.equal(guardedProtocol.v, fixture.protocol.v);
assert.deepEqual(guardedProtocol.anthropicInputCheck, anthropicInputCheck);
assert.notEqual(guardedProtocol.hash, fixture.protocol.hash);
assert.throws(() => Q.verifyPromptQualityPreregistration({ ...fixture, protocol: guardedProtocol }), /preregistration declaration/);
assert.deepEqual(Q.verifyPromptQualityPreregistration(guardedFixture), guardedFixture.preregistration.payload);
for (const malformed of [
  null, { method: 'count-tokens' }, { ...anthropicInputCheck, method: 'local-estimate' },
  { ...anthropicInputCheck, maxEstimatedInputTokens: 56_001 }, { ...anthropicInputCheck, maxInputTokens: 64_001 },
  { ...anthropicInputCheck, extra: true },
]) {
  assert.throws(() => Q.createPromptQualityProtocol({ ...fixture.spec, anthropicInputCheck: malformed }));
}
assert.equal(F.validateFinalProtocol(fixture.protocol).valid, false);
const oldEvidence = F.validateFinalEvidence(fixture.protocol, {}, {});
assert.equal(oldEvidence.evaluationPassed, false);
assert.throws(() => F.authorizationEvidence(oldEvidence));
for (const mutate of [
  s => { s.mode = 'observed'; },
  s => { s.corpus.samples.push({ ...s.corpus.samples[0], id: 'duplicate' }); },
  s => { s.corpus.samples[0].provenance.capturedAt = '2026-12-01T00:00:00.000Z'; },
  s => { s.corpus.requiredCoverage.push('missing'); },
  s => { s.reviewers.protocol = s.reviewers.human; },
  s => { s.repetitions = 10000; },
  s => { s.criteria.maxFabrications = 2; },
  s => { s.builds.candidate.release.config.policy.cache.shared = 'enabled';
    s.builds.candidate.release.configHash = releaseConfigHash(s.builds.candidate.release.config); },
  s => { s.builds.candidate.release.config.policy.versions.promptComposition = s.builds.baseline.release.config.policy.versions.promptComposition;
    s.builds.candidate.release.configHash = releaseConfigHash(s.builds.candidate.release.config); },
]) {
  const spec = structuredClone(fixture.spec);
  mutate(spec);
  assert.throws(() => Q.createPromptQualityProtocol(spec));
}
assert.deepEqual(Q.verifyPromptQualityPreregistration(fixture), fixture.preregistration.payload);
assert.notEqual(Q.promptQualityPreregistrationMessage(fixture.preregistration.payload), F.observationMessage(fixture.preregistration.payload));
const { preregistration, reviewerRegistry } = fixture;
assert.throws(() => Q.verifyPromptQualityPreregistration({ ...fixture, now: '2026-11-25T00:00:00.000Z' }));
assert.throws(() => Q.verifyPromptQualityPreregistration({ ...fixture, attachments: new Map() }));
assert.throws(() => Q.verifyPromptQualityPreregistration({ ...fixture, preregistration: { ...preregistration, signature: Buffer.alloc(64).toString('base64') } }));
assert.throws(() => Q.verifyPromptQualityPreregistration({ ...fixture, reviewerRegistry: { ...reviewerRegistry,
  human: { ...reviewerRegistry.human, publicKey: reviewerRegistry.execution.publicKey } } }));
if (process.platform === 'win32') {
  const journalDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-quality-plan-'));
  try {
    const input = { ...fixture.planInput, journalDirectory };
    const plan = Q.createPromptQualityPlan(input);
    assert.deepEqual(Q.validatePromptQualityPlan(plan, plan.hash), plan);
    assert.equal(plan.runs.length, 4);
    assert.equal(plan.calls.length, 16);
    assert.equal(plan.budget.planHash, plan.hash);
    assert.deepEqual(plan.calls, plan.budget.calls);
    const guardedPricing = guardedFixture.pricing;
    const guardedInput = { ...input, protocol: guardedProtocol, pricing: guardedPricing };
    const guardedPlan = Q.createPromptQualityPlan(guardedInput);
    assert.deepEqual(Q.validatePromptQualityPlan(guardedPlan, guardedPlan.hash), guardedPlan);
    assert.equal(guardedPlan.calls.length, plan.calls.length);
    assert.notEqual(guardedPlan.hash, plan.hash);
    for (const [index, call] of guardedPlan.calls.entries()) {
      if (call.id.startsWith('anthropic:') && !call.id.endsWith(':independent')) {
        assert.deepEqual(call, { ...plan.calls[index], maxInputTokens: 64_000 });
      } else {
        assert.deepEqual(call, plan.calls[index]);
      }
    }
    assert.ok(guardedPlan.budget.totalMicrodollars < plan.budget.totalMicrodollars);
    for (const stage of ['analyzer', 'critic', 'judge']) {
      for (const maxInputTokens of [63_999, 64_001]) {
        const pricing = structuredClone(guardedPricing);
        pricing.anthropic[stage].maxInputTokens = maxInputTokens;
        assert.throws(() => Q.createPromptQualityPlan({ ...guardedInput, pricing }));
      }
    }
    assert.throws(() => Q.validatePromptQualityPlan({ ...plan, runs: [] }, plan.hash));
    assert.throws(() => Q.validatePromptQualityPlan(plan, C.hashText('other plan')));
    assert.throws(() => Q.createPromptQualityPlan({ ...input, limitMicrodollars: 1 }));
    for (const mutate of [
      p => { p.openai.analyzer.maxOutputTokens = 1; }, p => { p.independent.inputMicrodollarsPerMillion = 0; },
      p => { p.anthropic.judge.responseModel = 'different-model'; }, p => { delete p.independent; },
    ]) {
      const pricing = structuredClone(input.pricing);
      mutate(pricing);
      assert.throws(() => Q.createPromptQualityPlan({ ...input, pricing }));
    }
    assert.deepEqual(fs.readdirSync(journalDirectory), []);
  } finally { fs.rmdirSync(journalDirectory); }
}
console.log('PASS prompt quality protocol, preregistration, release-scope isolation and plan checks');

function createReviewedObservedFixture(pair = materialPair) {
  const fixture = createQualityFixture(undefined, { checkAnthropicInput: true, fixedChecklist: true, deferredClaims: true });
  const { spec } = fixture;
  spec.mode = 'observed';
  spec.offlineComparisonHash = pair.offlineComparisonHash;
  spec.builds = structuredClone(historicalPair.builds);
  spec.corpus.samples[0].provenance.method = 'official-capture';
  // The exact pairs share the remaining release fields and runtime with the historical fixture.
  for (const arm of ['baseline', 'candidate']) {
    const { commit, artifact, configHash, analyzer, promptComposition, serverPipeline } = pair.builds[arm];
    const build = spec.builds[arm];
    Object.assign(build, { commit, artifact: structuredClone(artifact) });
    const { policy } = build.release.config;
    policy.promptHashes.analyzer = analyzer;
    Object.assign(policy.versions, { promptComposition, serverPipeline });
    build.release.configHash = configHash;
  }
  return fixture;
}

test('the reviewed material-terms pair admits an observed protocol with fixed checklists and claim IDs', () => {
  const { spec, attachments } = createReviewedObservedFixture();
  const protocol = Q.createPromptQualityProtocol(spec);
  assert.deepEqual(Q.validatePromptQualityProtocol(protocol), { valid: true, reasons: [] });
  assert.equal(protocol.v, 2);
  assert.equal(protocol.independentJudge.findingsFormat, 'claim-ids');
  assert.ok(readSources(protocol, attachments).get('sample').checkpoints.has('email'));
});

test('continuing after an Analyzer output limit requires a newly signed deferred protocol', () => {
  const { spec, protocol, preregistration, reviewerRegistry, attachments, now } =
    createQualityFixture(undefined, { fixedChecklist: true, deferredClaims: true });
  const opted = Q.createPromptQualityProtocol({ ...spec, analyzerOutputLimitPolicy: 'continue' });
  assert.notEqual(opted.hash, protocol.hash);
  assert.throws(() => Q.verifyPromptQualityPreregistration({ protocol: opted, preregistration, reviewerRegistry, attachments, now }),
    /preregistration declaration/);
  for (const policy of [false, null, 'retry', 'skip']) {
    assert.throws(() => Q.createPromptQualityProtocol({ ...spec, analyzerOutputLimitPolicy: policy }), /output-limit continuation/);
  }
  for (const other of [fixture.spec, createQualityFixture(undefined, { fixedChecklist: true, numberedPassages: true }).spec]) {
    assert.throws(() => Q.createPromptQualityProtocol({ ...other, analyzerOutputLimitPolicy: 'continue' }), /output-limit continuation/);
  }
});

for (const [name, pair] of [
  ['material-terms', materialPair], ['clause-grounding', clausePair], ['scoped opt-out', optOutPair],
]) {
  test(`the reviewed ${name} pair plans only capture stages for both providers`, {
    skip: process.platform !== 'win32' && 'Local plan creation requires a verified Windows journal path',
  }, () => {
    const { spec, pricing, planInput } = createReviewedObservedFixture(pair);
    const protocol = Q.createPromptQualityProtocol(spec);
    pricing.independent.maxInputTokens = 1_050_000;
    const journalDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-quality-observed-'));
    try {
      const plan = Q.createPromptQualityPlan({ ...planInput, protocol, pricing, journalDirectory });
      assert.deepEqual(Q.validatePromptQualityPlan(plan, plan.hash), plan);
      assert.deepEqual(plan.calls.map(call => call.id), ['anthropic', 'openai'].flatMap(provider =>
        ['baseline', 'candidate'].flatMap(arm =>
          ['analyzer', 'critic', 'judge'].map(stage => [provider, arm, 'sample', 1, stage].join(':')))));
      assert.deepEqual(fs.readdirSync(journalDirectory), []);
    } finally { fs.rmdirSync(journalDirectory); }
  });
}

function assertExactObservedAdmission(spec, classifierHash, wrongPair) {
  for (const digest of [classifierHash, '0'.repeat(64)]) {
    assert.throws(() => Q.createPromptQualityProtocol({ ...spec, offlineComparisonHash: digest }), /Unknown offline comparison/u);
  }
  assert.throws(() => Q.createPromptQualityProtocol({ ...spec, offlineComparisonHash: wrongPair.offlineComparisonHash }),
    /Invalid pinned baseline release/u);
  assert.throws(() => Q.createPromptQualityProtocol({ ...spec, builds: wrongPair.builds }), /Invalid pinned baseline release/u);
  assert.throws(() => Q.createPromptQualityProtocol({ ...spec,
    builds: { baseline: spec.builds.candidate, candidate: spec.builds.baseline },
  }), /Invalid pinned baseline release/u);
  for (const arm of ['baseline', 'candidate']) {
    for (const tamper of [
      build => { build.commit = '0'.repeat(40); },
      build => { build.artifact.sha256 = '0'.repeat(64); },
      build => { build.artifact.bytes--; },
      build => { build.artifact.manifestDigest = 'sha256:' + '0'.repeat(64); },
      build => { build.runtime.node = 'v22.0.0'; },
    ]) {
      const altered = structuredClone(spec);
      tamper(altered.builds[arm]);
      assert.throws(() => Q.createPromptQualityProtocol(altered), new RegExp('Observed build identity differs from reviewed ' + arm, 'u'));
    }
    const altered = structuredClone(spec);
    const { release } = altered.builds[arm];
    release.config.policy.limits.analyzerSourceChars--;
    release.configHash = releaseConfigHash(release.config);
    assert.throws(() => Q.createPromptQualityProtocol(altered), new RegExp('Invalid pinned ' + arm + ' release', 'u'));
  }
  const legacy = createQualityFixture().spec;
  legacy.corpus.samples[0].provenance.method = 'official-capture';
  assert.throws(() => Q.createPromptQualityProtocol({ ...legacy, mode: 'observed', builds: spec.builds,
    offlineComparisonHash: spec.offlineComparisonHash,
  }), /requires the fixed-checklist protocol/u);
  const missingChecklist = structuredClone(spec);
  delete missingChecklist.corpus.samples[0].checklist;
  assert.throws(() => Q.createPromptQualityProtocol(missingChecklist), /Malformed or duplicate corpus sample/u);
}

test('the observed material-terms pair rejects the classifier digest, wrong builds, and earlier protocol shapes', () => {
  const { spec } = createReviewedObservedFixture();
  assertExactObservedAdmission(spec, '7bd3009e865c63302c870c068c7aff4964e2d34be6c0891f223ab68c2762d9da',
    historicalPair);
});

test('the reviewed clause-grounding pair admits a fresh v2 observed protocol', () => {
  const { spec, attachments } = createReviewedObservedFixture(clausePair);
  const protocol = Q.createPromptQualityProtocol(spec);
  assert.deepEqual(Q.validatePromptQualityProtocol(protocol), { valid: true, reasons: [] });
  assert.equal(protocol.v, 2);
  assert.equal(protocol.offlineComparisonHash, clausePair.offlineComparisonHash);
  assert.equal(protocol.independentJudge.findingsFormat, 'claim-ids');
  assert.ok(readSources(protocol, attachments).get('sample').checkpoints.has('email'));
});

test('the observed clause-grounding pair rejects the classifier digest, wrong builds, and earlier protocol shapes', () => {
  const { spec } = createReviewedObservedFixture(clausePair);
  const prior = createReviewedObservedFixture().spec;
  assertExactObservedAdmission(spec, clausePair.classifierHash, prior);

  const freshWithWrongBaseline = { ...spec.builds, baseline: prior.builds.baseline };
  assert.throws(() => Q.createPromptQualityProtocol({ ...spec, builds: freshWithWrongBaseline }), /Invalid pinned baseline release/u);
  const freshWithWrongCandidate = { ...spec.builds, candidate: prior.builds.baseline };
  assert.throws(() => Q.createPromptQualityProtocol({ ...spec, builds: freshWithWrongCandidate }), /Invalid pinned candidate release/u);
});

test('the reviewed scoped opt-out pair admits a fresh v2 observed protocol', () => {
  const { spec, attachments } = createReviewedObservedFixture(optOutPair);
  const protocol = Q.createPromptQualityProtocol(spec);
  assert.deepEqual(Q.validatePromptQualityProtocol(protocol), { valid: true, reasons: [] });
  assert.equal(protocol.v, 2);
  assert.equal(protocol.offlineComparisonHash, offlineComparisonHash);
  assert.equal(protocol.independentJudge.findingsFormat, 'claim-ids');
  assert.ok(readSources(protocol, attachments).get('sample').checkpoints.has('email'));
});

test('the observed scoped opt-out pair rejects the classifier digest, wrong builds, and earlier protocol shapes', () => {
  const { spec } = createReviewedObservedFixture(optOutPair);
  const prior = createReviewedObservedFixture(clausePair).spec;
  assertExactObservedAdmission(spec, classifierHash, prior);
  for (const arm of ['baseline', 'candidate']) {
    const builds = { ...spec.builds, [arm]: prior.builds.baseline };
    assert.throws(() => Q.createPromptQualityProtocol({ ...spec, builds }), new RegExp('Invalid pinned ' + arm + ' release', 'u'));
  }
});

test('observed scoped opt-out corpus rejects reused URLs and bytes from the reviewed exclusions', () => {
  const { spec } = createReviewedObservedFixture(optOutPair);
  for (const { url, sha256 } of [...clausePair.additionalOfflineSources, ...additionalOfflineSources]) {
    assertOfflineSourceRejected(spec, url, sha256);
  }
  assertOfflineSourceRejected(spec, 'https://proton.me/legal/terms',
    'bcce3938850e79a151bcd6c00f999826c7388b2e17afe0c962ef3c72ab60eb3e');
});

test('observed material-terms corpus rejects reused URLs and bytes', () => {
  const { spec } = createReviewedObservedFixture();
  for (const [url, digest] of [
    // Global comparison, material classification, prior quality runs, and excluded capture.
    ['https://proton.me/legal/terms', 'bcce3938850e79a151bcd6c00f999826c7388b2e17afe0c962ef3c72ab60eb3e'],
    ['https://www.uspto.gov/terms-use-uspto-websites', 'a1eda8e508a2770b9bb8edbdadec1522c2070531cfa6dd8ffd9b9fdaeab8b040'],
    ['https://creativecommons.org/terms/', '5271e36b0d571a1a1a8bb4f6775f3d236e9d046a0a1a2cd26ea0fe118083888d'],
    ['https://signal.org/legal/', '102d5799daf885dc767792e4e99ec0227971bfb4e1807d7bd9e084cc288b1bcd'],
    ['https://www.login.gov/policy/rules-of-use/', '0dbb01f84fa41f5d22c3d673bad150993c6b1af2665c5a3ad119004b0c806b2f'],
  ]) {
    assertOfflineSourceRejected(spec, url, digest);
  }
});

test('observed clause-grounding corpus rejects reused URLs and bytes from the reviewed exclusions', () => {
  const { spec } = createReviewedObservedFixture(clausePair);
  for (const { url, sha256 } of clausePair.additionalOfflineSources) {
    assertOfflineSourceRejected(spec, url, sha256);
  }
  assertOfflineSourceRejected(spec, 'https://proton.me/legal/terms',
    'bcce3938850e79a151bcd6c00f999826c7388b2e17afe0c962ef3c72ab60eb3e');
});

function assertOfflineSourceRejected(spec, url, digest) {
  const normalizedVariant = new URL(url);
  normalizedVariant.hostname = normalizedVariant.hostname.replace(/^www\./u, '');
  normalizedVariant.pathname = normalizedVariant.pathname.replace(/\/+$/u, '') + '/';
  normalizedVariant.search = '?new=capture';
  const changedUrl = structuredClone(spec);
  changedUrl.corpus.samples[0].provenance.url = normalizedVariant.href;
  assert.throws(() => Q.createPromptQualityProtocol(changedUrl), /Offline comparison corpus cannot be reused/u, url);
  const changedBytes = structuredClone(spec);
  changedBytes.corpus.samples[0].source.sha256 = digest;
  assert.throws(() => Q.createPromptQualityProtocol(changedBytes), /Offline comparison corpus cannot be reused/u, digest);
}

test('the historical observed pair still admits fixed checklists with legacy grading', () => {
  const { spec } = createQualityFixture(undefined, { fixedChecklist: true });
  spec.corpus.samples[0].provenance.method = 'official-capture';
  const protocol = Q.createPromptQualityProtocol({ ...spec, ...historicalPair, mode: 'observed' });
  assert.deepEqual(Q.validatePromptQualityProtocol(protocol), { valid: true, reasons: [] });
});

test('v2 analyzer headings accept each plain risk rating with trailing spaces or tabs', () => {
  for (const rating of ['Low', 'Moderate', 'High']) {
    const summary = analyzerSummaryWithRisk(['🧭 RISK LEVEL \t', rating + '  \t', '']);
    assert.deepEqual(checkAnalyzerHeadings(summary, 2), { passed: true, missing: [] });
    assert.deepEqual(checkAnalyzerHeadings(summary.replaceAll('\n', '\r\n'), 2), { passed: true, missing: [] });
  }
});

test('v2 analyzer headings distinguish missing risk headings, missing values and invalid values', () => {
  const heading = '🧭 RISK LEVEL';
  assert.deepEqual(checkAnalyzerHeadings(analyzerSummaryWithRisk([]), 2),
    { passed: false, missing: [heading], riskLevelIssue: 'missing-heading' });
  for (const block of [[heading], [heading, ' ', '\t']]) {
    assert.deepEqual(checkAnalyzerHeadings(analyzerSummaryWithRisk(block), 2),
      { passed: false, missing: [], riskLevelIssue: 'missing-value' });
  }
  for (const value of [
    'Not covered in this document.', 'Medium', 'low', ' High', 'High\u00a0', '**High**',
    'Low or Moderate', 'Low.', 'Low because collection is minimal.', 'Low\nHigh', 'Low\nFurther explanation.',
    '\nLow',
  ]) {
    assert.deepEqual(checkAnalyzerHeadings(analyzerSummaryWithRisk([heading, value]), 2),
      { passed: false, missing: [], riskLevelIssue: 'invalid-value' }, value);
  }
});

test('v1 analyzer heading checks retain their historical shape and heading-only validation', () => {
  assert.deepEqual(checkAnalyzerHeadings(analyzerSummaryWithRisk(['🧭 RISK LEVEL'])),
    { passed: true, missing: [] });
  assert.deepEqual(checkAnalyzerHeadings(analyzerSummaryWithRisk([])),
    { passed: false, missing: ['🧭 RISK LEVEL'] });
});

function analyzerSummaryWithRisk(riskBlock) {
  return [
    '🧭 BOTTOM LINE', 'Fixture summary.', '', ...riskBlock, '📥 WHAT THEY COLLECT',
    '🔴 DATA SELLING & SHARING', '🔴 OPT-OUT RIGHTS', '📋 HOW TO OPT OUT RIGHT NOW',
    '🟡 AUTO-RENEWAL & BILLING', '🟢 DATA DELETION RIGHTS',
  ].join('\n');
}
