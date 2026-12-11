'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const run = promisify(execFile);
const ENVIRONMENT = 'production-govuk-owner';
const CONFIG_HASH = 'e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af';
const LOGIN = 'tos_govuk_owner_connector';
const READER = 'tos_govuk_owner_session_reader';
const POINTER_COLUMNS = 'environment,generation,config_hash,head_hash,halted';

const activePointer = `from public.learning_active_releases
  where environment = '${ENVIRONMENT}' and config_hash = '${CONFIG_HASH}' and not halted`;
const pointerQuery = `select ${POINTER_COLUMNS} ${activePointer}`;
const releaseQuery = `select release from public.learning_releases where config_hash = '${CONFIG_HASH}'
  and exists (select 1 ${activePointer})`;

function absoluteFile(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !fs.statSync(file).isFile()) {
    throw new Error('Expected an absolute file path');
  }
  return file;
}

function validPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function createReleaseReader({ psql, host, port, database, password, rootCertificate }) {
  absoluteFile(psql);
  absoluteFile(rootCertificate);
  if (typeof host !== 'string' || !(net.isIP(host) || /^[a-z0-9][a-z0-9.-]*$/i.test(host)) ||
      !validPort(port) || typeof database !== 'string' || !/^[a-zA-Z0-9_]+$/.test(database)) {
    throw new Error('Invalid PostgreSQL destination');
  }
  if (typeof password !== 'string' || !password || password.includes('\0')) throw new Error('Database password required');
  const env = {
    PGHOST: host, PGPORT: String(port), PGDATABASE: database, PGUSER: LOGIN, PGPASSWORD: password,
    PGSSLMODE: 'verify-full', PGSSLROOTCERT: rootCertificate, PGSSLMINPROTOCOLVERSION: 'TLSv1.2',
    PGGSSENCMODE: 'disable', PGSSLCERTMODE: 'disable', PGCONNECT_TIMEOUT: '5', PGCLIENTENCODING: 'UTF8',
    PGOPTIONS: '-c search_path=pg_catalog -c row_security=on -c statement_timeout=5000 -c lock_timeout=2500',
  };
  for (const name of ['SystemRoot', 'WINDIR', 'TMP', 'TEMP']) {
    if (process.env[name]) env[name] = process.env[name];
  }

  async function read(query) {
    // All SQL comes from the two fixed queries above. The login must explicitly assume the NOLOGIN reader.
    const sql = `begin read only;
      set local role ${READER};
      do $identity$ begin
        if session_user <> '${LOGIN}' or current_user <> '${READER}' or
           not exists (select 1 from pg_roles where rolname = session_user and rolcanlogin
             and not (rolsuper or rolbypassrls or rolinherit or rolcreaterole or rolcreatedb or rolreplication)) or
           not exists (select 1 from pg_roles where rolname = current_user
             and not (rolcanlogin or rolsuper or rolbypassrls or rolinherit or rolcreaterole or rolcreatedb or rolreplication)) or
           not row_security_active('public.learning_active_releases'::regclass) or
           not row_security_active('public.learning_releases'::regclass) then
          raise exception 'Restricted release reader required';
        end if;
      end $identity$;
      select coalesce(json_agg(rows), '[]'::json) from (${query}) as rows;
      commit;`;
    try {
      const { stdout } = await run(psql, ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], {
        env, encoding: 'utf8', timeout: 12000, maxBuffer: 1024 * 1024, windowsHide: true,
      });
      const rows = JSON.parse(stdout);
      if (!Array.isArray(rows) || rows.length > 1) throw new Error('Unexpected result');
      return rows;
    } catch {
      // A psql failure can include connection details. Keep them out of HTTP responses and logs.
      throw new Error('Private release read failed');
    }
  }
  return Object.freeze({ readPointer: () => read(pointerQuery), readRelease: () => read(releaseQuery) });
}

function requestedRead(url) {
  const split = url.indexOf('?');
  if (split < 0 || url.includes('#')) return null;
  const route = url.slice(0, split);
  const params = new URLSearchParams(url.slice(split + 1));
  if (params.size !== 2) return null;
  if (route === '/rest/v1/learning_active_releases' &&
      params.get('select') === POINTER_COLUMNS && params.get('environment') === 'eq.' + ENVIRONMENT) {
    return 'readPointer';
  }
  if (route === '/rest/v1/learning_releases' &&
      params.get('select') === 'release' && params.get('config_hash') === 'eq.' + CONFIG_HASH) {
    return 'readRelease';
  }
  return null;
}

function createConnectorHandler({ apiKey, reader }) {
  if (typeof apiKey !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(apiKey)) throw new Error('Connector credential required');
  if (typeof reader?.readPointer !== 'function' || typeof reader.readRelease !== 'function') throw new Error('Release reader required');
  const digest = value => crypto.createHash('sha256').update(value).digest();
  const expected = digest(apiKey);
  const matches = value => typeof value === 'string' && crypto.timingSafeEqual(expected, digest(value));
  let inFlight = 0;

  return async function handle(req, res) {
    function send(status, body) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    }

    const keys = req.headersDistinct.apikey;
    const bearers = req.headersDistinct.authorization;
    if (keys?.length !== 1 || bearers?.length !== 1 || !matches(keys[0]) ||
        !bearers[0].startsWith('Bearer ') || !matches(bearers[0].slice(7))) {
      return send(401, { error: 'unauthorized' });
    }
    if (req.method !== 'GET') return send(405, { error: 'method_not_allowed' });
    if (req.headers['transfer-encoding'] !== undefined ||
        (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') ||
        (req.headers['accept-profile'] !== undefined && req.headers['accept-profile'] !== 'public') ||
        req.headers['content-profile'] !== undefined) {
      return send(400, { error: 'unsupported_request' });
    }
    const operation = requestedRead(req.url);
    if (!operation) return send(404, { error: 'unsupported_read' });
    if (inFlight >= 4) return send(503, { error: 'reader_busy' });
    inFlight++;
    try {
      send(200, await reader[operation]());
    } catch {
      send(503, { error: 'reader_unavailable' });
    } finally {
      inFlight--;
    }
  };
}

function privateListenAddress(host) {
  if (net.isIPv4(host)) {
    const [first, second] = host.split('.').map(Number);
    return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168);
  }
  return net.isIPv6(host) && (host === '::1' || /^f[cd]/i.test(host));
}

function startConnector(config) {
  const { listenHost = '127.0.0.1', listenPort, db } = config;
  if (!privateListenAddress(listenHost) || !validPort(listenPort)) throw new Error('Invalid listener address');
  const readSecret = file => fs.readFileSync(absoluteFile(file), 'utf8').replace(/\r?\n$/, '');
  const reader = createReleaseReader({ ...db, password: readSecret(db.passwordFile) });
  const handler = createConnectorHandler({ apiKey: readSecret(config.apiKeyFile), reader });
  const server = https.createServer({
    key: fs.readFileSync(absoluteFile(config.tlsKeyFile)), cert: fs.readFileSync(absoluteFile(config.tlsCertFile)),
    minVersion: 'TLSv1.2', requestTimeout: 15000, headersTimeout: 10000, maxHeaderSize: 8192,
  }, handler);
  return server.listen(listenPort, listenHost);
}

if (require.main === module) {
  try {
    const config = JSON.parse(fs.readFileSync(absoluteFile(process.argv[2]), 'utf8'));
    startConnector(config).on('error', () => { console.error('Private connector listener failed'); process.exitCode = 1; });
  } catch {
    console.error('Private connector could not start. Check its local configuration and mounted files.');
    process.exitCode = 1;
  }
}

module.exports = { createConnectorHandler, createReleaseReader, startConnector };
