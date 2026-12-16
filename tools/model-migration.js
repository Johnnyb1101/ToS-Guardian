'use strict';

// Local evidence inspection only. No execution, approval, or provider transport.
const crypto = require('node:crypto');
const C = require('./final-corpus-lib');
const { FLAGS } = require('./maintenance-evaluation-lib');
const { validateBuilds } = require('./model-migration-builds');

const ARMS = ['baseline', 'candidate'];
const ROLES = ['execution', 'human', 'judge'];
const CASES = ['straightforward', 'scattered', 'linked'];
const BLOCKING = ['fabrication', 'critical', 'major'];
const MARKS = ['met', 'minor', 'presentation', 'judgment', ...BLOCKING];
const LIMITS = { analyzer: 1200, critic: 1000, escalated: 2400, judge: 8000 };
const RULES = {
  cases: CASES, marks: MARKS, blocking: BLOCKING, repetitions: 1, retries: 0,
  maxInput: 16000, maxOutput: LIMITS, judgeModel: 'gpt-6.3-astra',
  requireBothReviews: true, blockMaterialLoss: true, spendingAuthorized: false
};

function requireThat(condition, reason) {
  if (!condition) throw Error(reason);
}

function fields(value, keys, label) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value) &&
    C.canonicalJson(Object.keys(value).sort()) === C.canonicalJson(keys.slice().sort()), 'Invalid ' + label + ' fields');
}

function timestamp(value) {
  return typeof value === 'string' && /^\d{4}-/.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}

function distinctText(list) {
  return Array.isArray(list) && list.length && list.every(C.nonempty) &&
    new Set(list.map(x => x.trim())).size === list.length;
}

function reviewerPins(publicKeys) {
  fields(publicKeys, ROLES, 'independently supplied reviewer key');
  const pins = {};
  for (const role of ROLES) {
    const pem = publicKeys[role];
    requireThat(typeof pem === 'string' && pem.startsWith('-----BEGIN PUBLIC KEY-----'), 'Public keys only');
    const key = crypto.createPublicKey(pem);
    requireThat(key.asymmetricKeyType === 'ed25519', 'Ed25519 reviewer keys required');
    pins[role] = C.hashText(key.export({ type: 'spki', format: 'pem' }));
  }
  requireThat(new Set(Object.values(pins)).size === ROLES.length, 'Independent reviewer keys required');
  return pins;
}

// Keep the returned hash independently before generating any answers. Rebuild
// the entire protocol on review so changing a rule and re-sealing cannot pass.
function freezeProtocol(input, artifacts, publicKeys) {
  const spec = JSON.parse(C.canonicalJson(input));
  fields(spec, ['mode', 'declaredAt', 'builds', 'corpus', 'history', 'rubric', 'judgePrompt'], 'protocol');
  requireThat(['fixture', 'observed'].includes(spec.mode) && timestamp(spec.declaredAt), 'Invalid mode or declaration time');
  const { sourceArchivesMatch } = validateBuilds(spec.builds, artifacts);
  const corpus = C.validateCorpus(spec.corpus, spec.history);
  requireThat(corpus.valid, 'Invalid held-out corpus: ' + corpus.reasons.join(', '));
  requireThat(C.nonempty(spec.rubric) && C.nonempty(spec.judgePrompt), 'Missing frozen rubric or judge prompt');
  const sites = spec.corpus.sites;
  requireThat(sites.length === CASES.length && CASES.every(tag => sites.some(site => site.coverage === tag)),
    'Exactly one fresh site per coverage category required');
  for (const site of sites) {
    const { capturedAt, method } = site.provenance;
    requireThat(timestamp(capturedAt) && capturedAt <= spec.declaredAt, 'Source must predate registration');
    requireThat(spec.mode === 'fixture' || method === 'official-capture', 'Observed sources require official capture');
    requireThat(distinctText(site.checklist), 'Missing or duplicate predeclared checks');
  }
  requireThat(spec.mode === 'fixture' || sourceArchivesMatch, 'Observed evidence requires both pinned Git archives');
  return C.seal({ v: 1, kind: 'model-migration-protocol', ...FLAGS, spec, rules: RULES, reviewers: reviewerPins(publicKeys) });
}

function observationMessage(role, payload) {
  return 'tos-guardian.model-migration-diagnostic.v1\n' + role + '\n' + C.canonicalJson(payload);
}

function verifyEnvelope(role, envelope, protocol, key, earliest, now) {
  fields(envelope, ['payload', 'signature'], role);
  const { payload, signature } = envelope;
  fields(payload, ['protocolHash', 'observedAt', 'records'], role + ' observation');
  requireThat(payload.protocolHash === protocol.hash, 'Observation bound to a different protocol');
  requireThat(timestamp(payload.observedAt) && payload.observedAt > earliest && payload.observedAt <= now,
    'Out-of-order or future ' + role + ' observation');
  const bytes = Buffer.from(String(signature), 'base64');
  requireThat(bytes.length === 64 && bytes.toString('base64') === signature &&
    crypto.verify(null, Buffer.from(observationMessage(role, payload)), key, bytes), 'Invalid ' + role + ' signature');
  requireThat(Array.isArray(payload.records) && payload.records.length === CASES.length * ARMS.length,
    'Expected six ' + role + ' records');
  return payload;
}

// The projection can be shown to graders without the build, score or model.
// Each grade binds the exact displayed text and source via this projection.
function presentationHash(run) {
  return C.digest({ blindId: run.blindId, sourceHash: run.sourceHash, popup: run.popup });
}

function dispatch(call, stage, model, ids) {
  fields(call, ['id', 'stage', 'model', 'attempt', 'finish', 'requestHash', 'responseHash',
    'inputTokens', 'outputTokens', 'serviceTier'], 'dispatch');
  requireThat(C.nonempty(call.id) && call.id === call.id.trim() && !ids.has(call.id), 'Duplicate or missing dispatch ID');
  requireThat(call.stage === stage && call.model === model && call.attempt === 1 &&
    call.finish === 'stop' && call.serviceTier === 'default', 'Unexpected attempt, model, tier or completion');
  requireThat(C.isHash(call.requestHash) && C.isHash(call.responseHash), 'Missing provider capture digests');
  for (const [count, limit] of [[call.inputTokens, RULES.maxInput], [call.outputTokens, LIMITS[stage]]]) {
    requireThat(Number.isSafeInteger(count) && count > 0 && count <= limit, 'Usage missing or outside comparison limits');
  }
  ids.add(call.id);
}

function verifyRuns(records, { builds, corpus }, ids) {
  const runs = new Map(), seen = new Set();
  for (const run of records) {
    fields(run, ['arm', 'siteId', 'sourceHash', 'configHash', 'blindId', 'popup', 'selectedPass',
      'escalated', 'calls'], 'run');
    const site = corpus.sites.find(s => s.siteId === run.siteId);
    requireThat(site && ARMS.includes(run.arm) && site.sourceHash === run.sourceHash, 'Unknown site, arm or source');
    const release = builds[run.arm].release;
    requireThat(run.configHash === release.configHash, 'Wrong runtime in observation');
    const coordinate = run.arm + ':' + run.siteId;
    requireThat(!seen.has(coordinate) && C.isHash(run.blindId) && !runs.has(run.blindId), 'Duplicate run or invalid blind ID');
    const models = release.config.policy.models.openai;
    const stages = run.escalated ? ['analyzer', 'critic', 'escalated', 'critic'] : ['analyzer', 'critic'];
    requireThat(typeof run.escalated === 'boolean' && Array.isArray(run.calls) && run.calls.length === stages.length,
      'Missing or extra attempt');
    requireThat(C.nonempty(run.popup) && (run.selectedPass === 1 || (run.escalated && run.selectedPass === 2)),
      'Missing popup or impossible selected pass');
    stages.forEach((stage, i) => dispatch(run.calls[i], stage,
      stage === 'escalated' ? models.escalated : models.default, ids));
    seen.add(coordinate);
    runs.set(run.blindId, { run, site });
  }
  return runs;
}

function verifyGrades(role, records, runs, ids) {
  const grades = new Map();
  for (const grade of records) {
    const keys = ['blindId', 'presentationHash', 'marks', 'other', 'notes', 'materialLoss'];
    if (role === 'judge') keys.push('call');
    fields(grade, keys, role + ' grade');
    const item = runs.get(grade.blindId);
    requireThat(item && !grades.has(grade.blindId) && grade.presentationHash === presentationHash(item.run),
      'Duplicate, mismatched or missing blind grade');
    requireThat(Array.isArray(grade.marks) && grade.marks.length === item.site.checklist.length &&
      grade.marks.every(mark => MARKS.includes(mark)) && Array.isArray(grade.other) &&
      grade.other.every(mark => mark !== 'met' && MARKS.includes(mark)) && C.nonempty(grade.notes) &&
      typeof grade.materialLoss === 'boolean', 'Incomplete grade or unknown severity');
    if (role === 'judge') dispatch(grade.call, 'judge', RULES.judgeModel, ids);
    grades.set(grade.blindId, grade);
  }
  return grades;
}

function reviewEvidence(protocol, evidence, { protocolHash, artifacts, publicKeys, now } = {}) {
  const reasons = [], comparisons = [];
  const ids = new Set();
  let evidenceHash = null, mode = null;
  try {
    const frozen = freezeProtocol(protocol.spec, artifacts, publicKeys);
    requireThat(frozen.hash === protocolHash && C.canonicalJson(frozen) === C.canonicalJson(protocol),
      'Protocol differs from independent registration');
    requireThat(timestamp(now), 'Independent UTC verification time required');
    const snapshots = JSON.parse(C.canonicalJson(evidence));
    fields(snapshots, ROLES, 'evidence');
    const verify = (role, after) => verifyEnvelope(role, snapshots[role], frozen, publicKeys[role], after, now);
    const execution = verify('execution', frozen.spec.declaredAt);
    const runs = verifyRuns(execution.records, frozen.spec, ids);
    const review = role => verifyGrades(role, verify(role, execution.observedAt).records, runs, ids);
    const human = review('human'), judge = review('judge');
    for (const [id, { run }] of runs) {
      const h = human.get(id), j = judge.get(id);
      const label = run.siteId + ' ' + run.arm;
      const result = ({ marks, other, materialLoss }) => ({ marks, other: other.slice().sort(), materialLoss });
      const findings = [result(h), result(j)];
      if (C.digest(findings[0]) !== C.digest(findings[1])) reasons.push(label + ': unresolved reviewer disagreement');
      const blocking = findings.some(g => g.materialLoss || [...g.marks, ...g.other].some(mark => BLOCKING.includes(mark)));
      if (run.arm === 'candidate' && blocking) reasons.push(label + ': blocking finding or material regression');
      comparisons.push({ siteId: run.siteId, arm: run.arm, selectedPass: run.selectedPass,
        human: findings[0], judge: findings[1] });
    }
    evidenceHash = C.digest(snapshots);
    mode = frozen.spec.mode;
  } catch (error) {
    reasons.push(error.message);
  }
  return C.seal({
    v: 1, kind: 'model-migration-diagnostic', ...FLAGS, deploymentAllowed: false, spendingAuthorized: false,
    protocolHash: C.isHash(protocolHash) ? protocolHash : null,
    mode, evidenceHash, recordsVerified: !!evidenceHash, criteriaMet: !!evidenceHash && !reasons.length,
    recordedAttempts: evidenceHash ? ids.size : null, comparisons, reasons
  });
}

module.exports = { freezeProtocol, observationMessage, presentationHash, reviewEvidence };
