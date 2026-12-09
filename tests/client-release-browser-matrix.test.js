'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { checkInventory, readAttachment, verifyBrowserMatrix } = require('../tools/offline-client-browser/verify-matrix');

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const names = ['loopback-anthropic', 'loopback-openai', 'registrable-anthropic', 'registrable-openai'];

function inventory() {
  return {
    version: 1, fixtureOnly: true, providerCalls: 0,
    cells: names.map(name => ({ name, file: 'browser-receipt.json', sha256: sha256(name) })),
  };
}

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tos-browser-matrix-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('inventory covers both hosts and both provider formats', () => {
  assert.doesNotThrow(() => checkInventory(inventory()));
  const missing = inventory();
  missing.cells.pop();
  assert.throws(() => checkInventory(missing));

  const duplicate = inventory();
  duplicate.cells[1] = { ...duplicate.cells[0] };
  assert.throws(() => checkInventory(duplicate));

  const unknown = inventory();
  unknown.cells[2].name = 'unknown-anthropic';
  assert.throws(() => checkInventory(unknown));
});

test('matrix must identify itself as an offline fixture with zero provider calls', () => {
  for (const flags of [{ fixtureOnly: false }, { providerCalls: 1 }, { providerCalls: '0' }]) {
    assert.throws(() => checkInventory({ ...inventory(), ...flags }));
  }
});

test('changing receipt bytes after inventory creation invalidates the attachment', async t => {
  const directory = temporaryDirectory(t);
  const file = 'browser-receipt.json';
  const original = '{"fixture":true}\n';
  const descriptor = { file, sha256: sha256(original) };
  fs.writeFileSync(path.join(directory, file), original);
  assert.deepEqual(await readAttachment(directory, descriptor), Buffer.from(original));
  fs.writeFileSync(path.join(directory, file), '{"fixture":true}\r\n');
  await assert.rejects(async () => readAttachment(directory, descriptor), /attachment hash mismatch/i);
});

test('a valid descriptor cannot substitute for missing raw evidence', async t => {
  const directory = temporaryDirectory(t);
  const descriptor = { file: 'browser-receipt.json', sha256: sha256('not on disk') };
  await assert.rejects(async () => readAttachment(directory, descriptor), { code: 'ENOENT' });
});

test('public matrix verifier rejects an incomplete inventory before reading cells', async t => {
  const directory = temporaryDirectory(t);
  const manifest = inventory();
  manifest.cells.pop();
  fs.writeFileSync(path.join(directory, 'matrix-receipt.json'), JSON.stringify(manifest));
  await assert.rejects(async () => verifyBrowserMatrix(directory), error =>
    error.code !== 'ENOENT' && /matrix|inventory|coordinate|cell/i.test(error.message));
});

const capturedMatrix = process.env.TOS_OFFLINE_CLIENT_MATRIX;
if (capturedMatrix) {
  test('observed fixture replay checks all twelve browser outcomes from their saved bytes', () => {
    const checked = verifyBrowserMatrix(capturedMatrix);
    assert.equal(checked.caseCount, 4);
    for (const { observations } of checked.cells) {
      assert.equal(observations.mismatch.sessionStatus, 503);
      assert.equal(observations.match.summaryVisible, true);
      assert.equal(observations.incompleteCritic.verificationWarning, true);
    }
  });

  test('the Critic must use the Analyzer token even when every file digest matches', t => {
    const copy = temporaryDirectory(t);
    fs.cpSync(capturedMatrix, copy, { recursive: true });
    const manifestFile = path.join(copy, 'matrix-receipt.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile));
    const entry = manifest.cells.find(cell => cell.name === 'loopback-openai');
    const cellFile = path.join(copy, entry.name, entry.file);
    const cell = JSON.parse(fs.readFileSync(cellFile));
    const routes = cell.scenarios.match.routes;
    const critic = routes.find(route => route.operation === 'critic');
    const session = routes.find(route => route.path === '/learning/session');
    const matchDir = path.join(copy, entry.name, 'match');
    const criticFile = path.join(matchDir, critic.request.file);
    const request = JSON.parse(fs.readFileSync(criticFile));
    request.releaseToken = JSON.parse(fs.readFileSync(path.join(matchDir, session.response.file))).releaseToken;
    const changedRequest = JSON.stringify(request);
    fs.writeFileSync(criticFile, changedRequest);
    critic.request.sha256 = sha256(changedRequest);
    const changedCell = JSON.stringify(cell);
    fs.writeFileSync(cellFile, changedCell);
    entry.sha256 = sha256(changedCell);
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
    assert.throws(() => verifyBrowserMatrix(copy), /analysis request not bound to the observed session/);
  });
}
