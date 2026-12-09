'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const C = require('./final-corpus-lib');
const {
  readChecklist, gradeFindings, gradeNumberedFindings, makeGradingPassages,
  readClaimInventory, gradeClaimIdFindings, GradingEvidenceError,
  readScopedClaimInventory, readCheckpointElements, gradeElementFindings,
} = require('./maintenance-prompt-quality-checklist');
const { localPaths } = require('./maintenance-local-path');
const { sameLocalDirectory } = require('./maintenance-dependency-smoke-approval');
const { openObservedBudget, observedCallCost } = require('./maintenance-observed-budget');
const { isApprovedPromptQualityExecution, promptQualityLiveJournalDirectory } = require('./maintenance-prompt-quality-live');
const {
  promptQualityCaptureStages, ANTHROPIC_FULL_CONTEXT_TOKENS, validatePromptQualityPlan, verifyPromptQualityPreregistration,
  readQualityAttachment, promptQualityCallId, validateArchivedPromptQualityPlan,
} = require('./maintenance-prompt-quality');
const {
  independentRequest, validateQualityRequest, readQualityResponse, readIndependentGrade, checkAnalyzerHeadings,
  addAnalyzerHeadingContext, MAX_RESPONSE_BYTES, STRICT_CITATION_FORMAT, FIXED_VERDICT_FORMAT, EVIDENCE_ELEMENT_FORMAT,
} = require('./maintenance-prompt-quality-provider');

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const utf8 = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
const encode = value => Buffer.from(C.canonicalJson(value));
const receiptId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function protectJournals(output, journal, live) {
  const liveJournal = promptQualityLiveJournalDirectory();
  const parent = path.dirname(liveJournal);
  const protectedRoots = [liveJournal, path.join(parent, 'observed-live'), path.join(parent, 'dependency-smoke-live')];
  const overlaps = (directory, root) => {
    // Resolve short names as well as case variations on the ordinary local
    // paths that localPaths has already checked for reparse points.
    const actual = fs.realpathSync.native(directory).toLowerCase();
    const resolvedRoot = fs.existsSync(root) ? fs.realpathSync.native(root) : root;
    const fixed = resolvedRoot.toLowerCase();
    return actual === fixed || actual.startsWith(fixed + path.sep) || fixed.startsWith(actual + path.sep);
  };
  requireThat(protectedRoots.every(root => !overlaps(output, root)) &&
    (live ? journal === liveJournal : protectedRoots.every(root => !overlaps(journal, root))),
  'Evaluation destinations must be separate from protected live journals');
}

async function verifyArchives(builds, archiveLocations, outputDirectory, journalDirectory, live) {
  const artifacts = Object.values(builds).map(build => build.artifact);
  const [output, journal, ...archives] = localPaths([
    outputDirectory, journalDirectory, ...artifacts.map(artifact => archiveLocations?.[artifact.sha256]),
  ]);
  requireThat(fs.statSync(output).isDirectory() && !sameLocalDirectory(output, journal),
    'Evaluation output must be an existing directory distinct from the budget journal');
  protectJournals(output, journal, live);
  for (const [index, file] of archives.entries()) {
    const descriptor = artifacts[index];
    const stat = fs.statSync(file);
    requireThat(stat.isFile() && stat.size === descriptor.bytes, 'Evaluation archive size changed');
    const hash = crypto.createHash('sha256');
    let size = 0;
    for await (const chunk of fs.createReadStream(file)) {
      size += chunk.length;
      requireThat(size <= descriptor.bytes, 'Evaluation archive size changed while reading');
      hash.update(chunk);
    }
    requireThat(size === descriptor.bytes && hash.digest('hex') === descriptor.sha256,
      'Evaluation archive bytes changed');
  }
  return output;
}

function openEvidence(output) {
  requireThat(fs.readdirSync(output).length === 0, 'An empty evaluation output directory is required');
  const directory = path.join(output, 'evidence');
  fs.mkdirSync(directory); // Reserve the destination before creating any evidence.
  return bytes => {
    const sha256 = sha(bytes);
    const file = path.join(directory, sha256);
    if (fs.existsSync(file)) {
      requireThat(fs.lstatSync(file).isFile() && fs.readFileSync(file).equals(bytes), 'Retained evaluation evidence changed');
    } else {
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    return { sha256, bytes: bytes.length };
  };
}

function inputText(attachments, descriptor, label) {
  const text = utf8(readQualityAttachment(attachments, descriptor, label));
  requireThat(text.trim().length > 0 && !text.includes('\0') && text.isWellFormed(), 'Invalid evaluation ' + label + ' text');
  return text;
}

function readSource(protocol, sample, attachments) {
  const text = inputText(attachments, sample.source, 'source');
  if (protocol.v === 1) return { ...sample, text };
  const checklistText = inputText(attachments, sample.checklist, 'checklist');
  return { ...sample, text, checklistText, checkpoints: readChecklist(checklistText, sample, text) };
}

function readSources(protocol, attachments) {
  return new Map(protocol.corpus.samples.map(sample => [sample.id, readSource(protocol, sample, attachments)]));
}

function callScope(run, stage, build, protocol, pricing) {
  if (stage === 'independent') {
    const { model, findingsFormat, reasoningEffort } = protocol.independentJudge;
    return { provider: 'openai', stage, model, pricing: pricing.independent, findingsFormat, reasoningEffort };
  }
  const model = build.release.config.policy.models[run.provider][stage === 'judge' ? 'jury' : 'default'];
  return { provider: run.provider, stage, model, pricing: pricing[run.provider][stage],
    ...(stage === 'analyzer' && protocol.analyzerOutputLimitPolicy && { analyzerOutputLimitPolicy: protocol.analyzerOutputLimitPolicy }) };
}

function captureCoverage(runs, observations) {
  const pairs = new Map();
  let incomplete = 0;
  for (const [index, run] of runs.entries()) {
    const { provider, sampleId, repetition, arm } = run;
    const key = [provider, sampleId, repetition].join(':');
    if (!pairs.has(key)) pairs.set(key, { provider, sampleId, repetition, incompleteArms: [] });
    if (observations[index].captureStatus === 'analyzer-output-limit') {
      pairs.get(key).incompleteArms.push(arm);
      incomplete++;
    }
  }
  return { scheduled: runs.length, complete: runs.length - incomplete, incomplete,
    studyStatus: incomplete ? 'incomplete' : 'complete',
    incompletePairs: [...pairs.values()].filter(pair => pair.incompleteArms.length) };
}

function requireAnthropicChargeHeadroom(budget, pricing) {
  const { attempts, overheadMicrodollars, limitMicrodollars } = budget.snapshot();
  requireThat(attempts.every(attempt => attempt.status === 'settled'), 'Anthropic charge headroom requires settled prior calls');
  const paid = attempts.reduce((sum, attempt) => sum + BigInt(attempt.actualMicrodollars), BigInt(overheadMicrodollars));
  const perMillion = 1_000_000n;
  const input = BigInt(ANTHROPIC_FULL_CONTEXT_TOKENS) * BigInt(pricing.inputMicrodollarsPerMillion);
  const output = BigInt(pricing.maxOutputTokens) * BigInt(pricing.outputMicrodollarsPerMillion);
  const fullCharge = (input + perMillion - 1n) / perMillion + (output + perMillion - 1n) / perMillion;
  requireThat(paid + fullCharge <= BigInt(limitMicrodollars), 'Insufficient Anthropic charge headroom for a full-context call');
}

async function verifyImageReplay(replayResponse, build, call, result) {
  const replay = await replayResponse(build.artifact.sha256, { provider: call.provider, body: result.body });
  const usage = replay?.usage;
  const truncated = call.stage === 'analyzer' && result.outputLimitReached;
  if (truncated) {
    const cached = call.provider === 'openai' ? JSON.parse(result.body).usage.prompt_tokens_details?.cached_tokens ?? 0 : 0;
    requireThat(replay?.outcome === 'truncated' && usage?.cacheReadTokens === cached && usage.cacheWriteTokens === 0 &&
      usage.inputTokens === result.usage.inputTokens - cached, 'Analyzer truncation disagrees with the pinned runtime');
  }
  requireThat((truncated || ['parsed', 'fenced-json'].includes(replay?.outcome)) && replay.parsed?.text === result.text &&
    usage && usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens === result.usage.inputTokens &&
    usage.outputTokens === result.usage.outputTokens, 'Evaluation response disagrees with the pinned runtime');
}

// The live supervisor supplies the only production transport. The fixture entry
// point below gets responses from a local map and never opens credentials.
async function runBoundPromptQuality({ plan, approvedPlanHash, preregistration, reviewerRegistry, now, attachments,
  archiveLocations, outputDirectory, shapeRequest, replayResponse }, execution) {
  const { origin, deliver, beforeReserve = () => {} } = execution;
  const bound = validatePromptQualityPlan(plan, approvedPlanHash);
  const { protocol } = bound;
  const live = origin === 'captured-runtime';
  requireThat((origin === 'fixture' || (live && protocol.mode === 'observed' && isApprovedPromptQualityExecution(execution))) &&
    typeof deliver === 'function' &&
    typeof shapeRequest === 'function' && typeof replayResponse === 'function', 'Trusted evaluation executor required');
  verifyPromptQualityPreregistration({ protocol, preregistration, reviewerRegistry, attachments, now });
  const sources = readSources(protocol, attachments);
  const captureStages = promptQualityCaptureStages(protocol);
  const deferred = protocol.independentJudge.findingsFormat === 'claim-ids';
  const rubric = inputText(attachments, protocol.rubric, 'rubric');
  const judgePrompt = inputText(attachments, protocol.independentJudge.prompt, 'independent judge prompt');
  const output = await verifyArchives(protocol.builds, archiveLocations, outputDirectory, bound.journalDirectory, live);
  const budget = openObservedBudget(bound.journalDirectory, bound.budget);
  let deliveries = 0;
  let inputChecks = 0;
  try {
    requireThat(budget.snapshot().attempts.length === 0, 'Evaluation already attempted under this approval');
    const keep = openEvidence(output);
    if (protocol.v === 2) {
      for (const sample of sources.values()) keep(Buffer.from(sample.checklistText));
    }
    const observations = [];
    const responseIds = new Set();
    const requestIds = new Set();
    const inputCheckIds = new Set();
    for (const run of bound.runs) {
      const sample = sources.get(run.sampleId);
      const build = protocol.builds[run.arm];
      const buildHash = C.digest(build);
      const stages = {};
      let summary, headingCheck, independentGrade = null, independentGradeError;
      for (const stage of captureStages) {
        const call = callScope(run, stage, build, protocol, bound.pricing);
        const id = promptQualityCallId(run, stage);
        const request = stage === 'independent'
          ? independentRequest(call.model, call.pricing.maxOutputTokens, judgePrompt, sample.text, rubric, summary, sample.checklistText, call)
          : await shapeRequest({
            provider: run.provider, stage, build: structuredClone(build), buildHash,
            sourceUrl: sample.provenance.url, sourceText: sample.text, sourceHash: sample.source.sha256,
            prior: stage === 'analyzer' ? null : summary,
          });
        const { capture, bytes } = validateQualityRequest(request, call);
        const requestDigest = sha(bytes);
        const check = call.provider === 'anthropic' && protocol.anthropicInputCheck;
        let inputCheck;
        let checked;
        try {
          // The count is an estimate. Leave room for one full-context charge because an overage halts the run.
          if (check) requireAnthropicChargeHeadroom(budget, call.pricing);
          checked = await beforeReserve({ id, provider: call.provider, bytes: Buffer.from(bytes), sha256: requestDigest });
          if (check) {
            requireThat(checked && Object.keys(checked).length === 2 && receiptId(checked.requestId) &&
              Number.isSafeInteger(checked.inputTokens) && checked.inputTokens > 0 &&
              checked.inputTokens <= check.maxEstimatedInputTokens && !inputCheckIds.has(checked.requestId),
            'Invalid, excessive or repeated Anthropic input count');
            inputCheckIds.add(checked.requestId);
            inputChecks++;
            inputCheck = { requestSha256: requestDigest, requestId: checked.requestId, inputTokens: checked.inputTokens };
          }
        } catch (error) {
          if (check) {
            const count = Number.isSafeInteger(checked?.inputTokens) && checked.inputTokens > 0 ? checked.inputTokens : null;
            keep(encode({ kind: 'prompt-quality-input-check-failed', origin, planHash: bound.hash,
              callId: id, requestSha256: requestDigest, inputTokens: count }));
          }
          throw error;
        }
        const captureRef = keep(capture);
        const requestRef = keep(bytes);
        budget.reserve(id, requestRef.sha256);
        let response, receipt, result;
        function retainFailure(accounting) {
          keep(encode({ kind: 'prompt-quality-failed-call', planHash: bound.hash, origin, callId: id,
            provider: call.provider, request: requestRef, capture: captureRef, response: response ?? null,
            receipt: receipt ?? null, accounting, ...(inputCheck && { inputCheck }) }));
        }
        try {
          deliveries++;
          const delivery = await deliver({ id, provider: call.provider, bytes, sha256: requestRef.sha256 });
          if (Number.isInteger(delivery?.status) && receiptId(delivery.requestId)) {
            receipt = { status: delivery.status, requestId: delivery.requestId };
          }
          if (Buffer.isBuffer(delivery?.response) && delivery.response.length > 0 && delivery.response.length <= MAX_RESPONSE_BYTES) {
            response = keep(delivery.response);
          }
          result = readQualityResponse(delivery, call);
          const requestId = call.provider + ':' + result.requestId;
          const completionId = call.provider + ':' + result.completionId;
          requireThat(!requestIds.has(requestId) && !responseIds.has(completionId), 'Repeated provider receipt identity');
          requestIds.add(requestId);
          responseIds.add(completionId);
          if (stage === 'analyzer' && result.outputLimitReached) await verifyImageReplay(replayResponse, build, call, result);
        } catch (error) {
          try { budget.fail(id); } finally { retainFailure('unknown-cost'); }
          throw error;
        }
        const truncated = stage === 'analyzer' && result.outputLimitReached;
        let accounting = 'settlement-unconfirmed';
        try {
          if (!truncated) {
            budget.settle(id, result.usage);
            accounting = 'settled';
            if (stage !== 'independent') await verifyImageReplay(replayResponse, build, call, result);
          }
          if (stage === 'independent') {
            if (protocol.v === 2) {
              try {
                if (result.outputLimitReached) throw new GradingEvidenceError('Independent grader output limit reached');
                const grade = call.findingsFormat === 'numbered-passages' ? gradeNumberedFindings : gradeFindings;
                independentGrade = grade(result.text, sample, summary);
              } catch (error) {
                // The usage has settled. Keep the reply and collect the remaining observations.
                if (!(error instanceof GradingEvidenceError)) throw error;
                independentGrade = null;
                independentGradeError = error.message;
              }
            } else {
              independentGrade = readIndependentGrade(result.text);
            }
          }
          const observation = { provider: call.provider, model: call.model, responseModel: call.pricing.responseModel,
            capture: captureRef, request: requestRef, response, output: keep(Buffer.from(result.text)), receipt,
            usage: result.usage, ...(truncated && { outputLimitReached: true }), ...(inputCheck && { inputCheck }),
            ...(independentGradeError && { independentGradeError }) };
          stages[stage] = { ...observation, log: keep(encode({
            kind: truncated ? 'prompt-quality-truncated-call' : 'prompt-quality-completed-call',
            planHash: bound.hash, origin, callId: id, ...observation,
          })) };
          if (truncated) budget.settleAnalyzerOutputLimit(id, result.usage, stages.analyzer.log.sha256);
        } catch (error) {
          retainFailure(accounting);
          throw error;
        }
        if (stage === 'analyzer') {
          summary = result.text;
          headingCheck = checkAnalyzerHeadings(summary, protocol.v);
          if (truncated) break;
        }
      }
      const observation = { ...run, origin, buildHash, sourceHash: sample.source.sha256,
        ...(sample.checklist && { checklist: sample.checklist }), stages, headingCheck, independentGrade,
        ...(protocol.analyzerOutputLimitPolicy && { captureStatus: stages.analyzer.outputLimitReached ? 'analyzer-output-limit' : 'complete' }),
        ...(independentGradeError && { independentGradeError }) };
      observations.push({ ...observation, log: keep(encode(observation)) });
    }

    const report = C.seal({
      v: protocol.v, kind: 'maintenance-prompt-quality-run-report', phase: 'prompt-quality-evaluation',
      diagnosticOnly: true, promotionEligible: false, evaluationPassed: false,
      ...(deferred && { gradingStatus: 'awaiting-reviewed-claims' }),
      ...(protocol.analyzerOutputLimitPolicy && { captureCoverage: captureCoverage(bound.runs, observations) }),
      origin, planHash: bound.hash, protocolHash: protocol.hash,
      providerCalls: live ? deliveries : 0, fixtureDeliveries: live ? 0 : deliveries,
      ...(protocol.anthropicInputCheck && { inputChecks }),
      observations, budget: budget.snapshot(),
    });
    fs.writeFileSync(path.join(output, 'prompt-quality-run.json'), encode(report), { flag: 'wx', mode: 0o600 });
    return report;
  } finally {
    budget.close();
  }
}

function runPromptQualityRehearsal(input) {
  if (!(input.fixtures instanceof Map)) return Promise.reject(new Error('Local evaluation response fixtures required'));
  if (input.plan?.protocol?.anthropicInputCheck && !(input.inputCounts instanceof Map)) {
    return Promise.reject(new Error('Local Anthropic input count fixtures required'));
  }
  return runBoundPromptQuality(input, {
    origin: 'fixture',
    beforeReserve: ({ id, provider }) => provider === 'anthropic' ? input.inputCounts?.get(id) : undefined,
    deliver: ({ id }) => input.fixtures.get(id),
  });
}

// New captures retain the bytes of every issued stage, including the partial
// Analyzer. Bind the row and stage logs to those bytes before using any sibling.
function verifyContinuedCapture(report, plan, attachments) {
  const same = (a, b) => C.canonicalJson(a) === C.canonicalJson(b);
  const { protocol } = plan;
  const { budget } = report;
  const requestIds = new Set(), completionIds = new Set(), countIds = new Set();
  const skipped = [];
  let issued = 0;
  const evidence = ref => {
    const bytes = attachments.get(ref?.sha256);
    requireThat(Buffer.isBuffer(bytes) && bytes.length === ref.bytes && sha(bytes) === ref.sha256,
      'Deferred capture evidence missing or changed');
    return bytes;
  };
  requireThat(report.observations.length === plan.runs.length && budget.plannedCursor === plan.calls.length &&
    budget.limitMicrodollars === plan.budget.limitMicrodollars && budget.overheadMicrodollars === plan.budget.overheadMicrodollars &&
    budget.reservedMicrodollars === plan.budget.totalMicrodollars, 'Deferred capture budget or schedule differs');
  for (const [index, run] of plan.runs.entries()) {
    const { log, ...row } = report.observations[index];
    const sample = protocol.corpus.samples.find(s => s.id === run.sampleId);
    const build = protocol.builds[run.arm];
    const truncated = row.captureStatus === 'analyzer-output-limit';
    const stages = truncated ? ['analyzer'] : promptQualityCaptureStages(protocol);
    requireThat((truncated || row.captureStatus === 'complete') && Object.keys(run).every(k => row[k] === run[k]) &&
      row.origin === report.origin && row.buildHash === C.digest(build) && row.sourceHash === sample.source.sha256 &&
      same(row.checklist, sample.checklist) && row.independentGrade === null && !Object.hasOwn(row, 'independentGradeError') &&
      same(Object.keys(row.stages).sort(), [...stages].sort()) && evidence(log).equals(encode(row)),
    'Deferred capture observation differs from its frozen run or log');
    for (const stage of stages) {
      const id = promptQualityCallId(run, stage);
      const { log: stageLog, ...record } = row.stages[stage];
      const call = callScope(run, stage, build, protocol, plan.pricing);
      const captureBytes = evidence(record.capture);
      const capture = JSON.parse(utf8(captureBytes));
      const validated = validateQualityRequest({ ...capture, headers: Object.fromEntries(capture.headers) }, call);
      requireThat(validated.capture.equals(captureBytes) && validated.bytes.equals(evidence(record.request)) &&
        record.provider === call.provider && record.model === call.model && record.responseModel === call.pricing.responseModel,
      'Deferred capture request differs from its scheduled stage');
      const result = readQualityResponse({ ...record.receipt, response: evidence(record.response) }, call);
      const requestId = call.provider + ':' + result.requestId, completionId = call.provider + ':' + result.completionId;
      requireThat(!requestIds.has(requestId) && !completionIds.has(completionId) &&
        same(result.usage, record.usage) && Buffer.from(result.text).equals(evidence(record.output)) &&
        Boolean(result.outputLimitReached) === truncated && (truncated ? record.outputLimitReached === true : !Object.hasOwn(record, 'outputLimitReached')),
      'Deferred capture receipt, usage or output differs');
      requestIds.add(requestId);
      completionIds.add(completionId);
      const kind = truncated ? 'prompt-quality-truncated-call' : 'prompt-quality-completed-call';
      requireThat(evidence(stageLog).equals(encode({ ...record, kind, planHash: plan.hash, origin: report.origin, callId: id })),
        'Deferred capture stage log differs');
      if (stage === 'analyzer') requireThat(same(row.headingCheck, checkAnalyzerHeadings(result.text, protocol.v)),
        'Deferred capture Analyzer heading diagnostic differs');
      const check = record.inputCheck;
      if (call.provider === 'anthropic' && protocol.anthropicInputCheck) {
        requireThat(check?.requestSha256 === record.request.sha256 && receiptId(check.requestId) &&
          !countIds.has(check.requestId) && Number.isSafeInteger(check.inputTokens) && check.inputTokens > 0 &&
          check.inputTokens <= protocol.anthropicInputCheck.maxEstimatedInputTokens, 'Deferred capture input count differs');
        countIds.add(check.requestId);
      } else requireThat(check === undefined, 'Unexpected deferred capture input count');
      const attempt = budget.attempts[issued++];
      const rate = call.pricing;
      requireThat(attempt?.status === 'settled' && attempt.id === id && attempt.requestHash === record.request.sha256 &&
        attempt.reservedMicrodollars === Number(observedCallCost(rate, rate.maxInputTokens, rate.maxOutputTokens)) &&
        attempt.actualMicrodollars === Number(observedCallCost(rate, result.usage.inputTokens, result.usage.outputTokens)) &&
        same(attempt.usage, result.usage) && (truncated ? attempt.outcome === 'output-limit' && attempt.evidenceHash === stageLog.sha256 :
          !Object.hasOwn(attempt, 'outcome') && !Object.hasOwn(attempt, 'evidenceHash')),
      'Deferred capture settlement differs from stage evidence');
      if (truncated) {
        for (const dependency of ['critic', 'judge']) skipped.push({
          id: promptQualityCallId(run, dependency), analyzerId: id, evidenceHash: stageLog.sha256,
        });
      }
    }
  }
  requireThat(issued === report.providerCalls && issued === budget.attempts.length && issued + skipped.length === plan.calls.length &&
    same(budget.skippedCalls, skipped) && (!protocol.anthropicInputCheck || report.inputChecks === countIds.size) &&
    same(report.captureCoverage, captureCoverage(plan.runs, report.observations)),
  'Deferred capture coverage, dependent skips or delivery counts differ');
}

function verifyDeferredCapture(report, plan, attachments) {
  const stages = promptQualityCaptureStages(plan.protocol);
  requireThat(plan.protocol.mode === 'observed' && report.v === 2 && report.gradingStatus === 'awaiting-reviewed-claims' &&
    report.evaluationPassed === false && report.diagnosticOnly === true && report.promotionEligible === false &&
    report.observations.length === plan.runs.length && report.fixtureDeliveries === 0 &&
    report.budget?.halted === false, 'Complete deferred capture required');
  if (plan.protocol.analyzerOutputLimitPolicy === 'continue') return verifyContinuedCapture(report, plan, attachments);
  requireThat(report.providerCalls === plan.calls.length && report.budget.attempts?.length === plan.calls.length,
    'Complete deferred capture required');
  for (const [index, run] of plan.runs.entries()) {
    const { log, ...row } = report.observations[index];
    requireThat(Object.keys(run).every(key => row[key] === run[key]) && row.origin === 'captured-runtime' &&
      row.buildHash === C.digest(plan.protocol.builds[run.arm]) && row.independentGrade === null &&
      log?.sha256 === C.digest(row) && row.stages && Object.keys(row.stages).length === stages.length,
    'Deferred capture observation differs from the approved run');
    for (const [offset, stage] of stages.entries()) {
      const attempt = report.budget.attempts[index * stages.length + offset];
      requireThat(C.isHash(row.stages[stage]?.request?.sha256) && attempt?.status === 'settled' &&
        attempt.id === promptQualityCallId(run, stage) && attempt.requestHash === row.stages[stage].request.sha256,
      'Deferred capture requires settled pipeline calls');
    }
  }
}

// Archived claim review prepares request bytes and scores an already captured
// receipt. It does not open credentials, a transport, or an evaluation journal.
function openArchivedClaimReview({ plan, approvedPlanHash, report, archivedReportHash, attachments, citationFormat, checkpointReviews }) {
  requireThat([undefined, STRICT_CITATION_FORMAT, FIXED_VERDICT_FORMAT, EVIDENCE_ELEMENT_FORMAT].includes(citationFormat),
    'Unsupported archived claim citation format');
  const bound = validateArchivedPromptQualityPlan(plan, approvedPlanHash);
  const { protocol } = bound;
  requireThat(protocol.v === 2 && protocol.independentJudge.model === 'gpt-6-luna' &&
    ['numbered-passages', 'claim-ids'].includes(protocol.independentJudge.findingsFormat) && protocol.independentJudge.reasoningEffort === 'low',
  'Archived claim review requires a fixed-checklist Luna plan with passage evidence');
  requireThat(C.isHash(archivedReportHash) && report?.hash === archivedReportHash &&
    C.bodyHash(report) === archivedReportHash && report.kind === 'maintenance-prompt-quality-run-report' &&
    report.origin === 'captured-runtime' && report.planHash === bound.hash && report.protocolHash === protocol.hash &&
    Array.isArray(report.observations), 'Verified captured evaluation report required');
  if (protocol.independentJudge.findingsFormat === 'claim-ids') verifyDeferredCapture(report, bound, attachments);
  const elementReviews = new Map();
  if (citationFormat === EVIDENCE_ELEMENT_FORMAT) {
    requireThat(checkpointReviews instanceof Map && checkpointReviews.size === protocol.corpus.samples.length,
      'Reviewed checkpoint elements required for every frozen sample');
    for (const record of protocol.corpus.samples) {
      const ref = checkpointReviews.get(record.id);
      requireThat(ref && C.isHash(ref.sha256) && Buffer.isBuffer(ref.bytes) && sha(ref.bytes) === ref.sha256,
        'Checkpoint element review digest mismatch');
      const sample = readSource(protocol, record, attachments);
      elementReviews.set(record.id, { sha256: ref.sha256, checkpoints: readCheckpointElements(utf8(ref.bytes), sample) });
    }
  } else {
    requireThat(checkpointReviews === undefined, 'Checkpoint elements require the reviewed-claim-elements format');
  }
  const observations = new Map();
  for (const row of report.observations) {
    const key = row.log?.sha256;
    observations.set(key, observations.has(key) ? null : structuredClone(row));
  }
  return ({ observationLogHash, inventoryBytes, reviewedInventorySha256 }) => prepareVerifiedClaimReview({
    bound, archivedReportHash, observation: observations.get(observationLogHash), observationLogHash,
    attachments, inventoryBytes, reviewedInventorySha256, citationFormat, elementReviews,
  });
}

function prepareArchivedClaimReview(options) {
  return openArchivedClaimReview(options)(options);
}

function prepareVerifiedClaimReview({ bound, archivedReportHash, observation, observationLogHash,
  attachments, inventoryBytes, reviewedInventorySha256, citationFormat, elementReviews }) {
  const { protocol } = bound;
  requireThat(C.isHash(observationLogHash) && observation?.origin === 'captured-runtime',
    'Unique captured Analyzer observation required');
  requireThat(protocol.analyzerOutputLimitPolicy !== 'continue' || observation.captureStatus === 'complete',
    'Incomplete Analyzer observation is ineligible for claim review');
  const sampleRecord = protocol.corpus.samples.find(sample => sample.id === observation.sampleId);
  requireThat(sampleRecord && C.canonicalJson(observation.checklist) === C.canonicalJson(sampleRecord.checklist),
    'Captured observation does not match the frozen checklist');

  const sample = readSource(protocol, sampleRecord, attachments);
  const analyzerOutput = observation.stages.analyzer.output;
  const summary = inputText(attachments, analyzerOutput, 'archived Analyzer output');
  requireThat(C.isHash(reviewedInventorySha256) && Buffer.isBuffer(inventoryBytes) &&
    sha(inventoryBytes) === reviewedInventorySha256, 'Reviewed claim inventory SHA-256 required');
  const passages = makeGradingPassages(sample.text, summary);
  const analyzerPassages = addAnalyzerHeadingContext(passages.analyzerPassages);
  const elements = elementReviews.get(sampleRecord.id);
  const inventoryText = utf8(inventoryBytes);
  const inventory = elements
    ? readScopedClaimInventory(inventoryText, analyzerOutput.sha256, analyzerPassages, summary)
    : readClaimInventory(inventoryText, analyzerOutput.sha256, analyzerPassages);
  const review = { sourcePassages: passages.sourcePassages, analyzerPassages, claims: inventory.claims,
    ...(elements && { checkpointElements: elements.checkpoints }) };
  const call = { ...callScope(null, 'independent', null, protocol, bound.pricing), findingsFormat: 'claim-ids', review,
    ...(citationFormat && { citationFormat, checkpointIds: [...sample.checkpoints.keys()] }) };
  const rubric = inputText(attachments, protocol.rubric, 'rubric');
  const prompt = inputText(attachments, protocol.independentJudge.prompt, 'independent judge prompt');
  const request = independentRequest(call.model, call.pricing.maxOutputTokens, prompt,
    sample.text, rubric, summary, sample.checklistText, call);
  const { bytes } = validateQualityRequest(request, call);
  const binding = {
    planHash: bound.hash, archivedReportHash, observationLogHash, analyzerSha256: analyzerOutput.sha256,
    inventorySha256: reviewedInventorySha256, requestSha256: sha(bytes),
    ...(elements && { checkpointReviewSha256: elements.sha256 }),
  };

  function gradeCapturedResponse({ archivedCaptureHash, delivery }) {
    requireThat(C.isHash(archivedCaptureHash) && Buffer.isBuffer(delivery?.response), 'Verified grading capture required');
    const responseSha256 = sha(delivery.response);
    // The caller supplies this digest from a trusted, separately retained capture.
    const capture = { kind: 'archived-claim-review-capture', requestSha256: binding.requestSha256,
      responseSha256, status: delivery.status, requestId: delivery.requestId };
    requireThat(C.digest(capture) === archivedCaptureHash, 'Archived grading capture does not match the prepared request and response');
    const result = readQualityResponse(delivery, call);
    const record = { ...binding, archivedCaptureHash, responseSha256, usage: result.usage };
    try {
      if (result.outputLimitReached) throw new GradingEvidenceError('Independent grader output limit reached');
      const grade = elements ? gradeElementFindings : gradeClaimIdFindings;
      return { ...record, independentGrade: grade(result.text, sample, review) };
    } catch (error) {
      if (!(error instanceof GradingEvidenceError)) throw error;
      return { ...record, independentGrade: null, independentGradeError: error.message };
    }
  }
  return { ...binding, request, gradeCapturedResponse, ...(elements && { reviewRows: structuredClone(inventory.reviewRows) }) };
}

module.exports = { readSources, runBoundPromptQuality, runPromptQualityRehearsal, prepareArchivedClaimReview, openArchivedClaimReview };
