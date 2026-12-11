'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const { addAbortSignal } = require('node:stream');

const OWNER_HEADER = 'x-tos-owner-session';
const SESSION_PATH = '/learning/session';
const OWNER_EXTENSION_ORIGIN = 'chrome-extension://dhpdilfffnlnjfpnpnngnonodjnaafeo';
const CLIENT_POLICY_HASH = '512d03a28ab4dd534c72c88907f36c57452bc0be7562820006580b882837c1d4';
const CONFIG_HASH = 'e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af';
const MAX_OWNER_LIFETIME_MS = 15 * 60_000;
const OWNER_UPLOAD_TIMEOUT_MS = 10_000;
const OWNER_UPSTREAM_TIMEOUT_MS = 10_000;
const MAX_SESSION_REQUEST_BYTES = 1024;
const MAX_SESSION_RESPONSE_BYTES = 16 * 1024;
const PUBLIC_GATEWAY_ORIGIN = 'http://tos-guardian-owner-session-gatew.railway.internal:8080';
const ORDINARY_HOST = 'tos-guardian-proxy.railway.internal';
const PRIVATE_HOST = 'tos-guardian-private-session.railway.internal';
const HOP_HEADERS = [
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
];

function loopback(host) {
  return host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

function upstreamOrigin(value, host, { loopbackTestOnly, privateMeshHttp }) {
  const origin = typeof value === 'string' ? URL.parse(value) : null;
  const protocol = loopbackTestOnly || privateMeshHttp ? 'http:' : 'https:';
  if (!origin || (value !== origin.origin && value !== origin.origin + '/') ||
      origin.protocol !== protocol || (loopbackTestOnly ? !loopback(origin.hostname) : origin.hostname !== host)) {
    return null;
  }
  return origin;
}

function sessionCredential(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value) ||
      Buffer.from(value, 'base64url').toString('base64url') !== value) {
    return null;
  }
  return crypto.createHash('sha256').update(value).digest();
}

function expiryTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return null;
  const expires = Date.parse(value);
  if (!Number.isFinite(expires) || expires > Date.now() + MAX_OWNER_LIFETIME_MS ||
      ![value, value.replace(/Z$/, '.000Z')].includes(new Date(expires).toISOString())) {
    return null;
  }
  return expires;
}

function configureOwnerRoute({ ownerExpiresAt, privateOrigin, loopbackTestExtensionOrigin }, ordinary, transport, readCredential) {
  const expires = expiryTime(ownerExpiresAt);
  if (expires === null) return { state: 'invalid' };
  if (Date.now() >= expires) return { state: 'expired' };
  const origin = upstreamOrigin(privateOrigin, PRIVATE_HOST, transport);
  if (!origin || ordinary.origin === origin.origin) return { state: 'invalid' };

  if (loopbackTestExtensionOrigin !== undefined && (!transport.loopbackTestOnly ||
      typeof loopbackTestExtensionOrigin !== 'string' || !/^chrome-extension:\/\/[a-p]{32}$/.test(loopbackTestExtensionOrigin))) {
    return { state: 'invalid' };
  }
  const expectedCredential = sessionCredential(readCredential());
  if (!expectedCredential) return { state: 'invalid' };
  return { state: 'active', origin, expectedCredential, expires, allowedExtensionOrigin: loopbackTestExtensionOrigin || OWNER_EXTENSION_ORIGIN };
}

function listedHeaders(value) {
  return (value || '').toLowerCase().split(',').map(name => name.trim());
}

function forwardHeaders(headers) {
  const deny = new Set([...HOP_HEADERS, ...listedHeaders(headers.connection), OWNER_HEADER, 'host']);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !deny.has(name)));
}

function sendJson(res, status, data) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

function upstreamRequest(origin, options, onResponse) {
  const transport = origin.protocol === 'https:' ? https : http;
  return transport.request(origin, { ...options, rejectUnauthorized: true }, onResponse);
}

function forwardOrdinary(req, res, origin, atPublicEdge) {
  const headers = forwardHeaders(req.headers);
  if (atPublicEdge) {
    // Express trusts one proxy. Retain the edge's client address for the rate limiter.
    const edgeClient = req.headers['x-forwarded-for']?.split(',').at(-1).trim();
    headers['x-forwarded-for'] = net.isIP(edgeClient || '') ? edgeClient : req.socket.remoteAddress;
    if (req.headers.host) headers.host = req.headers.host;
  }
  const transferEncoding = req.headers['transfer-encoding'];
  if (transferEncoding && transferEncoding.toLowerCase() !== 'chunked') {
    req.resume();
    return sendJson(res, 400, { error: 'unsupported_transfer_encoding' });
  }
  if (transferEncoding || (req.headers['content-length'] > 0 && !headers['content-length'])) {
    headers['transfer-encoding'] = 'chunked';
  }
  // The receiving HTTP server processes 100-continue before issuing the request event.
  if (headers.expect?.toLowerCase() === '100-continue') delete headers.expect;

  function unavailable() {
    if (res.headersSent) res.destroy();
    else sendJson(res, 502, { error: 'ordinary_upstream_unavailable' });
  }
  const upstream = upstreamRequest(origin, { method: req.method, path: req.url, headers }, response => {
    response.on('error', unavailable);
    res.writeHead(response.statusCode, response.statusMessage, forwardHeaders(response.headers));
    response.pipe(res);
  });
  if (atPublicEdge) {
    // Bound DNS/TCP setup; live ordinary responses may stream for much longer.
    const timer = setTimeout(() => upstream.destroy(new Error('Ordinary upstream connection timed out')), 10_000);
    timer.unref();
    const connected = () => clearTimeout(timer);
    upstream.once('socket', socket => {
      if (socket.connecting) socket.once('connect', connected);
      else connected();
    });
    upstream.once('close', connected);
  }
  upstream.on('error', unavailable);
  req.on('error', error => upstream.destroy(error));
  res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
  req.pipe(upstream);
}

async function readLimited(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function requestSession(res, origin, data, ownerHeaders) {
  const body = JSON.stringify(data);
  return new Promise((resolve, reject) => {
    const upstream = upstreamRequest(origin, {
      method: 'POST', path: SESSION_PATH,
      headers: { ...ownerHeaders, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'accept': 'application/json' },
      signal: AbortSignal.timeout(OWNER_UPSTREAM_TIMEOUT_MS),
    }, resolve);
    upstream.on('error', reject);
    res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
    upstream.end(body);
  });
}

function rejectOwner(req, res, status, error) {
  req.resume();
  sendJson(res, status, { error });
}

async function handleOwner(req, res, { state, origin, expectedCredential, expires, allowedExtensionOrigin }) {
  if (state === 'invalid') return rejectOwner(req, res, 503, 'private_session_unavailable');
  const credentials = req.headersDistinct[OWNER_HEADER];
  if (state === 'expired' || Date.now() >= expires || credentials?.length !== 1 || !crypto.timingSafeEqual(expectedCredential,
      crypto.createHash('sha256').update(credentials[0]).digest())) {
    return rejectOwner(req, res, 401, 'invalid_owner_session');
  }
  return relaySession(req, res, origin, allowedExtensionOrigin, expires);
}

async function relaySession(req, res, origin, allowedExtensionOrigin, expires, ownerHeaders) {
  const reject = (status, error) => rejectOwner(req, res, status, error);
  const origins = req.headersDistinct.origin;
  if (req.method !== 'POST' || req.url !== SESSION_PATH || origins?.length !== 1 || origins[0] !== allowedExtensionOrigin) {
    return reject(403, 'owner_session_out_of_scope');
  }
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '') ||
      req.headers['content-encoding'] !== undefined ||
      (req.headers['transfer-encoding'] && req.headers['transfer-encoding'].toLowerCase() !== 'chunked')) {
    return reject(415, 'unsupported_owner_session_content');
  }
  if (req.headers['content-length'] > MAX_SESSION_REQUEST_BYTES) return reject(413, 'owner_session_request_too_large');

  const upload = addAbortSignal(AbortSignal.timeout(OWNER_UPLOAD_TIMEOUT_MS), req);
  const text = await readLimited(upload, MAX_SESSION_REQUEST_BYTES);
  if (text === null) return reject(413, 'owner_session_request_too_large');
  const data = parseJson(text);
  if (!data || !['anthropic', 'openai'].includes(data.provider) ||
      data.clientPolicyHash !== CLIENT_POLICY_HASH || Object.keys(data).length !== 2) {
    return reject(400, 'invalid_owner_session_request');
  }
  if (ownerHeaders && req.trailersDistinct?.[OWNER_HEADER]) return reject(401, 'invalid_owner_session');
  if (Date.now() >= expires) return reject(401, 'invalid_owner_session');

  let payload;
  try {
    const response = await requestSession(res, origin, { provider: data.provider, clientPolicyHash: CLIENT_POLICY_HASH }, ownerHeaders);
    if (response.statusCode !== 200) {
      response.destroy();
      if (ownerHeaders && response.statusCode === 401) return sendJson(res, 401, { error: 'invalid_owner_session' });
      return sendJson(res, response.statusCode === 503 ? 503 : 502, { error: 'private_session_unavailable' });
    }
    const received = await readLimited(response, MAX_SESSION_RESPONSE_BYTES);
    if (received === null) response.destroy();
    else payload = parseJson(received);
  } catch {
    return sendJson(res, 502, { error: 'private_session_unavailable' });
  }

  if (payload?.configHash !== CONFIG_HASH || typeof payload.releaseToken !== 'string' || !payload.releaseToken.trim()) {
    return sendJson(res, 502, { error: 'invalid_private_session' });
  }
  if (Date.now() >= expires) return reject(401, 'invalid_owner_session');
  sendJson(res, 200, { configHash: CONFIG_HASH, releaseToken: payload.releaseToken });
}

function buildGateway(config, readCredential) {
  const transport = { loopbackTestOnly: config.loopbackTestOnly === true, privateMeshHttp: config.privateMeshHttp === true };
  const ordinary = upstreamOrigin(config.ordinaryOrigin, ORDINARY_HOST, transport);
  if (!ordinary) throw new Error('Invalid ordinary gateway upstream');
  const owner = configureOwnerRoute(config, ordinary, transport, readCredential);

  const server = createRoutingServer(ordinary, (req, res) => handleOwner(req, res, owner), false);
  return { server, ownerState: owner.state };
}

function createRoutingServer(ordinary, markedRequest, atPublicEdge) {
  const server = http.createServer({
    maxHeaderSize: 16 * 1024,
  }, (req, res) => {
    if (req.headersDistinct[OWNER_HEADER] || listedHeaders(req.headers.trailer).includes(OWNER_HEADER) ||
        (atPublicEdge && listedHeaders(req.headers.connection).includes(OWNER_HEADER))) {
      markedRequest(req, res).catch(() => {
        sendJson(res, 400, { error: 'invalid_owner_session_request' });
      });
    } else if (/^\/(?![\/\\])/.test(req.url) && !req.url.includes('#')) {
      forwardOrdinary(req, res, ordinary, atPublicEdge);
    } else {
      req.resume();
      sendJson(res, 400, { error: 'invalid_request_target' });
    }
  });

  // A header count cap can hide a marker after many small headers. The byte cap still applies.
  server.maxHeadersCount = 0;
  return server;
}

// The public listener runs separately from both analyzers. Only the fixed gateway
// receives the marker and decides whether the credential is still authorized.
function createPublicSessionIngress({ ordinaryOrigin, gatewayOrigin = PUBLIC_GATEWAY_ORIGIN, loopbackTestOnly = false }) {
  let ordinary, gateway;
  if (loopbackTestOnly === true) {
    ordinary = upstreamOrigin(ordinaryOrigin, null, { loopbackTestOnly: true });
    gateway = upstreamOrigin(gatewayOrigin, null, { loopbackTestOnly: true });
    if (ordinary?.port === gateway?.port) throw new Error('Ingress needs distinct loopback upstreams');
  } else {
    if (['http://127.0.0.1:3000', 'http://tos-guardian-ordinary-proxy.railway.internal:3000'].includes(ordinaryOrigin)) {
      ordinary = new URL(ordinaryOrigin);
    }
    if (gatewayOrigin === PUBLIC_GATEWAY_ORIGIN) gateway = new URL(gatewayOrigin);
  }
  if (!ordinary || !gateway) throw new Error('Invalid public ingress upstreams');

  return createRoutingServer(ordinary, async (req, res) => {
    const values = req.headersDistinct[OWNER_HEADER];
    const hop = listedHeaders(req.headers.connection);
    if (hop.includes(OWNER_HEADER) || hop.includes('origin') || listedHeaders(req.headers.trailer).includes(OWNER_HEADER) ||
        values?.length !== 1 || !sessionCredential(values[0])) {
      return rejectOwner(req, res, 401, 'invalid_owner_session');
    }
    const headers = { [OWNER_HEADER]: values[0], origin: OWNER_EXTENSION_ORIGIN };
    return relaySession(req, res, gateway, OWNER_EXTENSION_ORIGIN, Infinity, headers);
  }, true);
}

function createOwnerGateway(config) {
  return buildGateway(config, () => config.ownerCredential).server;
}

function readAbsolute(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !fs.statSync(file).isFile()) {
    throw new Error('Expected an absolute file path');
  }
  return fs.readFileSync(file, 'utf8');
}

function readOwnerCredential(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0')) return null;
  try {
    const info = fs.statSync(file);
    if (!info.isFile() || info.size > 45) return null;
    return fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '');
  } catch (error) {
    if (typeof error.code === 'string' && typeof error.syscall === 'string') return null;
    throw error;
  }
}

function startOwnerGateway({
  listenHost = '127.0.0.1', listenPort, behindTlsTerminator = false,
  ownerCredentialFile, ownerExpiresAt, ordinaryOrigin, privateOrigin, privateMeshHttp = false,
}, onOwnerDisabled) {
  if (!net.isIP(listenHost) || (!loopback(listenHost) && behindTlsTerminator !== true) ||
      !Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
    throw new Error('Invalid listener address');
  }
  const { server, ownerState } = buildGateway({ ownerExpiresAt, ordinaryOrigin, privateOrigin, privateMeshHttp },
    () => readOwnerCredential(ownerCredentialFile));
  if (ownerState !== 'active') onOwnerDisabled?.(ownerState);
  return server.listen(listenPort, listenHost);
}

if (require.main === module) {
  try {
    const config = JSON.parse(readAbsolute(process.argv[2]));
    startOwnerGateway(config, state => {
      console.warn(state === 'expired' ? 'Owner session route disabled because the owner window expired.'
        : 'Owner session route disabled because its private configuration is invalid or unavailable.');
    }).on('error', () => {
      console.error('Owner session gateway listener failed');
      process.exitCode = 1;
    });
  } catch {
    console.error('Owner session gateway could not start. Check its local configuration and mounted credential file.');
    process.exitCode = 1;
  }
}

module.exports = { createOwnerGateway, startOwnerGateway, createPublicSessionIngress };
