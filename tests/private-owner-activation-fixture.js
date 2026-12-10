'use strict';

const crypto = require('node:crypto');
const { canonicalJson } = require('../tools/final-corpus-lib');
const { release } = require('./private-owner-activation-release.json');

function keys() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

function fixture(now = new Date()) {
  const owner = keys();
  const audit = keys();
  const payload = {
    v: 2, kind: 'baseline-bootstrap', action: 'activate', environment: 'production-govuk-owner',
    configHash: release.configHash, expectedGeneration: 0, expectedConfigHash: null, expectedHeadHash: null,
    authorizationId: crypto.randomBytes(24).toString('hex'),
    issuedAt: new Date(now.getTime() - 60000).toISOString(), expiresAt: new Date(now.getTime() + 3600000).toISOString(),
  };
  function sign(changes = {}, domain = 'tos-guardian.baseline-bootstrap.v2\n') {
    const body = { ...payload, ...changes };
    const signature = crypto.sign(null, Buffer.from(domain + canonicalJson(body)), owner.privateKey).toString('base64');
    return { release: structuredClone(release), authorization: { payload: body, signature }, expectedGeneration: 0, expectedConfigHash: null };
  }
  return { owner, audit, sign, now, trust: { ownerPublicKey: owner.publicKey, auditPublicKey: audit.publicKey } };
}
module.exports = { fixture, keys };
