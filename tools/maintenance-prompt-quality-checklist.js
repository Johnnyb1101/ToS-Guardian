'use strict';

const { digest } = require('./final-corpus-lib');
const { parseUnambiguousJson } = require('./maintenance-observed-live-transport');

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function exact(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function nonempty(text) {
  return typeof text === 'string' && text.isWellFormed() && text.trim().length > 0 && !text.includes('\0');
}

function passage(text, quote) {
  return nonempty(quote) && text.includes(quote);
}

function readChecklist(bytesText, sample, sourceText) {
  check(Buffer.byteLength(bytesText) <= 32 * 1024, 'Oversized source checklist');
  const list = parseUnambiguousJson(bytesText);
  check(exact(list, ['v', 'sampleId', 'sourceHash', 'items']) && list.v === 2 && list.sampleId === sample.id &&
    list.sourceHash === sample.source.sha256 && Array.isArray(list.items) && list.items.length > 0 && list.items.length <= 24,
  'Invalid source checklist identity or shape');
  const items = new Map();
  for (const item of list.items) {
    check(exact(item, ['id', 'condition', 'sourceQuote']) && typeof item.id === 'string' &&
      /^[A-Za-z0-9_-]{1,128}$/.test(item.id) && !items.has(item.id) && nonempty(item.condition) &&
      item.condition.length <= 500 && passage(sourceText, item.sourceQuote) && item.sourceQuote.length <= 600, 'Invalid checklist ID, condition or source passage');
    items.set(item.id, item);
  }
  return items;
}

class GradingEvidenceError extends Error {}

function checkFindings(condition, message) {
  if (!condition) throw new GradingEvidenceError(message);
}

function parseFindings(text) {
  try {
    return parseUnambiguousJson(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new GradingEvidenceError(error.message, { cause: error });
  }
}

function checkFindingsShape(findings, sample) {
  checkFindings(exact(findings, ['v', 'claims', 'checkpoints']) && findings.v === 2 &&
    Array.isArray(findings.claims) && findings.claims.length > 0 && Array.isArray(findings.checkpoints) &&
    findings.checkpoints.length === sample.checkpoints.size, 'Incomplete independent findings');
}

function normalizeClaimText(text) {
  return text.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ').replace(/[.!?]+$/u, '');
}

function scoreFindings(findings, sample) {
  const { claims, checkpoints } = findings;
  const materialClaims = claims.filter(claim => claim.verdict !== 'silence').length;
  return {
    accuracy: materialClaims ? claims.filter(claim => claim.verdict === 'supported').length / materialClaims : 0,
    completeness: checkpoints.filter(row => row.covered).length / sample.checkpoints.size,
    fabrications: claims.filter(claim => claim.verdict === 'fabricated').length,
    findings,
  };
}

function checkClaimSource(verdict, sourceQuote, sourceText) {
  const validSource = passage(sourceText, sourceQuote);
  checkFindings(verdict === 'silence' ? sourceQuote === null :
    validSource || (verdict === 'fabricated' && sourceQuote === null), 'Invalid independent claim source evidence');
}

function gradeResolvedFindings(findings, sample, summary) {
  checkFindingsShape(findings, sample);
  const seenQuotes = new Set();
  for (const [index, claim] of findings.claims.entries()) {
    checkFindings(exact(claim, ['id', 'analyzerQuote', 'verdict', 'sourceQuote']) && claim.id === 'c' + (index + 1) &&
      passage(summary, claim.analyzerQuote) && ['supported', 'silence', 'inaccurate', 'fabricated'].includes(claim.verdict),
    'Invalid independent claim ID, quote or verdict');
    // Normalization catches quote-equivalent duplicates. Semantic paraphrases require grader judgment.
    const key = normalizeClaimText(claim.analyzerQuote);
    checkFindings(!seenQuotes.has(key), 'Repeated independent claim');
    seenQuotes.add(key);
    checkClaimSource(claim.verdict, claim.sourceQuote, sample.text);
  }
  const seenIds = new Set();
  for (const row of findings.checkpoints) {
    checkFindings(exact(row, ['id', 'analyzerQuote', 'sourceQuote', 'covered']) && sample.checkpoints.has(row.id) &&
      !seenIds.has(row.id) && row.sourceQuote === sample.checkpoints.get(row.id).sourceQuote &&
      typeof row.covered === 'boolean' && (row.covered ? passage(summary, row.analyzerQuote) : row.analyzerQuote === null),
    'Invalid independent checkpoint ID or evidence');
    seenIds.add(row.id);
  }
  return scoreFindings(findings, sample);
}

function gradeFindings(text, sample, summary) {
  return gradeResolvedFindings(parseFindings(text), sample, summary);
}

const MAX_PASSAGE_LENGTH = 600;
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });

function sentencePassages(line) {
  const segments = [];
  for (const { segment } of sentences.segment(line)) {
    // Keep closing Markdown delimiters with the preceding sentence.
    const closing = segments.length && segment.match(/^[*_~`]+(?:\s+|$)/u);
    if (!closing) {
      segments.push(segment);
      continue;
    }
    segments[segments.length - 1] += closing[0];
    if (segment.length > closing[0].length) segments.push(segment.slice(closing[0].length));
  }
  return segments;
}

function numberedPassages(text, scope, divideShortLines) {
  const passages = [];
  for (const [line] of text.matchAll(/[^\r\n]*(?:\r\n|[\r\n]|$)/gu)) {
    if (!line.trim()) continue;
    const segments = divideShortLines || line.length > MAX_PASSAGE_LENGTH
      ? sentencePassages(line)
      : [line];
    for (const segment of segments) {
      const characters = Array.from(segment);
      for (let start = 0; start < characters.length;) {
        let end = Math.min(start + MAX_PASSAGE_LENGTH, characters.length);
        if (end < characters.length) {
          // Prefer a nearby word boundary while ensuring each step consumes input.
          const minimum = start + Math.floor(MAX_PASSAGE_LENGTH / 2);
          for (let boundary = end; boundary > minimum; boundary--) {
            if (/\s/u.test(characters[boundary - 1])) {
              end = boundary;
              break;
            }
          }
        }
        const quote = characters.slice(start, end).join('');
        if (quote.trim()) passages.push({ id: scope + (passages.length + 1), text: quote });
        start = end;
      }
    }
  }
  return passages;
}

function makeGradingPassages(sourceText, summary) {
  return {
    sourcePassages: numberedPassages(sourceText, 's', false),
    analyzerPassages: numberedPassages(summary, 'a', true),
  };
}

function resolvePassage(passages, id, nullable) {
  if (nullable && id === null) return null;
  checkFindings(passages.has(id), 'Invalid independent evidence passage ID');
  return passages.get(id);
}

function resolveClaimPassage(passages, reference, usedRanges) {
  const whole = typeof reference === 'string';
  checkFindings(whole || exact(reference, ['id', 'start', 'end']), 'Invalid independent claim passage reference');
  const id = whole ? reference : reference.id;
  const characters = Array.from(resolvePassage(passages, id, false));
  const start = whole ? 0 : reference.start;
  const end = whole ? characters.length : reference.end;
  checkFindings(Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
    start >= 0 && start < end && end <= characters.length, 'Invalid independent claim passage range');
  const quote = characters.slice(start, end).join('');
  checkFindings(nonempty(quote), 'Invalid independent claim passage range');

  const ranges = usedRanges.get(id) ?? [];
  checkFindings(!ranges.some(range => start < range.end && range.start < end), 'Repeated independent claim evidence');
  ranges.push({ start, end });
  usedRanges.set(id, ranges);
  return quote;
}

function gradeNumberedFindings(text, sample, summary) {
  const findings = parseFindings(text);
  checkFindingsShape(findings, sample);
  const { sourcePassages, analyzerPassages } = makeGradingPassages(sample.text, summary);
  const source = new Map(sourcePassages.map(({ id, text }) => [id, text]));
  const analyzer = new Map(analyzerPassages.map(({ id, text }) => [id, text]));
  const usedClaimRanges = new Map();
  const claims = findings.claims.map(claim => {
    checkFindings(exact(claim, ['id', 'analyzerPassage', 'verdict', 'sourcePassage']), 'Invalid numbered claim shape');
    return {
      id: claim.id,
      analyzerQuote: resolveClaimPassage(analyzer, claim.analyzerPassage, usedClaimRanges),
      verdict: claim.verdict,
      sourceQuote: resolvePassage(source, claim.sourcePassage, true),
    };
  });
  const checkpoints = findings.checkpoints.map(row => {
    checkFindings(exact(row, ['id', 'analyzerPassage']) && sample.checkpoints.has(row.id), 'Invalid numbered checkpoint ID or shape');
    return {
      id: row.id,
      analyzerQuote: resolvePassage(analyzer, row.analyzerPassage, true),
      sourceQuote: sample.checkpoints.get(row.id).sourceQuote,
      covered: row.analyzerPassage !== null,
    };
  });
  return gradeResolvedFindings({ v: findings.v, claims, checkpoints }, sample, summary);
}

function readClaimInventory(text, summarySha256, analyzerPassages) {
  const inventory = parseUnambiguousJson(text);
  check(exact(inventory, ['v', 'summarySha256', 'analyzerPassagesSha256', 'claims']) && inventory.v === 1 &&
    inventory.summarySha256 === summarySha256 && inventory.analyzerPassagesSha256 === digest(analyzerPassages),
  'Claim inventory does not bind the archived Analyzer output and passage anchors');
  check(Array.isArray(inventory.claims) && inventory.claims.length > 0, 'Claim inventory must contain at least one reviewed claim');
  const allowed = new Set(analyzerPassages.map(passage => passage.id));
  const seen = new Set();
  for (const [index, claim] of inventory.claims.entries()) {
    check(exact(claim, ['id', 'proposition', 'analyzerPassages']) && claim.id === 'c' + (index + 1) &&
      nonempty(claim.proposition), 'Invalid reviewed claim ID or proposition');
    const key = normalizeClaimText(claim.proposition);
    check(key.length > 0 && !seen.has(key), 'Repeated proposition in claim inventory');
    seen.add(key);
    const anchors = claim.analyzerPassages;
    check(Array.isArray(anchors) && anchors.length > 0 && new Set(anchors).size === anchors.length &&
      anchors.every(id => allowed.has(id)), 'Invalid Analyzer evidence in claim inventory');
  }
  return inventory;
}

function gradeReviewedClaims(rows, sample, review, analyzer, describe) {
  const source = new Map(review.sourcePassages.map(({ id, text }) => [id, text]));
  const inventory = new Map(review.claims.map(claim => [claim.id, claim]));
  const grades = new Map();
  for (const row of rows) {
    checkFindings(exact(row, ['id', 'verdict', 'sourcePassage']) && inventory.has(row.id) && !grades.has(row.id) &&
      ['supported', 'silence', 'inaccurate', 'fabricated'].includes(row.verdict), 'Invalid or repeated reviewed claim ID or verdict');
    const sourceQuote = resolvePassage(source, row.sourcePassage, true);
    checkClaimSource(row.verdict, sourceQuote, sample.text);
    const claim = inventory.get(row.id);
    grades.set(row.id, { id: row.id, ...describe(claim),
      analyzerEvidence: claim.analyzerPassages.map(id => ({ ...analyzer.get(id) })), verdict: row.verdict, sourceQuote });
  }
  return grades;
}

function gradeClaimIdFindings(text, sample, review) {
  const findings = parseFindings(text);
  checkFindings(exact(findings, ['v', 'claims', 'checkpoints']) && findings.v === 3 &&
    Array.isArray(findings.claims) && findings.claims.length === review.claims.length &&
    Array.isArray(findings.checkpoints) && findings.checkpoints.length === sample.checkpoints.size,
  'Incomplete claim-ID findings');
  const analyzer = new Map(review.analyzerPassages.map(passage => [passage.id, passage]));
  const grades = gradeReviewedClaims(findings.claims, sample, review, analyzer, claim => ({ proposition: claim.proposition }));

  const coverage = new Map();
  for (const row of findings.checkpoints) {
    checkFindings(exact(row, ['id', 'analyzerPassage']) && sample.checkpoints.has(row.id) && !coverage.has(row.id),
      'Invalid or repeated independent checkpoint ID');
    const analyzerQuote = resolvePassage(analyzer, row.analyzerPassage, true)?.text ?? null;
    coverage.set(row.id, { id: row.id, analyzerQuote,
      sourceQuote: sample.checkpoints.get(row.id).sourceQuote, covered: analyzerQuote !== null });
  }
  return scoreFindings({ v: 3,
    claims: review.claims.map(claim => grades.get(claim.id)),
    checkpoints: [...sample.checkpoints.keys()].map(id => coverage.get(id)),
  }, sample);
}

function uniqueReferences(ids, passages) {
  return Array.isArray(ids) && new Set(ids).size === ids.length && ids.every(id => passages.has(id));
}

function archivedPassageLocations(summary, passages) {
  const locations = new Map();
  let cursor = 0;
  for (const [index, entry] of passages.entries()) {
    const start = summary.indexOf(entry.text, cursor);
    checkFindings(start >= cursor && !summary.slice(cursor, start).trim(), 'Analyzer passage differs from the archived summary');
    cursor = start + entry.text.length;
    locations.set(entry.id, { index, start, end: cursor });
  }
  checkFindings(!summary.slice(cursor).trim(), 'Incomplete archived Analyzer passages');
  return locations;
}

function anchoredClause(clause, evidence, summary, locations) {
  if (evidence.some(entry => passage(entry.text, clause))) return true;
  if (!locations || !nonempty(clause)) return false;
  // Blank lines and whitespace-only segments are omitted from numbered passages.
  // Join only passages whose ranges actually touch in the archived summary.
  let first, previous, heading;
  for (const entry of evidence) {
    const location = locations.get(entry.id);
    if (!previous || location.index !== previous.index + 1 || location.start !== previous.end || entry.heading !== heading) {
      if (previous && summary.slice(first.start, previous.end).includes(clause)) return true;
      first = location;
    }
    previous = location;
    heading = entry.heading;
  }
  return summary.slice(first.start, previous.end).includes(clause);
}

function readScopedClaimInventory(text, summarySha256, analyzerPassages, summary) {
  const inventory = parseFindings(text);
  checkFindings(exact(inventory, ['v', 'summarySha256', 'analyzerPassagesSha256', 'claims']) &&
    inventory.v === 2 && inventory.summarySha256 === summarySha256 &&
    inventory.analyzerPassagesSha256 === digest(analyzerPassages) &&
    Array.isArray(inventory.claims) && inventory.claims.length > 0, 'Invalid scoped claim inventory binding or shape');
  const analyzer = new Map(analyzerPassages.map(entry => [entry.id, entry]));
  const locations = summary === undefined ? undefined : archivedPassageLocations(summary, analyzerPassages);
  const claims = [];
  const reviewRows = [];
  const retainedAssertions = new Set();
  for (const [index, row] of inventory.claims.entries()) {
    checkFindings(exact(row, ['id', 'proposition', 'analyzerPassages', 'governingClause', 'focus', 'scope', 'disposition', 'reason']) &&
      row.id === 'c' + (index + 1) && nonempty(row.proposition) && nonempty(row.reason) &&
      ['retained', 'excluded'].includes(row.disposition) &&
      ['categorical', 'document-silence', 'modal', 'conditional'].includes(row.scope) &&
      uniqueReferences(row.analyzerPassages, analyzer) && row.analyzerPassages.length > 0,
    'Invalid scoped claim ID, review decision or anchors');
    const evidence = row.analyzerPassages.map(id => analyzer.get(id));
    checkFindings(anchoredClause(row.governingClause, evidence, summary, locations) &&
      passage(row.governingClause, row.focus), 'Invalid governing clause or focus');
    reviewRows.push({ ...row, evidence });
    if (row.disposition === 'retained') {
      const key = JSON.stringify([evidence.map(entry => entry.heading), row.scope,
        normalizeClaimText(row.governingClause), normalizeClaimText(row.focus)]);
      checkFindings(!retainedAssertions.has(key), 'Repeated retained assertion');
      retainedAssertions.add(key);
      const { id, analyzerPassages, governingClause, focus, scope } = row;
      claims.push({ id, analyzerPassages, governingClause, focus, scope });
    }
  }
  checkFindings(claims.length > 0, 'No retained scoped claims');
  return { claims, reviewRows };
}

function readCheckpointElements(text, sample) {
  const supplement = parseFindings(text);
  checkFindings(exact(supplement, ['v', 'sampleId', 'sourceSha256', 'checklistSha256', 'checkpoints']) &&
    supplement.v === 1 && supplement.sampleId === sample.id && supplement.sourceSha256 === sample.source.sha256 &&
    supplement.checklistSha256 === sample.checklist.sha256 && Array.isArray(supplement.checkpoints) &&
    supplement.checkpoints.length === sample.checkpoints.size, 'Invalid checkpoint supplement binding or shape');
  const source = new Map(numberedPassages(sample.text, 's', false).map(entry => [entry.id, entry.text]));
  const checkpoints = new Map();
  for (const row of supplement.checkpoints) {
    checkFindings(exact(row, ['id', 'elements']) && sample.checkpoints.has(row.id) && !checkpoints.has(row.id) &&
      Array.isArray(row.elements) && row.elements.length > 0, 'Invalid reviewed checkpoint ID or elements');
    const seen = new Set();
    const parent = sample.checkpoints.get(row.id);
    for (const element of row.elements) {
      const contextual = exact(element, ['id', 'condition', 'sourceQuote', 'sourcePassage']);
      checkFindings((contextual || exact(element, ['id', 'condition', 'sourceQuote'])) &&
        typeof element.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(element.id) && !seen.has(element.id) &&
        nonempty(element.condition), 'Invalid reviewed checkpoint element');
      const anchor = contextual ? resolvePassage(source, element.sourcePassage, false) : parent.sourceQuote;
      checkFindings(passage(anchor, element.sourceQuote), 'Invalid checkpoint element source anchor');
      seen.add(element.id);
    }
    checkpoints.set(row.id, row);
  }
  return [...sample.checkpoints.keys()].map(id => checkpoints.get(id));
}

function gradeCheckpointElements(rows, definitions, analyzer) {
  checkFindings(Array.isArray(rows) && rows.length === definitions.length, 'Incomplete element findings');
  const required = new Map(definitions.map(element => [element.id, element]));
  const results = new Map();
  for (const row of rows) {
    checkFindings(exact(row, ['id', 'status', 'analyzerPassages']) && required.has(row.id) && !results.has(row.id) &&
      ['supported', 'missing', 'contradicted'].includes(row.status) && uniqueReferences(row.analyzerPassages, analyzer) &&
      (row.analyzerPassages.length === 0) === (row.status === 'missing'), 'Invalid checkpoint element verdict or evidence');
    results.set(row.id, { ...required.get(row.id), status: row.status,
      analyzerEvidence: row.analyzerPassages.map(id => ({ ...analyzer.get(id) })) });
  }
  return definitions.map(element => results.get(element.id));
}

function gradeElementFindings(text, sample, review) {
  const findings = parseFindings(text);
  checkFindings(exact(findings, ['v', 'claims', 'checkpoints']) && findings.v === 4 &&
    Array.isArray(findings.claims) && findings.claims.length === review.claims.length &&
    Array.isArray(findings.checkpoints) && findings.checkpoints.length === sample.checkpoints.size,
  'Incomplete scoped claim or checklist findings');
  const analyzer = new Map(review.analyzerPassages.map(entry => [entry.id, entry]));
  const grades = gradeReviewedClaims(findings.claims, sample, review, analyzer,
    ({ governingClause, focus, scope }) => ({ governingClause, focus, scope }));
  const required = new Map(review.checkpointElements.map(row => [row.id, row.elements]));
  const checkpoints = new Map();
  for (const row of findings.checkpoints) {
    checkFindings(exact(row, ['id', 'elements']) && required.has(row.id) && !checkpoints.has(row.id),
      'Invalid or repeated element checkpoint ID');
    const elements = gradeCheckpointElements(row.elements, required.get(row.id), analyzer);
    const statuses = new Set(elements.map(element => element.status));
    let coverage = 'missing';
    if (statuses.has('contradicted')) coverage = 'conflict';
    else if (statuses.has('supported')) coverage = statuses.has('missing') ? 'partial' : 'full';
    const parent = sample.checkpoints.get(row.id);
    checkpoints.set(row.id, { id: row.id, condition: parent.condition, sourceQuote: parent.sourceQuote,
      elements, coverage, covered: coverage === 'full' });
  }
  return scoreFindings({ v: 4, claims: review.claims.map(claim => grades.get(claim.id)),
    checkpoints: [...sample.checkpoints.keys()].map(id => checkpoints.get(id)) }, sample);
}

module.exports = { readChecklist, gradeFindings, makeGradingPassages, gradeNumberedFindings,
  readClaimInventory, gradeClaimIdFindings, readScopedClaimInventory, readCheckpointElements,
  gradeElementFindings, GradingEvidenceError };
