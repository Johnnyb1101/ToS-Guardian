'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  gradeFindings, gradeNumberedFindings, makeGradingPassages, GradingEvidenceError,
} = require('../tools/maintenance-prompt-quality-checklist');

const summary = '- **The provider retains messages.** It never sells them.\r\n- The policy does not say how long messages are stored.';
const sample = {
  text: 'Privacy Policy\r\n\r\nWe retain messages. We may sell them.\r\nWe can suspend service.',
  checkpoints: new Map([
    ['retention', { sourceQuote: 'We retain messages.' }],
    ['suspension', { sourceQuote: 'We can suspend service.' }],
  ]),
};
const findings = {
  v: 2,
  claims: [
    { id: 'c1', analyzerPassage: 'a1', verdict: 'supported', sourcePassage: 's2' },
    { id: 'c2', analyzerPassage: 'a2', verdict: 'fabricated', sourcePassage: 's2' },
    { id: 'c3', analyzerPassage: 'a3', verdict: 'silence', sourcePassage: null },
  ],
  checkpoints: [
    { id: 'retention', analyzerPassage: 'a1' },
    { id: 'suspension', analyzerPassage: null },
  ],
};

test('numbered passages preserve all nonblank source text, original Markdown and Unicode', () => {
  const longLine = '🧾'.repeat(613) + ' with a caveat.';
  const sourceText = 'First line.\r\n\r\n' + longLine;
  const passages = makeGradingPassages(sourceText, summary);
  assert.deepEqual(makeGradingPassages(sourceText, summary), passages);
  assert.equal(passages.sourcePassages.map(passage => passage.text).join(''), 'First line.\r\n' + longLine);
  for (const [index, { id, text }] of passages.sourcePassages.entries()) {
    assert.equal(id, 's' + (index + 1));
    assert.ok(text.isWellFormed());
    assert.ok(Array.from(text).length <= 600);
  }
  assert.equal(passages.analyzerPassages.map(passage => passage.text).join(''), summary);
});

test('numbered findings resolve to legacy scores and exact frozen quotes', () => {
  const expected = {
    v: 2,
    claims: [
      { id: 'c1', analyzerQuote: '- **The provider retains messages.** ', verdict: 'supported', sourceQuote: 'We retain messages. We may sell them.\r\n' },
      { id: 'c2', analyzerQuote: 'It never sells them.\r\n', verdict: 'fabricated', sourceQuote: 'We retain messages. We may sell them.\r\n' },
      { id: 'c3', analyzerQuote: '- The policy does not say how long messages are stored.', verdict: 'silence', sourceQuote: null },
    ],
    checkpoints: [
      { id: 'retention', analyzerQuote: '- **The provider retains messages.** ', sourceQuote: 'We retain messages.', covered: true },
      { id: 'suspension', analyzerQuote: null, sourceQuote: 'We can suspend service.', covered: false },
    ],
  };
  const grade = gradeNumberedFindings(JSON.stringify(findings), sample, summary);
  assert.deepEqual(grade, { accuracy: 0.5, completeness: 0.5, fabrications: 1, findings: expected });
  assert.deepEqual(grade, gradeFindings(JSON.stringify(expected), sample, summary));
});

test('numbered findings reject fabricated IDs, wrong scopes and invalid evidence combinations', () => {
  for (const [change, message] of [
    [copy => { copy.claims[0].analyzerPassage = 'a99'; }, /passage ID/u],
    [copy => { copy.claims[0].analyzerPassage = 's2'; }, /passage ID/u],
    [copy => { copy.claims[0].analyzerPassage = null; }, /passage reference/u],
    [copy => { copy.claims[0].sourcePassage = 'a1'; }, /passage ID/u],
    [copy => { copy.claims[0].sourcePassage = null; }, /source evidence/u],
    [copy => { copy.claims[2].sourcePassage = 's2'; }, /source evidence/u],
    [copy => { copy.claims[0].id = 'c2'; }, /claim ID/u],
    [copy => { copy.claims[1].analyzerPassage = 'a1'; }, /Repeated independent claim/u],
    [copy => { copy.checkpoints.pop(); }, /Incomplete independent findings/u],
    [copy => { copy.checkpoints[1].id = 'wrong'; }, /checkpoint ID/u],
    [copy => { copy.checkpoints[1].id = 'retention'; }, /checkpoint ID/u],
    [copy => { copy.checkpoints[1].analyzerPassage = 's3'; }, /passage ID/u],
    [copy => { copy.checkpoints[1].covered = false; }, /checkpoint ID or shape/u],
  ]) {
    const copy = structuredClone(findings);
    change(copy);
    assert.throws(() => gradeNumberedFindings(JSON.stringify(copy), sample, summary), {
      constructor: GradingEvidenceError, message,
    });
  }
  assert.throws(() => gradeNumberedFindings('{"v":2,"v":2}', sample, summary), {
    constructor: GradingEvidenceError, message: /Duplicate JSON member/u,
  });
});

test('different passage IDs cannot be used to count the same evidence twice', () => {
  const duplicated = 'The provider retains messages.\nTHE PROVIDER RETAINS MESSAGES!';
  const copy = structuredClone(findings);
  copy.claims.pop();
  assert.throws(() => gradeNumberedFindings(JSON.stringify(copy), sample, duplicated), {
    constructor: GradingEvidenceError, message: /Repeated independent claim/u,
  });
});

test('one compound sentence can support separate claims and verdicts via disjoint Unicode ranges', () => {
  const compound = '🧾 We retain messages, and we never sell them.';
  const first = '🧾 We retain messages, ';
  const second = 'and we never sell them.';
  const middle = Array.from(first).length;
  const length = Array.from(compound).length;
  const copy = structuredClone(findings);
  copy.claims.pop();
  copy.claims[0].analyzerPassage = { id: 'a1', start: 0, end: middle };
  copy.claims[1].analyzerPassage = { id: 'a1', start: middle, end: length };
  const grade = gradeNumberedFindings(JSON.stringify(copy), sample, compound);
  assert.equal(grade.accuracy, 0.5);
  assert.deepEqual(grade.findings.claims.map(claim => [claim.analyzerQuote, claim.verdict]), [
    [first, 'supported'],
    [second, 'fabricated'],
  ]);
  assert.equal(grade.findings.checkpoints[0].analyzerQuote, compound);

  for (const [reference, message] of [
    ['a1', /Repeated independent claim evidence/u],
    [{ id: 'a1', start: middle - 1, end: length }, /Repeated independent claim evidence/u],
    [{ id: 'a1', start: middle, end: length + 1 }, /passage range/u],
    [{ id: 'a1', start: -1, end: middle }, /passage range/u],
    [{ id: 'a1', start: middle, end: middle }, /passage range/u],
    [{ id: 'a1', start: '0', end: middle }, /passage range/u],
    [{ id: 'a1', start: 0.5, end: middle }, /passage range/u],
    [{ id: 'a1', start: 1, end: 2 }, /passage range/u],
    [{ id: 'a1', start: 0, end: middle, quote: first }, /passage reference/u],
    [{ id: 's1', start: 0, end: middle }, /passage ID/u],
  ]) {
    const invalid = structuredClone(copy);
    invalid.claims[1].analyzerPassage = reference;
    assert.throws(() => gradeNumberedFindings(JSON.stringify(invalid), sample, compound), {
      constructor: GradingEvidenceError, message,
    });
  }
  copy.checkpoints[0].analyzerPassage = { id: 'a1', start: 0, end: middle };
  assert.throws(() => gradeNumberedFindings(JSON.stringify(copy), sample, compound), {
    constructor: GradingEvidenceError, message: /passage ID/u,
  });
});

test('numbered evidence recovers the exact Analyzer Markdown omitted by the retained Luna reply', () => {
  const analyzer = '- **Payment info:** Fees are charged for membership and supporter badges';
  const retainedQuote = 'Payment info: Fees are charged for membership and supporter badges';
  const input = {
    text: 'The membership has a fee.',
    checkpoints: new Map([['payment', { sourceQuote: 'has a fee' }]]),
  };
  const copied = { v: 2,
    claims: [{ id: 'c1', analyzerQuote: retainedQuote, verdict: 'fabricated', sourceQuote: null }],
    checkpoints: [{ id: 'payment', analyzerQuote: null, sourceQuote: 'has a fee', covered: false }],
  };
  assert.throws(() => gradeFindings(JSON.stringify(copied), input, analyzer), /Invalid independent claim ID, quote or verdict/);
  const numbered = { v: 2,
    claims: [{ id: 'c1', analyzerPassage: 'a1', verdict: 'fabricated', sourcePassage: null }],
    checkpoints: [{ id: 'payment', analyzerPassage: null }],
  };
  const grade = gradeNumberedFindings(JSON.stringify(numbered), input, analyzer);
  assert.equal(grade.findings.claims[0].analyzerQuote, analyzer);
  assert.deepEqual(grade.findings.checkpoints, copied.checkpoints);
  assert.equal(grade.fabrications, 1);
});
