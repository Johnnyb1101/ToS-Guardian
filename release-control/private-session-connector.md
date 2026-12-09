# Private release connector

The pinned proxy at `6b818e7` can use this HTTPS service as its Supabase URL for the free session check. The connector reads release `e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af` in `production-govuk-owner`. It implements the two GET requests used by the pinned SDK and returns a JSON array for each. An absent, changed or halted active record gives an empty array. A database connection or permission failure returns HTTP 503.

## Configuration

Run `node release-control/private-session-connector.js <absolute-config-file>` with Node 22 and the PostgreSQL 17 client. Supply installation-specific paths as in this example.

```json
{
  "listenHost": "127.0.0.1",
  "listenPort": 8443,
  "apiKeyFile": "/run/secrets/connector-key",
  "tlsCertFile": "/run/secrets/connector-cert.pem",
  "tlsKeyFile": "/run/secrets/connector-key.pem",
  "db": {
    "psql": "/usr/lib/postgresql/17/bin/psql",
    "host": "db.example.internal",
    "port": 5432,
    "database": "postgres",
    "passwordFile": "/run/secrets/connector-db-password",
    "rootCertificate": "/run/secrets/database-ca.pem"
  }
}
```

Use a random connector credential such as 32 random bytes encoded in hex. For the proxy, `SUPABASE_URL` is the connector’s HTTPS origin and `SUPABASE_SECRET_KEY` is this connector credential. The proxy must trust the connector’s TLS certificate for that hostname. Bind the listener to loopback or an explicit private interface, and restrict network access to the private proxy.

The connector logs in to PostgreSQL as `tos_govuk_owner_connector` and assumes `tos_govuk_owner_session_reader` within each read-only transaction. The login requires permission to set that role, with inheritance and admin rights disabled. The reader has no login. Both roles operate without elevated database privileges. The reader’s existing row policies and column grants cover the private environment record and release payload. The database connection verifies its certificate and hostname. Provisioning a live login, activating a release and routing the test Chrome profile are separate operations.

## Offline tests

```powershell
npm.cmd run test:private-session-connector
node tests/private-session-connector-db.test.js $pgBin $openssl $scratch $releaseMigration $targetRelease
node tests/private-session-pinned.integration.js $pgBin $openssl $scratch $releaseMigration $targetRelease $imageArchive $wslDistro $umoci $runc
```

Use absolute paths for the installed PostgreSQL 17 binaries, OpenSSL executable, scratch directory, pinned proxy’s `migrations/0006_release_activation.sql` and saved target preparation JSON. The database test creates a disposable loopback cluster with temporary credentials, installs the reader policies, verifies HTTPS and tests both permitted and denied operations.

The pinned-image test additionally needs Windows, WSL, the verified candidate OCI archive and the absolute Linux paths to umoci and runc. It boots the original image with only loopback networking. A local relay carries SDK requests to the connector with the disposable credentials. PostgreSQL reads use verified TLS. The test checks the proxy-issued token, exact config hash, both provider selections and rejection of missing releases and mismatched clients. Provider selections exercise session creation only.
