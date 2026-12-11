'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  EVIDENCE_ELEMENT_FORMAT, independentRequest, validateQualityRequest,
} = require('../tools/maintenance-prompt-quality-provider');

const call = {
  provider: 'openai', stage: 'independent', model: 'gpt-6-luna',
  findingsFormat: 'claim-ids', reasoningEffort: 'low', citationFormat: EVIDENCE_ELEMENT_FORMAT,
  pricing: { maxOutputTokens: 8000 }, checkpointIds: ['policy', 'method'],
  review: {
    sourcePassages: [{ id: 's1', text: 'The opt-out applies to customers. Contact the privacy team.' }],
    analyzerPassages: [
      { id: 'a1', heading: 'OPT-OUT RIGHTS', text: 'Customers can opt out.' },
      { id: 'a2', heading: 'HOW TO OPT OUT RIGHT NOW', text: 'Email the privacy team.' },
    ],
    claims: [{
      id: 'c8', analyzerPassages: ['a1'], scope: 'modal',
      governingClause: 'Customers can opt out.', focus: 'can opt out',
    }],
    checkpointElements: [
      { id: 'policy', elements: [{ id: 'e1', condition: 'Eligible people can opt out.', sourceQuote: 'The opt-out applies to customers.' }] },
      { id: 'method', elements: [
        { id: 'e1', condition: 'Identify eligible customers.', sourceQuote: 'The opt-out applies to customers.' },
        { id: 'e2', condition: 'Contact the privacy team.', sourceQuote: 'Contact the privacy team.' },
      ] },
    ],
  },
};

const buildRequest = settings => independentRequest(settings.model, 8000, 'Grade.', 'Source.', 'Rubric.',
  'Summary.', 'Checklist.', settings);

test('reviewed evidence requests send governing clauses and advertise v4 strict findings', () => {
  const request = buildRequest(call);
  assert.doesNotThrow(() => validateQualityRequest(request, call));
  const body = JSON.parse(request.body);
  const user = JSON.parse(body.messages[1].content);
  assert.deepEqual(user, { ...call.review, rubric: 'Rubric.', checklist: 'Checklist.' });
  assert.match(body.messages[0].content, /full Analyzer passages and heading context/);
  assert.match(body.messages[0].content, /contradictory wording in the same scope, including under other headings/);

  const responseFormat = body.response_format;
  assert.equal(responseFormat.type, 'json_schema');
  assert.equal(responseFormat.json_schema.strict, true);
  const { schema } = responseFormat.json_schema;
  assert.equal(schema.properties.v.const, 4);
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.$defs.claimId.enum, ['c8']);
  assert.deepEqual(schema.$defs.sourceId.enum, ['s1']);
  assert.deepEqual(schema.$defs.analyzerId.enum, ['a1', 'a2']);
  assert.deepEqual(schema.$defs.checkpointId.enum, ['policy', 'method']);
  assert.deepEqual(schema.$defs.elementId.enum, ['e1', 'e2']);
  const checkpoint = schema.properties.checkpoints.items;
  assert.deepEqual(checkpoint.required, ['id', 'elements']);
  assert.equal(checkpoint.additionalProperties, false);
  const element = checkpoint.properties.elements.items;
  assert.deepEqual(element.required, ['id', 'status', 'analyzerPassages']);
  assert.equal(element.additionalProperties, false);
  assert.deepEqual(element.properties.status.enum, ['supported', 'missing', 'contradicted']);
  assert.deepEqual(element.properties.analyzerPassages, { type: 'array', items: { $ref: '#/$defs/analyzerId' } });

  schema.$defs.analyzerId.enum.push('s1');
  assert.throws(() => validateQualityRequest({ ...request, body: JSON.stringify(body) }, call),
    /Unexpected evaluation request/);
});

test('reviewed evidence schemas reject missing checkpoints and repeated sibling elements', () => {
  const [policy, method] = call.review.checkpointElements;
  const duplicateElement = { ...method, elements: [method.elements[0], method.elements[0]] };
  for (const checkpointElements of [[policy], [policy, policy], [policy, duplicateElement]]) {
    const settings = { ...call, review: { ...call.review, checkpointElements } };
    assert.throws(() => buildRequest(settings), /requires verified element IDs for each checkpoint/);
  }
});
