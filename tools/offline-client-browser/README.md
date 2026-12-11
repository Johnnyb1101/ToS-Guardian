# Offline Chrome release check

This check binds the retained proxy images and unpacked Chrome builds to the exact production baseline and the proposed release `e0adb4c6`. It runs a saved GOV.UK policy through the candidate using local Anthropic Messages and OpenAI Chat Completions fixtures. It also runs the unchanged `6b818e7` activation verifier against the resulting diagnostic.

## Run the browser matrix

Use Windows, Node 22, Chrome with unpacked-extension testing support, and a WSL distribution with Python 3, OpenSSL, umoci and runc. The browser harness uses disposable profiles. The OCI worker runs inside an isolated loopback network with a read-only release-store fixture. Supply a new output directory for each capture.

```powershell
node tools/offline-client-browser/run.cjs `
  --distribution $distro --umoci $linuxUmoci --runc $linuxRunc `
  --chrome $chromeExe --extension $candidateDist --archive $candidateOci `
  --baseline $baselineRelease --target $candidatePrepareBody --source $savedGovUkText `
  --historicClick $originalClickReceipt --historicResponse $retainedAnthropicResponse `
  --historicReplay $negativeReplayReceipt --output $newMatrixDirectory
```

Each site and provider combination runs three cases. The wrong active release must stop at session creation. The matching release must produce the visible GOV.UK summary through the Analyzer and Critic. A truncated Critic response must leave the summary visible with a warning and capped confidence.

## Verify the captured evidence

The inputs JSON names `buildInputs`, `matrixDirectory`, `checkpointEvidenceDirectory` and `tldtsBundle`. These paths resolve relative to the inputs JSON. The build manifest uses absolute local paths for each arm's `releaseFile`, `extensionDir` and `imageArchive`, plus `extensionRepo`, `proxyRepo`, `ociMeasurement` and `v: 1`. The Checkpoint E directory contains the original content-addressed attachments. The pinned tldts 7.5.4 bundle comes from the candidate image.

```powershell
node tools/offline-client-release.js check $inputsJson $newReport
node tools/offline-client-release.js verify $inputsJson $newReport
```

`check` writes a new report and exits 2 on the expected release refusal. `verify` independently recomputes the report and exits 0 on an exact match. Invalid inputs or an unexpected acceptance exit 1. The activation probe creates a disposable in-memory key and simulated generation-one pointer. Its signed trial has diagnostic status throughout.

Run the focused regressions with `npm run test:offline-client-release`. Set `TOS_OFFLINE_CLIENT_BUILD_INPUT` to the retained build manifest to include the archive-backed tests. Set `TOS_OFFLINE_CLIENT_MATRIX` to the captured matrix directory to exercise the real two-stage token handoff.
