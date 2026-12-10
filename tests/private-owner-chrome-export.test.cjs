'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { policyForOwner } = require('../release-control/owner-chrome-helper/export-policy.cjs');

const exporter = path.resolve(__dirname, '../release-control/owner-chrome-helper/export-policy.cjs');
const credential = Buffer.alloc(32, 17).toString('base64url');
const expiry = () => new Date(Date.now() + 10 * 60_000).toISOString();
const productionPattern = 'https://.tos-guardian-proxy-production.up.railway.app:443/learning/session';

function permissions(target, isDirectory, protectedTarget) {
  if (process.platform !== 'win32') {
    fs.chmodSync(target, isDirectory ? (protectedTarget ? 0o700 : 0o755) : (protectedTarget ? 0o600 : 0o644));
    return;
  }
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$target = $env:TOS_OWNER_CHROME_TEST_ACL_PATH',
    isDirectory ? '$acl = [IO.Directory]::GetAccessControl($target)' : '$acl = [IO.File]::GetAccessControl($target)',
    '$acl.SetAccessRuleProtection($true, $false)',
    '$sidType = [System.Security.Principal.SecurityIdentifier]',
    'foreach ($oldRule in $acl.GetAccessRules($true, $false, $sidType)) { $acl.RemoveAccessRuleAll($oldRule) }',
    '$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$acl.SetOwner($me)',
    '$inherit = if ($env:TOS_OWNER_CHROME_TEST_IS_DIR -eq "yes") { "ContainerInherit, ObjectInherit" } else { "None" }',
    '$ownerRule = [System.Security.AccessControl.FileSystemAccessRule]::new($me, "FullControl", $inherit, "None", "Allow")',
    '$acl.AddAccessRule($ownerRule)',
    'if ($env:TOS_OWNER_CHROME_TEST_IS_PROTECTED -eq "no") {',
    '  $users = [System.Security.Principal.SecurityIdentifier]::new("S-1-5-32-545")',
    '  $allowRead = [System.Security.AccessControl.FileSystemAccessRule]::new($users, "ReadAndExecute", $inherit, "None", "Allow")',
    '  $acl.AddAccessRule($allowRead)',
    '}',
    isDirectory ? '[IO.Directory]::SetAccessControl($target, $acl)' : '[IO.File]::SetAccessControl($target, $acl)',
  ].join('\r\n');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    encoding: 'utf8',
    env: {
      ...process.env,
      TOS_OWNER_CHROME_TEST_ACL_PATH: target,
      TOS_OWNER_CHROME_TEST_IS_DIR: isDirectory ? 'yes' : 'no',
      TOS_OWNER_CHROME_TEST_IS_PROTECTED: protectedTarget ? 'yes' : 'no',
    },
  });
  assert.equal(result.status, 0, result.stderr);
}

function fixture(t) {
  const temporaryParent = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(temporaryParent, 'chrome-owner-export-test-'));
  const temporary = fs.realpathSync(directory);
  assert.equal(path.dirname(temporary), temporaryParent);
  assert.match(path.basename(temporary), /^chrome-owner-export-test-[a-z0-9]+$/i);
  t.after(() => fs.rmSync(temporary, { force: true, recursive: true, maxRetries: 5, retryDelay: 300 }));
  permissions(directory, true, true);
  const input = path.join(directory, 'fixture-credential');
  fs.writeFileSync(input, credential + '\r\n', { flag: 'wx', mode: 0o600 });
  permissions(input, false, true);
  return { directory, input };
}

function run(input, options, stdio) {
  return spawnSync(process.execPath, [exporter, '--credential-file', input, '--expires-at', expiry(), ...options],
    { windowsHide: true, encoding: 'utf8', stdio });
}

function matchesPolicy(value) {
  const parsed = JSON.parse(value);
  assert.equal(parsed.length, 1);
  assert.deepEqual(parsed[0].patterns, [productionPattern]);
  assert.equal(parsed[0].headers.length, 1);
  assert.equal(parsed[0].headers[0].name, 'X-ToS-Owner-Session');
  assert.ok(parsed[0].headers[0].value === credential);
  return true;
}

test('exports one HTTPS rule with leading-dot exact host and explicit port 443', () => {
  assert.ok(matchesPolicy(JSON.stringify(policyForOwner(credential, expiry()))));
});

test('requires canonical UTC expiry within fifteen minutes and canonical 32-byte base64url', () => {
  for (const expiresAt of [new Date(0).toISOString(), new Date(Date.now() + 16 * 60_000).toISOString(),
    expiry().replace('Z', '+00:00'), '2026-13-10T00:00:00Z']) {
    assert.throws(() => policyForOwner(credential, expiresAt), /ISO UTC timestamp/);
  }
  for (const value of [credential + '=', credential.slice(0, -1), credential.slice(0, -1) + 'R',
    credential.slice(0, -1) + '+', ' ' + credential]) {
    assert.throws(() => policyForOwner(value, expiry()), /canonical, 32-byte/);
  }
});

test('permits explicit stdout pipes and refuses stdout redirected to a file', t => {
  const { directory, input } = fixture(t);
  const piped = run(input, ['--stdout']);
  assert.equal(piped.status, 0, piped.stderr);
  assert.ok(matchesPolicy(piped.stdout));
  const destination = path.join(directory, 'redirected');
  const fd = fs.openSync(destination, 'wx');
  try {
    const redirected = run(input, ['--stdout'], ['ignore', fd, 'pipe']);
    assert.equal(redirected.status, 1);
    assert.match(redirected.stderr, /requires a pipe/);
  } finally {
    fs.closeSync(fd);
  }
  assert.equal(fs.statSync(destination).size, 0);
});

test('writes exclusively to a protected directory and preserves an existing file', t => {
  const { directory, input } = fixture(t);
  const output = path.join(directory, 'policy.json');
  const created = run(input, ['--output-file', output]);
  assert.equal(created.status, 0, created.stderr);
  assert.equal(created.stdout, '');
  assert.ok(matchesPolicy(fs.readFileSync(output, 'utf8')));
  if (process.platform !== 'win32') assert.equal(fs.statSync(output).mode & 0o777, 0o600);
  const previous = fs.readFileSync(output, 'utf8');
  const repeated = run(input, ['--output-file', output]);
  assert.equal(repeated.status, 1);
  assert.match(repeated.stderr, /EEXIST/);
  assert.ok(previous === fs.readFileSync(output, 'utf8'));
});

test('refuses insecure input and output permissions without emitting or writing the policy', t => {
  const { directory, input } = fixture(t);
  const insecure = path.join(directory, 'insecure');
  fs.mkdirSync(insecure);
  permissions(insecure, true, false);
  const output = path.join(insecure, 'policy.json');
  const refusedFile = run(input, ['--output-file', output]);
  assert.equal(refusedFile.status, 1);
  assert.match(refusedFile.stderr, /protected directory/);
  assert.equal(fs.existsSync(output), false);
  permissions(input, false, false);
  const refusedInput = run(input, ['--stdout']);
  assert.equal(refusedInput.status, 1);
  assert.match(refusedInput.stderr, /protected file/);
  assert.equal(refusedInput.stdout, '');
});

test('rejects UTF-8-invalid high bytes that would become valid under ASCII decoding', t => {
  const { input } = fixture(t);
  const invalid = Buffer.from(credential, 'utf8');
  invalid[0] |= 0x80;
  fs.writeFileSync(input, invalid);
  const result = run(input, ['--stdout']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /canonical, 32-byte/);
  assert.equal(result.stdout, '');
});

test('rejects credential input with hard links', t => {
  const { directory, input } = fixture(t);
  fs.linkSync(input, path.join(directory, 'hardlinked-credential'));
  const result = run(input, ['--stdout']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /without links/);
  assert.equal(result.stdout, '');
});
