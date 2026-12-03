'use strict';

const crypto = require('node:crypto');
const C = require('../tools/final-corpus-lib');
const Q = require('../tools/maintenance-prompt-quality');
const { releaseConfigHash } = require('../tools/sites-lib');
const { makeRelease } = require('./final-test-fixtures');

const ANTHROPIC_INPUT_CHECK = Object.freeze({ method: 'count-tokens', maxEstimatedInputTokens: 56_000, maxInputTokens: 64_000 });

function createQualityFixture(journalDirectory, {
  checkAnthropicInput = false, fixedChecklist = false, numberedPassages = false, deferredClaims = false, editChecklist,
  analyzerOutputLimitPolicy, sampleIds = ['sample'],
} = {}) {
  const attachments = new Map(), builds = {}, archives = {};
  function retain(text) {
    const bytes = Buffer.from(text);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    attachments.set(sha256, bytes);
    return { bytes: bytes.length, sha256 };
  }
  for (const arm of Q.ARMS) {
    const release = makeRelease([]);
    const policy = release.config.policy;
    policy.cache = { shared: 'disabled' };
    policy.models = {
      anthropic: { default: 'claude-sonnet-4-6', escalated: 'claude-opus-4-8', jury: 'claude-opus-5' },
      openai: { default: 'gpt-4o-mini', escalated: 'gpt-4o', jury: 'gpt-4o' },
    };
    policy.promptHashes.analyzer = C.hashText(arm + ' analyzer');
    policy.versions.promptComposition = C.hashText(arm + ' prompt composition');
    policy.versions.serverPipeline = C.hashText(arm + ' server pipeline');
    release.configHash = releaseConfigHash(release.config);
    const artifact = retain(arm + ' fixture archive');
    archives[arm] = attachments.get(artifact.sha256);
    builds[arm] = { release, commit: C.hashText(arm + ' commit').slice(0, 40),
      runtime: { node: 'v22.23.3', npm: '10.9.9', platform: 'linux', arch: 'x64' },
      artifact: { ...artifact, manifestDigest: 'sha256:' + C.hashText(arm + ' manifest') } };
  }
  const reviewers = {}, reviewerRegistry = {};
  let signer;
  for (const role of ['protocol', 'execution', 'human', 'judge', 'scope', 'code']) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    reviewers[role] = role;
    reviewerRegistry[role] = { roles: [role], publicKey: publicKey.export({ type: 'spki', format: 'pem' }) };
    if (role === 'protocol') signer = privateKey;
  }
  const now = '2026-11-26T12:00:00.000Z';
  const samples = sampleIds.map(id => ({ id, coverage: ['privacy'],
    source: retain(id === 'sample' ? 'Our service collects an email address.' : `${id} collects an email address.`),
    provenance: { url: `https://example.test/privacy${id === 'sample' ? '' : '/' + id}`, capturedAt: now, method: 'fixture' },
  }));
  const spec = { mode: 'fixture', declaredAt: now, builds, offlineComparisonHash: C.hashText('fixture offline package'),
    corpus: { samples, requiredCoverage: ['privacy'] },
    repetitions: 1, criteria: { minAccuracy: 0.8, minCompleteness: 0.8, maxFabrications: 0, maxMeanRegression: 0 },
    rubric: retain('Evaluate accuracy and completeness against the source.'),
    independentJudge: { model: 'gpt-6-luna', prompt: retain('Evaluate the summary using only the supplied source and rubric.') }, reviewers };
  if (fixedChecklist) {
    spec.v = 2;
    spec.criteria = { minAccuracy: 0.9, minCompleteness: 0.8, maxFabrications: 0, maxMeanRegression: 0.05 };
    for (const sample of samples) {
      const checklist = { v: 2, sampleId: sample.id, sourceHash: sample.source.sha256,
        items: [{ id: 'email', sourceQuote: 'collects an email address', condition: 'Identify email collection.' }] };
      editChecklist?.(checklist);
      sample.checklist = retain(JSON.stringify(checklist, null, 2));
    }
  }
  if (numberedPassages || deferredClaims) Object.assign(spec.independentJudge, {
    findingsFormat: deferredClaims ? 'claim-ids' : 'numbered-passages', reasoningEffort: 'low',
  });
  if (checkAnthropicInput) spec.anthropicInputCheck = ANTHROPIC_INPUT_CHECK;
  if (analyzerOutputLimitPolicy !== undefined) spec.analyzerOutputLimitPolicy = analyzerOutputLimitPolicy;
  const protocol = Q.createPromptQualityProtocol(spec);
  const payload = C.seal({ v: 1, kind: 'preregistration', protocolHash: protocol.hash, reviewer: 'protocol', observedAt: now,
    outcome: 'pass', attachment: retain('Offline fixture declaration') });
  const preregistration = { payload, signature: crypto.sign(null, Buffer.from(Q.promptQualityPreregistrationMessage(payload)), signer).toString('base64') };
  const rate = (responseModel, maxOutputTokens, maxInputTokens = 128_000) => ({ responseModel, maxOutputTokens, maxInputTokens,
    inputMicrodollarsPerMillion: 1000, outputMicrodollarsPerMillion: 2000 });
  const pricing = { independent: rate(spec.independentJudge.model, 8000) };
  if (numberedPassages) Object.assign(pricing.independent, { maxInputTokens: 16_000,
    inputMicrodollarsPerMillion: 500_000, outputMicrodollarsPerMillion: 750_000 });
  for (const provider of Q.PROVIDERS) {
    const models = builds.baseline.release.config.policy.models[provider];
    const cap = provider === 'anthropic' ? spec.anthropicInputCheck?.maxInputTokens : undefined;
    pricing[provider] = { analyzer: rate(models.default, 1200, cap), critic: rate(models.default, 1000, cap), judge: rate(models.jury, 8000, cap) };
  }
  const planInput = { approvalId: 'quality-fixture', limitMicrodollars: 100000, overheadMicrodollars: 10, journalDirectory, protocol, pricing };
  const plan = journalDirectory ? Q.createPromptQualityPlan(planInput) : undefined;
  return { spec, protocol, planInput, plan, pricing, preregistration, reviewerRegistry, attachments, now, archives };
}

module.exports = { ANTHROPIC_INPUT_CHECK, createQualityFixture };
