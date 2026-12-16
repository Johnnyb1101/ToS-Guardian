'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const C = require('../tools/final-corpus-lib');
const M = require('../tools/model-migration');
const { makeBuilds } = require('./model-migration-fixtures');

const roles = ['execution', 'human', 'judge'];
const keys = Object.fromEntries(roles.map(role => [role, crypto.generateKeyPairSync('ed25519')]));
const publicKeys = Object.fromEntries(roles.map(role => [role, keys[role].publicKey.export({ type: 'spki', format: 'pem' })]));
const at = minute => new Date(Date.UTC(2026, 11, 16, 16, minute)).toISOString();
const reseal = ({ hash, ...body }) => C.seal(body);

function sign(role, payload) {
  const bytes = Buffer.from(M.observationMessage(role, payload));
  return { payload, signature: crypto.sign(null, bytes, keys[role].privateKey).toString('base64') };
}

function fixture() {
  const { builds, artifacts } = makeBuilds();
  const history = {
    v: 1, inventoryIncomplete: false, sources: [{ path: 'fixture', hash: C.hashText('inventory') }],
    domains: ['prior.org'], organizationIds: ['Prior'], sourceHashes: [C.hashText('known')]
  };
  const sites = ['straightforward', 'scattered', 'linked'].map((coverage, i) => {
    const sourceText = 'Test notice ' + i;
    const domain = 'sample-' + i + '.org';
    return {
      siteId: 'site-' + i, coverage, domain, organizationId: 'Organization ' + i, docType: 'other',
      sourceText, sourceHash: C.hashText(sourceText), checklist: ['Action', 'Conditions'],
      provenance: { url: 'https://' + domain + '/terms', method: 'fixture', capturedAt: at(0) }
    };
  });
  const corpus = C.seal({ v: 1, kind: 'step2-final-corpus', purpose: 'final-evaluation-only',
    learningAllowed: false, historyHash: C.digest(history), sites });
  const spec = { mode: 'fixture', declaredAt: at(1), builds, corpus, history, rubric: 'Check claims',
    judgePrompt: 'Review against the notice' };
  const protocol = M.freezeProtocol(spec, artifacts, publicKeys);
  const context = { protocolHash: protocol.hash, publicKeys, artifacts, now: at(5) };
  let id = 0;
  function dispatch(stage, model) {
    return { id: 'call-' + (++id), stage, model, attempt: 1, finish: 'stop', serviceTier: 'default',
      requestHash: C.hashText('request-' + id), responseHash: C.hashText('response-' + id),
      inputTokens: 123, outputTokens: 45 };
  }
  const runs = [];
  for (const site of sites) for (const arm of ['baseline', 'candidate']) {
    const { release } = builds[arm];
    const models = release.config.policy.models.openai;
    const calls = [dispatch('analyzer', models.default), dispatch('critic', models.default)];
    const escalated = site.coverage === 'scattered';
    if (escalated) calls.push(dispatch('escalated', models.escalated), dispatch('critic', models.default));
    runs.push({ arm, siteId: site.siteId, sourceHash: site.sourceHash, configHash: release.configHash,
      blindId: C.hashText('blind-' + runs.length), popup: 'Summary ' + runs.length,
      selectedPass: escalated ? 2 : 1, escalated, calls });
  }
  const human = runs.map(run => ({ blindId: run.blindId, presentationHash: M.presentationHash(run),
    marks: ['met', 'met'], other: [], notes: 'Reviewed each finding against source', materialLoss: false }));
  const judge = structuredClone(human).map(grade => ({ ...grade, call: dispatch('judge', 'gpt-6.3-astra') }));
  const records = { execution: runs, human, judge };
  function evidence() {
    return Object.fromEntries(roles.map((role, i) => [role, sign(role, {
      protocolHash: protocol.hash, observedAt: at(2 + i), records: records[role]
    })]));
  }
  return { spec, protocol, context, evidence, runs, human, judge,
    review: () => M.reviewEvidence(protocol, evidence(), context) };
}

function rejected(report, reason) {
  assert.equal(report.criteriaMet, false);
  assert.equal(report.promotionEligible, false);
  assert.match(report.reasons.join(' '), reason);
}

test('six paired summaries and two escalations, with independent blind reviews, stay diagnostic', () => {
  const f = fixture();
  f.human[1].marks[0] = f.judge[1].marks[0] = 'presentation';
  f.human[3].other = f.judge[3].other = ['minor', 'judgment'];
  f.judge.reverse();
  const report = f.review();
  assert.equal(report.recordsVerified, true, report.reasons.join('; '));
  assert.equal(report.recordedAttempts, 22);
  assert.equal(report.criteriaMet, true);
  assert.equal(report.comparisons.length, 6);
  assert.equal(report.diagnosticOnly, true);
  for (const flag of ['evaluationPassed', 'promotionEligible', 'deploymentAllowed', 'spendingAuthorized']) {
    assert.equal(report[flag], false);
  }
  const final = require('../tools/maintenance-final-evidence');
  assert.throws(() => final.authorizationEvidence(report), /maintenance-final/);
  const { baseline, candidate } = f.spec.builds;
  const runtime = { node: '22.23.3', npm: '10', platform: 'linux', arch: 'x64' };
  const build = ({ release, artifact }) => ({ release, artifact, runtime });
  const result = final.validateFinalPreparation(final.createFinalPreparation(build(baseline), build(candidate)));
  assert.equal(result.valid, false);
  assert.match(result.reasons.join(' '), /models/);
  assert.equal(C.validateReleasePair(baseline.release, candidate.release, []).valid, false);
});

test('the independent protocol hash binds the source, rubric, roles and exact archives', () => {
  const f = fixture();
  f.spec.rubric = 'New criteria';
  assert.equal(f.protocol.spec.rubric, 'Check claims');
  f.protocol.spec.rubric = 'Changed after registration';
  rejected(M.reviewEvidence(reseal(f.protocol), f.evidence(), f.context), /registration/);
  const g = fixture();
  g.context.publicKeys = { ...publicKeys, judge: publicKeys.human };
  rejected(g.review(), /Independent/);
  g.context.publicKeys = publicKeys;
  g.context.artifacts.candidate[0] ^= 1;
  rejected(g.review(), /artifact/);
});

test('contamination, future capture, missing checks, missing coverage and simulated observed inputs fail', () => {
  for (const mutate of [
    s => { s.corpus.sites[1].sourceText += ' edited'; },
    s => { s.history.domains.push('sample-1.org'); s.corpus.historyHash = C.digest(s.history); },
    s => { s.corpus.sites[2].coverage = 'straightforward'; },
    s => { s.corpus.sites[2].checklist = []; },
    s => { s.corpus.sites[0].provenance.capturedAt = at(2); },
    s => { s.corpus.sites[0].provenance.capturedAt = '+010000-01-01T00:00:00.000Z'; },
    s => { s.mode = 'observed'; },
    s => { s.retries = 1; }
  ]) {
    const { spec, context } = fixture();
    mutate(spec);
    spec.corpus = reseal(spec.corpus);
    assert.throws(() => M.freezeProtocol(spec, context.artifacts, publicKeys));
  }
});

test('reject duplicate, missing, reordered, retried, failed and over-limit dispatches on either arm', () => {
  for (const arm of [0, 1]) for (const mutate of [
    r => { r.calls.pop(); },
    r => { r.calls.push(r.calls[0]); },
    r => { r.calls.reverse(); },
    r => { r.calls[0].attempt++; },
    r => { r.calls[0].finish = 'length'; },
    r => { r.calls[0].serviceTier = 'priority'; },
    r => { r.calls[0].model = 'unexpected'; },
    r => { r.calls[0].inputTokens = 16001; },
    r => { r.calls[1].outputTokens = 1001; },
    r => { r.calls[3].id = r.calls[1].id; },
    r => { r.calls[3].requestHash = ''; }
  ]) {
    const f = fixture();
    mutate(f.runs[arm + 2]);
    rejected(f.review(), /dispatch|attempt|Usage|digest/i);
  }
});

test('declaring observed mode cannot turn invented archives into the reviewed source pair', () => {
  const { spec, context } = fixture();
  spec.mode = 'observed';
  for (const site of spec.corpus.sites) site.provenance.method = 'official-capture';
  spec.corpus = reseal(spec.corpus);
  assert.throws(() => M.freezeProtocol(spec, context.artifacts, publicKeys), /pinned Git archives/);
});

test('refuse missing and duplicate runs, mixed releases, swapped sources or unmatched final summaries', () => {
  for (const mutate of [
    f => { f.runs.pop(); },
    f => { f.runs[0] = f.runs[2]; },
    f => { f.runs[1].configHash = f.runs[0].configHash; },
    f => { f.runs[1].sourceHash = f.runs[2].sourceHash; },
    f => { f.runs[0].selectedPass = 2; },
    f => { f.runs[0].popup = 'Different final summary'; },
    f => { f.human[0] = f.human[1]; },
    f => { f.human[0].marks.pop(); },
    f => { f.judge[0].call.id = f.runs[0].calls[0].id; },
    f => { f.judge[0].call.attempt = 2; }
  ]) {
    const f = fixture();
    mutate(f);
    const report = f.review();
    assert.equal(report.recordsVerified, false);
    assert.equal(report.criteriaMet, false);
  }
});

test('invalid signatures, postdated reviews, altered evidence and embedded trust anchors fail', () => {
  const f = fixture();
  const input = structuredClone(f.evidence());
  input.execution.payload.records[0].popup = 'Edited after observation';
  rejected(M.reviewEvidence(f.protocol, input, f.context), /signature/);
  const replaced = f.evidence();
  replaced.human.signature += ' ';
  rejected(M.reviewEvidence(f.protocol, replaced, f.context), /signature/);
  replaced.human = f.evidence().human;
  replaced.judge = sign('human', replaced.judge.payload);
  rejected(M.reviewEvidence(f.protocol, replaced, f.context), /signature/);
  rejected(M.reviewEvidence(f.protocol, { ...f.evidence(), publicKeys }, f.context), /fields/);
  rejected(M.reviewEvidence(f.protocol, f.evidence(), { ...f.context, now: at(3) }), /future/);
  rejected(M.reviewEvidence(f.protocol, f.evidence(), { ...f.context, protocolHash: undefined }), /registration/);
});

test('different signed observations cannot produce the same report even when grades match', () => {
  const f = fixture();
  const original = f.review();
  assert.equal(original.evidenceHash, C.digest(f.evidence()));
  f.runs[0].calls[0].responseHash = C.hashText('other provider response');
  const changed = f.review();
  assert.equal(changed.criteriaMet, true);
  assert.notEqual(original.hash, changed.hash);
});

test('candidate fabrications, serious omissions, off-checklist errors and material loss block the comparison', () => {
  for (const mark of ['critical', 'major', 'fabrication']) {
    const f = fixture();
    f.human[1].marks[0] = f.judge[1].marks[0] = mark;
    rejected(f.review(), /blocking/);
    f.human[1].marks[0] = f.judge[1].marks[0] = 'met';
    f.human[1].other = f.judge[1].other = [mark];
    rejected(f.review(), /blocking/);
  }
  const g = fixture();
  g.human[3].materialLoss = g.judge[3].materialLoss = true;
  rejected(g.review(), /regression/);
});

test('baseline errors are retained, and unresolved review disagreements cannot clear the comparison', () => {
  const f = fixture();
  f.human[0].marks[0] = f.judge[0].marks[0] = 'major';
  assert.equal(f.review().criteriaMet, true);
  f.judge[1].marks[1] = 'minor';
  rejected(f.review(), /disagreement/);
});
