# OpenAI model migration checks

Step 11A is a local diagnostic for the restricted Guardian comparison. It asks whether the evidence is complete, whether the replacement meets the proposed reader criteria, and what rollback information is available. **No result authorizes spending, signing, deployment or a change to Chrome.**

Run `npm run test:model-migration` from the extension repository for the offline examples. They use real release configuration snapshots, simulated archive and review data, and ephemeral in-memory test keys. The suite is also part of `npm test`. There is no provider client or deployment command in these modules.

## 1. Verify the proposed versions

| Role | Proxy commit | First pass and Critic | Escalation and trainer Jury |
|---|---|---|---|
| Baseline | `72ffcedd9070956f078f815e00d4ee5699479ddc` | GPT-4o mini | GPT-4o |
| Candidate | `01d4ca236d388d5bb0ddce0e31dde5c66366273c` | GPT-6 Luna | GPT-6.2 Sol |

The pinned client fingerprint starts with `512d03a28ab4` and corresponds to extension revision `68fa43f`. Both snapshots have no lessons or learned sites and disable shared caching. [The build checker](../../tools/model-migration-builds.js) recomputes the complete release hashes and allows just five changed fields. These are the three OpenAI model names and the fingerprints for the relay and server pipeline. The prompts, client policy, Anthropic settings, storage schema and scoring rubric remain fixed.

The [snapshot fixture](../../tests/fixtures/model-migration-releases.json) was generated separately at each proxy commit with `createRuntimePolicy(clientHash, { sharedCacheDisabled: true })` and `buildRelease({ lessons: [], sites: [], policy })`. The verifier never runs code from an archive.

Use `validateBuilds(builds, artifacts)` with these inputs.

- `builds.baseline` and `builds.candidate` each contain `{ commit, release, artifact: { sha256, bytes } }`. Use the complete version 2 release.
- `artifacts` holds both actual archive Buffers under the same keys. Each must be nonempty, distinct, and at most 256 MiB.
- Capture the binary output of `git -c tar.umask=0002 archive --format=tar <full-commit>` in the trusted proxy repository. Avoid text decoding or newline conversion. The pins were measured with Git 2.53.0 for Windows. A different archive representation requires review.
- A malformed pair throws. `sourceArchivesMatch` requires both reviewed source archive digests. Fixtures may use synthetic bytes. Observed comparisons require the exact archives. Separately verify the actual container, dependency installation, runtime and client package before deployment.

## 2. Freeze the comparison before collecting answers

The [comparison module](../../tools/model-migration.js) exposes a local JavaScript API. The [test fixture](../../tests/model-migration.test.js) demonstrates the complete record shapes. The operator must retain the agreed protocol hash independently of any evidence submission.

```js
const { freezeProtocol, reviewEvidence } = require('./tools/model-migration');
const protocol = freezeProtocol(spec, artifacts, publicKeys);
// Record protocol.hash with the independent reviewer before the comparison.
// On review, supply that saved value, the actual archives and trusted public keys.
const report = reviewEvidence(protocol, evidence, {
  protocolHash: savedHash, artifacts, publicKeys, now: verificationTime
});
```

1. Freeze `mode` (`fixture` or `observed`), `declaredAt`, `builds`, `corpus`, `history`, `rubric` and `judgePrompt`. Use UTC timestamps such as `2026-12-16T16:00:00.000Z`. Agree on the judge, coverage, severity definitions, limits and review process before any eventual live run.
2. Use the [existing corpus checks](../../tools/final-corpus-lib.js) with a sealed, learning-disabled corpus and its frozen history inventory. Mark each site with a unique `coverage` category and a nonempty ordered `checklist`. Choose one straightforward notice, one with scattered conditions and one linked procedure. Preserve the official capture, links, prompts and actual source excerpts. Observed captures must use `official-capture`. Screen history beyond the supplied inventory manually, including aliases and earlier research. Reused examples stay outside the three pairs.
3. Supply separate trusted Ed25519 public keys for `execution`, `human` and `judge`. Keep the keys and verification clock independent of submitted records. The protocol includes the key fingerprints. The returned hash covers the snapshots, sources, criteria and fixed rules. Freezing establishes consistency. Independent custody of that hash establishes which version was agreed.
4. An eventual runner needs its own reviewed, pre-dispatch spending guard and separate approval. The diagnostic inspects already recorded usage. It cannot stop requests, certify billing or recover omitted attempts.

## 3. Interpret the evidence

Each role supplies a signed envelope with `payload` and a canonical base64 `signature`. The payload contains `protocolHash`, `observedAt` and six `records`. The role-specific bytes come from `observationMessage(role, payload)`. Execution follows registration. Both reviews follow execution and precede or equal the independent verification time.

- Each site has one run per build. Record the source and configuration hashes, a unique opaque blind ID, the displayed text, selected pass, escalation decision and ordered dispatches. Each first pass has an Analyzer and Critic. Natural escalation adds the stronger Analyzer and another default Critic. Keep the actual requests and responses outside Git and preserve their hashes in the signed records.
- Record every dispatch once with a unique ID, first attempt, expected model, standard service, normal stop and positive token counts. The proposed limits are 16,000 input tokens per call, 1,200 initial output, 1,000 Critic output, 2,400 escalation output and 8,000 independent judge output. Each output limit includes any reasoning. Six GPT-6.3 Astra review calls bring the allowed total to 18–30 recorded attempts. A failed or uncertain dispatch stops the comparison. Preserve failures and never silently replace a case.
- Reviewers receive the source and selected popup with randomized identifiers. Keep model identities, automatic scores and arm mapping hidden. Each grade binds `presentationHash(run)` and supplies one severity per check, extra findings under `other`, notes and a paired `materialLoss` judgment. The judge also records its dispatch. Resolve disagreements before revealing identities, retain originals and hold unresolved cases. The verifier cannot prove that blinding occurred.
- Record `met`, `minor`, `presentation` or `judgment` for nonblocking outcomes. A contact placed under another useful heading can be a presentation issue. A lost right, unusable route or misleading deadline can be `major` or `critical`. Any `fabrication`, critical or major candidate finding, material loss, or unresolved difference blocks the comparison. Baseline errors remain visible.

`recordsVerified` covers record structure, declared identities, signatures and bindings. `criteriaMet` also requires the proposed quality checks. Record digests authenticate supplied observations only. They cannot establish that a provider returned those bytes, that all calls were recorded or that a summary is true. Three sites cannot establish general accuracy. The trainer Jury, actual browser rendering, network access and deployment require separate verification.

## 4. Check recovery independently

Call [`assessRecovery(builds, artifacts, context)`](../../tools/model-migration-recovery.js) with the same builds and archives. Supply a trusted UTC `now`, destination `environment` and the latest `active` snapshot containing `environment`, `generation`, `configHash`, `headHash` and `halted`. Use `null` if current state is unknown. Never reconstruct a missing head from a shortened display value.

Optional inputs are the independent public `approvalKey` and existing `authorizations.baseline` or `authorizations.candidate`. Each result treats that build as a possible rollback target from the opposite configuration. Check source archive identity, state, support and approval separately. A matching signed binding verifies the supplied rollback authorization and its final-evidence declaration. It cannot validate the underlying study, current database state, key custody, prior consumption or provider availability. A fresh activation approval is a separate decision.

Before activation, a confirmed unchanged release can use its matching preserved runtime. Reconcile an uncertain activation first. After activation, a rollback requires the matching runtime and genuine eligible evidence with fresh approval bound to the current state. The local check conservatively excludes GPT-4o recovery from 00:00 UTC on [January 14, 2027](https://developers.openai.com/api/docs/deprecations). A supported alternative needs independent qualification. Keep analysis closed when recovery is unresolved.

**Production remains blocked.** These diagnostics always report `diagnosticOnly: true`, `evaluationPassed: false`, `promotionEligible: false` and `deploymentAllowed: false`. The existing [six-lesson](step-2.md) and [maintenance](maintenance-release.md) procedures remain unchanged. A model-change standard, evidence adoption, owner approval and any production changes require separate review. A local rehearsal is a later step.
