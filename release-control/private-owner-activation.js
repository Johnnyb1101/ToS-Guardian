'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { canonicalJson, digest, hashText } = require('../tools/final-corpus-lib');
const { checkRelease, verifySignature } = require('../tools/sites-lib');

const ENVIRONMENT = 'production-govuk-owner';
const CONFIG_HASH = 'e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af';
const LOGIN = 'tos_govuk_owner_activation_writer';
const OWNER_DOMAIN = 'tos-guardian.baseline-bootstrap.v2\n';
const AUDIT_DOMAIN = 'tos-guardian.release-event.v2\n';
const MAX_BYTES = 64 * 1024;

function exact(object, fields, label) {
  if (!object || Array.isArray(object) || typeof object !== 'object' ||
      Object.keys(object).length !== fields.length || !fields.every(key => Object.hasOwn(object, key))) {
    throw Error('Invalid ' + label + ' fields');
  }
}

function publicKey(pem) {
  if (typeof pem !== 'string' || !pem.trim().startsWith('-----BEGIN PUBLIC KEY-----')) throw Error('An Ed25519 public key is required');
  const key = crypto.createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw Error('An Ed25519 public key is required');
  return key.export({ type: 'spki', format: 'pem' }).trim();
}

function verify(key, message, signature, label) {
  if (typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature) ||
      Buffer.from(signature, 'base64').toString('base64') !== signature ||
      !verifySignature(key, message, signature)) {
    throw Error('Invalid ' + label + ' signature');
  }
}

function timestamp(value) {
  const date = new Date(value);
  if (typeof value !== 'string' || !Number.isFinite(date.getTime()) || date.toISOString() !== value) throw Error('Expected UTC ISO timestamp');
  return date.getTime();
}

function verifyRequest(request, trust, at) {
  exact(request, ['release', 'authorization', 'expectedGeneration', 'expectedConfigHash'], 'signed request');
  const { release, authorization } = request;
  exact(release, ['v', 'configHash', 'config'], 'release');
  if (!checkRelease(release, CONFIG_HASH).valid) {
    throw Error('Release differs from the pinned private configuration');
  }
  exact(authorization, ['payload', 'signature'], 'authorization');
  const p = authorization.payload;
  exact(p, ['v', 'kind', 'authorizationId', 'action', 'environment', 'configHash', 'expectedGeneration',
    'expectedConfigHash', 'expectedHeadHash', 'issuedAt', 'expiresAt'], 'bootstrap');
  if (p.v !== 2 || p.kind !== 'baseline-bootstrap' || p.action !== 'activate' || p.environment !== ENVIRONMENT ||
      p.configHash !== CONFIG_HASH || typeof p.authorizationId !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(p.authorizationId) ||
      p.expectedGeneration !== 0 || p.expectedConfigHash !== null || p.expectedHeadHash !== null ||
      request.expectedGeneration !== 0 || request.expectedConfigHash !== null) {
    throw Error('Expected generation-zero bootstrap for the pinned private release');
  }
  const issued = timestamp(p.issuedAt);
  const expires = timestamp(p.expiresAt);
  if (!Number.isFinite(at) || at < issued || at >= expires || expires - issued > 86400000) throw Error('Outside bootstrap lifetime');
  const owner = publicKey(trust.ownerPublicKey);
  const audit = publicKey(trust.auditPublicKey);
  if (owner === audit) throw Error('Independent owner and audit keys required');
  verify(owner, OWNER_DOMAIN + canonicalJson(p), authorization.signature, 'owner');
  return audit;
}

function eventBody(authorization, createdAt) {
  return {
    v: 2, kind: 'release-bootstrapped', environment: ENVIRONMENT, generation: 1,
    previousConfigHash: null, configHash: CONFIG_HASH, prevHash: null,
    authorizationId: authorization.payload.authorizationId, authorizationHash: digest(authorization), createdAt,
  };
}

function seal(request, trust, auditPrivateKey, now = new Date()) {
  const audit = verifyRequest(request, trust, now.getTime());
  const privateKey = crypto.createPrivateKey(auditPrivateKey);
  const derived = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).trim();
  if (derived !== audit) throw Error('Audit signer differs from installation trust');
  const body = eventBody(request.authorization, now.toISOString());
  const hash = digest(body);
  const event = { body, hash, signature: crypto.sign(null, Buffer.from(AUDIT_DOMAIN + hash), privateKey).toString('base64'), publicKey: audit };
  return canonicalJson({
    authorization: canonicalJson(request.authorization), config: canonicalJson({ v: 2, config: request.release.config }),
    event: canonicalJson(event), eventBody: canonicalJson(body),
  });
}

function verifyPacket(bytes, trust, now = new Date()) {
  if (typeof bytes !== 'string' || Buffer.byteLength(bytes) > MAX_BYTES) throw Error('Invalid packet size');
  const packet = JSON.parse(bytes);
  exact(packet, ['authorization', 'config', 'event', 'eventBody'], 'packet');
  if (canonicalJson(packet) !== bytes) throw Error('Noncanonical packet');
  const parsed = {};
  for (const field of Object.keys(packet)) {
    parsed[field] = JSON.parse(packet[field]);
    if (canonicalJson(parsed[field]) !== packet[field]) throw Error('Noncanonical packet member');
  }
  const { authorization, config, event } = parsed;
  exact(config, ['v', 'config'], 'config');
  exact(event, ['body', 'publicKey', 'hash', 'signature'], 'audit event');
  const created = timestamp(event.body?.createdAt);
  if (created > now.getTime() || !Number.isFinite(now.getTime())) throw Error('Audit event is in the future');
  // Verify at sealing time. The native transaction enforces its own clock for every first write.
  // This lets an exact retry retrieve a previous receipt after authorization expiry.
  const audit = verifyRequest({ release: { ...config, configHash: CONFIG_HASH }, authorization,
    expectedGeneration: 0, expectedConfigHash: null }, trust, created);
  if (canonicalJson(eventBody(authorization, event.body.createdAt)) !== packet.eventBody ||
      canonicalJson(event.body) !== packet.eventBody || event.publicKey !== audit || digest(event.body) !== event.hash) {
    throw Error('Invalid audit event binding');
  }
  verify(audit, AUDIT_DOMAIN + event.hash, event.signature, 'audit');
  return { event, packetSha256: hashText(bytes) };
}

function absoluteFile(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !fs.statSync(file).isFile()) throw Error('Expected an absolute file path');
  return file;
}

function read(file) {
  absoluteFile(file);
  if (fs.statSync(file).size > MAX_BYTES) throw Error('Input exceeds size limit');
  return fs.readFileSync(file, 'utf8');
}

function readTrust(config) {
  return { ownerPublicKey: read(config.ownerPublicKeyFile), auditPublicKey: read(config.auditPublicKeyFile) };
}

function apply(bytes, trust, db) {
  const { event, packetSha256 } = verifyPacket(bytes, trust);
  const psql = absoluteFile(db.psql);
  const cert = absoluteFile(db.rootCertificate);
  const password = read(db.passwordFile).replace(/\r?\n$/, '');
  if (!password || /[\r\n\0]/.test(password) || typeof db.host !== 'string' ||
      !(net.isIP(db.host) || /^[a-z0-9][a-z0-9.-]*$/i.test(db.host)) ||
      !Number.isInteger(db.port) || db.port < 1 || db.port > 65535 ||
      typeof db.database !== 'string' || !/^[a-zA-Z0-9_]+$/.test(db.database)) throw Error('Invalid writer configuration');
  const env = {
    PGHOST: db.host, PGPORT: String(db.port), PGDATABASE: db.database, PGUSER: LOGIN, PGPASSWORD: password,
    PGSSLMODE: 'verify-full', PGSSLROOTCERT: cert, PGSSLMINPROTOCOLVERSION: 'TLSv1.2', PGCONNECT_TIMEOUT: '5',
    PGGSSENCMODE: 'disable', PGSSLCERTMODE: 'disable', PGCLIENTENCODING: 'UTF8',
    PGOPTIONS: '-c search_path=pg_catalog -c statement_timeout=15000 -c lock_timeout=8000',
  };
  for (const key of ['SystemRoot', 'WINDIR', 'TMP', 'TEMP']) if (process.env[key]) env[key] = process.env[key];
  const hex = Buffer.from(bytes).toString('hex');
  const sql = "select tos_govuk_owner_activation.apply(convert_from(decode('" + hex + "','hex'),'UTF8'));\n";
  const result = spawnSync(psql, ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1'], {
    input: sql, env, encoding: 'utf8', timeout: 22000, maxBuffer: MAX_BYTES, windowsHide: true,
  });
  if (result.error || result.status !== 0) throw Error('Private activation RPC failed. Retry only with the identical sealed packet.');
  const receipt = JSON.parse(result.stdout);
  if (!['activated', 'already-applied'].includes(receipt?.status)) {
    const status = ['invalid','halted','conflict'].includes(receipt?.status) ? receipt.status : 'unexpected response';
    throw Error('Private activation refused (' + status + ')');
  }
  const active = { environment: ENVIRONMENT, generation: 1, configHash: CONFIG_HASH, headHash: event.hash, halted: false };
  if (receipt.configHash !== CONFIG_HASH || canonicalJson(receipt.active) !== canonicalJson(active) ||
      canonicalJson(receipt.event) !== canonicalJson(event)) throw Error('Private activation receipt differs from verified packet');
  return { status: receipt.status, active, packetSha256 };
}

function main(args) {
  const [command, configFile, input, output] = args;
  if (!['seal', 'verify', 'apply'].includes(command) || args.length !== (command === 'seal' ? 4 : 3)) {
    throw Error('Usage: seal <trust-config> <signed-request> <new-packet> | verify <trust-config> <packet> | apply <writer-config> <packet> (absolute paths)');
  }
  const config = JSON.parse(read(configFile));
  const trust = readTrust(config);
  if (command === 'seal') {
    if (!path.isAbsolute(output)) throw Error('Expected an absolute output file');
    const bytes = seal(JSON.parse(read(input)), trust, read(config.auditPrivateKeyFile));
    const { packetSha256 } = verifyPacket(bytes, trust);
    fs.writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 });
    return { status: 'sealed', environment: ENVIRONMENT, configHash: CONFIG_HASH, packetSha256 };
  }
  const bytes = read(input);
  if (command === 'apply') return apply(bytes, trust, config.db);
  const { packetSha256, event } = verifyPacket(bytes, trust);
  return { status: 'verified', event: event.body, packetSha256 };
}

if (require.main === module) {
  try { console.log(JSON.stringify(main(process.argv.slice(2)))); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { main, seal, verifyPacket, apply };
