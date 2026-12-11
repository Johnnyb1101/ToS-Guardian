'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { canonicalJson, digest, hashText } = require('../tools/final-corpus-lib');
const { seal, verifyPacket } = require('../release-control/private-owner-activation');
const { fixture, keys } = require('./private-owner-activation-fixture');

test('verifies the owner bootstrap and binds the complete native event and packet', () => {
  const { sign, audit, trust, now } = fixture();
  const request = sign();
  const bytes = seal(request, trust, audit.privateKey, now);
  const { event, packetSha256 } = verifyPacket(bytes, trust, now);
  assert.equal(packetSha256, hashText(bytes));
  assert.equal(event.body.authorizationHash, digest(request.authorization));
  assert.equal(event.body.kind, 'release-bootstrapped');
  assert.equal(event.body.generation, 1);
  assert.equal(event.body.configHash, request.release.configHash);
  assert.equal(event.publicKey, audit.publicKey.trim());
  assert.throws(() => verifyPacket(bytes + '\n', trust, now), /Noncanonical/);
  assert.throws(() => verifyPacket(bytes, { ...trust, ownerPublicKey: keys().publicKey }, now), /owner signature/);
  assert.throws(() => verifyPacket(bytes, { ...trust, auditPublicKey: keys().publicKey }, now), /audit event/);
  assert.throws(() => verifyPacket(bytes, trust, new Date(now.getTime() - 1)), /future/);
  const packet = JSON.parse(bytes);
  event.signature = request.authorization.signature;
  assert.throws(() => verifyPacket(canonicalJson({ ...packet, event: canonicalJson(event) }), trust, now), /audit signature/);
  event.body.environment = 'production';
  assert.throws(() => verifyPacket(canonicalJson({ ...packet, event: canonicalJson(event) }), trust, now), /audit event/);
});

test('refuses signed changes to destination, initial state, action, configuration and lifetime', () => {
  const { sign, audit, trust, now } = fixture();
  for (const fields of [{ environment: 'production' }, { expectedGeneration: 1 }, { expectedConfigHash: 'a'.repeat(64) },
    { expectedHeadHash: 'b'.repeat(64) }, { kind: 'release-activation' }, { action: 'rollback' },
    { authorizationId: 'x' }, { configHash: 'd'.repeat(64) }, { arbitrary: true },
    { issuedAt: new Date(now.getTime() + 1).toISOString() }, { expiresAt: now.toISOString() },
    { expiresAt: new Date(now.getTime() + 86400000).toISOString() }]) {
    assert.throws(() => seal(sign(fields), trust, audit.privateKey, now), undefined, JSON.stringify(fields));
  }
  const substituted = sign();
  substituted.release.config.policy.cache.shared = 'enabled';
  assert.throws(() => seal(substituted, trust, audit.privateKey, now), /configuration/);
  for (const changes of [{ expectedGeneration: 1 }, { expectedConfigHash: 'a'.repeat(64) }, { auditPublicKey: audit.publicKey }]) {
    assert.throws(() => seal({ ...sign(), ...changes }, trust, audit.privateKey, now));
  }
});

test('refuses unsigned, cross-purpose, self-trusted or nonindependent keys', () => {
  const { sign, audit, owner, trust, now } = fixture();
  const unsigned = sign();
  delete unsigned.authorization.signature;
  assert.throws(() => seal(unsigned, trust, audit.privateKey, now), /authorization/);
  assert.throws(() => seal(sign({}, 'tos-guardian.release-activation.v2\n'), trust, audit.privateKey, now), /owner signature/);
  assert.throws(() => seal(sign(), { ...trust, auditPublicKey: owner.publicKey }, owner.privateKey, now), /Independent/);
  assert.throws(() => seal(sign(), trust, owner.privateKey, now), /Audit signer/);
  assert.throws(() => seal(sign(), { ...trust, ownerPublicKey: owner.privateKey }, audit.privateKey, now), /public key/);
});
