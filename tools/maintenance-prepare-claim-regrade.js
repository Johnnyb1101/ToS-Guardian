'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const C = require('./final-corpus-lib');
const { localPath, localPaths } = require('./maintenance-local-path');
const { parseUnambiguousJson } = require('./maintenance-observed-live-transport');
const { validateArchivedPromptQualityPlan } = require('./maintenance-prompt-quality');
const { promptQualityLiveJournalDirectory } = require('./maintenance-prompt-quality-live');
const { openArchivedClaimReview } = require('./maintenance-prompt-quality-runner');
const { STRICT_CITATION_FORMAT, FIXED_VERDICT_FORMAT, EVIDENCE_ELEMENT_FORMAT } = require('./maintenance-prompt-quality-provider');

// Earlier manifests must continue to select the original request bytes.
const citationFormats = new Map([[3, STRICT_CITATION_FORMAT], [4, FIXED_VERDICT_FORMAT], [5, EVIDENCE_ELEMENT_FORMAT]]);

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const parse = bytes => parseUnambiguousJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
const readJson = file => parse(fs.readFileSync(file));

function checkedBytes(file, digest, length) {
  const bytes = fs.readFileSync(file);
  assert.ok(C.isHash(digest) && sha(bytes) === digest && (length === undefined || bytes.length === length),
    'Content differs from the pinned digest or size: ' + path.basename(file));
  return bytes;
}

// Expand short names in existing ancestors, including for a new destination
// or a historical journal that is no longer present.
function canonicalLocation(file) {
  try {
    return fs.realpathSync.native(file).toLowerCase();
  } catch (error) {
    if (error.code !== 'ENOENT' || path.dirname(file) === file) throw error;
    return path.join(canonicalLocation(path.dirname(file)), path.basename(file).toLowerCase());
  }
}

function protectOutput(output, inputRoots) {
  const journal = promptQualityLiveJournalDirectory();
  const roots = [...inputRoots, journal, ...['observed-live', 'dependency-smoke-live'].map(name => path.join(path.dirname(journal), name))];
  const destination = canonicalLocation(output);
  for (const root of roots) {
    const protectedPath = canonicalLocation(root);
    assert.ok(destination !== protectedPath && !destination.startsWith(protectedPath + path.sep) &&
      !protectedPath.startsWith(destination + path.sep), 'Output must be separate from archive inputs and spending journals');
  }
}

function validateCases(manifest, plan, report) {
  const continued = plan.protocol.analyzerOutputLimitPolicy === 'continue';
  const citationFormat = citationFormats.get(manifest.v);
  const fields = ['cases', ...(manifest.v === 5 ? ['checkpointReviews'] : []),
    ...(citationFormat ? ['citationFormat'] : []), ...(continued ? ['coverage'] : []),
    'planHash', 'reportHash', 'v'];
  assert.deepEqual(Object.keys(manifest).sort(), fields, 'Unexpected review manifest fields');
  assert.ok(citationFormat ? manifest.citationFormat === citationFormat : manifest.v === (continued ? 2 : 1),
    'Unsupported review manifest version or citation format');
  assert.ok(C.isHash(manifest.planHash) && manifest.planHash === plan.hash &&
    C.isHash(manifest.reportHash) && manifest.reportHash === report.hash && report.hash === C.bodyHash(report) &&
    report.planHash === plan.hash && report.protocolHash === plan.protocol.hash && plan.protocol.mode === 'observed' &&
    report.kind === 'maintenance-prompt-quality-run-report' && report.origin === 'captured-runtime', 'Manifest does not bind the observed plan and captured report');
  assert.equal(report.observations.length, plan.runs.length, 'All planned observations required');
  if (continued) assert.deepEqual(manifest.coverage, report.observations.map(row => ({
    observationLogHash: row.log.sha256, status: row.captureStatus,
  })), 'Manifest must bind scheduled coverage in plan order');
  const observations = new Map();
  for (const [index, observation] of report.observations.entries()) {
    const { log, ...row } = observation;
    const run = plan.runs[index];
    assert.ok(Object.keys(run).every(key => row[key] === run[key]) && row.origin === report.origin &&
      row.sourceHash === plan.protocol.corpus.samples.find(sample => sample.id === run.sampleId)?.source.sha256 &&
      row.buildHash === C.digest(plan.protocol.builds[run.arm]) && log.sha256 === C.digest(row),
    'Archived observation differs from its frozen run or log');
    if (!continued || row.captureStatus === 'complete') observations.set(log.sha256, observation);
  }
  assert.ok(Array.isArray(manifest.cases) && manifest.cases.length === observations.size,
    'A reviewed inventory is required for every planned observation eligible for grading');
  const seen = new Set();
  const filenames = new Set();
  for (const item of manifest.cases) {
    assert.deepEqual(Object.keys(item).sort(), ['inventoryFile', 'inventorySha256', 'observationLogHash'], 'Unexpected case fields');
    assert.ok(observations.has(item.observationLogHash) && !seen.has(item.observationLogHash) &&
      C.isHash(item.inventorySha256), 'Missing, repeated or unbound observation in review manifest');
    assert.ok(typeof item.inventoryFile === 'string' && /^[a-z0-9][a-z0-9_.-]*$/i.test(item.inventoryFile) &&
      !filenames.has(item.inventoryFile.toLowerCase()), 'Distinct plain inventory filenames required');
    seen.add(item.observationLogHash);
    filenames.add(item.inventoryFile.toLowerCase());
  }
  return observations;
}

function readCheckpointReviews(manifest, plan, directory) {
  if (manifest.v !== 5) return undefined;
  const refs = manifest.checkpointReviews;
  const samples = new Set(plan.protocol.corpus.samples.map(sample => sample.id));
  assert.ok(Array.isArray(refs) && refs.length === samples.size, 'A checkpoint review is required for every sample');
  const names = new Set(manifest.cases.map(row => row.inventoryFile.toLowerCase()));
  const reviews = new Map();
  for (const ref of refs) {
    assert.deepEqual(Object.keys(ref).sort(), ['file', 'sampleId', 'sha256'], 'Unexpected checkpoint review fields');
    assert.ok(samples.has(ref.sampleId) && !reviews.has(ref.sampleId) && C.isHash(ref.sha256),
      'Invalid or repeated checkpoint review');
    assert.ok(typeof ref.file === 'string' && /^[a-z0-9][a-z0-9_.-]*$/i.test(ref.file) &&
      !names.has(ref.file.toLowerCase()), 'Distinct plain checkpoint review filenames required');
    const file = localPath(path.join(directory, ref.file));
    reviews.set(ref.sampleId, { sha256: ref.sha256, bytes: checkedBytes(file, ref.sha256) });
    names.add(ref.file.toLowerCase());
  }
  return reviews;
}

function prepareBatch(archiveDirectory, inventoryDirectory, manifestFile, expectedManifestSha256, newOutputDirectory) {
  const [archive, inventories, manifestPath] = localPaths([archiveDirectory, inventoryDirectory, manifestFile]);
  const output = localPath(newOutputDirectory, { allowMissing: true });
  assert.ok(!fs.existsSync(output), 'Output directory already exists');
  const manifest = parse(checkedBytes(manifestPath, expectedManifestSha256));
  const [indexPath, planPath] = localPaths(['package-index.json', 'plan-unsigned.json'], { base: archive });
  const index = readJson(indexPath);
  const plan = readJson(planPath);
  assert.equal(index.planHash, manifest.planHash, 'Archive package index references a different plan');
  validateArchivedPromptQualityPlan(plan, manifest.planHash);
  const [reportPath] = localPaths([path.join(index.outputDirectory, 'prompt-quality-run.json')]);
  protectOutput(output, [archive, inventories, path.dirname(reportPath), plan.journalDirectory, manifestPath]);
  const report = readJson(reportPath);
  const observations = validateCases(manifest, plan, report);
  const descriptors = [plan.protocol.rubric, plan.protocol.independentJudge.prompt,
    ...plan.protocol.corpus.samples.flatMap(sample => [sample.source, sample.checklist])];
  const attachmentPaths = localPaths(descriptors.map(ref => {
    const name = index.attachments[ref.sha256];
    assert.ok(typeof name === 'string' && name.split(/[\\/]/).every(part => /^[a-z0-9][a-z0-9_.-]*$/i.test(part)),
      'Invalid package-relative attachment path');
    return path.join(archive, name);
  }));
  const attachments = new Map(descriptors.map((ref, i) => [ref.sha256, checkedBytes(attachmentPaths[i], ref.sha256, ref.bytes)]));
  const records = manifest.cases.map(item => observations.get(item.observationLogHash));
  const evidence = path.join(index.outputDirectory, 'evidence');
  const continued = plan.protocol.analyzerOutputLimitPolicy === 'continue';
  const evidenceRefs = continued ? report.observations.flatMap(row => [row.log,
    ...Object.values(row.stages).flatMap(stage => [stage.capture, stage.request, stage.response, stage.output, stage.log]),
  ]) : records.flatMap(row => [row.log, row.stages.analyzer.output]);
  const uniqueRefs = new Map();
  for (const ref of evidenceRefs) {
    assert.ok(C.isHash(ref.sha256) && (!uniqueRefs.has(ref.sha256) || uniqueRefs.get(ref.sha256).bytes === ref.bytes),
      'Invalid archive evidence digest or conflicting size');
    uniqueRefs.set(ref.sha256, ref);
  }
  const refs = [...uniqueRefs.values()];
  const evidencePaths = localPaths(refs.map(ref => path.join(evidence, ref.sha256)));
  for (const [i, ref] of refs.entries()) attachments.set(ref.sha256, checkedBytes(evidencePaths[i], ref.sha256, ref.bytes));
  const prepare = openArchivedClaimReview({ plan, approvedPlanHash: manifest.planHash, report,
    archivedReportHash: manifest.reportHash, attachments, citationFormat: manifest.citationFormat,
    checkpointReviews: readCheckpointReviews(manifest, plan, inventories) });
  const inventoryPaths = manifest.cases.length ? localPaths(manifest.cases.map(item => path.join(inventories, item.inventoryFile))) : [];
  const temp = fs.mkdtempSync(path.join(path.dirname(output), '.claim-regrade-'));
  try {
    fs.mkdirSync(path.join(temp, 'requests'));
    if (manifest.v === 5) fs.mkdirSync(path.join(temp, 'reviews'));
    const cases = manifest.cases.map((item, i) => {
      const row = records[i];
      const inventoryBytes = checkedBytes(inventoryPaths[i], item.inventorySha256);
      const review = prepare({ observationLogHash: item.observationLogHash,
        inventoryBytes, reviewedInventorySha256: item.inventorySha256 });
      const caseId = 'case-' + String(i + 1).padStart(3, '0');
      const requestFile = 'requests/' + caseId + '.json';
      fs.writeFileSync(path.join(temp, requestFile), review.request.body, { flag: 'wx', mode: 0o600 });
      let scopedReview;
      if (manifest.v === 5) {
        const reviewFile = 'reviews/' + caseId + '.json';
        const bytes = Buffer.from(C.canonicalJson(review.reviewRows));
        fs.writeFileSync(path.join(temp, reviewFile), bytes, { flag: 'wx', mode: 0o600 });
        scopedReview = { reviewFile, reviewSha256: sha(bytes), checkpointReviewSha256: review.checkpointReviewSha256 };
      }
      return { caseId, requestFile, requestSha256: review.requestSha256, ...item, ...scopedReview,
        analyzerSha256: review.analyzerSha256, provider: row.provider, arm: row.arm,
        sampleId: row.sampleId, repetition: row.repetition };
    });
    const result = C.seal({ v: manifest.v, kind: 'archived-claim-review-case-map', planHash: manifest.planHash,
      reportHash: manifest.reportHash, manifestSha256: expectedManifestSha256,
      ...(manifest.citationFormat && { citationFormat: manifest.citationFormat }),
      ...(continued && { coverage: manifest.coverage, captureCoverage: report.captureCoverage }), cases });
    fs.writeFileSync(path.join(temp, 'case-map.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, output);
    return result;
  } catch (error) {
    fs.rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    assert.equal(args.length, 5, 'Usage: node tools/maintenance-prepare-claim-regrade.js <archivePackageDir> <inventoryDir> <review-manifest.json> <expectedManifestSha256> <newOutputDir>');
    const result = prepareBatch(...args);
    console.log('Prepared ' + result.cases.length + ' offline requests. Case map SHA-256: ' + result.hash);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { prepareBatch };
