'use strict';

// Start a fresh loopback-only PostgreSQL 17 cluster. Every credential is generated
// per run. Only the legacy release migration and synthetic lab inputs go into it.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');

const ENVIRONMENT = 'production-govuk-owner';
const CONFIG_HASH = 'e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af';
const READER = 'tos_govuk_owner_session_reader';
const LOGIN = 'tos_govuk_owner_connector';
const PUBLIC_HASH = '1'.repeat(64);
const OTHER_HASH = '2'.repeat(64);
const POINTER = Object.freeze({
  environment: ENVIRONMENT,
  generation: 2,
  config_hash: CONFIG_HASH,
  head_hash: '3'.repeat(64),
  halted: false,
});
const DATABASE = 'tos_connector_lab';
const RELEASE_MIGRATION_BLOB = 'c0e30c32b9d4cee36b420c23897e83356150d37d';
const quote = value => "'" + String(value).replaceAll("'", "''") + "'";

function availablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function withPrivateSessionPostgres({ pgBin, openssl, scratchPath, releaseMigration, targetRelease }, callback) {
  for (const input of [pgBin, openssl, scratchPath, releaseMigration, targetRelease]) {
    assert(input && path.isAbsolute(input), 'provide absolute PostgreSQL bin, OpenSSL, scratch, legacy migration, and target release paths');
  }
  const release = JSON.parse(fs.readFileSync(targetRelease, 'utf8')).release;
  assert.equal(release?.configHash, CONFIG_HASH, 'expected the saved target release payload');
  const migration = fs.readFileSync(releaseMigration, 'utf8').replace(/\r\n/g, '\n');
  const migrationBytes = Buffer.from(migration, 'utf8');
  const migrationBlob = crypto.createHash('sha1')
    .update('blob ' + migrationBytes.length + '\0')
    .update(migrationBytes)
    .digest('hex');
  assert.equal(migrationBlob, RELEASE_MIGRATION_BLOB, 'expected the pinned legacy release migration');
  const executable = name => path.join(pgBin, process.platform === 'win32' ? name + '.exe' : name);
  const databaseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG/i.test(key)));
  const adminPassword = crypto.randomBytes(32).toString('base64url');
  const password = crypto.randomBytes(32).toString('base64url');
  const redact = value => String(value || '').replaceAll(adminPassword, '[redacted]').replaceAll(password, '[redacted]');
  function run(file, args, options = {}) {
    const result = spawnSync(file, args, { env: databaseEnv, encoding: 'utf8', timeout: 30000, windowsHide: true, ...options });
    if (result.error) throw result.error;
    return result;
  }
  function expectSuccess(result, label) {
    assert.equal(result.status, 0, label + ' failed: ' + redact(result.stderr || result.stdout));
    return result.stdout.trim();
  }
  for (const binary of ['postgres', 'pg_ctl', 'psql', 'initdb']) {
    assert.match(expectSuccess(run(executable(binary), ['--version']), binary), /\b17\.\d+\b/);
  }

  fs.mkdirSync(scratchPath, { recursive: true });
  const scratch = fs.realpathSync(scratchPath);
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(scratch, 'connector-db-')));
  const data = path.join(directory, 'data');
  const cert = path.join(directory, 'server.crt');
  const key = path.join(directory, 'server.key');
  const pwfile = path.join(directory, 'init.pw');
  let startAttempted = false;
  try {
    expectSuccess(run(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
      '-keyout', key, '-out', cert]), 'generate lab certificate');
    if (process.platform !== 'win32') fs.chmodSync(key, 0o600);
    fs.writeFileSync(pwfile, adminPassword + '\n', { mode: 0o600 });
    try {
      expectSuccess(run(executable('initdb'), ['-D', data, '-U', 'lab_admin', '--auth=scram-sha-256',
        '--pwfile=' + pwfile, '--no-locale', '--encoding=UTF8']), 'initdb');
    } finally {
      fs.unlinkSync(pwfile);
    }
    fs.appendFileSync(path.join(data, 'postgresql.conf'),
      "\nssl=on\nssl_cert_file='../server.crt'\nssl_key_file='../server.key'\nunix_socket_directories=''\n");
    fs.writeFileSync(path.join(data, 'pg_hba.conf'), 'hostssl all all 127.0.0.1/32 scram-sha-256\n');
    const port = await availablePort();
    const startupLog = fs.openSync(path.join(directory, 'startup.log'), 'w');
    try {
      startAttempted = true;
      const result = run(executable('pg_ctl'), ['-D', data, '-l', path.join(directory, 'postgres.log'),
        '-o', '-h 127.0.0.1 -p ' + port, '-w', '-t', '20', 'start'], { stdio: ['ignore', startupLog, startupLog] });
      assert.equal(result.status, 0, 'pg_ctl start failed: ' + redact(fs.readFileSync(path.join(directory, 'startup.log'), 'utf8')));
    } finally {
      fs.closeSync(startupLog);
    }
    Object.assign(databaseEnv, {
      PGHOST: '127.0.0.1', PGPORT: String(port), PGSSLMODE: 'verify-full', PGSSLROOTCERT: cert,
      PGGSSENCMODE: 'disable', PGSSLCERTMODE: 'disable', PGCONNECT_TIMEOUT: '5', PGCLIENTENCODING: 'UTF8',
      PGOPTIONS: '-c statement_timeout=10000 -c lock_timeout=5000',
    });
    function query(statement, { user = 'lab_admin', db = DATABASE, denied = false } = {}) {
      const result = run(executable('psql'), ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-d', db], {
        input: statement,
        env: { ...databaseEnv, PGUSER: user, PGPASSWORD: user === LOGIN ? password : adminPassword },
      });
      if (denied) {
        assert.notEqual(result.status, 0, 'expected permission failure: ' + statement);
        assert.match(redact(result.stderr), /ERROR:\s+42501:.*permission denied/i);
        return;
      }
      return expectSuccess(result, 'lab SQL');
    }
    const identity = JSON.parse(query(
      "select json_build_object('directory',current_setting('data_directory'), 'address',host(inet_server_addr()), " +
      "'port',inet_server_port(), 'ssl',(select ssl from pg_stat_ssl where pid=pg_backend_pid()));", { db: 'postgres' }));
    assert.equal(fs.realpathSync(identity.directory), data);
    assert.equal(identity.address, '127.0.0.1');
    assert.equal(identity.port, port);
    assert.equal(identity.ssl, true);
    query('create database ' + DATABASE + ';', { db: 'postgres' });
    const admin = statement => query(statement);
    const asReader = (statement, options) => query('set role ' + READER + ';\n' + statement, { user: LOGIN, ...options });

    admin(
      'create role ' + READER + ' nologin noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;\n' +
      'create role ' + LOGIN + ' login noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls password ' + quote(password) + ';\n' +
      'grant ' + READER + ' to ' + LOGIN + ' with admin false, inherit false, set true;\n' +
      'create role lab_public_proxy nologin; create role lab_release_owner nologin;\n' +
      'create table public.analyses (domain text, created_at timestamptz);\n' +
      'create table public.site_database (domain text primary key, is_static boolean not null);\n' +
      'create table public.learning_guard (key text primary key, value jsonb, updated_at timestamptz);\n');
    admin(migration + '\n');
    const active = 'public.learning_active_releases';
    const releases = 'public.learning_releases';
    const exactHash = 'config_hash = ' + quote(CONFIG_HASH);
    const exactPair = 'environment = ' + quote(ENVIRONMENT) + ' and ' + exactHash;

    // Model an existing permissive policy which admits other rows. Identical
    // restrictive policies on the private reader must fence that access.
    for (const [table, scope] of [[active, exactPair], [releases, exactHash]]) {
      admin('alter table ' + table + ' owner to lab_release_owner;\n' +
        'create policy lab_existing_reads on ' + table + ' for select to public using (true);\n' +
        'create policy owner_session_read on ' + table + ' for select to ' + READER + ' using (' + scope + ');\n' +
        'create policy owner_session_fence on ' + table + ' as restrictive for select to ' + READER + ' using (' + scope + ');\n');
    }
    admin('grant usage on schema public to ' + READER + ';\n' +
      'grant select(environment,generation,config_hash,head_hash,halted) on ' + active + ' to ' + READER + ';\n' +
      'grant select(config_hash,release) on ' + releases + ' to ' + READER + ';\n' +
      'grant select on ' + active + ', ' + releases + ' to lab_public_proxy;\n' +
      'insert into ' + releases + ' (config_hash,release) values (' + quote(PUBLIC_HASH) + ', ' +
      quote(JSON.stringify({ configHash: PUBLIC_HASH, fixture: 'public release' })) + '), (' +
      quote(OTHER_HASH) + ', ' + quote(JSON.stringify({ configHash: OTHER_HASH, fixture: 'unrelated release' })) + ');\n' +
      'insert into ' + active + ' (environment,generation,config_hash,head_hash) values ' +
      "('production',1," + quote(PUBLIC_HASH) + ',' + quote('4'.repeat(64)) + "), " +
      "('other-preview',1," + quote(OTHER_HASH) + ',' + quote('5'.repeat(64)) + ');\n' +
      "insert into public.analyses (domain) values ('lab.example');\n" +
      'insert into public.learning_release_events (environment,generation,event_hash,event) values ' +
      "('production',1," + quote('6'.repeat(64)) + ",'{}');\n");

    function activateTarget() {
      admin('begin;\ninsert into ' + releases + ' (config_hash,release) values (' + quote(CONFIG_HASH) + ',' +
        quote(JSON.stringify(release)) + ');\ninsert into ' + active + ' (environment,generation,config_hash,head_hash) values (' +
        [quote(ENVIRONMENT), POINTER.generation, quote(CONFIG_HASH), quote(POINTER.head_hash)].join(',') + ');\n' +
        'commit;\n');
    }
    function removeTarget() {
      admin('begin;\ndelete from ' + active + ' where ' + exactHash + ' or environment = ' + quote(ENVIRONMENT) + ';\n' +
        'delete from ' + releases + ' where ' + exactHash + ';\ncommit;\n');
    }
    const readerOptions = { psql: executable('psql'), host: '127.0.0.1', port, database: DATABASE, password, rootCertificate: cert };
    return await callback({
      admin, query, asReader, activateTarget, removeTarget, readerOptions,
      keyFile: key, certFile: cert, pointer: POINTER, release,
    });
  } finally {
    if (startAttempted && run(executable('pg_ctl'), ['-D', data, 'status']).status === 0) {
      expectSuccess(run(executable('pg_ctl'), ['-D', data, '-m', 'fast', '-w', '-t', '20', 'stop']), 'stop lab PostgreSQL');
    }
    assert.equal(path.dirname(directory), scratch);
    assert.equal(fs.realpathSync(directory), directory);
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function verifyHttps({ keyFile, certFile, readerOptions, pointer }, startConnector) {
  const apiKey = crypto.randomBytes(32).toString('base64url');
  const apiKeyFile = path.join(path.dirname(keyFile), 'connector-api-key');
  const passwordFile = path.join(path.dirname(keyFile), 'connector-db-password');
  fs.writeFileSync(apiKeyFile, apiKey + '\n', { mode: 0o600 });
  fs.writeFileSync(passwordFile, readerOptions.password + '\n', { mode: 0o600 });
  const { password, ...db } = readerOptions;
  const listenPort = await availablePort();
  const server = startConnector({
    listenPort, apiKeyFile, tlsKeyFile: keyFile, tlsCertFile: certFile, db: { ...db, passwordFile },
  });
  const route = '/rest/v1/learning_active_releases?select=environment,generation,config_hash,head_hash,halted&environment=eq.' + ENVIRONMENT;
  const headers = { apikey: apiKey, authorization: 'Bearer ' + apiKey };
  const request = ca => new Promise((resolve, reject) => {
    https.get({ hostname: '127.0.0.1', port: listenPort, path: route, headers, ca, rejectUnauthorized: true }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.once('error', reject);
      response.once('end', () => {
        try { resolve({ status: response.statusCode, body: JSON.parse(body) }); }
        catch (error) { reject(error); }
      });
    }).once('error', reject);
  });
  try {
    await once(server, 'listening');
    await assert.rejects(request(), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    assert.deepEqual(await request(fs.readFileSync(certFile)), { status: 200, body: [pointer] });
    console.log('PASS actual HTTPS connector rejects untrusted TLS and returns the exact pointer with verified TLS and credentials');
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

async function verifyReader(lab, createReleaseReader, startConnector) {
  const { admin, query, asReader, activateTarget, readerOptions, pointer, release } = lab;
  const reader = createReleaseReader(readerOptions);
  const active = 'public.learning_active_releases';
  const releases = 'public.learning_releases';
  const readPointer = 'select environment,generation,config_hash,head_hash,halted from ' + active;
  assert.equal(query('select current_user, rolsuper, rolinherit, rolbypassrls from pg_roles where rolname=current_user;', { user: LOGIN }),
    LOGIN + '|f|f|f');
  assert.equal(asReader('select session_user,current_user,rolcanlogin,rolsuper,rolinherit,rolbypassrls,' +
    'row_security_active(' + quote(active) + '),row_security_active(' + quote(releases) + ') from pg_roles where rolname=current_user;'),
  LOGIN + '|' + READER + '|f|f|f|f|t|t');
  query(readPointer + ';', { user: LOGIN, denied: true });
  assert.equal(admin("set role lab_public_proxy;\nselect environment from " + active + " where environment='production';"), 'production');
  assert.equal(asReader(readPointer + ';'), '');
  assert.equal(asReader('select config_hash from ' + releases + ';'), '');
  assert.deepEqual(await reader.readPointer(), []);
  assert.deepEqual(await reader.readRelease(), []);
  console.log('PASS TLS login requires SET ROLE and both exact rows are absent despite existing public data');

  activateTarget();
  admin('insert into ' + active + ' (environment,generation,config_hash,head_hash) values ' +
    "('other-with-target',1," + quote(CONFIG_HASH) + ',' + quote('7'.repeat(64)) + ');');
  assert.equal(admin('select count(*) from ' + active + ';'), '4');
  assert.equal(admin('select count(*) from ' + releases + ';'), '3');
  assert.equal(asReader(readPointer + ';'), [ENVIRONMENT, 2, CONFIG_HASH, pointer.head_hash, 'f'].join('|'));
  assert.equal(asReader('select config_hash from ' + releases + ';'), CONFIG_HASH);
  assert.deepEqual(await reader.readPointer(), [pointer]);
  assert.deepEqual(await reader.readRelease(), [{ release }]);
  console.log('PASS both real connector reads return exactly the target row with mixed rows present');
  if (startConnector) await verifyHttps(lab, startConnector);

  admin('update ' + active + ' set config_hash = ' + quote(OTHER_HASH) + ' where environment = ' + quote(ENVIRONMENT) + ';');
  assert.equal(asReader(readPointer + ';'), '');
  assert.deepEqual(await reader.readPointer(), []);
  assert.deepEqual(await reader.readRelease(), []);
  admin('update ' + active + ' set config_hash = ' + quote(CONFIG_HASH) + ', halted = true where environment = ' + quote(ENVIRONMENT) + ';');
  assert.equal(asReader('select halted from ' + active + ';'), 't');
  assert.deepEqual(await reader.readPointer(), []);
  assert.deepEqual(await reader.readRelease(), []);
  admin('update ' + active + ' set halted = false where environment = ' + quote(ENVIRONMENT) + ';');
  console.log('PASS wrong-hash and halted pointers return no data through the real connector');

  const forbidden = [
    'select created_at from ' + releases,
    'select * from public.analyses',
    'select * from public.learning_release_events',
    'select * from public.learning_release_consumptions',
    "insert into " + releases + " (config_hash,release) values ('" + '8'.repeat(64) + "','{}')",
    'update ' + releases + " set release='{}'",
    'delete from ' + releases,
    "insert into " + active + " (environment) values ('unauthorized-pointer')",
    'update ' + active + ' set halted=true',
    'delete from ' + active,
    'truncate ' + active,
    "select public.set_learning_release_halt('production',true)",
    "select public.prepare_learning_release('{}','{}')",
    "select public.activate_learning_release('production','{}','{}','{}','x','{}',0,null,'{}','{}')",
  ];
  for (const statement of forbidden) asReader(statement + ';', { denied: true });
  assert.equal(admin('select count(*) from ' + active + ';'), '4');
  assert.equal(admin('select count(*) from ' + releases + ';'), '3');
  assert.deepEqual(await reader.readPointer(), [pointer]);
  console.log('PASS both tables deny writes, other relations and columns deny reads, and activation functions deny execution');

  const unavailable = /Private release read failed/;
  const invalidTrust = createReleaseReader({ ...readerOptions, rootCertificate: lab.keyFile });
  await assert.rejects(invalidTrust.readPointer(), unavailable);
  await assert.rejects(invalidTrust.readRelease(), unavailable);
  admin('alter role ' + LOGIN + ' bypassrls;');
  await assert.rejects(reader.readPointer(), unavailable);
  await assert.rejects(reader.readRelease(), unavailable);
  admin('alter role ' + LOGIN + ' nobypassrls;');
  admin('alter table ' + releases + ' disable row level security;');
  await assert.rejects(reader.readPointer(), unavailable);
  await assert.rejects(reader.readRelease(), unavailable);
  admin('alter table ' + releases + ' enable row level security;');
  assert.deepEqual(await reader.readPointer(), [pointer]);
  console.log('PASS both connector reads reject invalid TLS trust, a bypass-RLS login, or an unfenced table');

  lab.removeTarget();
  assert.deepEqual(await reader.readPointer(), []);
  assert.deepEqual(await reader.readRelease(), []);
  console.log('PASS both reads observe target removal on fresh authenticated connections');
}

if (require.main === module) {
  const [pgBin, openssl, scratchPath, releaseMigration, targetRelease, connectorPath, ...extra] = process.argv.slice(2);
  if (!targetRelease || extra.length) {
    throw new Error('usage: node tests/private-session-connector-db.test.js <pg-bin-directory> <openssl> <scratch-directory> <0006_release_activation.sql> <saved-target-release.json> [connector-module]');
  }
  const { createReleaseReader, startConnector } = require(connectorPath || '../release-control/private-session-connector');
  withPrivateSessionPostgres({ pgBin, openssl, scratchPath, releaseMigration, targetRelease }, lab => verifyReader(lab, createReleaseReader, startConnector))
    .catch(error => { console.error(error.stack); process.exitCode = 1; });
}

module.exports = { withPrivateSessionPostgres, verifyReader };
