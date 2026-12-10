'use strict';

// The only target is the new, TLS-enabled loopback cluster created by the existing harness.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');
const { withPrivateSessionPostgres } = require('./private-session-connector-db.test');
const { fixture } = require('./private-owner-activation-fixture');
const { main, seal } = require('../release-control/private-owner-activation');
const { hashText } = require('../tools/final-corpus-lib');

const cli = path.resolve(__dirname, '../release-control/private-owner-activation.js');
const run = promisify(execFile);
const writer = 'tos_govuk_owner_activation_writer';
const target = 'production-govuk-owner';
const quote = text => "'" + text.replaceAll("'", "''") + "'";

async function verifyPinnedSessions(lab, active, runtime) {
  const { createConnectorHandler, createReleaseReader } = require('../release-control/private-session-connector');
  const { withPinnedSessionProxy } = require('./private-session-pinned-runtime');
  const reader = createReleaseReader(lab.readerOptions);
  const apiKey = crypto.randomBytes(32).toString('hex');
  const clientPolicyHash = lab.release.config.policy.versions.pipeline;
  const { environment, configHash } = active;
  assert.deepEqual(await reader.readPointer(), [{ environment, generation: 1, config_hash: configHash,
    head_hash: active.headHash, halted: false }]);
  assert.deepEqual(await reader.readRelease(), [{ release: lab.release }]);
  const server = http.createServer(createConnectorHandler({ apiKey, reader }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const connectorOrigin = 'http://127.0.0.1:' + server.address().port;
    await withPinnedSessionProxy({ ...runtime, connectorOrigin, apiKey, environment, clientPolicyHash }, async (session, identity) => {
      console.log('PASS sealed proxy identity ' + JSON.stringify(identity));
      for (const provider of ['anthropic', 'openai']) {
        const { status, body, tokenClaims } = await session({ provider });
        assert.equal(status, 200, JSON.stringify(body));
        assert.deepEqual(body, { configHash });
        const { exp, ...claims } = tokenClaims;
        assert.ok(Number.isSafeInteger(exp) && exp > Date.now());
        assert.deepEqual(claims, { v: 2, environment, configHash, clientPolicyHash, docType: 'other',
          provider, phase: 'retrieval', audience: 'live', sourceHash: null });
        console.log('PASS generation 1 signed retrieval session for ' + provider + ' with config hash ' + configHash);
      }
    });
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

async function exercise(lab, bootstrapMigration, runtime) {
  const bootstrap = fs.readFileSync(bootstrapMigration, 'utf8').replace(/\r\n/g, '\n');
  assert.equal(crypto.createHash('sha1').update('blob ' + Buffer.byteLength(bootstrap) + '\0').update(bootstrap).digest('hex'),
    '58c14f76b1fb7b04392ea41f8f8ca2f58866c0e8', 'expected the pinned 6b818e7 bootstrap migration');
  const { admin, asReader, readerOptions, certFile } = lab;
  const { sign, trust, audit } = fixture();
  const dir = path.dirname(certFile);
  function save(file, content) {
    const name = path.join(dir, file);
    fs.writeFileSync(name, content, { flag: 'wx', mode: 0o600 });
    return name;
  }
  const trustFiles = { ownerPublicKeyFile: save('owner.pub', trust.ownerPublicKey), auditPublicKeyFile: save('audit.pub', trust.auditPublicKey) };
  const sealConfig = save('seal-config.json', JSON.stringify({ ...trustFiles, auditPrivateKeyFile: save('audit.pem', audit.privateKey) }));
  const signed = save('request.json', JSON.stringify(sign()));
  const packet = path.join(dir, 'sealed.json');
  const { packetSha256 } = main(['seal', sealConfig, signed, packet]);
  const bytes = fs.readFileSync(packet, 'utf8');
  assert.equal(packetSha256, hashText(bytes));
  assert.equal(main(['verify', sealConfig, packet]).packetSha256, packetSha256);
  assert.throws(() => main(['seal', sealConfig, signed, packet]), /EEXIST/);

  const { password: readerPassword, ...db } = readerOptions;
  const password = crypto.randomBytes(32).toString('base64url');
  const applyConfig = save('apply-config.json', JSON.stringify({ ...trustFiles,
    db: { ...db, passwordFile: save('writer.pass', password) } }));
  const installer = fs.readFileSync(path.join(__dirname, '../release-control/private-owner-activation.sql'), 'utf8');
  function install(pin) {
    admin('\\set expected_database ' + db.database + '\n\\set expected_installer lab_admin\n\\set packet_sha256 ' + pin + '\n' + installer);
    admin('alter role ' + writer + ' password ' + quote(password));
  }
  // A managed installer's default grants must not give another role access to the packet pin.
  admin('alter default privileges grant update on tables to lab_public_proxy');
  assert.throws(() => install(packetSha256), /unexpected default privileges/);
  admin('alter default privileges revoke update on tables from lab_public_proxy');
  install(packetSha256);
  const apply = () => main(['apply', applyConfig, packet]);
  assert.throws(apply, /RPC failed/, 'old legacy RPC must fail closed');
  admin(bootstrap);
  const state = () => admin("select count(*) from public.learning_active_releases where environment='" + target + "'");
  const receipts = () => admin("select count(*) from public.learning_release_consumptions where environment='" + target + "'");
  assert.equal(state(), '0');
  // The isolated administrator can switch fixture pins. The writer has no such privilege.
  const past = new Date(Date.now() - 86400000);
  const stale = seal(sign({ issuedAt: new Date(past.getTime() - 1000).toISOString(),
    expiresAt: new Date(past.getTime() + 1000).toISOString() }), trust, audit.privateKey, past);
  const staleFile = save('expired.json', stale);
  admin('update tos_govuk_owner_activation.approval set packet_sha256=' + quote(hashText(stale)));
  assert.throws(() => main(['apply', applyConfig, staleFile]), /invalid/);
  assert.equal(state(), '0');
  assert.equal(receipts(), '0');
  admin('update tos_govuk_owner_activation.approval set packet_sha256=' + quote(packetSha256));

  asReader("select tos_govuk_owner_activation.apply('anything')", { denied: true });
  const publicRows = () => admin("select jsonb_agg(to_jsonb(a) order by environment) from public.learning_active_releases a where environment <> '" + target + "'");
  const before = publicRows();
  admin("insert into public.learning_guard(key,value) values('halt','{\"halted\":true}')");
  assert.throws(apply, /halted/);
  admin("delete from public.learning_guard where key='halt'");
  admin("select public.set_learning_release_halt('" + target + "',true)");
  assert.throws(apply, /halted/);
  admin("delete from public.learning_active_releases where environment='" + target + "'");
  assert.equal(receipts(), '0');

  const changed = save('alternate.json', seal(sign(), trust, audit.privateKey));
  assert.throws(() => main(['apply', applyConfig, changed]), /RPC failed/, 'only the preapproved packet is executable');
  const wrongCredential = save('reader-as-writer.json', JSON.stringify({ ...trustFiles,
    db: { ...db, passwordFile: save('reader.pass', readerPassword) } }));
  assert.throws(() => main(['apply', wrongCredential, packet]), /RPC failed/);
  const badTls = save('bad-tls.json', JSON.stringify({ ...trustFiles,
    db: { ...db, passwordFile: path.join(dir, 'writer.pass'), rootCertificate: lab.keyFile } }));
  assert.throws(() => main(['apply', badTls, packet]), /RPC failed/);
  const current = "public.learning_active_releases";
  admin("insert into " + current + "(environment,generation,config_hash,head_hash) select '" + target +
    "',generation,config_hash,head_hash from " + current + " where environment='production'");
  assert.throws(apply, /conflict/);
  assert.equal(receipts(), '0');
  admin("delete from " + current + " where environment='" + target + "'");
  // Real independent psql sessions race for the same immutable authorization and CAS pointer.
  const outputs = await Promise.all([1,2].map(() => run(process.execPath, [cli, 'apply', applyConfig, packet], { windowsHide: true })));
  const results = outputs.map(output => JSON.parse(output.stdout));
  assert.deepEqual(results.map(item => item.status).sort(), ['activated','already-applied']);
  assert.deepEqual(results[0].active, results[1].active);
  assert.equal(apply().status, 'already-applied');
  assert.equal(state(), '1');
  assert.equal(receipts(), '1');
  assert.equal(admin("select count(*) from public.learning_release_events where environment='" + target + "' and generation=1"), '1');
  assert.equal(asReader('select generation from public.learning_active_releases'), '1');
  assert.equal(asReader('select count(config_hash) from public.learning_releases'), '1');
  assert.equal(before, publicRows());
  if (runtime) await verifyPinnedSessions(lab, results[0].active, runtime);
  admin("insert into public.learning_guard(key,value) values('halt','{\"halted\":true}')");
  assert.throws(apply, /RPC failed/);
  admin("delete from public.learning_guard where key='halt'");
  admin("select public.set_learning_release_halt('" + target + "',true)");
  assert.throws(apply, /RPC failed/);
  assert.equal(receipts(), '1');

  for (const relation of ['public.learning_active_releases', 'public.learning_guard', 'tos_govuk_owner_activation.approval']) {
    assert.equal(admin("select has_any_column_privilege('" + writer + "', '" + relation + "', 'INSERT,UPDATE')"), 'f');
  }
  assert.equal(admin("select has_function_privilege('" + writer + "'," +
    "'public.activate_learning_release(text,jsonb,text,jsonb,text,text,bigint,text,jsonb,text)','EXECUTE')"), 'f');
  console.log('PASS pinned native RPC, independent reader/writer logins, verified TLS, packet pin, both halts, conflict and concurrent exact retries');
}

if (require.main === module) {
  const [pgBin, openssl, scratchPath, releaseMigration, bootstrapMigration, ...pinnedArgs] = process.argv.slice(2);
  if (!bootstrapMigration || !path.isAbsolute(bootstrapMigration) || ![0, 4].includes(pinnedArgs.length)) {
    throw Error('Usage: node tests/private-owner-activation-db.integration.js <pg17-bin> <openssl> <scratch> <0006_release_activation.sql> <20261030040050_baseline_bootstrap.sql> [<OCI-archive> <WSL-distro> <WSL-umoci> <WSL-runc>]');
  }
  const [archive, distribution, umoci, runc] = pinnedArgs;
  if (pinnedArgs.length && (!path.isAbsolute(archive) || !distribution || !path.posix.isAbsolute(umoci) || !path.posix.isAbsolute(runc))) {
    throw Error('Expected an absolute archive path, WSL distribution and absolute Linux binary paths');
  }
  const runtime = pinnedArgs.length ? { archive, distribution, umoci, runc } : null;
  withPrivateSessionPostgres({ pgBin, openssl, scratchPath, releaseMigration,
    targetRelease: path.join(__dirname, 'private-owner-activation-release.json') }, lab => exercise(lab, bootstrapMigration, runtime))
    .catch(error => { console.error(error.stack); process.exitCode = 1; });
}
