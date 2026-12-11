'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { digest } = require('./final-corpus-lib');
const { verifySmokeOutput } = require('./maintenance-dependency-evidence');

const TARGET = 'e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af';
const HISTORICAL_RESPONSE = '914c740a8ed1a0d5638a45e6fb736054e67d634818c5612cc495ac3e641930af';
const HISTORICAL_OUTPUT = '7e501ef1395f82cfa9b94674f5f86b3bb6a419f1b67968567404f6dd369b02ec';

function jsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function retainedJson(directory, expectedHash) {
  const bytes = fs.readFileSync(path.join(directory, expectedHash));
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== expectedHash) {
    throw new Error('Historical attachment differs from the retained Checkpoint E bytes');
  }
  return JSON.parse(bytes.toString('utf8'));
}

function replayIncompleteSummary(directory) {
  const response = retainedJson(directory, HISTORICAL_RESPONSE);
  const output = retainedJson(directory, HISTORICAL_OUTPUT);
  const text = response.content.map(block => block.text).join('');
  try {
    verifySmokeOutput('analyzer', output, text);
  } catch (error) {
    if (error.message !== 'Smoke analyzer summary is incomplete') throw error;
    return { responseSha256: HISTORICAL_RESPONSE, normalizedOutputSha256: HISTORICAL_OUTPUT, rejection: error.message };
  }
  throw new Error('The saved incomplete summary unexpectedly passed the smoke check');
}

function sealDiagnostic(builds, matrix, incompleteSummary) {
  if (matrix.configHash !== TARGET || matrix.caseCount !== 4) {
    throw new Error('A complete four-case browser matrix for the expected release is required');
  }
  // These hashes describe this offline protocol and its one saved document.
  const protocol = {
    version: 1, phase: 'client-release-offline', fixtureOnly: true,
    target: TARGET, controls: ['loopback', 'registrable'], providers: ['anthropic', 'openai'],
    cases: ['mismatch', 'match', 'incompleteCritic'], stages: ['analyzer', 'critic'],
    requiresSessionBinding: true, requiresVisibleSummary: true, requiresTruncationWarning: true
  };
  const corpus = matrix.corpus;
  if (!corpus) throw new Error('Missing verified GOV.UK corpus');
  const body = {
    phase: 'client-release-offline',
    protocol, protocolHash: digest(protocol), corpusHash: digest(corpus),
    configHash: TARGET,
    diagnosticOnly: true,
    promotionEligible: false,
    evaluationPassed: false,
    buildAuditHash: builds.hash,
    reviewedScopeMatched: builds.ready,
    scopeBlockers: builds.blockers,
    browserMatrix: matrix,
    incompleteSummary
  };
  return { ...body, evidenceHash: digest(body) };
}

function verifySavedDiagnostic(saved, recomputed) {
  if (!saved || digest(saved) !== digest(recomputed)) {
    throw new Error('Saved diagnostic differs from independently recomputed evidence');
  }
}


// Regenerate the evidence from the release inputs and the retained observations on every check.
async function checkReleaseFiles(manifestPath) {
  const { verifyReleaseBuilds } = require('./client-release-builds');
  const { verifyBrowserMatrix } = require('./offline-client-browser/verify-matrix');
  const { probePinnedAuthority } = require('./client-release-authority-check');
  const manifest = jsonFile(manifestPath);
  const resolve = name => path.resolve(path.dirname(manifestPath), manifest[name]);
  const buildInputs = jsonFile(resolve('buildInputs'));
  const builds = await verifyReleaseBuilds(buildInputs);
  const matrix = await verifyBrowserMatrix(resolve('matrixDirectory'), builds);
  const historicalFailure = replayIncompleteSummary(resolve('checkpointEvidenceDirectory'));
  const evidence = sealDiagnostic(builds, matrix, historicalFailure);
  const authority = probePinnedAuthority({
    proxyRepo: buildInputs.proxyRepo, tldtsBundle: resolve('tldtsBundle'),
    release: builds.candidate.release, evidence
  });
  if (Object.values(authority.cases).some(result => result.accepted)) {
    throw new Error('The pinned release authority unexpectedly accepted a diagnostic control');
  }
  return { kind: 'offline-client-release-review', builds, evidence, authority };
}

async function main(args) {
  const [command, manifest, reportFile] = args;
  if (args.length !== 3 || !['check', 'verify'].includes(command)) {
    throw new Error('Usage: node tools/offline-client-release.js check <inputs.json> <new-report.json> | verify <inputs.json> <saved-report.json>');
  }
  const result = await checkReleaseFiles(path.resolve(manifest));
  if (command === 'verify') {
    verifySavedDiagnostic(jsonFile(reportFile), result);
    console.log('Saved offline report matches the recomputed build, browser and release-verifier results.');
  } else {
    fs.writeFileSync(reportFile, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    console.log(path.resolve(reportFile));
  }
  console.log(JSON.stringify({
    configHash: result.evidence.configHash, offlineBrowserCases: result.evidence.browserMatrix.caseCount,
    reviewedScopeMatched: result.builds.ready, releaseVerifierAccepted: result.authority.verifierAcceptedDiagnostic,
    reason: result.authority.cases.signedDiagnostic.reason
  }));
  // Verification checks the integrity of a saved diagnostic. A release check must signal a refusal.
  return command === 'verify' ? 0 : 2;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { replayIncompleteSummary, sealDiagnostic, verifySavedDiagnostic, checkReleaseFiles };
