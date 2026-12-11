'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { digest } = require('../tools/final-corpus-lib');
const { replayIncompleteSummary, sealDiagnostic, verifySavedDiagnostic } = require('../tools/offline-client-release');

const matrix = { configHash:'e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af', caseCount:4, corpus:{fixture:'unit'} };
const buildAudit = { hash:digest({unit:'audit'}), ready:false, blockers:[{path:'evaluator.js'}] };

test('four browser observations preserve the build scope refusal and fixture-only status', () => {
  const result = sealDiagnostic(buildAudit, matrix, {rejection:'incomplete summary'});
  assert.equal(result.reviewedScopeMatched,false);
  assert.deepEqual(result.scopeBlockers,buildAudit.blockers);
  assert.equal(result.promotionEligible,false);
  assert.equal(result.diagnosticOnly,true);
  assert.equal(result.evaluationPassed,false);
  const { evidenceHash, ...body } = result;
  assert.equal(evidenceHash,digest(body));
  assert.throws(() => sealDiagnostic(buildAudit,{...matrix,caseCount:3},{}), /four-case/);
  assert.throws(() => sealDiagnostic(buildAudit,{...matrix,configHash:'0'.repeat(64)},{}), /expected release/);
});

test('stored report must match the freshly recomputed report, including all evidence and decisions', () => {
  const original = sealDiagnostic(buildAudit,matrix,{rejection:'incomplete summary'});
  const receipt = { evidence:original, authority:{verifierAcceptedDiagnostic:false} };
  verifySavedDiagnostic(JSON.parse(JSON.stringify(receipt)),receipt);
  const replacement = sealDiagnostic({...buildAudit,ready:true,blockers:[]},matrix,{rejection:'incomplete summary'});
  assert.throws(() => verifySavedDiagnostic({...receipt,evidence:replacement},receipt), /recomputed/);
  assert.throws(() => verifySavedDiagnostic({...receipt,authority:{verifierAcceptedDiagnostic:true}},receipt), /recomputed/);
});

test('historical negative control rejects replaced provider bytes before interpreting their text', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'tos-client-replay-'));
  t.after(() => fs.rmSync(directory,{recursive:true,force:true}));
  fs.writeFileSync(path.join(directory,'914c740a8ed1a0d5638a45e6fb736054e67d634818c5612cc495ac3e641930af'),'{}');
  assert.throws(() => replayIncompleteSummary(directory), /differs from the retained/);
});
