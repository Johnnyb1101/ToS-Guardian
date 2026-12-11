'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { once } = require('node:events');
const { withPrivateSessionPostgres, verifyReader } = require('./private-session-connector-db.test');
const { withPinnedSessionProxy } = require('./private-session-pinned-runtime');
const { createConnectorHandler, createReleaseReader } = require('../release-control/private-session-connector');

const clientPolicyHash = '512d03a28ab4dd534c72c88907f36c57452bc0be7562820006580b882837c1d4';
const configHash = 'e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af';

async function verifySession(lab, runtime) {
  const apiKey = crypto.randomBytes(32).toString('hex');
  const reader = createReleaseReader(lab.readerOptions);
  const server = http.createServer(createConnectorHandler({ apiKey, reader }));
  const environment = lab.pointer.environment;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const connectorOrigin = `http://127.0.0.1:${server.address().port}`;
    await withPinnedSessionProxy({ connectorOrigin, apiKey, environment, clientPolicyHash, ...runtime }, async (session, identity) => {
      console.log('PASS sealed proxy boot ' + JSON.stringify(identity));
      assert.equal(lab.release.configHash, configHash);
      const missing = { status: 503, body: { error: 'release_unavailable' }, tokenClaims: null };
      assert.deepEqual(await session({ provider: 'anthropic' }), missing);
      console.log('PASS pinned POST /learning/session returns HTTP 503 with no target pointer');

      lab.activateTarget();
      for (const provider of ['anthropic', 'openai']) {
        const { status, body, tokenClaims } = await session({ provider });
        assert.equal(status, 200, JSON.stringify(body));
        assert.deepEqual(body, { configHash });
        const { exp, ...claims } = tokenClaims;
        assert.ok(Number.isSafeInteger(exp));
        assert.deepEqual(claims, { v: 2, environment, configHash, clientPolicyHash, docType: 'other',
          provider, phase: 'retrieval', audience: 'live', sourceHash: null });
        console.log(`PASS pinned POST /learning/session returns HTTP 200 for ${provider} with exact config hash ${configHash} and a verified session token`);
      }
      assert.deepEqual(await session({ provider: 'anthropic', policyHash: 'a'.repeat(64) }),
        { status: 400, body: { error: 'incompatible_client_policy' }, tokenClaims: null });
      console.log('PASS pinned POST /learning/session returns HTTP 400 for a mismatching client policy');

      lab.removeTarget();
      assert.deepEqual(await session({ provider: 'anthropic' }), missing);
      console.log('PASS pinned POST /learning/session returns HTTP 503 after target removal');
    });
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

const [pgBin, openssl, scratchPath, releaseMigration, targetRelease, archive, distribution, umoci, runc, ...extra] = process.argv.slice(2);
if (!runc || extra.length) {
  throw new Error('usage: node tests/private-session-pinned.integration.js <pg-bin> <openssl> <scratch-directory> <release-migration> <target-release> <OCI-archive> <WSL-distro> <WSL-umoci> <WSL-runc>');
}
withPrivateSessionPostgres({ pgBin, openssl, scratchPath, releaseMigration, targetRelease }, async lab => {
  await verifyReader(lab, createReleaseReader);
  await verifySession(lab, { archive, distribution, umoci, runc });
}).catch(error => { console.error(error.stack); process.exitCode = 1; });
