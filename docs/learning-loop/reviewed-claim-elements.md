# Preparing a scoped claim review

Use manifest version 5 and `citationFormat` of `reviewed-claim-elements` to grade a saved capture against the required parts of each original checklist item. Prepare the input files offline and use a new output directory.

## Review the inventories

Keep the summary and Analyzer passage hashes from the archived input. Set the inventory version to 2. Preserve each claim ID, including retired IDs, and record its review decision. If two claims share a passage, record the distinct part being graded in `focus`. The grader receives the exact governing clause, focus, scope and numbered passage context. The reviewer can use a paraphrase in `proposition`.

```json
{
  "id": "c8",
  "proposition": "This document does not mention the Smithsonian selling personal data.",
  "analyzerPassages": ["a8"],
  "governingClause": "The document does not mention that the Smithsonian sells personal data.",
  "focus": "The document does not mention that the Smithsonian sells personal data.",
  "scope": "document-silence",
  "disposition": "retained",
  "reason": "The sentence qualifies the bold label."
}
```

Use scope `categorical`, `document-silence`, `modal` or `conditional`. Use `retained` or `excluded` and record why. Represent a retired claim with an excluded row at its original ID. For an inventory derived from a prior review, compare IDs and exclusions with that inventory before pinning the new digest. A reviewer decides whether the selected clause preserves the original meaning.

## Define the required evidence

Add a `checkpointReviews` array to the manifest. Each entry contains `sampleId`, a plain `file` name in the inventory directory, and its exact-byte `sha256`. Supply one reviewed file per corpus sample. The file has `v: 1`, `sampleId`, the original `sourceSha256` and `checklistSha256`, and a `checkpoints` array. Every original checkpoint appears once. For example, one required part of a Nevada opt-out checkpoint could be written as:

```json
{"id":"identity","condition":"The request must include the name and email associated with the account.","sourceQuote":"your name and the email address associated with your account"}
```

Put these objects in the parent checkpoint's `elements` array. Each has a unique ID within its parent. Anchor the quote to the original checkpoint quote, or give a numbered `sourcePassage` for relevant context elsewhere in the same source. Keep alternatives together when any one satisfies the requirement. Preserve exceptions and distinguish an example from a required condition. Use the same definition for every summary of that document.

## Prepare and inspect

```powershell
node tools/maintenance-prepare-claim-regrade.js $archive $inventories $manifest $manifestSha256 $newOutput
```

Inspect `reviews/case-NNN.json` for the shorthand, original passage, heading, scope and decision side by side. Inspect `requests/case-NNN.json` for the model input. The case map ties both outputs to the reviewed files. Preparation makes zero provider calls.

The version 4 findings response gives each required element a status of `supported`, `missing` or `contradicted`. Support and contradiction require Analyzer passage IDs. Missing evidence takes an empty array. The scorer awards one point only when all required parts are supported. Partial, missing and conflicting coverage receive zero, with details retained. Malformed responses are recorded as grading errors. Earlier manifest versions retain their original request formats and scoring.
