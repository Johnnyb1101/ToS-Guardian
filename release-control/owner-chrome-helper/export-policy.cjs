'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { Socket } = require('node:net');
const path = require('node:path');

const maxLifetimeMs = 15 * 60_000;
const productionPattern = 'https://.tos-guardian-proxy-production.up.railway.app:443/learning/session';
const headerName = 'X-ToS-Owner-Session';

function policyForOwner(credential, expiresAt) {
  const now = Date.now();
  if (typeof expiresAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(expiresAt)) {
    throw new Error('Expiry must be an ISO UTC timestamp within the next 15 minutes');
  }
  const expires = Date.parse(expiresAt);
  const canonical = expiresAt.includes('.') ? expiresAt : expiresAt.replace(/Z$/, '.000Z');
  if (!(expires > now && expires <= now + maxLifetimeMs) || new Date(expires).toISOString() !== canonical) {
    throw new Error('Expiry must be an ISO UTC timestamp within the next 15 minutes');
  }
  if (typeof credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(credential) ||
      Buffer.from(credential, 'base64url').toString('base64url') !== credential) {
    throw new Error('Expected a canonical, 32-byte base64url credential');
  }
  return [{ patterns: [productionPattern], headers: [{ name: headerName, value: credential }] }];
}

function requireLocalAbsolutePath(target) {
  if (typeof target !== 'string' || !path.isAbsolute(target) ||
      (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(target) || target.slice(2).includes(':')))) {
    throw new Error('Expected an absolute local file path');
  }
  return path.resolve(target);
}

function checkWindowsAccess(target, expectedKind) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$target = $env:TOS_OWNER_CHROME_ACL_PATH',
    expectedKind === 'directory' ? '$acl = [IO.Directory]::GetAccessControl($target)' :
      '$acl = [IO.File]::GetAccessControl($target)',
    '$sidType = [System.Security.Principal.SecurityIdentifier]',
    '$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    'if ($acl.GetOwner($sidType).Value -ne $me) { exit 70 }',
    '$trusted = @($me, "S-1-5-18", "S-1-5-32-544")',
    'foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {',
    '  if ($rule.AccessControlType -eq "Allow" -and $rule.IdentityReference.Value -notin $trusted) { exit 71 }',
    '}',
  ].join('\r\n');
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, TOS_OWNER_CHROME_ACL_PATH: target },
    stdio: 'ignore',
    timeout: 10_000,
    windowsHide: true,
  });
  return result.status === 0;
}

function requireProtected(target, expectedKind) {
  const info = fs.lstatSync(target, { bigint: true });
  const real = fs.realpathSync.native(target);
  const onWindows = process.platform === 'win32';
  const absoluteMatches = onWindows ? target.toLowerCase() === real.toLowerCase() : target === real;
  const expectedType = expectedKind === 'file' ? info.isFile() && info.nlink === 1n : info.isDirectory();
  if (!absoluteMatches || !expectedType) {
    throw new Error('Use a local ' + expectedKind + ' without links');
  }
  const isProtected = onWindows ? checkWindowsAccess(target, expectedKind) :
    info.uid === BigInt(process.getuid()) && (info.mode & 0o077n) === 0n;
  if (!isProtected) {
    throw new Error('Use a protected ' + expectedKind + ' owned by the current user');
  }
  return info;
}

function readCredential(filename) {
  const file = requireLocalAbsolutePath(filename);
  const checked = requireProtected(file, 'file');
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const info = fs.fstatSync(descriptor, { bigint: true });
    // Windows path metadata may omit the volume serial even though handle metadata includes it.
    const sameDevice = info.dev === checked.dev || (process.platform === 'win32' && checked.dev === 0n);
    if (!info.isFile() || !sameDevice || info.ino === 0n || info.ino !== checked.ino || info.nlink !== 1n) {
      throw new Error('Credential file changed while opening it');
    }
    const bytes = Buffer.alloc(46);
    const count = fs.readSync(descriptor, bytes, 0, bytes.length);
    if (count === bytes.length) throw new Error('Credential file is longer than expected');
    return bytes.subarray(0, count).toString('utf8').replace(/\r?\n$/, '');
  } finally {
    fs.closeSync(descriptor);
  }
}

function writeProtected(filename, value) {
  const file = requireLocalAbsolutePath(filename);
  requireProtected(path.dirname(file), 'directory');
  const descriptor = fs.openSync(file, 'wx', 0o600);
  try {
    requireProtected(file, 'file');
    fs.writeFileSync(descriptor, value, 'utf8');
  } catch (error) {
    fs.closeSync(descriptor);
    fs.unlinkSync(file);
    throw error;
  }
  fs.closeSync(descriptor);
}

function run(args) {
  const [inputFlag, input, expiryFlag, expiresAt, destination, output] = args;
  if (inputFlag !== '--credential-file' || expiryFlag !== '--expires-at' ||
      !((destination === '--output-file' && args.length === 6) || (destination === '--stdout' && args.length === 5))) {
    throw new Error('Usage: node export-policy.cjs --credential-file <absolute-path> --expires-at <UTC> (--output-file <absolute-path> | --stdout)');
  }
  if (destination === '--stdout' && (process.stdout.isTTY || !(process.stdout instanceof Socket))) {
    throw new Error('--stdout requires a pipe into another process');
  }
  const value = JSON.stringify(policyForOwner(readCredential(input), expiresAt)) + '\n';
  if (destination === '--output-file') writeProtected(output, value);
  else process.stdout.write(value);
}

module.exports = { policyForOwner };

if (require.main === module) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
