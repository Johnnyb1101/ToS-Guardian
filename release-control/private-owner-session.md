# Private activation and the Chrome session check

This procedure covers one empty baseline in `production-govuk-owner` and the free `POST /learning/session` check. The target release is `e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af`. The installed Chrome client policy is `512d03a28ab4dd534c72c88907f36c57452bc0be7562820006580b882837c1d4`.

## Activating a reviewed packet

1. Prepare and sign the generation-zero request with the tested proxy's `tools/bootstrap-release.js` at `6b818e7`. Review the destination, expiry and full release hash. The expected previous configuration and audit head must both be null. The owner keeps the approval private key offline.
2. Use `private-owner-activation.js seal` on the signed request. Supply the two trusted public keys independently of that request. The separate audit signer signs the generation-one event. Sealing creates a new file and reports its SHA-256.
3. Run `verify` against the saved bytes and the trusted public keys. The database administrator reviews the packet digest independently and pins that digest with `private-owner-activation.sql` before issuing the dedicated writer login credential. The installer targets a database with the two pinned native release functions. It refuses a database containing the separate governance controller schema. Treat an installation refusal as a stop.
4. Use `apply` with the writer's verified TLS connection. The native transaction checks the halt and previous state and records the release, private pointer, event and consumption together. After an interrupted attempt, retry the **same packet file**. Its confirmed receipt must match the still-active private pointer. The existing reader keeps its read-only role.

```powershell
node release-control/private-owner-activation.js seal $sealConfig $ownerSignedRequest $newPacket
node release-control/private-owner-activation.js verify $trustConfig $newPacket
node release-control/private-owner-activation.js apply $writerConfig $newPacket
```

Supply absolute paths. Both trust configurations use `ownerPublicKeyFile` and `auditPublicKeyFile`. Sealing additionally uses `auditPrivateKeyFile`. The writer configuration adds `db` with `psql`, `host`, `port`, `database`, `rootCertificate` and `passwordFile`. The fixed login is `tos_govuk_owner_activation_writer`. The SQL installer takes psql variables `expected_database`, `expected_installer` and `packet_sha256`. Keep keys, passwords and packet files outside the checkout.

## Routing the owner profile

The installed extension keeps its compiled Railway URL. The test profile supplies a temporary credential through Chrome's managed `HttpHeaderInjection` policy. Chrome applies the policy to the URL prefix. The gateway checks the credential, its UTC expiry, the exact installed extension origin, method, path, provider and client fingerprint. It never passes the credential to either upstream. A marked request outside this scope is refused. Ordinary unmarked requests go to the ordinary proxy. A private success requires the exact release hash and a nonempty release token.

The accompanying exporter generates the policy value without installing it. Give it a cryptographically random 32-byte base64url credential and an expiry up to 15 minutes ahead. Generate this credential separately from the database, reader and receipt secrets. The exported JSON contains the literal bearer. Keep it in protected storage on the gateway and in the owner profile administration channel. The gateway enforces expiry. Remove the policy when the window ends. Use a managed policy scoped to the owner profile, or a dedicated OS account or VM. A Windows HKCU policy applies to every Chrome profile under that Windows account. Chrome 152 or later supports this per-profile policy. A regular companion extension cannot mark the other extension's requests. [Chromium policy definition](https://chromium.googlesource.com/chromium/src/components/policy/+/791423e2c8c353d92c7eed52f2c2875df204d56b/resources/templates/policy_definitions/Network/HttpHeaderInjection.yaml)

```powershell
node release-control/owner-chrome-helper/export-policy.cjs --credential-file $credentialFile --expires-at $expiresAt --output-file $newPolicyFile
node release-control/private-owner-gateway.js $gatewayConfig
```

The gateway configuration takes `listenHost`, `listenPort`, `ownerCredentialFile`, `ownerExpiresAt`, `ordinaryOrigin` and `privateOrigin`. Use the same expiry as the exporter. The production upstream names are `tos-guardian-proxy.railway.internal` and `tos-guardian-private-session.railway.internal`. Verified HTTPS is the default. `privateMeshHttp` allows explicit HTTP service origins on the private mesh. The gateway listens on loopback by default. `behindTlsTerminator` enables a service listener behind the authoritative HTTPS entry point, which must supply trusted forwarding headers. Keep the upstreams inaccessible to untrusted clients. Switching the existing public hostname to a gateway would be a separate deployment.

## Public hostname listener

The public listener runs as a separate process at the extension's existing HTTPS hostname. It streams ordinary requests to the original proxy. For a marked request it checks the method, path, extension origin and body, then sends the pass only to the private owner gateway. That gateway checks the pass and its expiry. The public listener accepts a successful response only for the pinned release with a nonempty session token. A rejected owner request ends there.

Start the listener with `node release-control/public-session-ingress.js <absolute-config-path>`. This example uses the original proxy on port 3000 in the same network namespace.

```json
{
  "listenHost": "::",
  "listenPort": 8081,
  "behindTlsTerminator": true,
  "ordinaryOrigin": "http://127.0.0.1:3000"
}
```

A separately hosted ordinary backend can use the reserved configuration value `http://tos-guardian-ordinary-proxy.railway.internal:3000`. Provision and verify that destination before selecting it. The fixed owner destination is the deployed gateway at `http://tos-guardian-owner-session-gatew.railway.internal:8080`. Give the ingress its own reviewed artifact and identity. Only the original proxy and private gateway need their respective secrets.

A future public rollout requires a trusted HTTPS edge that retains the extension's hostname and constrains access to the listener. The ordinary proxy trusts one forwarding hop. Verify that the edge supplies the rightmost client IP and that clients and other services cannot supply it directly. Check the ordinary proxy's existing release and rate-limit behavior on that topology before switching the public target. The owner profile still needs the scoped Chrome policy and a short-lived gateway window described above. This listener covers the free session check. Analysis traffic follows the ordinary route.

## Offline verification

Run `npm run test:private-owner-session` for the self-contained checks. The PostgreSQL integration creates a disposable TLS-enabled PostgreSQL 17 cluster. It takes the local PostgreSQL binary directory, OpenSSL executable, scratch directory, and the two pinned proxy migration files. The Chrome integration runs inside a disposable network-disabled Windows Sandbox and uses loopback fixtures and a throwaway policy. The two browser tests refuse the host account. Run them in a disposable guest with the checkout, Chrome, Node and a read-only copy of the pinned extension available locally. The optional pinned image arguments exercise both provider selections on the database populated by the activation test.

```powershell
node tests/private-owner-activation-db.integration.js $pgBin $openssl $scratch $migration0006 $bootstrapMigration $imageArchive $wslDistro $umoci $runc
node tests/private-owner-chrome-policy.cjs --windows-sandbox $chromeExe --pinned-dist $installedDist
node tests/private-owner-chrome-https.cjs --windows-sandbox $chromeExe
```

The browser test invokes the pinned worker's session helper with a loopback fixture URL. The HTTPS matcher test trusts a temporary lab CA only inside the disposable guest and checks the exact DNS host, default port and excluded sibling host. The PostgreSQL and sealed-image test independently verifies the resulting generation and real proxy-issued retrieval tokens.

A database-read HTTP 200 or a loopback fixture response is a different observation from an installed Chrome session at the actual Railway origin. Keep the GOV.UK click on hold until that Chrome session returns HTTP 200, the full target hash and a session token.
