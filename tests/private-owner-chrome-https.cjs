'use strict';

// Fixture-only TLS hosts and certificate stores inside a disposable Windows Sandbox.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { guestPolicy, withChrome } = require('./private-owner-chrome-policy.cjs');
const { policyForOwner } = require('../release-control/owner-chrome-helper/export-policy.cjs');
const { until } = require('./private-owner-chrome-harness.cjs');

const host = 'owner-route.test';
const sibling = 'sibling.owner-route.test';
const productionHost = 'tos-guardian-proxy-production.up.railway.app';

function guestCertificates(script, env) {
  const guard = '$ErrorActionPreference="Stop"; if ([Security.Principal.WindowsIdentity]::GetCurrent().Name -notmatch "\\\\WDAGUtilityAccount$") { exit 71 }; ';
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', guard + script],
    { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30_000, windowsHide: true });
  if (r.status !== 0) throw new Error('Guest test certificate operation failed (' + (r.error?.code || r.status) + '): ' + r.stderr.slice(0,500));
}

async function main() {
  assert.equal(process.platform, 'win32');
  assert.equal(process.env.USERNAME?.toLowerCase(), 'wdagutilityaccount');
  const [mode, chrome, ...extra] = process.argv.slice(2);
  assert.ok(mode === '--windows-sandbox' && chrome && path.isAbsolute(chrome) && !extra.length);
  guestPolicy('check');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-https-'));
  const env = { TOS_TEST_PFX: path.join(root, 'server.pfx'), TOS_TEST_CERT_IDS: path.join(root, 'ids.txt'),
    TOS_TEST_PFX_PASS: randomBytes(24).toString('hex') };
  const credential = randomBytes(32).toString('base64url');
  const matches = new Map();
  const servers = [];
  let installed = false;
  try {
    guestCertificates([
      '$ca=New-SelfSignedCertificate -Type Custom -Subject "CN=ToS Disposable Lab CA" -KeyUsage CertSign -CertStoreLocation Cert:\\CurrentUser\\My -TextExtension @("2.5.29.19={critical}{text}ca=1&pathlength=0")',
      'Set-Content -LiteralPath $env:TOS_TEST_CERT_IDS -Value $ca.Thumbprint -Encoding Ascii',
      '$leaf=New-SelfSignedCertificate -DnsName @("owner-route.test","sibling.owner-route.test") -Signer $ca -KeyExportPolicy Exportable -CertStoreLocation Cert:\\CurrentUser\\My',
      'Add-Content -LiteralPath $env:TOS_TEST_CERT_IDS -Value $leaf.Thumbprint -Encoding Ascii',
      '$trust=[Security.Cryptography.X509Certificates.X509Store]::new("Root","LocalMachine")',
      '$trust.Open("ReadWrite"); try {$trust.Add($ca)} finally {$trust.Close()}',
      '$pw=ConvertTo-SecureString $env:TOS_TEST_PFX_PASS -AsPlainText -Force',
      'Export-PfxCertificate -Cert $leaf -FilePath $env:TOS_TEST_PFX -Password $pw | Out-Null',
    ].join('\n'), env);
    function record(req, res) {
      const name = new URL(req.url, 'https://' + host).searchParams.get('case');
      if (name) matches.set(name, req.headers['x-tos-owner-session'] === credential);
      res.writeHead(200, { 'content-type':'text/plain', 'cache-control':'no-store' }).end('Local TLS fixture');
    }
    async function listen(server, port) {
      servers.push(server);
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      return server.address().port;
    }
    const options = { pfx: fs.readFileSync(env.TOS_TEST_PFX), passphrase: env.TOS_TEST_PFX_PASS };
    await listen(https.createServer(options, record), 443);
    const otherPort = await listen(https.createServer(options, record), 0);
    const deny = http.createServer((_,res) => res.writeHead(403).end());
    deny.on('connect', (_, socket) => socket.destroy());
    const denyPort = await listen(deny, 0);
    const policy = policyForOwner(credential, new Date(Date.now() + 5 * 60_000).toISOString());
    assert.deepEqual(policy[0].patterns, ['https://.' + productionHost + ':443/learning/session']);
    policy[0].patterns[0] = policy[0].patterns[0].replace(productionHost, host);
    guestPolicy('install', JSON.stringify(policy));
    installed = true;
    await withChrome(chrome, path.join(root, 'profile'), denyPort, async cdp => {
      for (const [name, url, expected] of [
        ['exact', 'https://' + host + '/learning/session', true],
        ['sibling', 'https://' + sibling + '/learning/session', false],
        ['other-port', 'https://' + host + ':' + otherPort + '/learning/session', false],
        ['path-prefix', 'https://' + host + '/learning/session-extra', true],
        ['other-path', 'https://' + host + '/other', false],
      ]) {
        const { targetId } = await cdp('Target.createTarget', { url: url + '?case=' + name });
        await until(() => matches.has(name), 'verified TLS request ' + name);
        assert.equal(matches.get(name), expected, name);
        await cdp('Target.closeTarget', { targetId });
      }
    }, [host, sibling]);
    console.log('PASS Chrome verified TLS and matched exact DNS host, default port 443 and path prefix. Sibling host and alternate port excluded.');
  } finally {
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    try {
      if (installed) guestPolicy('remove');
    } finally {
      if (fs.existsSync(env.TOS_TEST_CERT_IDS)) {
        guestCertificates([
          '$ids=@(Get-Content -LiteralPath $env:TOS_TEST_CERT_IDS)',
          'foreach($id in $ids) { if($id -notmatch "^[A-F0-9]{40}$"){throw "Invalid guest test certificate ID"} }',
          'if ($ids.Length) { $anchor=Join-Path Cert:\\LocalMachine\\Root $ids[0]; if(Test-Path -LiteralPath $anchor){Remove-Item -LiteralPath $anchor} }',
          'foreach($id in $ids) { $cert=Join-Path Cert:\\CurrentUser\\My $id; if(Test-Path -LiteralPath $cert){Remove-Item -LiteralPath $cert -DeleteKey} }',
        ].join('\n'), env);
      }
      assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir()));
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    }
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
