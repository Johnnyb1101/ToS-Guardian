'use strict';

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

function gradeResolvedFindings(findings, sample, summary) {
  checkFindingsShape(findings, sample);
  const seenQuotes = new Set();
  let accurate = 0, materialClaims = 0, fabrications = 0, covered = 0;
  for (const [index, claim] of findings.claims.entries()) {
    checkFindings(exact(claim, ['id', 'analyzerQuote', 'verdict', 'sourceQuote']) && claim.id === 'c' + (index + 1) &&
      passage(summary, claim.analyzerQuote) && ['supported', 'silence', 'inaccurate', 'fabricated'].includes(claim.verdict),
    'Invalid independent claim ID, quote or verdict');
    // Normalization catches quote-equivalent duplicates. Semantic paraphrases require grader judgment.
    const key = claim.analyzerQuote.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ').replace(/[.!?]+$/u, '');
    checkFindings(!seenQuotes.has(key), 'Repeated independent claim');
    seenQuotes.add(key);
    const validSource = passage(sample.text, claim.sourceQuote);
    checkFindings(claim.verdict === 'silence' ? claim.sourceQuote === null :
      validSource || (claim.verdict === 'fabricated' && claim.sourceQuote === null), 'Invalid independent claim source evidence');
    if (claim.verdict !== 'silence') materialClaims++;
    if (claim.verdict === 'supported') accurate++;
    if (claim.verdict === 'fabricated') fabrications++;
  }
  const seenIds = new Set();
  for (const row of findings.checkpoints) {
    checkFindings(exact(row, ['id', 'analyzerQuote', 'sourceQuote', 'covered']) && sample.checkpoints.has(row.id) &&
      !seenIds.has(row.id) && row.sourceQuote === sample.checkpoints.get(row.id).sourceQuote &&
      typeof row.covered === 'boolean' && (row.covered ? passage(summary, row.analyzerQuote) : row.analyzerQuote === null),
    'Invalid independent checkpoint ID or evidence');
    seenIds.add(row.id);
    if (row.covered) covered++;
  }
  return { accuracy: materialClaims ? accurate / materialClaims : 0, completeness: covered / sample.checkpoints.size,
    fabrications, findings };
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

module.exports = { readChecklist, gradeFindings, makeGradingPassages, gradeNumberedFindings, GradingEvidenceError };
