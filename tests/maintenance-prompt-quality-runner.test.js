'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const C = require('../tools/final-corpus-lib');
const F = require('../tools/maintenance-final-evidence');
const { AUTHORIZATION_PURPOSE, checkAuthorization, strictCanonicalJson } = require('../tools/sites-lib');
const { runBoundPromptQuality, runPromptQualityRehearsal, prepareArchivedClaimReview } = require('../tools/maintenance-prompt-quality-runner');
const { checkAnalyzerHeadings, readQualityResponse, independentRequest, validateQualityRequest, addAnalyzerHeadingContext } = require('../tools/maintenance-prompt-quality-provider');
const { createPromptQualityPlan, createPromptQualityProtocol } = require('../tools/maintenance-prompt-quality');
const { gradeFindings, gradeClaimIdFindings, makeGradingPassages } = require('../tools/maintenance-prompt-quality-checklist');
const { createQualityFixture } = require('./maintenance-prompt-quality-fixtures');

const HEADINGS = [
  '🧭 BOTTOM LINE', '🧭 RISK LEVEL', '📥 WHAT THEY COLLECT', '🔴 DATA SELLING & SHARING',
  '🔴 OPT-OUT RIGHTS', '📋 HOW TO OPT OUT RIGHT NOW', '🟡 AUTO-RENEWAL & BILLING', '🟢 DATA DELETION RIGHTS',
];
const COMPLETE = HEADINGS.map(heading => heading + (heading === '🧭 RISK LEVEL' ? '\nModerate' : '\nFixture text.')).join('\n\n');
const MISSING = COMPLETE.replace('🧭 BOTTOM LINE\n', '').replace('DATA SELLING & SHARING', 'DATA SHARING & SELLING');
const GRADE = '{"accuracy":1,"completeness":0.95,"fabrications":0}';

test('analyzer heading check accepts trailing spaces and tabs on otherwise exact headings', () => {
  const padded = HEADINGS.map((heading, index) => heading + (index % 2 ? ' \t' : '  ') + '\nFixture text.  ').join('\n\n');
  assert.deepEqual(checkAnalyzerHeadings(COMPLETE), { passed: true, missing: [] });
  assert.deepEqual(checkAnalyzerHeadings(padded), { passed: true, missing: [] });
  assert.deepEqual(checkAnalyzerHeadings(padded.replaceAll('\n', '\r\n')), { passed: true, missing: [] });
});

test('analyzer heading whitespace tolerance preserves the required layout', () => {
  const padded = HEADINGS.map(heading => heading + '  \nFixture text.').join('\n\n');
  const malformed = {
    missing: padded.replace(HEADINGS[3] + '  \n', ''),
    reordered: padded.replace(HEADINGS[1] + '  \nFixture text.\n\n' + HEADINGS[2],
      HEADINGS[2] + '  \nFixture text.\n\n' + HEADINGS[1]),
    duplicate: padded + '\n' + HEADINGS[0] + '  ',
    preamble: 'Title\n' + padded,
    indentation: ' ' + padded,
    markdown: '**' + padded.replace(HEADINGS[0], HEADINGS[0] + '**'),
    backslash: padded.replace(HEADINGS[0], HEADINGS[0] + '\\'),
    wrongLabel: padded.replace(HEADINGS[3], '🔴 DATA SHARING & SELLING'),
    nonbreakingSpace: padded.replace(HEADINGS[0], HEADINGS[0] + '\u00a0'),
    extraEmojiLine: padded + '\n🧭  ',
  };
  for (const [reason, summary] of Object.entries(malformed)) {
    assert.equal(checkAnalyzerHeadings(summary).passed, false, reason);
  }
});

const FIXED_SUMMARY = HEADINGS.map(heading => heading === '🧭 RISK LEVEL' ? heading + '\nModerate' : heading).join('\n') +
  '\n📌 OTHER IMPORTANT TERMS \t\nThey collect email. The text does not mention billing. Change your account settings.';
const CLAIMS = [
  { id: 'c1', analyzerQuote: 'They collect email.', verdict: 'supported', sourceQuote: 'collects an email address' },
  { id: 'c2', analyzerQuote: 'The text does not mention billing.', verdict: 'silence', sourceQuote: null },
  { id: 'c3', analyzerQuote: 'Change your account settings.', verdict: 'fabricated', sourceQuote: null },
];
const FINDINGS = { v: 2, claims: CLAIMS, checkpoints: [
  { id: 'email', analyzerQuote: 'They collect email.', sourceQuote: 'collects an email address', covered: true },
] };

function numberedFixtureFindings() {
  const { analyzerPassages, sourcePassages } = makeGradingPassages('Our service collects an email address.', FIXED_SUMMARY);
  const analyzerPassage = analyzerPassages.find(row => row.text.includes(CLAIMS[0].analyzerQuote)).id;
  const sourcePassage = sourcePassages.find(row => row.text.includes(CLAIMS[0].sourceQuote)).id;
  return { v: 2, claims: [{ id: 'c1', analyzerPassage, verdict: 'supported', sourcePassage }],
    checkpoints: [{ id: 'email', analyzerPassage }] };
}

function setup(t, options) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tos-prompt-quality-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outputDirectory = path.join(root, 'output');
  const journalDirectory = path.join(root, 'journal');
  fs.mkdirSync(outputDirectory);
  fs.mkdirSync(journalDirectory);
  const settings = createQualityFixture(journalDirectory, options);
  const { protocol, plan, pricing } = settings;
  const archiveLocations = Object.fromEntries(Object.entries(protocol.builds).map(([arm, build]) => {
    const file = path.join(root, arm + '.oci.tar');
    fs.writeFileSync(file, settings.archives[arm]);
    return [build.artifact.sha256, file];
  }));
  const journal = path.join(journalDirectory, 'maintenance-observed-budget-' + plan.approvalId + '.jsonl');
  const fixtures = new Map(plan.calls.map(({ id }) => {
    const [provider, arm, , , stage] = id.split(':');
    const responseId = id.replaceAll(':', '-');
    const summary = options?.fixedChecklist ? FIXED_SUMMARY : arm === 'baseline' ? MISSING : COMPLETE;
    const grade = options?.fixedChecklist
      ? JSON.stringify(options.numberedPassages ? numberedFixtureFindings() : FINDINGS) : GRADE;
    const content = stage === 'analyzer' ? summary : stage === 'independent' ? grade : 'Fixture stage output.';
    const responseModel = stage === 'independent' ? pricing.independent.responseModel : pricing[provider][stage].responseModel;
    const body = provider === 'anthropic' && stage !== 'independent' ? {
      id: 'msg-' + responseId, type: 'message', role: 'assistant', model: responseModel, stop_reason: 'end_turn',
      content: [{ type: 'text', text: content }],
      usage: { input_tokens: 10, output_tokens: 3, service_tier: 'standard', inference_geo: 'global' },
    } : {
      id: 'completion-' + responseId, object: 'chat.completion', model: responseModel, service_tier: 'default',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13, prompt_tokens_details: { cached_tokens: 2 } },
    };
    return [id, { status: 200, requestId: 'req-' + responseId, response: Buffer.from(JSON.stringify(body)) }];
  }));
  return {
    root, journal, outputDirectory, fixtures, plan, protocol, approvedPlanHash: plan.hash, archiveLocations,
    now: settings.now, attachments: settings.attachments, reviewerRegistry: settings.reviewerRegistry,
    preregistration: settings.preregistration,
    shapeRequest({ provider, stage, build, buildHash, sourceUrl, sourceText, sourceHash, prior }) {
      assert.equal(C.digest(build), buildHash);
      assert.equal(C.hashText(sourceText), sourceHash);
      const sample = protocol.corpus.samples.find(row => row.source.sha256 === sourceHash);
      assert.equal(sourceUrl, sample?.provenance.url);
      assert.equal(prior, stage === 'analyzer' ? null : options?.fixedChecklist ? FIXED_SUMMARY : build.commit === protocol.builds.baseline.commit ? MISSING : COMPLETE);
      const model = build.release.config.policy.models[provider][stage === 'judge' ? 'jury' : 'default'];
      const max_tokens = pricing[provider][stage].maxOutputTokens;
      const user = { role: 'user', content: sourceText };
      const system = 'Fixture system prompt.';
      if (provider === 'anthropic') {
        return {
          url: 'https://api.anthropic.com/v1/messages',
          headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({ model, max_tokens, system, messages: [user] }),
        };
      }
      return {
        url: 'https://api.openai.com/v1/chat/completions',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, max_tokens, messages: [{ role: 'system', content: system }, user] }),
      };
    },
    replayResponse(digest, { provider, body }) {
      assert.ok(Object.hasOwn(archiveLocations, digest));
      const response = JSON.parse(body);
      const text = provider === 'anthropic' ? response.content[0].text : response.choices[0].message.content;
      const cached = provider === 'openai' ? 2 : 0;
      return { outcome: 'parsed', parsed: { text }, usage: {
        inputTokens: 10 - cached, outputTokens: 3, cacheReadTokens: cached, cacheWriteTokens: 0,
      } };
    },
  };
}

const OUTPUT_LIMIT_OPTIONS = {
  fixedChecklist: true, deferredClaims: true, analyzerOutputLimitPolicy: 'continue',
  sampleIds: ['read-the-docs-terms', 'godot-asset-store-terms', 'zotero-privacy', 'loc-website-privacy'],
};

function retainedSonnetOutputLimit() {
  // Retained HTTP 200 body with a synthetic completion ID.
  return fs.readFileSync(path.join(__dirname, 'fixtures', 'sonnet-analyzer-output-limit.json'), 'utf8');
}

function useOutputLimitFixture(input, id, body) {
  const delivery = { ...input.fixtures.get(id), response: Buffer.from(body) };
  input.fixtures.set(id, delivery);
  const provider = id.split(':')[0];
  const receipt = JSON.parse(body);
  const text = provider === 'anthropic' ? receipt.content[0].text : receipt.choices[0].message.content;
  const usage = provider === 'anthropic'
    ? { inputTokens: receipt.usage.input_tokens, outputTokens: receipt.usage.output_tokens, cacheReadTokens: 0, cacheWriteTokens: 0 }
    : { inputTokens: receipt.usage.prompt_tokens - receipt.usage.prompt_tokens_details.cached_tokens,
      outputTokens: receipt.usage.completion_tokens, cacheReadTokens: receipt.usage.prompt_tokens_details.cached_tokens,
      cacheWriteTokens: 0 };
  const replayResponse = input.replayResponse;
  input.replayResponse = (digest, request) => {
    if (request.body !== body) return replayResponse(digest, request);
    assert.ok(Object.hasOwn(input.archiveLocations, digest));
    assert.equal(request.provider, provider);
    return { outcome: 'truncated', parsed: { text }, usage: { ...usage } };
  };
  return { delivery, text };
}

function openAIOutputLimitBody(input, id) {
  const receipt = JSON.parse(input.fixtures.get(id).response);
  receipt.choices[0].finish_reason = 'length';
  receipt.choices[0].message.content += '\nUnfinished sentence';
  receipt.usage.completion_tokens = input.plan.pricing.openai.analyzer.maxOutputTokens;
  receipt.usage.total_tokens = receipt.usage.prompt_tokens + receipt.usage.completion_tokens;
  return receipt;
}

function verifyOutputLimitRun(input, report, slot, retained, usage, actualMicrodollars) {
  const ids = input.plan.calls.map(call => call.id);
  const analyzerId = ids[slot];
  const expectedPaid = ids.filter((id, index) => index !== slot + 1 && index !== slot + 2);
  assert.deepEqual([report.providerCalls, report.fixtureDeliveries, report.observations.length], [0, 46, 16]);
  const { provider, arm, sampleId, repetition } = input.plan.runs[slot / 3];
  assert.deepEqual(report.captureCoverage, { scheduled: 16, complete: 15, incomplete: 1, studyStatus: 'incomplete',
    incompletePairs: [{ provider, sampleId, repetition, incompleteArms: [arm] }] });
  assert.equal(report.evaluationPassed, false);
  assert.equal(report.budget.plannedCursor, 48);
  assert.equal(report.budget.halted, false);
  assert.deepEqual(report.budget.attempts.map(attempt => attempt.id), expectedPaid);
  assert.ok(report.budget.attempts.every(attempt => attempt.status === 'settled'));
  assert.deepEqual(report.observations.map(row => row.captureStatus),
    input.plan.runs.map((run, index) => index === slot / 3 ? 'analyzer-output-limit' : 'complete'));
  const row = report.observations[slot / 3];
  assert.deepEqual(Object.keys(row.stages), ['analyzer']);
  assert.equal(row.independentGrade, null);
  assert.equal(row.headingCheck.passed, true);
  const analyzer = row.stages.analyzer;
  assert.equal(analyzer.outputLimitReached, true);
  assert.deepEqual(analyzer.usage, usage);
  const attempt = report.budget.attempts.find(item => item.id === analyzerId);
  assert.deepEqual(attempt.usage, usage);
  assert.equal(attempt.actualMicrodollars, actualMicrodollars);
  assert.equal(attempt.outcome, 'output-limit');
  assert.equal(attempt.evidenceHash, analyzer.log.sha256);
  assert.deepEqual(report.budget.skippedCalls, ids.slice(slot + 1, slot + 3).map(id => ({
    id, analyzerId, evidenceHash: analyzer.log.sha256,
  })));
  const evidence = ref => fs.readFileSync(path.join(input.outputDirectory, 'evidence', ref.sha256));
  assert.deepEqual(evidence(analyzer.response), retained.delivery.response);
  assert.equal(evidence(analyzer.output).toString('utf8'), retained.text);
  const log = JSON.parse(evidence(analyzer.log));
  assert.equal(log.kind, 'prompt-quality-truncated-call');
  assert.equal(log.callId, analyzerId);
  assert.deepEqual(log.response, analyzer.response);
  const events = journalEvents(input);
  assert.deepEqual(events.filter(event => event.type === 'reserve').map(event => event.id), expectedPaid);
  assert.deepEqual(events.filter(event => ['settle', 'settle-analyzer-output-limit'].includes(event.type))
    .map(event => event.id), expectedPaid);
  assert.deepEqual(events.filter(event => event.type === 'settle-analyzer-output-limit'), [{
    type: 'settle-analyzer-output-limit', id: analyzerId, usage, evidenceHash: analyzer.log.sha256,
    skippedIds: ids.slice(slot + 1, slot + 3),
  }]);
}

test('the retained Sonnet Analyzer output limit settles once at slot 13 and leaves all OpenAI calls intact', async t => {
  const input = setup(t, { ...OUTPUT_LIMIT_OPTIONS, checkAnthropicInput: true });
  const pricing = structuredClone(input.plan.pricing);
  Object.assign(pricing.anthropic.analyzer, { inputMicrodollarsPerMillion: 6_000_000, outputMicrodollarsPerMillion: 15_000_000 });
  const { approvalId, overheadMicrodollars, journalDirectory, protocol } = input.plan;
  input.plan = createPromptQualityPlan({ approvalId, overheadMicrodollars, journalDirectory, protocol, pricing,
    limitMicrodollars: 10_000_000 });
  input.approvedPlanHash = input.plan.hash;
  input.inputCounts = new Map(input.plan.calls.filter(call => call.id.startsWith('anthropic:')).map(call =>
    [call.id, { requestId: 'count-' + call.id.replaceAll(':', '-'), inputTokens: 8596 }]));
  const slot = 12;
  const id = input.plan.calls[slot].id;
  assert.equal(id, 'anthropic:candidate:read-the-docs-terms:1:analyzer');
  assert.equal(input.plan.calls[slot + 3].id, 'anthropic:candidate:godot-asset-store-terms:1:analyzer');
  const retained = useOutputLimitFixture(input, id, retainedSonnetOutputLimit());
  const report = await runPromptQualityRehearsal(input);
  verifyOutputLimitRun(input, report, slot, retained, { inputTokens: 8596, outputTokens: 1200 }, 69_576);
  assert.equal(report.inputChecks, 22);
  assert.equal(report.budget.attempts.filter(attempt => attempt.id.startsWith('openai:')).length, 24);
});

test('a synthetic OpenAI Analyzer length receipt skips only its two dependent stages', async t => {
  const input = setup(t, OUTPUT_LIMIT_OPTIONS);
  const slot = 27;
  const id = input.plan.calls[slot].id;
  assert.equal(id, 'openai:baseline:godot-asset-store-terms:1:analyzer');
  const retained = useOutputLimitFixture(input, id, JSON.stringify(openAIOutputLimitBody(input, id)));
  const report = await runPromptQualityRehearsal(input);
  verifyOutputLimitRun(input, report, slot, retained, { inputTokens: 10, outputTokens: 1200 }, 4);
  assert.equal(report.budget.attempts.filter(attempt => attempt.id.startsWith('anthropic:')).length, 24);
});

test('two incomplete arms are counted as one incomplete provider pair', async t => {
  const input = setup(t, { ...OUTPUT_LIMIT_OPTIONS, sampleIds: ['sample'] });
  for (const arm of ['baseline', 'candidate']) {
    const id = `openai:${arm}:sample:1:analyzer`;
    useOutputLimitFixture(input, id, JSON.stringify(openAIOutputLimitBody(input, id)));
  }
  const report = await runPromptQualityRehearsal(input);
  assert.equal(report.fixtureDeliveries, 8);
  assert.equal(report.budget.skippedCalls.length, 4);
  assert.equal(report.budget.plannedCursor, 12);
  assert.equal(report.evaluationPassed, false);
  assert.deepEqual(report.captureCoverage, { scheduled: 4, complete: 2, incomplete: 2, studyStatus: 'incomplete',
    incompletePairs: [{ provider: 'openai', sampleId: 'sample', repetition: 1, incompleteArms: ['baseline', 'candidate'] }] });
});

test('an enrolled study with complete answers retains every stage and a complete paired capture', async t => {
  const input = setup(t, { fixedChecklist: true, deferredClaims: true, analyzerOutputLimitPolicy: 'continue' });
  const report = await runPromptQualityRehearsal(input);
  assert.deepEqual(report.captureCoverage, { scheduled: 4, complete: 4, incomplete: 0, studyStatus: 'complete', incompletePairs: [] });
  assert.deepEqual(report.budget.skippedCalls, []);
  assert.deepEqual(report.budget.attempts.map(a => a.id), input.plan.calls.map(c => c.id));
  assert.equal(report.fixtureDeliveries, 12);
  assert.equal(report.evaluationPassed, false);
  assert.equal(report.gradingStatus, 'awaiting-reviewed-claims');
});

test('Analyzer output-limit parsing rejects invalid or unsupported receipts and requires an opt-in', t => {
  const input = setup(t, OUTPUT_LIMIT_OPTIONS);
  const id = input.plan.calls.find(call => call.id.startsWith('openai:') && call.id.endsWith(':analyzer')).id;
  const capped = openAIOutputLimitBody(input, id);
  const call = { provider: 'openai', stage: 'analyzer', pricing: input.plan.pricing.openai.analyzer };
  const optedIn = { ...call, analyzerOutputLimitPolicy: 'continue' };
  const delivery = input.fixtures.get(id);
  const parse = (body, scope = optedIn, overrides = {}) =>
    readQualityResponse({ ...delivery, response: Buffer.from(JSON.stringify(body)), ...overrides }, scope);
  assert.throws(() => parse(capped, call), /unsupported tier, refusal or output/);
  assert.throws(() => parse(capped, { ...optedIn, stage: 'critic' }), /unsupported tier, refusal or output/);
  assert.throws(() => parse(capped, optedIn, { status: 503 }), /Incomplete or unsuccessful/);
  assert.throws(() => parse(capped, optedIn, { requestId: '' }), /Incomplete or unsuccessful/);
  for (const [description, change, message] of [
    ['wrong model', body => { body.model = 'wrong-model'; }, /identity or model/],
    ['wrong tier', body => { body.service_tier = 'priority'; }, /unsupported tier/],
    ['refusal', body => { body.choices[0].message.refusal = 'Declined.'; }, /refusal/],
    ['empty partial summary', body => { body.choices[0].message.content = ''; }, /unsupported tier, refusal or output/],
    ['unsupported stop', body => { body.choices[0].finish_reason = 'content_filter'; }, /unsupported tier, refusal or output/],
    ['inconsistent usage', body => { body.usage.total_tokens++; }, /usage.*inconsistent/i],
    ['above cap', body => { body.usage.completion_tokens++; body.usage.total_tokens++; }, /usage.*inconsistent/i],
    ['below cap', body => { body.usage.completion_tokens--; body.usage.total_tokens--; }, /token cap/],
    ['unsupported cache write', body => { body.usage.prompt_tokens_details.cache_write_tokens = 1; }, /cache write/],
  ]) {
    const body = structuredClone(capped);
    change(body);
    assert.throws(() => parse(body), message, description);
  }
  const ambiguous = JSON.stringify(capped).replace('"finish_reason":"length"', '"finish_reason":"stop","finish_reason":"length"');
  assert.throws(() => parse(capped, optedIn, { response: Buffer.from(ambiguous) }), /Duplicate JSON/);
});

test('the retained Sonnet receipt needs the enrolled Analyzer stage, exact usage cap and supported billing metadata', () => {
  const { pricing } = createQualityFixture();
  const original = JSON.parse(retainedSonnetOutputLimit());
  const call = { provider: 'anthropic', stage: 'analyzer', pricing: pricing.anthropic.analyzer };
  const optedIn = { ...call, analyzerOutputLimitPolicy: 'continue' };
  function parse(response, scope = optedIn) {
    return readQualityResponse({ status: 200, requestId: 'fixture-sonnet-request',
      response: Buffer.from(JSON.stringify(response)) }, scope);
  }
  assert.equal(parse(original).outputLimitReached, true);
  assert.throws(() => parse(original, call), /refused, truncated or unsupported/);
  assert.throws(() => parse(original, { ...optedIn, stage: 'judge' }), /refused, truncated or unsupported/);
  for (const [change, message] of [
    [body => { body.stop_reason = 'refusal'; }, /refused, truncated or unsupported/],
    [body => { body.content = []; }, /refused, truncated or unsupported/],
    [body => { body.usage.service_tier = 'priority'; }, /Unsupported Anthropic tier/],
    [body => { body.usage.cache_read_input_tokens = 1; }, /Unsupported Anthropic tier/],
    [body => { body.usage.output_tokens--; }, /token cap/],
    [body => { body.usage.output_tokens++; }, /over-budget evaluation token usage/],
  ]) {
    const body = structuredClone(original);
    change(body);
    assert.throws(() => parse(body), message);
  }
});

test('the runner halts before issuing dependent calls for unconfirmed Analyzer output limits', async t => {
  const scenarios = [
    ['legacy policy', undefined, undefined, /unsupported tier, refusal or output/],
    ['duplicate request ID', 'continue', (input, id, prior) => {
      input.fixtures.get(id).requestId = prior.requestId;
    }, /Repeated provider receipt identity/],
    ['duplicate completion ID', 'continue', (input, id, prior) => {
      const delivery = input.fixtures.get(id);
      const body = JSON.parse(delivery.response);
      body.id = JSON.parse(prior.response).id;
      delivery.response = Buffer.from(JSON.stringify(body));
    }, /Repeated provider receipt identity/],
    ['runtime accepted incomplete text', 'continue', input => {
      const replay = input.replayResponse;
      input.replayResponse = (digest, request) => {
        const checked = replay(digest, request);
        if (checked.outcome === 'truncated') checked.outcome = 'parsed';
        return checked;
      };
    }, /disagrees with the pinned runtime/],
    ['runtime returned different usage', 'continue', input => {
      const replay = input.replayResponse;
      input.replayResponse = (digest, request) => {
        const checked = replay(digest, request);
        if (checked.outcome === 'truncated') checked.usage.outputTokens--;
        return checked;
      };
    }, /disagrees with the pinned runtime/],
    ['runtime returned different cache usage with the same input total', 'continue', input => {
      const replay = input.replayResponse;
      input.replayResponse = (digest, request) => {
        const checked = replay(digest, request);
        if (checked.outcome === 'truncated') {
          checked.usage.inputTokens++;
          checked.usage.cacheReadTokens--;
        }
        return checked;
      };
    }, /disagrees with the pinned runtime/],
    ['runtime returned different text', 'continue', input => {
      const replay = input.replayResponse;
      input.replayResponse = (digest, request) => {
        const checked = replay(digest, request);
        if (checked.outcome === 'truncated') checked.parsed.text += ' ...';
        return checked;
      };
    }, /disagrees with the pinned runtime/],
  ];
  for (const [name, analyzerOutputLimitPolicy, edit, message] of scenarios) {
    await t.test(name, async subtest => {
      const input = setup(subtest, { fixedChecklist: true, deferredClaims: true, analyzerOutputLimitPolicy });
      const slot = input.plan.calls.findIndex(call => call.id.startsWith('openai:candidate:'));
      const id = input.plan.calls[slot].id;
      const body = JSON.stringify(openAIOutputLimitBody(input, id));
      useOutputLimitFixture(input, id, body);
      edit?.(input, id, input.fixtures.get(input.plan.calls[slot - 3].id));
      await assert.rejects(runPromptQualityRehearsal(input), message);
      const events = journalEvents(input);
      assert.deepEqual(events.filter(event => event.type === 'reserve').map(event => event.id),
        input.plan.calls.slice(0, slot + 1).map(call => call.id));
      assert.equal(events.some(event => event.type === 'settle-analyzer-output-limit'), false);
      assert.deepEqual(events.at(-1), { type: 'fail', id });
      assert.equal(fs.existsSync(path.join(input.outputDirectory, 'prompt-quality-run.json')), false);
    });
  }
});

test('fixed checklist bytes and hand-scored evidence survive rehearsal across both arms and providers', async t => {
  const input = setup(t, { fixedChecklist: true });
  const report = await runPromptQualityRehearsal(input);
  const descriptor = input.protocol.corpus.samples[0].checklist;
  const frozen = input.attachments.get(descriptor.sha256);
  const evidence = ref => fs.readFileSync(path.join(input.outputDirectory, 'evidence', ref.sha256));
  assert.deepEqual(evidence(descriptor), frozen);
  assert.equal(report.v, 2);
  assert.equal(report.observations.length, 4);
  for (const row of report.observations) {
    const request = JSON.parse(evidence(row.stages.independent.request));
    assert.deepEqual(Buffer.from(JSON.parse(request.messages[1].content).checklist), frozen);
    assert.match(request.messages[0].content, /material contradictions/);
    assert.deepEqual(row.checklist, descriptor);
    assert.equal(row.headingCheck.passed, true);
    assert.deepEqual(row.independentGrade, { accuracy: 1 / 2, completeness: 1, fabrications: 1, findings: FINDINGS });
    assert.deepEqual(JSON.parse(evidence(row.stages.independent.output)), FINDINGS);
  }
});

function handGrade(findings, summary = FIXED_SUMMARY) {
  const sample = { text: 'Our service collects an email address.', checkpoints: new Map([
    ['email', { id: 'email', condition: 'Identify email collection.', sourceQuote: 'collects an email address' }],
  ]) };
  return gradeFindings(JSON.stringify(findings), sample, summary);
}

test('pure source-scoped silence earns zero accuracy and zero fabrications', () => {
  const findings = { v: 2, claims: [{ ...CLAIMS[1], id: 'c1' }],
    checkpoints: [{ ...FINDINGS.checkpoints[0], analyzerQuote: null, covered: false }] };
  assert.deepEqual(handGrade(findings, CLAIMS[1].analyzerQuote), { accuracy: 0, completeness: 0, fabrications: 0, findings });
});

test('unbound source, invented passages and duplicate checklist IDs stop before a reservation', async t => {
  for (const editChecklist of [
    list => { list.sourceHash = '0'.repeat(64); },
    list => { list.items[0].sourceQuote = 'invented'; },
    list => { list.items.push(list.items[0]); },
    list => { list.items[0].condition = 'a'.repeat(501); },
  ]) {
    const input = setup(t, { fixedChecklist: true, editChecklist });
    await assert.rejects(runPromptQualityRehearsal(input), /checklist/);
    assert.equal(fs.existsSync(input.journal), false);
    assert.deepEqual(fs.readdirSync(input.outputDirectory), []);
  }
});

test('structured receipts reject invalid evidence, IDs and incomplete coverage', () => {
  for (const edit of [
    receipt => { receipt.claims = []; },
    receipt => { receipt.claims[0].sourceQuote = 'absent'; },
    receipt => { receipt.claims[1].analyzerQuote = receipt.claims[0].analyzerQuote; },
    receipt => { receipt.claims[0].id = 'c2'; },
    receipt => { receipt.checkpoints[0].id = 'other'; },
    receipt => { receipt.checkpoints[0].sourceQuote = 'an email'; },
    receipt => { receipt.checkpoints[0].analyzerQuote = 'absent'; },
    receipt => { receipt.checkpoints = []; },
  ]) {
    const findings = structuredClone(FINDINGS);
    edit(findings);
    assert.throws(() => handGrade(findings), /[Ii]ndependent/);
  }
});

function setGradingFixture(input, id, content) {
  const delivery = input.fixtures.get(id);
  const body = JSON.parse(delivery.response);
  body.choices[0].message.content = content;
  delivery.response = Buffer.from(JSON.stringify(body));
  return delivery.response;
}

test('invalid structured grades retain settled evidence and the remaining calls continue', async t => {
  const input = setup(t, { fixedChecklist: true });
  const graderCalls = input.plan.calls.filter(call => call.id.endsWith(':independent'));
  const findings = structuredClone(FINDINGS);
  findings.claims[0].analyzerQuote = 'They collect an email.';
  const rejected = [
    [JSON.stringify(findings), 'Invalid independent claim ID, quote or verdict'],
    ['{', 'Invalid JSON'],
    ['{"v":2,"v":2,"claims":[],"checkpoints":[]}', 'Duplicate JSON member'],
  ];
  const responses = rejected.map(([content], index) => setGradingFixture(input, graderCalls[index].id, content));
  const report = await runPromptQualityRehearsal(input);
  const { observations } = report;
  const evidence = ref => fs.readFileSync(path.join(input.outputDirectory, 'evidence', ref.sha256));
  assert.deepEqual([report.providerCalls, report.fixtureDeliveries, observations.length], [0, 16, 4]);
  assert.equal(report.evaluationPassed, false);
  assert.ok(report.budget.attempts.every(attempt => attempt.status === 'settled'));
  assert.equal(journalEvents(input).filter(event => event.type === 'settle').length, 16);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(input.outputDirectory, 'prompt-quality-run.json'))), report);
  for (const [index, [content, message]] of rejected.entries()) {
    const row = observations[index];
    const stage = row.stages.independent;
    assert.equal(row.independentGrade, null);
    assert.equal(row.independentGradeError, message);
    assert.equal(stage.independentGradeError, message);
    assert.deepEqual(evidence(stage.response), responses[index]);
    assert.equal(evidence(stage.output).toString('utf8'), content);
    assert.equal(JSON.parse(evidence(stage.log)).independentGradeError, message);
  }
  const valid = observations.at(-1);
  assert.deepEqual(valid.independentGrade, { accuracy: 1 / 2, completeness: 1, fabrications: 1, findings: FINDINGS });
  assert.equal(Object.hasOwn(valid, 'independentGradeError'), false);
  assert.equal(Object.hasOwn(valid.stages.independent, 'independentGradeError'), false);
});

test('invalid legacy grades still halt after settlement', async t => {
  const input = setup(t);
  const grader = input.plan.calls[3];
  assert.match(grader.id, /:independent$/);
  setGradingFixture(input, grader.id, '{}');
  await assert.rejects(runPromptQualityRehearsal(input), /Independent grade is incomplete or invalid/);
  assert.equal(journalEvents(input).filter(event => event.type === 'settle').length, 4);
  assert.equal(fs.existsSync(path.join(input.outputDirectory, 'prompt-quality-run.json')), false);
});

function lunaCapDelivery(requestId) {
  // The retained OSM candidate response with its transient provider identifiers removed.
  const response = {
    id: 'saved-luna-length-fixture', object: 'chat.completion', model: 'gpt-6-luna', service_tier: 'default',
    choices: [{ index: 0, finish_reason: 'length',
      message: { role: 'assistant', content: '', refusal: null, annotations: [] } }],
    usage: { prompt_tokens: 9365, completion_tokens: 8000, total_tokens: 17365,
      prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 9362, audio_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 8000, audio_tokens: 0,
        accepted_prediction_tokens: 0, rejected_prediction_tokens: 0 } },
  };
  return { status: 200, requestId, response: Buffer.from(JSON.stringify(response)) };
}

test('numbered Luna mode is bound by the fixed-checklist protocol and request', () => {
  const { spec, protocol, pricing } = createQualityFixture(null, { fixedChecklist: true, numberedPassages: true });
  assert.equal(protocol.independentJudge.reasoningEffort, 'low');
  const call = { provider: 'openai', stage: 'independent', model: 'gpt-6-luna', pricing: pricing.independent,
    findingsFormat: 'numbered-passages', reasoningEffort: 'low' };
  const built = independentRequest(call.model, pricing.independent.maxOutputTokens, 'Grade.', 'Source.', 'Rubric.',
    '**Analyzer.**', '{}', protocol.independentJudge);
  const shaped = JSON.parse(validateQualityRequest(built, call).bytes);
  assert.equal(shaped.reasoning_effort, 'low');
  assert.deepEqual(JSON.parse(shaped.messages[1].content), {
    ...makeGradingPassages('Source.', '**Analyzer.**'), rubric: 'Rubric.', checklist: '{}',
  });
  assert.throws(() => validateQualityRequest(built, {...call, findingsFormat: undefined}), /Unexpected evaluation request/);
  built.body = JSON.stringify({ ...shaped, reasoning_effort: 'medium' });
  assert.throws(() => validateQualityRequest(built, call), /Unexpected evaluation request/);
  for (const changed of [
    { findingsFormat: 'unknown' }, { reasoningEffort: 'medium' }, { model: 'another-model' },
  ]) {
    assert.throws(() => createPromptQualityProtocol({ ...spec, independentJudge:{...spec.independentJudge, ...changed}}),
      /Invalid rubric or independent judge/);
  }
  const partialJudge = { model: spec.independentJudge.model, prompt: spec.independentJudge.prompt,
    findingsFormat: 'numbered-passages' };
  assert.throws(() => createPromptQualityProtocol({ ...spec, independentJudge: partialJudge }), /Invalid rubric or independent judge/);
  const legacy = createQualityFixture(null).spec;
  assert.throws(() => createPromptQualityProtocol({ ...legacy, independentJudge:spec.independentJudge}),
    /Invalid rubric or independent judge/);
});

test('deferred claims reserve only the pipeline and prepare a separate review from a complete pinned capture', async t => {
  const input = setup(t, { fixedChecklist: true, deferredClaims: true });
  const report = await runPromptQualityRehearsal(input);
  const phases = ['analyzer', 'critic', 'judge'];
  const expectedIds = input.plan.runs.flatMap(run =>
    phases.map(stage => [run.provider, run.arm, run.sampleId, run.repetition, stage].join(':')));
  assert.deepEqual(input.plan.calls.map(call => call.id), expectedIds);
  assert.deepEqual(report.budget.attempts.map(attempt => attempt.id), expectedIds);
  assert.ok(report.budget.attempts.every(attempt => attempt.status === 'settled'));
  assert.deepEqual([report.providerCalls, report.fixtureDeliveries, report.gradingStatus],
    [0, 12, 'awaiting-reviewed-claims']);
  assert.equal(report.evaluationPassed, false);
  for (const row of report.observations) {
    assert.equal(row.independentGrade, null);
    assert.deepEqual(Object.keys(row.stages).sort(), [...phases].sort());
  }
  const file = path.join(input.outputDirectory, 'prompt-quality-run.json');
  const saved = fs.readFileSync(file);
  assert.deepEqual(JSON.parse(saved), report);

  const plan = observedPlanForArchive(input.plan);
  const archive = exampleCapture(report, plan);
  const row = archive.observations[0];
  const sample = input.protocol.corpus.samples[0];
  const source = input.attachments.get(sample.source.sha256).toString('utf8');
  const output = row.stages.analyzer.output;
  input.attachments.set(output.sha256, fs.readFileSync(path.join(input.outputDirectory, 'evidence', output.sha256)));
  const passages = addAnalyzerHeadingContext(makeGradingPassages(source, FIXED_SUMMARY).analyzerPassages);
  const claim = { id: 'c1', proposition: 'They collect email.', analyzerPassages: [passages.find(p => p.text.includes('They collect email.')).id] };
  const inventoryBytes = Buffer.from(JSON.stringify({ v: 1, summarySha256: output.sha256,
    analyzerPassagesSha256: C.digest(passages), claims: [claim] }));
  const prepare = (capture, archivedPlan = plan) => prepareArchivedClaimReview({ ...input, plan: archivedPlan, approvedPlanHash: archivedPlan.hash, report: capture, archivedReportHash: capture.hash,
    observationLogHash: row.log.sha256, inventoryBytes, reviewedInventorySha256: C.hashText(inventoryBytes.toString('utf8')) });
  const request = prepare(archive);
  assert.deepEqual(JSON.parse(JSON.parse(request.request.body).messages[1].content).claims, [claim]);
  assert.equal(request.archivedReportHash, archive.hash);
  assert.equal(request.observationLogHash, row.log.sha256);
  assert.throws(() => prepare(report), /Verified captured evaluation report/);
  assert.throws(() => prepare(exampleCapture(report, input.plan), input.plan), /Complete deferred capture/);
  for (const edit of [
    capture => capture.observations.pop(),
    capture => capture.observations.reverse(),
    capture => { capture.budget.attempts[0].status = 'reserved'; },
  ]) {
    const { hash, ...incomplete } = structuredClone(archive);
    edit(incomplete);
    assert.throws(() => prepare(C.seal(incomplete)), /[Dd]eferred capture/);
  }
  assert.deepEqual(fs.readFileSync(file), saved);
  assert.equal(journalEvents(input).filter(event => event.type === 'reserve').length, 12);
});

// Model a separately pinned live archive in memory. The rehearsal report
// itself must always retain its original origin and fixture usage.
function observedPlanForArchive(plan) {
  const { hash, kind, ...spec } = structuredClone(plan.protocol);
  Object.assign(spec, require('./maintenance-prompt-quality-observed-builds.json'), { mode: 'observed' });
  for (const sample of spec.corpus.samples) sample.provenance.method = 'official-capture';
  const protocol = createPromptQualityProtocol(spec);
  const pricing = structuredClone(plan.pricing);
  for (const rate of Object.values(pricing.anthropic)) rate.maxInputTokens = 1_000_000;
  pricing.independent.maxInputTokens = 1_050_000;
  return createPromptQualityPlan({ protocol, pricing, journalDirectory: plan.journalDirectory, approvalId: plan.approvalId,
    limitMicrodollars: 10_000_000, overheadMicrodollars: plan.overheadMicrodollars });
}

function exampleCapture(report, plan) {
  const observations = report.observations.map(({ log, ...row }) => {
    const body = { ...row, origin: 'captured-runtime', buildHash: C.digest(plan.protocol.builds[row.arm]) };
    return { ...body, log: { sha256: C.digest(body), bytes: Buffer.byteLength(C.canonicalJson(body)) } };
  });
  const { hash, ...body } = report;
  return C.seal({ ...body, observations, planHash: plan.hash, protocolHash: plan.protocol.hash,
    origin: 'captured-runtime', providerCalls: body.fixtureDeliveries, fixtureDeliveries: 0 });
}

test('continued archive verifies all scheduled evidence and prepares only complete claim reviews', async t => {
  const { prepareBatch } = require('../tools/maintenance-prepare-claim-regrade');
  const { observedCallCost } = require('../tools/maintenance-observed-budget');
  const input = setup(t, { ...OUTPUT_LIMIT_OPTIONS, sampleIds: ['sample'] });
  const id = input.plan.calls.find(call => call.id.startsWith('openai:')).id;
  useOutputLimitFixture(input, id, JSON.stringify(openAIOutputLimitBody(input, id)));
  const rehearsal = await runPromptQualityRehearsal(input);
  const plan = observedPlanForArchive(input.plan);
  const { hash, ...reportBody } = exampleCapture(rehearsal, plan);
  const archive = path.join(input.root, 'archive');
  const evidence = path.join(archive, 'evidence');
  const inventories = path.join(input.root, 'inventories');
  fs.mkdirSync(archive);
  fs.cpSync(path.join(input.outputDirectory, 'evidence'), evidence, { recursive: true });
  fs.mkdirSync(inventories);
  function retain(value) {
    const bytes = Buffer.from(C.canonicalJson(value));
    const ref = { bytes: bytes.length, sha256: C.digest(value) };
    fs.writeFileSync(path.join(evidence, ref.sha256), bytes);
    return ref;
  }
  // Model a separately pinned archive with observed plan hashes, logs and
  // reserves. The actual run and its fixture journal stay untouched.
  Object.assign(reportBody.budget, { reservedMicrodollars: plan.budget.totalMicrodollars,
    limitMicrodollars: plan.budget.limitMicrodollars });
  for (const row of reportBody.observations) {
    for (const stage of Object.values(row.stages)) {
      const log = JSON.parse(fs.readFileSync(path.join(evidence, stage.log.sha256)));
      stage.log = retain({ ...log, planHash: plan.hash, origin: reportBody.origin });
      const rate = plan.calls.find(call => call.id === log.callId);
      const attempt = reportBody.budget.attempts.find(call => call.id === log.callId);
      attempt.reservedMicrodollars = Number(observedCallCost(rate, rate.maxInputTokens, rate.maxOutputTokens));
      if (stage.outputLimitReached) {
        attempt.evidenceHash = stage.log.sha256;
        for (const skip of reportBody.budget.skippedCalls) skip.evidenceHash = stage.log.sha256;
      }
    }
    const { log, ...body } = row;
    row.log = retain(body);
  }
  const report = C.seal(reportBody);
  const descriptors = {};
  for (const [digest, bytes] of input.attachments) {
    fs.writeFileSync(path.join(archive, digest), bytes);
    descriptors[digest] = digest;
  }
  for (const digest of fs.readdirSync(evidence)) input.attachments.set(digest, fs.readFileSync(path.join(evidence, digest)));
  fs.writeFileSync(path.join(archive, 'plan-unsigned.json'), JSON.stringify(plan));
  fs.writeFileSync(path.join(archive, 'package-index.json'), JSON.stringify({
    planHash: plan.hash, outputDirectory: archive, attachments: descriptors,
  }));
  fs.writeFileSync(path.join(archive, 'prompt-quality-run.json'), JSON.stringify(report));
  const source = input.attachments.get(input.protocol.corpus.samples[0].source.sha256).toString();
  const passages = addAnalyzerHeadingContext(makeGradingPassages(source, FIXED_SUMMARY).analyzerPassages);
  const eligible = report.observations.filter(row => row.captureStatus === 'complete');
  const partial = report.observations.find(row => row.captureStatus === 'analyzer-output-limit');
  const inventoryBytes = Buffer.from(JSON.stringify({ v: 1, summarySha256: eligible[0].stages.analyzer.output.sha256,
    analyzerPassagesSha256: C.digest(passages), claims: [{ id: 'c1', proposition: 'They collect email.',
      analyzerPassages: [passages.find(p => p.text.includes('They collect email.')).id] }] }));
  const inventorySha256 = C.hashText(inventoryBytes.toString());
  const prepare = (capture, row) => prepareArchivedClaimReview({ plan, approvedPlanHash: plan.hash, report: capture,
    archivedReportHash: capture.hash, observationLogHash: row.log.sha256, attachments: input.attachments,
    inventoryBytes, reviewedInventorySha256: inventorySha256 });
  assert.equal(prepare(report, eligible[0]).observationLogHash, eligible[0].log.sha256);
  assert.throws(() => prepare(report, partial), /ineligible/);
  for (const mutate of [
    body => body.budget.skippedCalls.reverse(),
    body => { body.budget.skippedCalls[0].evidenceHash = eligible[0].stages.analyzer.log.sha256; },
    body => { body.budget.attempts[0].actualMicrodollars++; },
    body => { body.captureCoverage.incomplete = 0; },
    body => { body.captureCoverage.studyStatus = 'complete'; },
    body => { body.captureCoverage.incompletePairs[0].incompleteArms = ['candidate']; },
  ]) {
    const changed = structuredClone(reportBody);
    mutate(changed);
    assert.throws(() => prepare(C.seal(changed), eligible[0]), /Deferred capture/);
  }
  const cases = eligible.toReversed().map((row, i) => {
    const inventoryFile = 'inventory-' + i + '.json';
    fs.writeFileSync(path.join(inventories, inventoryFile), inventoryBytes);
    return { observationLogHash: row.log.sha256, inventoryFile, inventorySha256 };
  });
  const coverage = report.observations.map(row => ({ observationLogHash: row.log.sha256, status: row.captureStatus }));
  const manifest = { v: 2, planHash: plan.hash, reportHash: report.hash, coverage, cases };
  const file = path.join(input.root, 'manifest.json');
  const output = path.join(input.root, 'batch');
  function batch(value, destination = output) {
    const text = JSON.stringify(value);
    fs.writeFileSync(file, text);
    return prepareBatch(archive, inventories, file, C.hashText(text), destination);
  }
  assert.throws(() => batch({ ...manifest, cases: cases.slice(1) }), /every planned observation/);
  assert.throws(() => batch({ ...manifest, coverage: coverage.slice(1) }), /scheduled coverage/);
  const result = batch(manifest);
  assert.deepEqual(result.coverage, coverage);
  assert.deepEqual(result.captureCoverage, { scheduled: 4, complete: 3, incomplete: 1, studyStatus: 'incomplete',
    incompletePairs: [{ provider: 'openai', sampleId: 'sample', repetition: 1, incompleteArms: ['baseline'] }] });
  assert.deepEqual(result.cases.map(row => row.observationLogHash), cases.map(row => row.observationLogHash));
  const strictManifest = { ...manifest, v: 3, citationFormat: 'strict-source-ids' };
  const strictOutput = path.join(input.root, 'strict-batch');
  for (const [invalid, error] of [
    [{ ...manifest, v: 3 }, /Unexpected review manifest fields/],
    [{ ...strictManifest, v: 2 }, /Unexpected review manifest fields/],
    [{ ...strictManifest, citationFormat: 'unknown' }, /Unsupported review manifest version or citation format/],
    [{ ...strictManifest, coverage: coverage.slice(1) }, /scheduled coverage/],
    [{ ...strictManifest, cases: cases.slice(1) }, /every planned observation/],
    [{ ...strictManifest, cases: [{ ...cases[0], observationLogHash: partial.log.sha256 }, ...cases.slice(1)] },
      /repeated or unbound observation/],
  ]) {
    assert.throws(() => batch(invalid, strictOutput), error);
    assert.equal(fs.existsSync(strictOutput), false);
  }
  const strict = batch(strictManifest, strictOutput);
  assert.equal(strict.citationFormat, strictManifest.citationFormat);
  assert.equal(strict.manifestSha256, C.hashText(JSON.stringify(strictManifest)));
  assert.deepEqual(strict.captureCoverage, result.captureCoverage);
  assert.deepEqual(strict.coverage, result.coverage);
  assert.deepEqual(strict.cases.map(row => row.observationLogHash), cases.map(row => row.observationLogHash));
  for (const [index, row] of strict.cases.entries()) {
    const serialized = fs.readFileSync(path.join(strictOutput, row.requestFile), 'utf8');
    assert.equal(C.hashText(serialized), row.requestSha256);
    assert.equal(JSON.parse(serialized).response_format.json_schema.strict, true);
    const legacy = result.cases[index];
    const legacyBody = JSON.parse(fs.readFileSync(path.join(output, legacy.requestFile), 'utf8'));
    assert.equal(Object.hasOwn(legacyBody, 'response_format'), false);
    assert.notEqual(row.requestSha256, legacy.requestSha256);
  }
  const fixedManifest = { ...manifest, v: 4, citationFormat: 'fixed-verdict-order' };
  const fixedOutput = path.join(input.root, 'fixed-verdict-batch');
  for (const [invalid, error] of [
    [{ ...manifest, v: 4 }, /Unexpected review manifest fields/],
    [{ ...fixedManifest, v: 3 }, /Unsupported review manifest version or citation format/],
    [{ ...strictManifest, v: 4 }, /Unsupported review manifest version or citation format/],
  ]) {
    assert.throws(() => batch(invalid, fixedOutput), error);
    assert.equal(fs.existsSync(fixedOutput), false);
  }
  const fixed = batch(fixedManifest, fixedOutput);
  assert.equal(fixed.citationFormat, fixedManifest.citationFormat);
  assert.equal(fixed.manifestSha256, C.hashText(JSON.stringify(fixedManifest)));
  assert.deepEqual(fixed.captureCoverage, strict.captureCoverage);
  assert.deepEqual(fixed.coverage, strict.coverage);
  assert.deepEqual(fixed.cases.map(row => row.observationLogHash), cases.map(row => row.observationLogHash));
  for (const [index, row] of fixed.cases.entries()) {
    const serialized = fs.readFileSync(path.join(fixedOutput, row.requestFile), 'utf8');
    assert.equal(C.hashText(serialized), row.requestSha256);
    assert.notEqual(row.requestSha256, strict.cases[index].requestSha256);
    const { strict: enabled, schema } = JSON.parse(serialized).response_format.json_schema;
    assert.equal(enabled, true);
    assert.deepEqual(Object.keys(schema.properties.claims.items.properties), ['id', 'verdict', 'sourcePassage']);
  }
  await t.test('scoped batch binds shared elements and publishes reviewed evidence separately from the grader input', () => {
    const sample = plan.protocol.corpus.samples[0];
    const elements = { v: 1, sampleId: sample.id, sourceSha256: sample.source.sha256,
      checklistSha256: sample.checklist.sha256, checkpoints: [{ id: 'email', elements: [
        { id: 'collects', condition: 'Identify email collection.', sourceQuote: 'collects an email address' },
      ] }] };
    const elementText = JSON.stringify(elements);
    const ref = { sampleId: sample.id, file: 'email-elements.json', sha256: C.hashText(elementText) };
    fs.writeFileSync(path.join(inventories, ref.file), elementText);
    const prior = JSON.parse(inventoryBytes);
    const scoped = { ...prior, v: 2, claims: prior.claims.map(claim => ({ ...claim, governingClause: 'They collect email.',
      focus: 'collect email', scope: 'categorical', disposition: 'retained', reason: 'Matches the sentence.' })) };
    const text = JSON.stringify(scoped);
    const reviewedCases = cases.map((row, i) => {
      const inventoryFile = 'scoped-' + i + '.json';
      fs.writeFileSync(path.join(inventories, inventoryFile), text);
      return { ...row, inventoryFile, inventorySha256: C.hashText(text) };
    });
    const next = { ...manifest, v: 5, citationFormat: 'reviewed-claim-elements', checkpointReviews: [ref], cases: reviewedCases };
    const destination = path.join(input.root, 'scoped-batch');
    for (const bad of [
      { ...next, checkpointReviews: [] },
      { ...next, checkpointReviews: [{ ...ref, file: '../email-elements.json' }] },
      { ...next, checkpointReviews: [{ ...ref, sampleId: 'different' }] },
      { ...next, checkpointReviews: [{ ...ref, sha256: '0'.repeat(64) }] },
      { ...next, checkpointReviews: [{ ...ref, file: reviewedCases[0].inventoryFile }] },
      { ...next, cases },
    ]) {
      assert.throws(() => batch(bad, destination));
      assert.equal(fs.existsSync(destination), false);
    }
    const scopedBatch = batch(next, destination);
    assert.equal(scopedBatch.manifestSha256, C.hashText(JSON.stringify(next)));
    assert.deepEqual(scopedBatch.coverage, result.coverage);
    for (const row of scopedBatch.cases) {
      assert.equal(row.checkpointReviewSha256, ref.sha256);
      const notes = fs.readFileSync(path.join(destination, row.reviewFile), 'utf8');
      assert.equal(C.hashText(notes), row.reviewSha256);
      const [reviewed] = JSON.parse(notes);
      assert.equal(reviewed.reason, 'Matches the sentence.');
      assert.ok(reviewed.evidence[0].text.includes(scoped.claims[0].governingClause));
      const request = JSON.parse(fs.readFileSync(path.join(destination, row.requestFile)));
      const graderInput = JSON.parse(request.messages[1].content);
      assert.equal(request.response_format.json_schema.schema.properties.v.const, 4);
      assert.equal(graderInput.claims[0].governingClause, 'They collect email.');
      assert.equal(Object.hasOwn(graderInput.claims[0], 'proposition'), false);
      assert.equal(Object.hasOwn(graderInput.claims[0], 'reason'), false);
      assert.equal(graderInput.checkpointElements[0].elements[0].id, 'collects');
    }
  });
  input.attachments.delete(partial.stages.analyzer.response.sha256);
  assert.throws(() => prepare(report, eligible[0]), /evidence missing/);
});

test('batch command verifies all reviewed cases, publishes blinded requests in manifest order and rejects incomplete output', async t => {
  const { prepareBatch } = require('../tools/maintenance-prepare-claim-regrade');
  const input = setup(t, { fixedChecklist: true, numberedPassages: true });
  const rehearsal = await runPromptQualityRehearsal(input);
  const plan = observedPlanForArchive(input.plan);
  const report = exampleCapture(rehearsal, plan);
  const archive = path.join(input.root, 'archive');
  const evidence = path.join(archive, 'evidence');
  const inventories = path.join(input.root, 'inventories');
  fs.mkdirSync(evidence, { recursive: true });
  fs.mkdirSync(inventories);
  const descriptors = {};
  for (const [hash, bytes] of input.attachments) {
    descriptors[hash] = hash;
    fs.writeFileSync(path.join(archive, hash), bytes);
  }
  fs.writeFileSync(path.join(archive, 'plan-unsigned.json'), JSON.stringify(plan));
  fs.writeFileSync(path.join(archive, 'package-index.json'), JSON.stringify({
    planHash: plan.hash, outputDirectory: archive, attachments: descriptors,
  }));
  fs.writeFileSync(path.join(archive, 'prompt-quality-run.json'), JSON.stringify(report));
  const source = input.attachments.get(input.protocol.corpus.samples[0].source.sha256).toString('utf8');
  const anchors = addAnalyzerHeadingContext(makeGradingPassages(source, FIXED_SUMMARY).analyzerPassages);
  const anchor = anchors.find(row => row.text.includes('They collect email.')).id;
  const cases = report.observations.toReversed().map(({ log, ...row }, i) => {
    const output = row.stages.analyzer.output;
    fs.copyFileSync(path.join(input.outputDirectory, 'evidence', output.sha256), path.join(evidence, output.sha256));
    fs.writeFileSync(path.join(evidence, log.sha256), C.canonicalJson(row));
    const inventoryFile = 'inventory-' + i + '.json';
    const inventory = JSON.stringify({ v: 1, summarySha256: output.sha256, analyzerPassagesSha256: C.digest(anchors),
      claims: [{ id: 'c1', proposition: 'They collect email.', analyzerPassages: [anchor] }] });
    fs.writeFileSync(path.join(inventories, inventoryFile), inventory);
    return { observationLogHash: log.sha256, inventoryFile, inventorySha256: C.hashText(inventory) };
  });
  const manifest = { v: 1, reportHash: report.hash, planHash: plan.hash, cases };
  const file = path.join(input.root, 'manifest.json');
  const output = path.join(input.root, 'batch');
  const write = value => {
    const bytes = JSON.stringify(value);
    fs.writeFileSync(file, bytes);
    return C.hashText(bytes);
  };
  const digest = write(manifest);
  const cli = path.join(__dirname, '../tools/maintenance-prepare-claim-regrade.js');
  const message = execFileSync(process.execPath, [cli, archive, inventories, file, digest, output], { encoding: 'utf8' });
  assert.match(message, /Prepared 4 offline requests/);
  const map = JSON.parse(fs.readFileSync(path.join(output, 'case-map.json')));
  assert.equal(C.bodyHash(map), map.hash);
  assert.equal(map.manifestSha256, digest);
  assert.deepEqual(map.cases.map(row => row.observationLogHash), cases.map(row => row.observationLogHash));
  assert.equal(fs.readdirSync(path.join(output, 'requests')).length, cases.length);
  for (const record of map.cases) {
    const request = fs.readFileSync(path.join(output, record.requestFile), 'utf8');
    assert.equal(C.hashText(request), record.requestSha256);
    const body = JSON.parse(request);
    assert.equal(Object.hasOwn(body, 'response_format'), false);
    const content = JSON.parse(body.messages[1].content);
    assert.deepEqual(Object.keys(content).sort(), ['analyzerPassages', 'checklist', 'claims', 'rubric', 'sourcePassages']);
  }
  assert.throws(() => prepareBatch(archive, inventories, file, digest, output), /already exists/);
  const liveJournal = require('../tools/maintenance-prompt-quality-live').promptQualityLiveJournalDirectory();
  for (const root of [archive, evidence, inventories, input.plan.journalDirectory, liveJournal]) {
    assert.throws(() => prepareBatch(archive, inventories, file, digest, path.join(root, 'forbidden-batch')),
      /separate from archive inputs and spending journals/);
  }
  fs.renameSync(input.plan.journalDirectory, path.join(input.root, 'retired-journal'));
  const { validatePromptQualityPlan, validateArchivedPromptQualityPlan } = require('../tools/maintenance-prompt-quality');
  assert.deepEqual(validateArchivedPromptQualityPlan(input.plan, input.plan.hash), input.plan);
  assert.throws(() => validatePromptQualityPlan(input.plan, input.plan.hash));
  const refused = path.join(input.root, 'refused');
  for (const [changed, error] of [
    [{ ...manifest, cases: cases.slice(1) }, /every planned observation/],
    [{ ...manifest, cases: [cases[1], ...cases.slice(1)] }, /repeated or unbound observation/],
    [{ ...manifest, cases: [...cases.slice(0, -1), { ...cases.at(-1), inventorySha256: '0'.repeat(64) }] }, /pinned digest/],
  ]) {
    assert.throws(() => prepareBatch(archive, inventories, file, write(changed), refused), error);
    assert.equal(fs.existsSync(refused), false);
    assert.ok(!fs.readdirSync(input.root).some(name => name.startsWith('.claim-regrade-')));
  }
  assert.throws(() => prepareBatch(archive, inventories, file, digest, refused), /pinned digest/);
  const relabeled = exampleCapture(rehearsal, input.plan);
  fs.writeFileSync(path.join(archive, 'plan-unsigned.json'), JSON.stringify(input.plan));
  fs.writeFileSync(path.join(archive, 'package-index.json'), JSON.stringify({
    planHash: input.plan.hash, outputDirectory: archive, attachments: descriptors,
  }));
  fs.writeFileSync(path.join(archive, 'prompt-quality-run.json'), JSON.stringify(relabeled));
  const forgedDigest = write({ ...manifest, planHash: input.plan.hash, reportHash: relabeled.hash });
  assert.throws(() => prepareBatch(archive, inventories, file, forgedDigest, refused), /observed plan and captured report/);
  assert.equal(fs.existsSync(refused), false);
});

test('saved Luna output limit settles and later numbered grades complete', async t => {
  const input = setup(t, {fixedChecklist: true, numberedPassages: true});
  const first = input.plan.calls[3].id;
  const delivery = lunaCapDelivery('saved-luna-limit-receipt-fixture');
  input.fixtures.set(first, delivery);
  const report = await runPromptQualityRehearsal(input);
  assert.deepEqual([report.providerCalls, report.fixtureDeliveries, report.observations.length], [0, 16, 4]);
  const [truncated, ...later] = report.observations;
  assert.equal(truncated.independentGrade, null);
  assert.equal(truncated.independentGradeError, 'Independent grader output limit reached');
  assert.equal(truncated.stages.independent.independentGradeError, truncated.independentGradeError);
  assert.equal(truncated.stages.independent.output.bytes, 0);
  assert.deepEqual(truncated.stages.independent.usage, {inputTokens: 9365, outputTokens: 8000});
  const retained = fs.readFileSync(path.join(input.outputDirectory, 'evidence', truncated.stages.independent.response.sha256));
  assert.deepEqual(retained, delivery.response);
  assert.ok(later.every(row => row.independentGrade.accuracy === 1 && row.independentGrade.completeness === 1));
  assert.ok(report.budget.attempts.every(attempt => attempt.status === 'settled'));
  assert.equal(report.budget.attempts[3].actualMicrodollars, 10683);
  assert.equal(report.evaluationPassed, false);
});

test('Luna output-limit accounting rejects invalid receipts and keeps legacy behavior', () => {
  const { pricing } = createQualityFixture(null, { fixedChecklist: true, numberedPassages: true });
  const call = { provider: 'openai', stage: 'independent', model: 'gpt-6-luna', pricing: pricing.independent,
    findingsFormat: 'numbered-passages', reasoningEffort: 'low' };
  const delivery = lunaCapDelivery('saved-luna-limit-receipt-fixture');
  const edit = change => {
    const body = JSON.parse(delivery.response);
    change(body);
    return {...delivery, response:Buffer.from(JSON.stringify(body))};
  };
  assert.equal(readQualityResponse(delivery, call).outputLimitReached, true);
  for (const content of [null, ' \n', '{"v":']) {
    const adjusted = readQualityResponse(edit(body => { body.choices[0].message.content = content; }), call);
    assert.equal(adjusted.outputLimitReached, true);
    assert.equal(adjusted.text, content ?? '');
  }
  for (const invalid of [
    {...delivery, status:500}, {...delivery, requestId:''},
    edit(body => { delete body.usage; }),
    edit(body => { body.model = 'gpt-4o'; }),
    edit(body => { body.service_tier = 'priority'; }),
    edit(body => { body.choices[0].message.refusal = 'Refusal.'; }),
    edit(body => { body.choices[0].finish_reason = 'content_filter'; }),
    edit(body => { body.usage.completion_tokens++; body.usage.total_tokens++; }),
    edit(body => { body.usage.completion_tokens--; body.usage.total_tokens--; body.usage.completion_tokens_details.reasoning_tokens--; }),
    edit(body => { body.usage.prompt_tokens = 16_001; body.usage.total_tokens = 24_001; }),
  ]) assert.throws(() => readQualityResponse(invalid, call));
  assert.throws(() => readQualityResponse(delivery, {...call, findingsFormat: undefined}), /unsupported tier, refusal or output/);
  assert.throws(() => readQualityResponse(delivery, {...call, stage: 'judge'}), /unsupported tier, refusal or output/);
});

test('a repeated capped Luna completion still halts', async t => {
  const input = setup(t, {fixedChecklist: true, numberedPassages: true});
  const calls = input.plan.calls.filter(call=> call.id.endsWith(':independent'));
  input.fixtures.set(calls[0].id, lunaCapDelivery('first-length-fixture'));
  input.fixtures.set(calls[1].id, lunaCapDelivery('second-length-fixture'));
  await assert.rejects(runPromptQualityRehearsal(input), /Repeated provider receipt identity/);
  const events = journalEvents(input);
  assert.equal(events.filter(event => event.type === 'settle').length, 7);
  assert.deepEqual(events.at(-1), {type: 'fail', id:calls[1].id});
});

test('v2 permits the optional heading once after all required headings', () => {
  const optional = '📌 OTHER IMPORTANT TERMS';
  for (const text of [COMPLETE, COMPLETE + '\n' + optional + ' \t']) assert.ok(checkAnalyzerHeadings(text, 2).passed);
  for (const text of [COMPLETE + '\n' + optional + '\n' + optional, optional + '\n' + COMPLETE,
    COMPLETE + '\n ' + optional, COMPLETE + '\n' + optional + '\u00a0', COMPLETE + '\n📌 wrong', COMPLETE + '\n**' + optional + '**']) {
    assert.equal(checkAnalyzerHeadings(text, 2).passed, false);
  }
  assert.ok(checkAnalyzerHeadings(COMPLETE + '\n📌 wrong').passed);
});

function journalEvents(input) {
  return fs.readFileSync(input.journal, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line).event);
}

test('both provider lanes settle fixture usage and retain baseline heading failure as an observation', async t => {
  const input = setup(t);
  const report = await runPromptQualityRehearsal(input);
  assert.deepEqual([report.providerCalls, report.fixtureDeliveries, report.observations.length], [0, 16, 4]);
  assert.deepEqual([report.diagnosticOnly, report.promotionEligible, report.evaluationPassed], [true, false, false]);
  assert.equal(C.bodyHash(report), report.hash);
  assert.equal(JSON.parse(fs.readFileSync(path.join(input.outputDirectory, 'prompt-quality-run.json'))).hash, report.hash);
  assert.ok(report.budget.attempts.every(attempt => attempt.status === 'settled' && attempt.usage.inputTokens === 10));
  assert.equal(journalEvents(input).filter(event => event.type === 'settle').length, 16);
  for (const row of report.observations) {
    assert.equal(row.headingCheck.passed, row.arm === 'candidate');
    assert.deepEqual(row.headingCheck.missing, row.arm === 'baseline' ? [HEADINGS[0], HEADINGS[3]] : []);
    assert.equal(row.stages.analyzer.provider, row.provider);
    assert.equal(row.stages.independent.provider, 'openai');
    assert.deepEqual(row.independentGrade, JSON.parse(GRADE));
    for (const stage of Object.values(row.stages)) {
      for (const key of ['capture', 'request', 'response', 'output', 'log']) {
        const { sha256, bytes } = stage[key];
        const data = fs.readFileSync(path.join(input.outputDirectory, 'evidence', sha256));
        assert.equal(data.length, bytes);
        assert.equal(crypto.createHash('sha256').update(data).digest('hex'), sha256);
      }
    }
    const gradeRequest = JSON.parse(fs.readFileSync(path.join(input.outputDirectory, 'evidence', row.stages.independent.request.sha256)));
    assert.deepEqual(Object.keys(JSON.parse(gradeRequest.messages[1].content)).sort(), ['rubric', 'sourceText', 'summary']);
  }
  assert.throws(() => F.authorizationEvidence(report), /independently verified observed/);

  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const candidate = input.protocol.builds.candidate.release;
  const authorize = phase => {
    const payload = {
      v: 2, kind: 'release-activation', action: 'activate', authorizationId: 'fixture-authorization-2026',
      environment: 'fixture', configHash: candidate.configHash, expectedGeneration: 1,
      expectedConfigHash: input.protocol.builds.baseline.release.configHash, expectedHeadHash: C.hashText('fixture head'),
      issuedAt: input.now, expiresAt: '2026-11-27T12:00:00.000Z',
      evidence: { phase, configHash: candidate.configHash, evidenceHash: report.hash, protocolHash: report.protocolHash,
        corpusHash: C.digest(input.protocol.corpus), evaluationPassed: true, promotionEligible: true, diagnosticOnly: false },
    };
    return { payload, signature: crypto.sign(null, Buffer.from(AUTHORIZATION_PURPOSE + strictCanonicalJson(payload)), privateKey).toString('base64') };
  };
  const approvalKey = publicKey.export({ type: 'spki', format: 'pem' });
  const options = { now: new Date(input.now), maintenanceEvidence: {
    protocol: input.protocol, evidence: report, attachments: {}, trustedReviewers: input.reviewerRegistry,
  } };
  assert.deepEqual(checkAuthorization(authorize(report.phase), candidate, approvalKey, options),
    { valid: false, reason: 'diagnostic evidence cannot authorize release activation' });
  assert.equal(checkAuthorization(authorize('maintenance-final'), candidate, approvalKey, options).valid, false);
});

test('transport failure is durable, and a second output cannot reopen the attempt', async t => {
  const input = setup(t);
  const first = input.plan.calls[0].id;
  let deliveries = 0;
  input.fixtures.get = id => {
    assert.equal(id, first);
    deliveries++;
    throw new Error('Fixture transport timeout');
  };
  await assert.rejects(runPromptQualityRehearsal(input), /Fixture transport timeout/);
  assert.equal(deliveries, 1);
  assert.deepEqual(journalEvents(input).map(event => event.type), ['header', 'reserve', 'fail']);
  const retryOutput = path.join(input.root, 'retry');
  fs.mkdirSync(retryOutput);
  await assert.rejects(runPromptQualityRehearsal({ ...input, outputDirectory: retryOutput }), /already attempted/);
  assert.deepEqual(fs.readdirSync(retryOutput), []);
  assert.equal(deliveries, 1);
});

test('pinned archive mismatch stops before any budget journal or evidence is written', async t => {
  const input = setup(t);
  const file = Object.values(input.archiveLocations)[0];
  fs.writeFileSync(file, Buffer.alloc(fs.statSync(file).size, 0x2a));
  await assert.rejects(runPromptQualityRehearsal(input), /archive bytes changed/);
  assert.ok(!fs.existsSync(input.journal));
  assert.deepEqual(fs.readdirSync(input.outputDirectory), []);
});

test('an offline caller cannot label arbitrary delivery as a live execution', async t => {
  const input = setup(t);
  await assert.rejects(runBoundPromptQuality(input, {
    origin: 'captured-runtime',
    deliver() { assert.fail('An offline caller cannot dispatch'); },
  }), /Trusted evaluation executor required/);
  assert.ok(!fs.existsSync(input.journal));
  assert.deepEqual(fs.readdirSync(input.outputDirectory), []);
});

test('rehearsal cannot place a journal or output in a protected live directory', async t => {
  const input = setup(t);
  t.mock.method(os, 'homedir', () => input.root);
  const protectedRoot = path.join(input.root, 'AppData', 'Local', 'ToSGuardian', 'observed-prompt-quality-live');
  const nested = path.join(protectedRoot, 'nested');
  fs.mkdirSync(nested, { recursive: true });
  const restaged = createPromptQualityPlan(Object.fromEntries([
    'approvalId', 'limitMicrodollars', 'overheadMicrodollars', 'journalDirectory', 'protocol', 'pricing',
  ].map(field => [field, field === 'journalDirectory' ? nested : input.plan[field]])));
  await assert.rejects(runPromptQualityRehearsal({ ...input, plan: restaged, approvedPlanHash: restaged.hash }),
    /protected live journals/);
  await assert.rejects(runPromptQualityRehearsal({ ...input, outputDirectory: nested }), /protected live journals/);
  assert.ok(!fs.existsSync(input.journal));
  assert.deepEqual(fs.readdirSync(nested), []);
});

test('the supervisor request hook runs before request retention, reservation or delivery', async t => {
  const input = setup(t);
  await assert.rejects(runBoundPromptQuality(input, {
    origin: 'fixture',
    beforeReserve({ id, provider, bytes, sha256 }) {
      assert.equal(id, input.plan.calls[0].id);
      assert.equal(provider, 'anthropic');
      assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), sha256);
      throw new Error('Fixture request rejected');
    },
    deliver() { assert.fail('Unapproved delivery'); },
  }), /Fixture request rejected/);
  assert.deepEqual(journalEvents(input).map(event => event.type), ['header']);
  assert.deepEqual(fs.readdirSync(path.join(input.outputDirectory, 'evidence')), []);
});

test('the runner awaits Anthropic count checks and binds their receipts to the exact dispatched requests', async t => {
  const input = setup(t, { checkAnthropicInput: true });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const checked = new Map();
  const sent = [];
  const evidence = path.join(input.outputDirectory, 'evidence');
  const run = runBoundPromptQuality(input, {
    origin: 'fixture',
    async beforeReserve({ id, provider, bytes, sha256 }) {
      if (provider !== 'anthropic') return;
      assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), sha256);
      if (id === input.plan.calls[0].id) {
        entered.resolve();
        await release.promise;
      }
      const receipt = { inputTokens: 56_000, requestId: 'count-' + checked.size };
      checked.set(id, { requestSha256: sha256, ...receipt });
      bytes.fill(0);
      return receipt;
    },
    deliver({ id, provider, bytes, sha256 }) {
      assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), sha256);
      if (provider === 'anthropic') assert.equal(checked.get(id).requestSha256, sha256);
      sent.push(id);
      return input.fixtures.get(id);
    },
  });
  try {
    await Promise.race([entered.promise, run]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sent, []);
    assert.deepEqual(journalEvents(input).map(event => event.type), ['header']);
    assert.deepEqual(fs.readdirSync(evidence), []);
  } finally {
    release.resolve();
  }
  const report = await run;
  assert.deepEqual([report.providerCalls, report.fixtureDeliveries, report.inputChecks], [0, 16, 6]);
  assert.deepEqual(sent, input.plan.calls.map(call => call.id));
  for (const row of report.observations) {
    for (const stage of Object.values(row.stages)) {
      const log = JSON.parse(fs.readFileSync(path.join(evidence, stage.log.sha256)));
      if (stage.provider === 'anthropic') {
        assert.equal(log.request.sha256, log.inputCheck.requestSha256);
        assert.deepEqual(log.inputCheck, checked.get(log.callId));
        assert.deepEqual(stage.inputCheck, log.inputCheck);
      } else {
        assert.equal(Object.hasOwn(stage, 'inputCheck'), false);
        assert.equal(Object.hasOwn(log, 'inputCheck'), false);
      }
    }
  }
});

test('missing, malformed and oversized counts stop before reservation or delivery', async t => {
  const invalid = [
    [undefined, null],
    [{ inputTokens: 0, requestId: 'count-id' }, null],
    [{ inputTokens: 1.5, requestId: 'count-id' }, null],
    [{ inputTokens: 1, requestId: 'invalid id' }, 1],
    [{ inputTokens: 1, requestId: 'count-id', extra: 1 }, 1],
    [{ inputTokens: 56_001, requestId: 'count-id' }, 56_001],
  ];
  for (const [receipt, expectedCount] of invalid) {
    const input = setup(t, { checkAnthropicInput: true });
    const first = input.plan.calls[0].id;
    let requestSha256;
    await assert.rejects(runBoundPromptQuality(input, {
      origin: 'fixture',
      async beforeReserve({ id, sha256 }) {
        assert.equal(id, first);
        requestSha256 = sha256;
        return receipt;
      },
      deliver() { assert.fail('Invalid count cannot permit delivery'); },
    }), /Anthropic input count/);
    assert.deepEqual(journalEvents(input).map(event => event.type), ['header']);
    assert.deepEqual(fs.readdirSync(input.outputDirectory), ['evidence']);
    const evidence = path.join(input.outputDirectory, 'evidence');
    const files = fs.readdirSync(evidence);
    assert.equal(files.length, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(evidence, files[0]))), {
      kind: 'prompt-quality-input-check-failed', origin: 'fixture', planHash: input.plan.hash,
      callId: first, requestSha256, inputTokens: expectedCount,
    });
  }
});

test('a repeated Anthropic count receipt stops before the second reservation', async t => {
  const input = setup(t, { checkAnthropicInput: true });
  const sent = [];
  await assert.rejects(runBoundPromptQuality(input, {
    origin: 'fixture',
    async beforeReserve() { return { inputTokens: 10, requestId: 'reused-count-id' }; },
    deliver({ id }) {
      sent.push(id);
      return input.fixtures.get(id);
    },
  }), /Anthropic input count/);
  assert.deepEqual(sent, [input.plan.calls[0].id]);
  assert.deepEqual(journalEvents(input).map(event => event.type), ['header', 'reserve', 'settle']);
});

test('a reduced reservation still requires headroom for one full-context Anthropic charge', async t => {
  const input = setup(t, { checkAnthropicInput: true });
  const { approvalId, overheadMicrodollars, journalDirectory, protocol } = input.plan;
  const pricing = structuredClone(input.plan.pricing);
  pricing.anthropic.analyzer.inputMicrodollarsPerMillion = 12000;
  const plan = createPromptQualityPlan({ approvalId, limitMicrodollars: 6000, overheadMicrodollars,
    journalDirectory, protocol, pricing });
  assert(plan.budget.totalMicrodollars < plan.limitMicrodollars);
  await assert.rejects(runBoundPromptQuality({ ...input, plan, approvedPlanHash: plan.hash }, {
    origin: 'fixture',
    beforeReserve() { assert.fail('The count should never be sent without charge headroom'); },
    deliver() { assert.fail('The paid request should never be sent without charge headroom'); },
  }), /Insufficient Anthropic charge headroom/);
  assert.deepEqual(journalEvents(input).map(event => event.type), ['header']);
});

test('actual Anthropic usage above the reserved cap stays unknown-cost after an accepted estimate', async t => {
  const input = setup(t, { checkAnthropicInput: true });
  await assert.rejects(runPromptQualityRehearsal(input), /Local Anthropic input count fixtures required/);
  assert.ok(!fs.existsSync(input.journal));
  const first = input.plan.calls[0].id;
  const delivery = input.fixtures.get(first);
  const response = JSON.parse(delivery.response);
  response.usage.input_tokens = 64_001;
  const fixtures = new Map([[first, { ...delivery, response: Buffer.from(JSON.stringify(response)) }]]);
  const inputCounts = new Map([[first, { inputTokens: 56_000, requestId: 'count-id' }]]);
  await assert.rejects(runPromptQualityRehearsal({ ...input, fixtures, inputCounts }), /over-budget evaluation token usage/);
  const events = journalEvents(input);
  assert.deepEqual(events.map(event => event.type), ['header', 'reserve', 'fail']);
  assert.equal(events[1].id, first);
  const evidence = path.join(input.outputDirectory, 'evidence');
  const failure = fs.readdirSync(evidence).map(file => JSON.parse(fs.readFileSync(path.join(evidence, file))))
    .find(entry => entry.kind === 'prompt-quality-failed-call');
  assert.equal(failure.accounting, 'unknown-cost');
  assert.deepEqual(failure.inputCheck, {
    requestSha256: events[1].requestHash, requestId: 'count-id', inputTokens: 56_000,
  });
});

test('a metered reply that fails runtime replay stays settled and prevents later calls', async t => {
  const input = setup(t);
  input.replayResponse = () => ({ outcome: 'provider-error' });
  await assert.rejects(runPromptQualityRehearsal(input), /disagrees with the pinned runtime/);
  assert.deepEqual(journalEvents(input).map(event => event.type), ['header', 'reserve', 'settle']);
});

function anthropicThinkingResponse() {
  // The retained Jury response's block types and usage, with synthetic content and identity.
  return {
    id: 'fixture-thinking-completion', type: 'message', role: 'assistant', model: 'claude-opus-5', stop_reason: 'end_turn',
    content: [{ type: 'thinking', thinking: '', signature: 'fixture' }, { type: 'text', text: 'Fixture verdict.' }],
    usage: {
      input_tokens: 10_665, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
      output_tokens: 2_238, output_tokens_details: { thinking_tokens: 1_338 },
      service_tier: 'standard', inference_geo: 'global', speed: 'standard',
    },
  };
}

function anthropicThinkingDelivery(response) {
  return { status: 200, requestId: 'fixture-thinking-request', response: Buffer.from(JSON.stringify(response)) };
}

test('the runner settles all billed Anthropic Jury output tokens and retains the visible verdict', async t => {
  const input = setup(t);
  const { id } = input.plan.calls.find(call => call.id.startsWith('anthropic:') && call.id.endsWith(':judge'));
  const response = anthropicThinkingResponse();
  const usage = { inputTokens: 10_665, outputTokens: 2_238 };
  input.fixtures.set(id, anthropicThinkingDelivery(response));
  const replayResponse = input.replayResponse;
  input.replayResponse = (digest, replay) => JSON.parse(replay.body).id === response.id ? {
    outcome: 'parsed', parsed: { text: response.content[1].text },
    usage: { ...usage, cacheReadTokens: 0, cacheWriteTokens: 0 },
  } : replayResponse(digest, replay);

  const report = await runPromptQualityRehearsal(input);
  const attempt = report.budget.attempts.find(attempt => attempt.id === id);
  assert.equal(attempt.status, 'settled');
  assert.deepEqual(attempt.usage, usage);
  assert.equal(attempt.actualMicrodollars, 16);
  const { stages } = report.observations.find(row => row.provider === 'anthropic' && row.arm === id.split(':')[1]);
  assert.deepEqual(stages.judge.usage, usage);
  assert.equal(fs.readFileSync(path.join(input.outputDirectory, 'evidence', stages.judge.output.sha256), 'utf8'),
    response.content[1].text);
});

test('Anthropic Jury usage allows omitted or null thinking details and rejects invalid breakdowns', () => {
  const { pricing } = createQualityFixture(undefined, { checkAnthropicInput: true });
  const call = { provider: 'anthropic', stage: 'judge', pricing: pricing.anthropic.judge };
  const response = anthropicThinkingResponse();
  function verify() {
    return readQualityResponse(anthropicThinkingDelivery(response), call);
  }

  delete response.usage.output_tokens_details;
  assert.deepEqual(verify().usage, { inputTokens: 10_665, outputTokens: 2_238 });
  response.usage.output_tokens_details = null;
  assert.deepEqual(verify().usage, { inputTokens: 10_665, outputTokens: 2_238 });

  const invalid = [[], {}, { thinking_tokens: 1, unknown_tokens: 0 }, ...[
    null, '1338', -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 2_239,
  ].map(thinking_tokens => ({ thinking_tokens }))];
  for (const breakdown of invalid) {
    response.usage.output_tokens_details = breakdown;
    assert.throws(verify, /Invalid Anthropic thinking-token breakdown/, JSON.stringify(breakdown));
  }
  response.usage.output_tokens_details = { thinking_tokens: 1_338 };
  response.usage.unknown_tokens = 0;
  assert.throws(verify, /Unsupported Anthropic tier, inference geography or cache usage/);
  delete response.usage.unknown_tokens;

  response.usage.output_tokens = 8_001;
  response.usage.output_tokens_details = { thinking_tokens: 7_101 };
  assert.throws(verify, /over-budget evaluation token usage/);
});

const LUNA_CACHE_WRITE_RATES = { inputMicrodollarsPerMillion: 500_000, outputMicrodollarsPerMillion: 750_000 };

function lunaCacheWriteResponse() {
  // The retained independent grader's usage, with synthetic content and identity.
  return {
    id: 'fixture-luna-cache-write-completion', object: 'chat.completion', model: 'gpt-6-luna', service_tier: 'default',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: GRADE } }],
    usage: {
      prompt_tokens: 6_725, completion_tokens: 2_355, total_tokens: 9_080,
      prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 6_722, audio_tokens: 0 },
      completion_tokens_details: {
        reasoning_tokens: 2_305, audio_tokens: 0, accepted_prediction_tokens: 0, rejected_prediction_tokens: 0,
      },
    },
  };
}

function lunaCacheWriteDelivery(response) {
  return { status: 200, requestId: 'fixture-luna-cache-write-request', response: Buffer.from(JSON.stringify(response)) };
}

test('the runner settles the retained Luna usage at the signed independent grader rates', async t => {
  const input = setup(t);
  const { approvalId, overheadMicrodollars, journalDirectory, protocol } = input.plan;
  const pricing = structuredClone(input.plan.pricing);
  Object.assign(pricing.independent, LUNA_CACHE_WRITE_RATES);
  const plan = createPromptQualityPlan({
    approvalId, limitMicrodollars: 1_000_000, overheadMicrodollars, journalDirectory, protocol, pricing,
  });
  const { id } = plan.calls.find(call => call.id.startsWith('anthropic:baseline:') && call.id.endsWith(':independent'));
  input.fixtures.set(id, lunaCacheWriteDelivery(lunaCacheWriteResponse()));

  const report = await runPromptQualityRehearsal({ ...input, plan, approvedPlanHash: plan.hash });
  assert.deepEqual([report.v, report.providerCalls, report.fixtureDeliveries], [1, 0, 16]);
  const attempt = report.budget.attempts.find(attempt => attempt.id === id);
  const usage = { inputTokens: 6_725, outputTokens: 2_355 };
  assert.equal(attempt.status, 'settled');
  assert.deepEqual(attempt.usage, usage);
  assert.equal(attempt.actualMicrodollars, 5_130);
  assert.deepEqual(journalEvents(input).find(event => event.type === 'settle' && event.id === id),
    { type: 'settle', id, usage });
  const observation = report.observations.find(row => row.provider === 'anthropic' && row.arm === 'baseline');
  assert.equal(observation.stages.independent.provider, 'openai');
  assert.deepEqual(observation.stages.independent.usage, usage);
  assert.deepEqual(observation.independentGrade, JSON.parse(GRADE));
});

test('Luna cache writes preserve full prompt usage and reject malformed counts and cap overruns', () => {
  const { pricing } = createQualityFixture();
  const independent = { ...pricing.independent, ...LUNA_CACHE_WRITE_RATES };
  const response = lunaCacheWriteResponse();
  function verify(overrides) {
    return readQualityResponse(lunaCacheWriteDelivery(response), {
      provider: 'openai', stage: 'independent', pricing: { ...independent, ...overrides },
    });
  }
  const usage = { inputTokens: 6_725, outputTokens: 2_355 };
  assert.deepEqual(verify({ maxInputTokens: 6_725, maxOutputTokens: 2_355 }).usage, usage);
  response.usage.prompt_tokens_details.cached_tokens = 2;
  assert.deepEqual(verify().usage, usage);
  response.usage.prompt_tokens_details.cached_tokens = 4;
  assert.throws(verify, /Unsupported OpenAI prompt usage details/);
  response.usage.prompt_tokens_details.cached_tokens = 0;
  for (const invalid of [-1, 2.5, '6722', 6_726]) {
    response.usage.prompt_tokens_details.cache_write_tokens = invalid;
    assert.throws(verify, /Unsupported OpenAI prompt usage details/);
  }
  response.usage.prompt_tokens_details.cache_write_tokens = 6_722;
  assert.throws(() => verify({ maxInputTokens: 6_724 }), /over-budget evaluation token usage/);
  assert.throws(() => verify({ maxOutputTokens: 2_354 }), /OpenAI usage missing, malformed or inconsistent/);
});

test('OpenAI cache writes require the independent Luna stage and both signed rates', () => {
  const { pricing } = createQualityFixture();
  const independent = { ...pricing.independent, ...LUNA_CACHE_WRITE_RATES };
  const response = lunaCacheWriteResponse();
  const call = { provider: 'openai', stage: 'independent', pricing: independent };
  function verify(scope) {
    return readQualityResponse(lunaCacheWriteDelivery(response), scope);
  }
  assert.throws(() => verify({ ...call, stage: 'judge' }), /Unsupported OpenAI cache write usage/);
  for (const [rate, minimum] of Object.entries(LUNA_CACHE_WRITE_RATES)) {
    assert.throws(() => verify({ ...call, pricing: { ...independent, [rate]: minimum - 1 } }),
      /Unsupported OpenAI cache write usage/);
  }
  response.model = pricing.openai.judge.responseModel;
  assert.throws(() => verify({ ...call, pricing: { ...independent, responseModel: response.model } }),
    /Unsupported OpenAI cache write usage/);

  response.model = independent.responseModel;
  response.usage.prompt_tokens_details.cache_write_tokens = 0;
  assert.deepEqual(verify({ ...call, pricing: pricing.independent }).usage, { inputTokens: 6_725, outputTokens: 2_355 });
});

test('unsupported tiers, refusals, duplicate JSON fields and premium cache writes fail closed', () => {
  const settings = createQualityFixture();
  const response = {
    id: 'fixture-completion', model: settings.pricing.openai.analyzer.responseModel, object: 'chat.completion',
    service_tier: 'default', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Fixture text' } }],
    usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
  };
  const call = { provider: 'openai', stage: 'analyzer', pricing: settings.pricing.openai.analyzer };
  function verify(body) {
    return readQualityResponse({ status: 200, requestId: 'fixture-request', response: Buffer.from(body) }, call);
  }
  assert.deepEqual(verify(JSON.stringify(response)).usage, { inputTokens: 10, outputTokens: 3 });
  assert.throws(() => verify(JSON.stringify({ ...response, service_tier: 'priority' })), /unsupported tier/);
  assert.throws(() => verify(JSON.stringify({ ...response, choices: [{
    ...response.choices[0], message: { role: 'assistant', content: 'Fixture refusal', refusal: 'refusal' },
  }] })), /refusal/);
  assert.throws(() => verify(JSON.stringify({ ...response, usage: { ...response.usage,
    prompt_tokens_details: { cache_write_tokens: 1 } } })), /cache write/);
  assert.throws(() => verify(JSON.stringify(response).replace('"service_tier":', '"service_tier":"default","service_tier":')), /Duplicate JSON/);
});

function archivedClaimReviewFixture(t) {
  const { plan, attachments } = setup(t, { fixedChecklist: true, numberedPassages: true });
  const sample = plan.protocol.corpus.samples[0];
  const summary = [
    '🧭 BOTTOM LINE', 'They collect email and never sell it.',
    '🔴 OPT-OUT RIGHTS', 'Not covered in this document.',
    '🟢 DATA DELETION RIGHTS', 'Not covered in this document.',
  ].join('\n');
  const summaryBytes = Buffer.from(summary);
  const analyzerOutput = { sha256: C.hashText(summary), bytes: summaryBytes.length };
  attachments.set(analyzerOutput.sha256, summaryBytes);
  const source = attachments.get(sample.source.sha256).toString('utf8');
  const { analyzerPassages, sourcePassages } = makeGradingPassages(source, summary);
  const [compound, optOut, deletion] = analyzerPassages.filter(row => !/^(🧭|🔴|🟢)/u.test(row.text));
  const sourceId = sourcePassages.find(row => row.text.includes('collects an email address')).id;
  const log = { sha256: C.hashText('Archived observation fixture'), bytes: 28 };
  const report = C.seal({ kind: 'maintenance-prompt-quality-run-report', origin: 'captured-runtime',
    planHash: plan.hash, protocolHash: plan.protocol.hash,
    observations: [{ origin: 'captured-runtime', sampleId: sample.id, log,
      checklist: sample.checklist, stages: { analyzer: { output: analyzerOutput } } }],
  });
  const inventory = { v: 1, summarySha256: analyzerOutput.sha256,
    analyzerPassagesSha256: C.digest(addAnalyzerHeadingContext(analyzerPassages)), claims: [
    { id: 'c1', proposition: 'They collect email.', analyzerPassages: [compound.id] },
    { id: 'c2', proposition: 'They never sell email.', analyzerPassages: [compound.id] },
    { id: 'c3', proposition: 'This document does not cover opt-out rights.', analyzerPassages: [optOut.id] },
    { id: 'c4', proposition: 'This document does not cover data deletion.', analyzerPassages: [deletion.id] },
  ] };
  function prepare(replacement = inventory, overrides = {}) {
    const json = JSON.stringify(replacement);
    return prepareArchivedClaimReview({ plan, approvedPlanHash: plan.hash,
      report, archivedReportHash: report.hash, observationLogHash: log.sha256,
      attachments, inventoryBytes: Buffer.from(json), reviewedInventorySha256: C.hashText(json), ...overrides });
  }
  const findings = { v: 3, claims: [
    { id: 'c1', verdict: 'supported', sourcePassage: sourceId },
    { id: 'c2', verdict: 'fabricated', sourcePassage: null },
    { id: 'c3', verdict: 'silence', sourcePassage: null },
    { id: 'c4', verdict: 'inaccurate', sourcePassage: sourceId },
  ], checkpoints: [{ id: 'email', analyzerPassage: compound.id }] };
  function response(review, reply = findings, { finish = 'stop', completionTokens = 20 } = {}) {
    const content = finish === 'length' ? null : JSON.stringify(reply);
    const body = { id: 'claim-review-fixture', object: 'chat.completion', model: 'gpt-6-luna', service_tier: 'default',
      choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content } }],
      usage: { prompt_tokens: 10, completion_tokens: completionTokens, total_tokens: 10 + completionTokens } };
    const delivery = { status: 200, requestId: 'claim-review-request-fixture', response: Buffer.from(JSON.stringify(body)) };
    const archivedCaptureHash = C.digest({ kind: 'archived-claim-review-capture', requestSha256: review.requestSha256,
      responseSha256: C.hashText(delivery.response.toString('utf8')), status: delivery.status, requestId: delivery.requestId });
    return { archivedCaptureHash, delivery };
  }
  return { plan, attachments, analyzerOutput, report, inventory, findings, prepare, response, compound, optOut, deletion };
}

test('element-mode replay isolates captured evidence from notes and rejects single-citation grades', t => {
  const f = archivedClaimReviewFixture(t);
  const sample = f.plan.protocol.corpus.samples[0];
  const elements = Buffer.from(JSON.stringify({ v: 1, sampleId: sample.id, sourceSha256: sample.source.sha256,
    checklistSha256: sample.checklist.sha256, checkpoints: [{ id: 'email',
      elements: [{ id: 'address', condition: 'Email collection', sourceQuote: 'an email address' }] }] }));
  const focus = ['collect email', 'never sell it', 'Not covered', 'Not covered'];
  const originals = [f.compound, f.compound, f.optOut, f.deletion];
  const inventory = { ...f.inventory, v: 2, claims: f.inventory.claims.map((row, i) => ({ ...row,
    governingClause: originals[i].text.trim(), focus: focus[i], scope: i < 2 ? 'categorical' : 'document-silence',
    disposition: 'retained', reason: 'Reviewed with section context.' })) };
  const checkpointReviews = new Map([[sample.id, { bytes: elements, sha256: C.hashText(elements.toString()) }]]);
  const prepared = f.prepare(inventory, { citationFormat: 'reviewed-claim-elements', checkpointReviews });
  const findings = { ...f.findings, v: 4, checkpoints: [{ id: 'email',
    elements: [{ id: 'address', status: 'supported', analyzerPassages: [f.compound.id] }] }] };
  const capture = f.response(prepared, findings);
  prepared.reviewRows[0].evidence[0].text = 'Changed in the operator view';
  prepared.reviewRows[0].analyzerPassages.length = 0;
  const initial = prepared.gradeCapturedResponse(capture).independentGrade;
  assert.equal(initial.completeness, 1);
  assert.equal(initial.findings.claims[0].analyzerEvidence[0].text, f.compound.text);
  initial.findings.checkpoints[0].elements[0].analyzerEvidence[0].text = 'Changed in the report';
  assert.equal(prepared.gradeCapturedResponse(capture).independentGrade.findings.checkpoints[0].elements[0]
    .analyzerEvidence[0].text, f.compound.text);
  const malformed = prepared.gradeCapturedResponse(f.response(prepared, f.findings));
  assert.equal(malformed.independentGrade, null);
  assert.deepEqual(malformed.usage, { inputTokens: 10, outputTokens: 20 });
  assert.throws(() => prepared.gradeCapturedResponse(f.response(f.prepare(), f.findings)), /does not match/);
});

test('archived claim-ID review keeps distinct verdicts for the same span and for repeated section text', t => {
  const f = archivedClaimReviewFixture(t);
  const review = f.prepare();
  const body = JSON.parse(review.request.body);
  const user = JSON.parse(body.messages[1].content);
  assert.equal(body.model, 'gpt-6-luna');
  assert.equal(body.reasoning_effort, 'low');
  assert.equal(body.max_completion_tokens, f.plan.pricing.independent.maxOutputTokens);
  assert.deepEqual(user.claims, f.inventory.claims);
  assert.equal(Object.hasOwn(user.claims[0], 'start'), false);
  assert.equal(user.analyzerPassages.find(p => p.id === f.optOut.id).heading, '🔴 OPT-OUT RIGHTS');
  assert.equal(user.analyzerPassages.find(p => p.id === f.deletion.id).heading, '🟢 DATA DELETION RIGHTS');

  const reordered = structuredClone(f.findings);
  reordered.claims.reverse();
  const receipt = f.response(review, reordered);
  const result = review.gradeCapturedResponse(receipt);
  assert.equal(result.inventorySha256, C.hashText(JSON.stringify(f.inventory)));
  assert.equal(result.requestSha256, C.hashText(review.request.body));
  assert.equal(result.responseSha256, C.hashText(receipt.delivery.response.toString('utf8')));
  const grade = result.independentGrade;
  assert.equal(grade.accuracy, 1 / 3);
  assert.equal(grade.completeness, 1);
  assert.equal(grade.fabrications, 1);
  assert.deepEqual(grade.findings.claims.map(claim => claim.id), ['c1', 'c2', 'c3', 'c4']);
  assert.deepEqual(grade.findings.claims[0].analyzerEvidence, grade.findings.claims[1].analyzerEvidence);
  assert.equal(grade.findings.claims[2].analyzerEvidence[0].text.trim(), grade.findings.claims[3].analyzerEvidence[0].text.trim());
  assert.notEqual(grade.findings.claims[2].analyzerEvidence[0].heading, grade.findings.claims[3].analyzerEvidence[0].heading);
  grade.findings.claims[0].analyzerEvidence[0].text = 'Changed by a caller';
  assert.equal(review.gradeCapturedResponse(receipt).independentGrade.findings.claims[0].analyzerEvidence[0].text, f.compound.text);
});

test('archived claim-ID review binds the archived summary and the separately reviewed inventory', t => {
  const f = archivedClaimReviewFixture(t);
  const wrongHash = C.hashText('wrong');
  assert.throws(() => f.prepare(f.inventory, { reviewedInventorySha256: wrongHash }), /Reviewed claim inventory SHA-256/);
  assert.throws(() => f.prepare(f.inventory, { archivedReportHash: wrongHash }), /Verified captured evaluation report/);
  assert.throws(() => f.prepare(f.inventory, { observationLogHash: wrongHash }), /Unique captured Analyzer observation/);
  assert.throws(() => f.prepare({ ...f.inventory, summarySha256: wrongHash }), /does not bind the archived Analyzer/);
  assert.throws(() => f.prepare({ ...f.inventory, analyzerPassagesSha256: wrongHash }), /passage anchors/);
  assert.throws(() => f.prepare({ ...f.inventory, claims: [] }), /at least one reviewed claim/);
  const repeat = structuredClone(f.inventory);
  repeat.claims[1].proposition = repeat.claims[0].proposition.toUpperCase() + '!';
  assert.throws(() => f.prepare(repeat), /Repeated proposition/);
  const invented = structuredClone(f.inventory);
  invented.claims[0].analyzerPassages = ['a999'];
  assert.throws(() => f.prepare(invented), /Invalid Analyzer evidence/);
  const changed = new Map(f.attachments).set(f.analyzerOutput.sha256, Buffer.alloc(f.analyzerOutput.bytes));
  assert.throws(() => f.prepare(f.inventory, { attachments: changed }), /archived Analyzer output: changed bytes/);
  const review = f.prepare();
  const receipt = f.response(review);
  assert.throws(() => review.gradeCapturedResponse({ ...receipt, archivedCaptureHash: wrongHash }), /does not match the prepared request and response/);
  const changedReply = structuredClone(f.findings);
  changedReply.claims[1].verdict = 'silence';
  assert.throws(() => review.gradeCapturedResponse({ ...receipt, delivery: f.response(review, changedReply).delivery }),
    /does not match the prepared request and response/);
});

test('archived claim-ID review preserves malformed grades as ungraded with the captured usage', t => {
  const f = archivedClaimReviewFixture(t);
  const review = f.prepare();
  for (const [change, message] of [
    [reply => { reply.v = 2; }, /Incomplete claim-ID findings/],
    [reply => { reply.claims.pop(); }, /Incomplete claim-ID findings/],
    [reply => { reply.claims[1].id = 'c5'; }, /Invalid or repeated reviewed claim ID/],
    [reply => { reply.claims[1].id = 'c1'; }, /Invalid or repeated reviewed claim ID/],
    [reply => { reply.claims[0].sourcePassage = f.compound.id; }, /Invalid independent evidence passage ID/],
    [reply => { reply.claims[0].sourcePassage = null; }, /Invalid independent claim source evidence/],
    [reply => { reply.claims[0].analyzerPassage = { id: f.compound.id, start: 136, end: 164 }; }, /Invalid or repeated reviewed claim ID/],
    [reply => { reply.checkpoints[0].analyzerPassage = 'a999'; }, /Invalid independent evidence passage ID/],
  ]) {
    const invalid = structuredClone(f.findings);
    change(invalid);
    const result = review.gradeCapturedResponse(f.response(review, invalid));
    assert.equal(result.independentGrade, null);
    assert.match(result.independentGradeError, message);
    assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 20 });
  }
  const completionTokens = f.plan.pricing.independent.maxOutputTokens;
  const limit = review.gradeCapturedResponse(f.response(review, f.findings, { finish: 'length', completionTokens }));
  assert.equal(limit.independentGrade, null);
  assert.equal(limit.independentGradeError, 'Independent grader output limit reached');
  assert.equal(limit.usage.outputTokens, completionTokens);
});

test('strict archived claim review binds role-specific citation IDs and keeps legacy capture compatibility', t => {
  const f = archivedClaimReviewFixture(t);
  const legacy = f.prepare();
  const review = f.prepare(f.inventory, { citationFormat: 'strict-source-ids' });
  const body = JSON.parse(review.request.body);
  const user = JSON.parse(body.messages[1].content);
  const legacyBody = JSON.parse(legacy.request.body);
  assert.equal(Object.hasOwn(legacyBody, 'response_format'), false);
  assert.equal(body.messages[1].content, legacyBody.messages[1].content);
  assert.notEqual(review.requestSha256, legacy.requestSha256);
  assert.equal(review.requestSha256, C.hashText(review.request.body));

  const format = body.response_format;
  const schema = format.json_schema.schema;
  const domains = schema.$defs;
  assert.equal(format.type, 'json_schema');
  assert.equal(format.json_schema.strict, true);
  assert.deepEqual(domains.claimId, { type: 'string', enum: user.claims.map(row => row.id) });
  assert.deepEqual(domains.sourceId, { type: 'string', enum: user.sourcePassages.map(row => row.id) });
  assert.deepEqual(domains.analyzerId, { type: 'string', enum: user.analyzerPassages.map(row => row.id) });
  const checkpointIds = JSON.parse(user.checklist).items.map(row => row.id);
  assert.deepEqual(domains.checkpointId, { type: 'string', enum: checkpointIds });

  const claimVariants = schema.properties.claims.items.anyOf.map(branch => branch.properties);
  const firstProperties = claimVariants.map(properties => Object.keys(properties)[0]);
  assert.equal(claimVariants.length, 3);
  assert.equal(new Set(firstProperties).size, claimVariants.length);
  const sourceRef = { $ref: '#/$defs/sourceId' };
  const nullType = { type: 'null' };
  const citationsFor = verdict => claimVariants.find(properties =>
    properties.verdict.const === verdict || properties.verdict.enum?.includes(verdict)).sourcePassage;
  assert.deepEqual(citationsFor('supported'), sourceRef);
  assert.deepEqual(citationsFor('inaccurate'), sourceRef);
  assert.deepEqual(citationsFor('fabricated').anyOf, [sourceRef, nullType]);
  assert.deepEqual(citationsFor('silence'), nullType);
  const checkpoint = schema.properties.checkpoints.items.properties;
  assert.deepEqual(checkpoint.id, { $ref: '#/$defs/checkpointId' });
  assert.deepEqual(checkpoint.analyzerPassage.anyOf, [{ $ref: '#/$defs/analyzerId' }, nullType]);

  const call = {
    provider: 'openai', stage: 'independent', model: 'gpt-6-luna', pricing: f.plan.pricing.independent,
    findingsFormat: 'claim-ids', reasoningEffort: 'low', citationFormat: 'strict-source-ids', review: user, checkpointIds,
  };
  assert.doesNotThrow(() => validateQualityRequest(review.request, call));
  for (const mutate of [
    request => { delete request.response_format; },
    request => { request.response_format.json_schema.strict = false; },
    request => { request.response_format.json_schema.schema.$defs.sourceId.enum = [f.compound.id]; },
    request => { request.response_format.json_schema.schema.$defs.analyzerId.enum.push('a999'); },
  ]) {
    const changed = structuredClone(body);
    mutate(changed);
    assert.throws(() => validateQualityRequest({ ...review.request, body: JSON.stringify(changed) }, call));
  }

  const legacyCapture = f.response(legacy);
  const strictCapture = f.response(review);
  assert.deepEqual(review.gradeCapturedResponse(strictCapture).independentGrade,
    legacy.gradeCapturedResponse(legacyCapture).independentGrade);
  assert.throws(() => review.gradeCapturedResponse(legacyCapture), /does not match the prepared request and response/);
  assert.throws(() => legacy.gradeCapturedResponse(strictCapture), /does not match the prepared request and response/);
});

test('strict archived claim review retains offline verdict and checkpoint evidence checks', t => {
  const f = archivedClaimReviewFixture(t);
  const review = f.prepare(f.inventory, { citationFormat: 'strict-source-ids' });
  const sourceId = f.findings.claims[0].sourcePassage;
  for (const [reason, mutate] of [
    ['missing supported evidence', reply => { reply.claims[0].sourcePassage = null; }],
    ['missing inaccurate evidence', reply => { reply.claims[3].sourcePassage = null; }],
    ['source evidence attached to silence', reply => { reply.claims[2].sourcePassage = sourceId; }],
    ['Analyzer anchor used as a source citation', reply => { reply.claims[0].sourcePassage = f.compound.id; }],
    ['unknown source ID', reply => { reply.claims[0].sourcePassage = 's999'; }],
    ['source ID used as a checkpoint anchor', reply => { reply.checkpoints[0].analyzerPassage = sourceId; }],
    ['unknown checkpoint ID', reply => { reply.checkpoints[0].id = 'unknown'; }],
  ]) {
    const invalid = structuredClone(f.findings);
    mutate(invalid);
    const result = review.gradeCapturedResponse(f.response(review, invalid));
    assert.equal(result.independentGrade, null, reason);
    assert.ok(result.independentGradeError, reason);
    assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 20 });
  }

  const withContradiction = structuredClone(f.findings);
  withContradiction.claims[1].sourcePassage = sourceId;
  withContradiction.checkpoints[0].analyzerPassage = null;
  const { independentGrade } = review.gradeCapturedResponse(f.response(review, withContradiction));
  assert.equal(independentGrade.fabrications, 1);
  assert.equal(independentGrade.completeness, 0);
});

test('strict Luna citation domains stay case-specific for recorded cookie and venue claims', () => {
  const examples = [
    {
      claim: { id: 'c14', proposition: 'Users can opt out of cookies through browser settings.', analyzerPassages: ['a16'] },
      source: { id: 's33', text: 'If you do not want cookies transferred to your computer, you may opt out <https://usa.gov/optout-instructions> by changing your browser options.' },
      analyzer: { id: 'a16', heading: '🔴 OPT-OUT RIGHTS', text: 'Users can opt out of cookies via browser settings.' },
      checkpointId: 'cookie-optout',
    },
    {
      claim: { id: 'c24', proposition: 'Amsterdam courts handle disputes if discussion fails.', analyzerPassages: ['a27'] },
      source: { id: 's56', text: 'Disputes that cannot be resolved in this way shall be subject to the exclusive jurisdiction of the courts of Amsterdam, The Netherlands.' },
      analyzer: { id: 'a27', heading: '📌 OTHER IMPORTANT TERMS', text: "Disputes should first be resolved through discussion, otherwise they will be handled in Amsterdam's courts." },
      checkpointId: 'law-and-venue',
    },
  ];
  for (const { claim, source, analyzer, checkpointId } of examples) {
    const review = { claims: [claim], sourcePassages: [source], analyzerPassages: [analyzer] };
    const checklist = JSON.stringify({ items: [{ id: checkpointId, sourceQuote: source.text }] });
    const settings = { provider: 'openai', stage: 'independent', findingsFormat: 'claim-ids', citationFormat: 'strict-source-ids', reasoningEffort: 'low',
      checkpointIds: [checkpointId], review };
    const request = independentRequest('gpt-6-luna', 8000, 'Grade the supplied evidence.', source.text,
      'Evaluate factual claims.', analyzer.text, checklist, settings);
    const { sourceId, analyzerId, claimId, checkpointId: checkpoint } =
      JSON.parse(request.body).response_format.json_schema.schema.$defs;
    assert.deepEqual(sourceId.enum, [source.id]);
    assert.deepEqual(analyzerId.enum, [analyzer.id]);
    assert.deepEqual(claimId.enum, [claim.id]);
    assert.deepEqual(checkpoint.enum, [checkpointId]);
  }
});

test('fixed verdict claims use one ordered schema and preserve archived grading and receipt binding', t => {
  const f = archivedClaimReviewFixture(t);
  const citationFormat = 'fixed-verdict-order';
  const review = f.prepare(f.inventory, { citationFormat });
  const body = JSON.parse(review.request.body);
  const user = JSON.parse(body.messages[1].content);
  assert.match(body.messages[0].content, /id, verdict, and sourcePassage in that order/);
  assert.doesNotMatch(body.messages[0].content, /"verdict"\s*:\s*"supported"/);
  const checkpointIds = JSON.parse(user.checklist).items.map(row => row.id);
  const { type, json_schema: format } = body.response_format;
  const { schema, strict } = format;
  const claim = schema.properties.claims.items;
  const checkpoint = schema.properties.checkpoints.items;
  assert.equal(type, 'json_schema');
  assert.equal(strict, true);
  assert.equal(claim.type, 'object');
  assert.equal(claim.additionalProperties, false);
  assert.equal(Object.hasOwn(claim, 'anyOf'), false);
  const claimFields = ['id', 'verdict', 'sourcePassage'];
  assert.deepEqual(Object.keys(claim.properties), claimFields);
  assert.deepEqual(claim.required, claimFields);
  assert.deepEqual(claim.properties.id, { $ref: '#/$defs/claimId' });
  assert.equal(claim.properties.verdict.type, 'string');
  assert.deepEqual(new Set(claim.properties.verdict.enum), new Set(['supported', 'inaccurate', 'fabricated', 'silence']));
  const nullableRef = name => ({ anyOf: [{ $ref: '#/$defs/' + name }, { type: 'null' }] });
  assert.deepEqual(claim.properties.sourcePassage, nullableRef('sourceId'));
  assert.deepEqual(checkpoint.properties, {
    id: { $ref: '#/$defs/checkpointId' }, analyzerPassage: nullableRef('analyzerId'),
  });
  assert.deepEqual(schema.$defs, {
    claimId: { type: 'string', enum: user.claims.map(row => row.id) },
    sourceId: { type: 'string', enum: user.sourcePassages.map(row => row.id) },
    analyzerId: { type: 'string', enum: user.analyzerPassages.map(row => row.id) },
    checkpointId: { type: 'string', enum: checkpointIds },
  });

  const call = {
    provider: 'openai', stage: 'independent', model: 'gpt-6-luna', pricing: f.plan.pricing.independent,
    findingsFormat: 'claim-ids', reasoningEffort: 'low', citationFormat, review: user, checkpointIds,
  };
  assert.doesNotThrow(() => validateQualityRequest(review.request, call));
  for (const mutate of [
    request => { request.response_format.json_schema.schema.properties.claims.items.properties.verdict.enum.pop(); },
    request => { request.response_format.json_schema.schema.$defs.sourceId.enum = [f.compound.id]; },
    request => {
      const item = request.response_format.json_schema.schema.properties.claims.items;
      const { id, verdict, sourcePassage } = item.properties;
      item.properties = { verdict, id, sourcePassage };
    },
  ]) {
    const changed = structuredClone(body);
    mutate(changed);
    assert.throws(() => validateQualityRequest({ ...review.request, body: JSON.stringify(changed) }, call));
  }

  const capture = f.response(review);
  const grade = review.gradeCapturedResponse(capture);
  assert.equal(grade.requestSha256, C.hashText(review.request.body));
  assert.equal(grade.responseSha256, C.hashText(capture.delivery.response.toString('utf8')));
  for (const previous of [f.prepare(), f.prepare(f.inventory, { citationFormat: 'strict-source-ids' })]) {
    const priorCapture = f.response(previous);
    assert.deepEqual(previous.gradeCapturedResponse(priorCapture).independentGrade, grade.independentGrade);
    assert.throws(() => validateQualityRequest(previous.request, call));
    assert.throws(() => review.gradeCapturedResponse(priorCapture), /does not match the prepared request and response/);
    assert.throws(() => previous.gradeCapturedResponse(capture), /does not match the prepared request and response/);
  }
});

test('fixed verdict captures still enforce verdict-specific citations and checkpoint namespaces', t => {
  const f = archivedClaimReviewFixture(t);
  const review = f.prepare(f.inventory, { citationFormat: 'fixed-verdict-order' });
  const sourceId = f.findings.claims[0].sourcePassage;
  const valid = review.gradeCapturedResponse(f.response(review)).independentGrade;
  assert.deepEqual(valid.findings.claims.map(({ verdict }) => verdict), ['supported', 'fabricated', 'silence', 'inaccurate']);
  const citedFabrication = structuredClone(f.findings);
  citedFabrication.claims[1].sourcePassage = sourceId;
  citedFabrication.checkpoints[0].analyzerPassage = null;
  const { independentGrade } = review.gradeCapturedResponse(f.response(review, citedFabrication));
  assert.equal(independentGrade.fabrications, 1);
  assert.equal(independentGrade.completeness, 0);
  for (const [mutate, error] of [
    [reply => { reply.claims[0].sourcePassage = null; }, /Invalid independent claim source evidence/],
    [reply => { reply.claims[3].sourcePassage = null; }, /Invalid independent claim source evidence/],
    [reply => { reply.claims[2].sourcePassage = sourceId; }, /Invalid independent claim source evidence/],
    [reply => { reply.claims[0].sourcePassage = f.compound.id; }, /Invalid independent evidence passage ID/],
    [reply => { reply.checkpoints[0].analyzerPassage = sourceId; }, /Invalid independent evidence passage ID/],
    [reply => { reply.claims[0].verdict = 'unknown'; }, /Invalid or repeated reviewed claim ID or verdict/],
  ]) {
    const invalid = structuredClone(f.findings);
    mutate(invalid);
    const receipt = f.response(review, invalid);
    const result = review.gradeCapturedResponse(receipt);
    assert.equal(result.independentGrade, null);
    assert.match(result.independentGradeError, error);
    assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 20 });
    assert.equal(result.responseSha256, C.hashText(receipt.delivery.response.toString('utf8')));
  }
});

test('fixed verdict schema and offline grader accept sourced Library of Congress findings', () => {
  // Reduced from the saved strict regrade inputs, cases 001 and 003.
  const examples = [
    {
      claim: { id: 'c14', proposition: 'Users can opt out of cookies through browser settings.', analyzerPassages: ['a16'] },
      source: { id: 's33', text: 'If you do not want cookies transferred to your computer, you may opt out <https://usa.gov/optout-instructions> by changing your browser options.' },
      analyzer: { id: 'a16', heading: '🔴 OPT-OUT RIGHTS', text: 'Users can opt out of cookies via browser settings; some features may not work without them.' },
    },
    {
      claim: { id: 'c9', proposition: 'Raw web metrics data is generally kept for five years to improve site performance.', analyzerPassages: ['a8'] },
      source: { id: 's32', text: 'The raw data is generally retained for five years to help improve website performance.' },
      analyzer: { id: 'a8', heading: '📥 WHAT THEY COLLECT', text: 'Web metrics raw data is generally kept for five years to improve site performance.' },
    },
  ];
  for (const { claim, source, analyzer } of examples) {
    const checkpointId = 'fixture-checkpoint';
    const checkpoint = { id: checkpointId, sourceQuote: source.text };
    const review = { claims: [claim], sourcePassages: [source], analyzerPassages: [analyzer] };
    const checklist = JSON.stringify({ items: [checkpoint] });
    const settings = { provider: 'openai', stage: 'independent', findingsFormat: 'claim-ids',
      citationFormat: 'fixed-verdict-order', reasoningEffort: 'low', checkpointIds: [checkpointId], review };
    const request = independentRequest('gpt-6-luna', 8000, 'Grade the supplied evidence.', source.text,
      'Evaluate factual claims.', analyzer.text, checklist, settings);
    const { $defs, properties } = JSON.parse(request.body).response_format.json_schema.schema;
    assert.deepEqual($defs.claimId.enum, [claim.id]);
    assert.deepEqual($defs.sourceId.enum, [source.id]);
    assert.ok(properties.claims.items.properties.verdict.enum.includes('supported'));

    const findings = { v: 3, claims: [{ id: claim.id, verdict: 'supported', sourcePassage: source.id }],
      checkpoints: [{ id: checkpointId, analyzerPassage: analyzer.id }] };
    const grade = gradeClaimIdFindings(JSON.stringify(findings),
      { text: source.text, checkpoints: new Map([[checkpointId, checkpoint]]) }, review);
    assert.equal(grade.accuracy, 1);
    assert.deepEqual(grade.findings.claims[0], { id: claim.id, proposition: claim.proposition,
      analyzerEvidence: [analyzer], verdict: 'supported', sourceQuote: source.text });
  }
});
