'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  gradeFindings, gradeNumberedFindings, makeGradingPassages, GradingEvidenceError,
  readScopedClaimInventory, readCheckpointElements, gradeElementFindings,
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

const { digest } = require('../tools/final-corpus-lib');

test('scoped review preserves the Smithsonian body, EPA assertion, and distinct modal Linear focuses', () => {
  const body = 'The document does not mention that the Smithsonian sells personal data.';
  const modal = 'Linear may share data to meet legal requirements or enforce legal terms.';
  const categorical = 'The EPA does not sell personal information.';
  const analyzer = [
    { id: 'a8', text: '- **No Sale of Data**: ' + body + '  \n', heading: '🔴 DATA SELLING & SHARING' },
    { id: 'a9', text: modal, heading: 'Sharing' },
    { id: 'a10', text: categorical, heading: 'Sharing' },
  ];
  function claim(id, anchor, clause, focus, scope) {
    return { id, proposition: 'Reviewer shorthand', analyzerPassages: [anchor], governingClause: clause,
      focus, scope, disposition: 'retained', reason: 'Reviewed against the governing clause.' };
  }
  const rows = [
    { ...claim('c1', 'a8', 'No Sale of Data', 'No Sale of Data', 'categorical'),
      disposition: 'excluded', reason: 'The label overstates the body.' },
    claim('c2', 'a8', body, body, 'document-silence'),
    claim('c3', 'a9', modal, 'meet legal requirements', 'modal'),
    claim('c4', 'a9', modal, 'enforce legal terms', 'modal'),
    claim('c5', 'a10', categorical, categorical, 'categorical'),
  ];
  const binding = { v: 2, summarySha256: 'a'.repeat(64), analyzerPassagesSha256: digest(analyzer), claims: rows };
  const read = input => readScopedClaimInventory(JSON.stringify(input), binding.summarySha256, analyzer);
  const { claims, reviewRows } = read(binding);
  assert.deepEqual(claims.map(row => row.id), ['c2', 'c3', 'c4', 'c5']);
  assert.deepEqual(reviewRows[0], { ...rows[0], evidence: [analyzer[0]] });
  assert.equal(claims[0].scope, 'document-silence');
  assert.equal(claims.at(-1).governingClause, categorical);
  assert.ok(claims.every(row => !Object.hasOwn(row, 'proposition') && !Object.hasOwn(row, 'reason')));
  for (const mutate of [
    input => { input.summarySha256 = ''; },
    input => { input.analyzerPassagesSha256 = ''; },
    input => { input.claims[0].reason = ''; },
    input => { input.claims[0].disposition = 'unreviewed'; },
    input => { input.claims[1].governingClause = 'The Smithsonian never sells data.'; },
    input => { input.claims[2].focus = 'Linear shares'; },
    input => { input.claims[3].focus = input.claims[2].focus; },
    input => { input.claims.splice(0, 1); },
  ]) {
    const altered = structuredClone(binding);
    mutate(altered);
    assert.throws(() => read(altered), GradingEvidenceError);
  }
});

test('element grades preserve complementary citations and distinguish full, partial, conflicting and missing', () => {
  // Short excerpts from saved EPA 008 and Linear 004, combined only for this scoring fixture.
  const analyzerPassages = [
    { id: 'a17', text: '- **Cookie settings**: Users can opt-out of cookies by adjusting their browser settings.  \n', heading: '🔴 OPT-OUT RIGHTS' },
    { id: 'a22', text: 'The document gives no instructions for that control.\n', heading: '📋 HOW TO OPT OUT RIGHT NOW' },
    { id: 'a18', text: '**Data Sharing for Marketing**: California residents can request to opt-out of data sharing for third-party marketing purposes.  \n', heading: '🔴 OPT-OUT RIGHTS' },
    { id: 'a23', text: '**California Requests**: Contact privacy@linear.app to prevent disclosure of personal data to third parties for marketing.  \n', heading: '📋 HOW TO OPT OUT RIGHT NOW' },
  ];
  const routes = 'You can opt-out by changing the cookie settings in your browser.';
  const access = 'Opting-out will not prevent you from obtaining information from EPA websites.';
  const marketing = 'California residents are entitled to contact us to prevent disclosure of Personal Data to third parties for such third parties’ direct marketing purposes';
  const source = routes + '\n' + access + '\n' + marketing;
  const sample = { id: 'test', source: { sha256: 'a'.repeat(64) }, checklist: { sha256: 'b'.repeat(64) }, text: source,
    checkpoints: new Map([['analytics', { condition: 'Give route and continued access.', sourceQuote: routes }],
      ['marketing', { condition: 'Give eligibility and marketing right.', sourceQuote: marketing }]]) };
  const supplement = { v: 1, sampleId: sample.id, sourceSha256: sample.source.sha256,
    checklistSha256: sample.checklist.sha256, checkpoints: [
      { id: 'analytics', elements: [{ id: 'route', condition: 'Browser controls', sourceQuote: routes },
        { id: 'access', condition: 'Continued access', sourceQuote: access, sourcePassage: 's2' }] },
      { id: 'marketing', elements: [{ id: 'right', condition: 'California third-party marketing right', sourceQuote: marketing }] },
    ] };
  const parse = value => readCheckpointElements(JSON.stringify(value), sample);
  const review = { sourcePassages: makeGradingPassages(source, '').sourcePassages, analyzerPassages,
    claims: [{ id: 'c8', governingClause: analyzerPassages[0].text.trim(), focus: 'browser settings',
      scope: 'categorical', analyzerPassages: ['a17'] }], checkpointElements: parse(supplement) };
  const findings = { v: 4, claims: [{ id: 'c8', verdict: 'supported', sourcePassage: 's1' }], checkpoints: [
    { id: 'marketing', elements: [{ id: 'right', status: 'supported', analyzerPassages: ['a18', 'a23'] }] },
    { id: 'analytics', elements: [{ id: 'route', status: 'supported', analyzerPassages: ['a17'] },
      { id: 'access', status: 'missing', analyzerPassages: [] }] },
  ] };
  const grade = value => gradeElementFindings(JSON.stringify(value), sample, review);
  const partial = grade(findings);
  assert.equal(partial.accuracy, 1);
  assert.equal(partial.completeness, 0.5);
  assert.equal(partial.findings.claims[0].sourceQuote, routes + '\n');
  assert.deepEqual(partial.findings.claims[0].analyzerEvidence, [analyzerPassages[0]]);
  const [analytics, california] = partial.findings.checkpoints;
  assert.equal(analytics.coverage, 'partial');
  assert.equal(analytics.elements[1].sourceQuote, access);
  assert.equal(california.coverage, 'full');
  assert.deepEqual(california.elements[0].analyzerEvidence, analyzerPassages.slice(2));
  const route = findings.checkpoints[1].elements[0];
  route.status = 'contradicted';
  route.analyzerPassages.push('a22');
  const conflict = grade(findings).findings.checkpoints[0];
  assert.equal(conflict.coverage, 'conflict');
  assert.equal(conflict.covered, false);
  assert.deepEqual(conflict.elements[0].analyzerEvidence, analyzerPassages.slice(0, 2));
  route.status = 'missing';
  route.analyzerPassages = [];
  assert.equal(grade(findings).findings.checkpoints[0].coverage, 'missing');
  for (const mutate of [
    v => { v.checkpoints.pop(); },
    v => { v.claims[0].id = 'c7'; },
    v => { v.checkpoints[1].elements.pop(); },
    v => { v.checkpoints[1].elements[0].id = 'access'; },
    v => { v.checkpoints[1].elements[0].status = 'supported'; },
    v => { v.checkpoints[1].elements[0].analyzerPassages = ['a22']; },
    v => { v.checkpoints[0].elements[0].analyzerPassages = ['s1']; },
    v => { v.checkpoints[0].elements[0].analyzerPassages = ['a18', 'a18']; },
    v => { v.checkpoints[0].elements[0] = null; },
  ]) {
    const copy = structuredClone(findings);
    mutate(copy);
    assert.throws(() => grade(copy), GradingEvidenceError);
  }
  for (const mutate of [
    v => { v.checklistSha256 = v.sourceSha256; },
    v => { v.sourceSha256 = v.checklistSha256; },
    v => { v.checkpoints.pop(); },
    v => { delete v.checkpoints[0].elements[1].sourcePassage; },
    v => { v.checkpoints[0].elements[1].sourcePassage = 's1'; },
  ]) {
    const copy = structuredClone(supplement);
    mutate(copy);
    assert.throws(() => parse(copy), GradingEvidenceError);
  }
});

test('a reviewed clause spanning a split must match the archived characters at those passage IDs', () => {
  const clause = '🧾'.repeat(603);
  const summary = clause + '\nRepeated line.\n\r\nRepeated line.\nRepeated line.\n';
  const passages = makeGradingPassages('', summary).analyzerPassages.map(row => ({ ...row, heading: 'Scope' }));
  assert.equal(passages.length, 5);
  const check = (anchors, governingClause, items = passages, archived = summary) => {
    const row = { id: 'c1', analyzerPassages: anchors, governingClause, focus: governingClause,
      proposition: 'Reviewer shorthand', scope: 'categorical', disposition: 'retained', reason: 'Reviewed.' };
    const inventory = { v: 2, summarySha256: 'a'.repeat(64), analyzerPassagesSha256: digest(items), claims: [row] };
    return readScopedClaimInventory(JSON.stringify(inventory), inventory.summarySha256, items, archived);
  };
  assert.equal(check(['a1', 'a2'], clause).claims[0].governingClause, clause);
  const adjacent = 'Repeated line.\nRepeated line.';
  assert.equal(check(['a4', 'a5'], adjacent).claims[0].governingClause, adjacent);
  for (const anchors of [['a3', 'a4'], ['a3', 'a5'], ['a5', 'a4']]) {
    assert.throws(() => check(anchors, adjacent), GradingEvidenceError);
  }
  const changedHeading = passages.map(row => row.id === 'a2' ? { ...row, heading: 'Different scope' } : row);
  assert.throws(() => check(['a1', 'a2'], clause, changedHeading), GradingEvidenceError);
  assert.throws(() => check(['a1', 'a2'], clause, passages, 'Changed.' + summary), GradingEvidenceError);
});
