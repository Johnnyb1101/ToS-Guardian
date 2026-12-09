'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const C = require('./final-corpus-lib');
const { checkRelease } = require('./sites-lib');
const { lexicalPath, localPath } = require('./maintenance-local-path');
const { sameLocalDirectory } = require('./maintenance-dependency-smoke-approval');
const { createObservedBudgetPlan } = require('./maintenance-observed-budget');

const PROVIDERS = Object.freeze(['anthropic', 'openai']);
const ARMS = Object.freeze(['baseline', 'candidate']);
const PIPELINE_STAGES = Object.freeze(['analyzer', 'critic', 'judge']);
const STAGES = Object.freeze([...PIPELINE_STAGES, 'independent']);
const ROLES = ['protocol', 'execution', 'human', 'judge', 'scope', 'code'];
const SPEC = ['mode', 'declaredAt', 'builds', 'offlineComparisonHash', 'corpus', 'repetitions', 'criteria', 'rubric', 'independentJudge', 'reviewers'];
const PLAN = ['approvalId', 'limitMicrodollars', 'overheadMicrodollars', 'journalDirectory', 'protocol', 'pricing'];
const TOKENS = { analyzer: 1200, critic: 1000, judge: 8000, independent: 8000 };
const ANTHROPIC_INPUT_CHECK = Object.freeze({
  method: 'count-tokens', maxEstimatedInputTokens: 56000, maxInputTokens: 64000,
});
const ANTHROPIC_FULL_CONTEXT_TOKENS = 1_000_000;
// Reserve the entire reviewed context unless the protocol binds an enforced Anthropic input check.
// https://platform.claude.com/docs/en/build-with-claude/context-windows
// https://developers.openai.com/api/docs/models/gpt-4o-mini
// https://developers.openai.com/api/docs/models/gpt-4o
// https://developers.openai.com/api/docs/models/gpt-6-luna
const CONTEXT = {
  anthropic: { 'claude-sonnet-4-6': ANTHROPIC_FULL_CONTEXT_TOKENS, 'claude-opus-5': ANTHROPIC_FULL_CONTEXT_TOKENS },
  openai: { 'gpt-4o-mini': 128_000, 'gpt-4o': 128_000 },
  independent: { 'gpt-6-luna': 1_050_000 },
};
const RATE = ['responseModel', 'maxInputTokens', 'maxOutputTokens', 'inputMicrodollarsPerMillion', 'outputMicrodollarsPerMillion'];
const MAX_BYTES = 400000;
const exact = (obj, fields) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).length === fields.length && fields.every(key => Object.hasOwn(obj, key));
const clone = value => JSON.parse(C.canonicalJson(value));
const same = (a, b) => C.canonicalJson(a) === C.canonicalJson(b);
const positive = value => Number.isSafeInteger(value) && value > 0;
const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const modelId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
const stamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const requireThat = (ok, reason) => { if (!ok) throw Error(reason); };
const descriptor = value => exact(value, ['sha256', 'bytes']) && C.isHash(value.sha256) && positive(value.bytes) && value.bytes <= MAX_BYTES;
const uniqueTags = value => Array.isArray(value) && value.length && value.every(id) && new Set(value).size === value.length;
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// Immutable identities from the reviewed offline package. Keeping the pins here
// lets verification run without a sibling checkout or a network lookup.
const OFFLINE_HASH = "4fcf123e89cab6d7bf12ec310ed4382bf44880d15eee755c7409590c4d36f886";
const BUILDS = {
  "baseline": {
    "commit": "6b818e7a13f0f8575d20bc4a5df9b01521c90edf",
    "artifact": {
      "bytes": 264284160,
      "manifestDigest": "sha256:03ea83c81a47b1f85df69fa2b194445d4854ec6a6c319c5387833521baf28deb",
      "sha256": "aea17d48af7c39e5090f14797731c6fdcefa5bc5de20a6c20bbb30ab7129fb08"
    },
    "configHash": "9f0847ca320b24a67e98fd83dff1621e46c03828ae6c951def99ee9c4c8eb056"
  },
  "candidate": {
    "commit": "78f1861c70f30c710165446225858ccfe9088a52",
    "artifact": {
      "bytes": 264284160,
      "manifestDigest": "sha256:c64f8b2a55cc4e7d2acda70504c8eee4e2d348ba4c04cde87b2c01dc172f05a4",
      "sha256": "84ec6cab361baa17557e68d1fefddfe543884a3ca06286fe398929d1a077d619"
    },
    "configHash": "f7054dc1113dfb722cd6b925d3deee924c717979213b847f8231656de4635ec2"
  }
};
const RUNTIME = {
  "arch": "x64",
  "node": "v22.23.3",
  "npm": "10.9.9",
  "platform": "linux"
};
const CHANGES = [
  {
    "baseline": "72475231335741c56b9b7ea67ae8b414100fbd6f2712f7553eefcc9af246703a",
    "candidate": "b7860757fa2d7c81a39c07b5c7be23edd1e1d6730316f16ed392b1a78df11e97",
    "path": [
      "policy",
      "promptHashes",
      "analyzer"
    ]
  },
  {
    "baseline": "19682ddcfa256021e2450209cc0022508e27bb35c727a868ac42148383eb7a6e",
    "candidate": "dda72baadc2a7ef08a06d355b023a7baae14997ba2a3d36bdcda6be86edfd7f7",
    "path": [
      "policy",
      "versions",
      "promptComposition"
    ]
  },
  {
    "baseline": "42aa8c9690cd9a93a49cd02c5359d57e0a191ac71ed64b9170e434dc16228393",
    "candidate": "c0fe09853038389bae802ca5dfaac71d1cc37dc815378303cdf8d82368ace676",
    "path": [
      "policy",
      "versions",
      "serverPipeline"
    ]
  }
];
const OBSERVED_BUILD_PAIRS = new Map([
  [OFFLINE_HASH, { builds: BUILDS, changes: CHANGES }],
  ['476d3d202fb834aa2205e31168e89524a69742b5c9a28558dca5b9857cdbfe2c', {
    builds: {
      "baseline": {
        "commit": "39f34f11ea180a4de93370ec790009bc17d63e86",
        "artifact": {
          "manifestDigest": "sha256:d6320e7a89a6dacb6b3f84d56be38b56953d237137f001d89a1058dbe4aa805c",
          "bytes": 266977280,
          "sha256": "dabefdbff08b8f7d78d47e7c36b24079d0a4d3bf7bd8e8a5067e6eda3952be97"
        },
        "configHash": "4b136706efe246302618ed3e6317d7139a8b78d6c9d6d47e4d175d72b18cd960"
      },
      "candidate": {
        "commit": "632b5fc38cdd19d6b042b6d193fb34fb3b612b98",
        "artifact": {
          "manifestDigest": "sha256:2898a9d7594b80a41c4ec21a8847c32b969fd68523ad472433693284d1d4d89b",
          "bytes": 266977280,
          "sha256": "f3a8d29821866d8bdef1a58837ffec89efedc3d0902a3000f116bb1da778276d"
        },
        "configHash": "208864d93ccbfb4ff8f9012e812bdf9c043f3d2919a65220292136383154ac73"
      }
    },
    changes: [
      {
        "path": [
          "policy",
          "promptHashes",
          "analyzer"
        ],
        "baseline": "b7860757fa2d7c81a39c07b5c7be23edd1e1d6730316f16ed392b1a78df11e97",
        "candidate": "61c3552389d6b8bbb1a0c99693315c2d15575d6f4deb0a58d2a794705ff9e8c0"
      },
      {
        "path": [
          "policy",
          "versions",
          "promptComposition"
        ],
        "baseline": "dda72baadc2a7ef08a06d355b023a7baae14997ba2a3d36bdcda6be86edfd7f7",
        "candidate": "bf9de2031ef72410fd4d71da45fe771fa9e0beff4bc211a50b7232f4cfc90c8e"
      },
      {
        "path": [
          "policy",
          "versions",
          "serverPipeline"
        ],
        "baseline": "11e04423e42901b04174b6c565e380dcf58bcfcbcdabba661071b7a1f03b4484",
        "candidate": "190331bc7d9c826e2534920524aa55af9200772ea5210e2ccbd242905f1ac944"
      }
    ],
  }],
  ['d46bc5fbc0d8943b2f34209f1de9589752477686c7d6d3e4e7780b8eb6695e48', {
    "requiredProtocolVersion": 2,
    "builds": {
      "baseline": {
        "commit": "632b5fc38cdd19d6b042b6d193fb34fb3b612b98",
        "artifact": {
          "bytes": 266977280,
          "manifestDigest": "sha256:2898a9d7594b80a41c4ec21a8847c32b969fd68523ad472433693284d1d4d89b",
          "sha256": "f3a8d29821866d8bdef1a58837ffec89efedc3d0902a3000f116bb1da778276d"
        },
        "configHash": "208864d93ccbfb4ff8f9012e812bdf9c043f3d2919a65220292136383154ac73"
      },
      "candidate": {
        "commit": "0347e313748ca0864ae36b0aad3282e039f2611a",
        "artifact": {
          "bytes": 266987520,
          "manifestDigest": "sha256:49313ce37edaf27c893f7c00e33668ab24ad0b2126d182fa57d1ac053378b93a",
          "sha256": "92ffd1300ad4b98487afea999604990b69133b8aa0732a8b62f17d32956f6a6c"
        },
        "configHash": "1ae951683cb4575415dab18c1327dcec53648ccd30a4a5bf6817189a8203de98"
      }
    },
    "changes": [
      {
        "path": [
          "policy",
          "promptHashes",
          "analyzer"
        ],
        "baseline": "61c3552389d6b8bbb1a0c99693315c2d15575d6f4deb0a58d2a794705ff9e8c0",
        "candidate": "b3f91f89df64b658f1e68d01ad54e17e2ca6a9944bf68160ff2d013cf8228664"
      },
      {
        "path": [
          "policy",
          "versions",
          "promptComposition"
        ],
        "baseline": "bf9de2031ef72410fd4d71da45fe771fa9e0beff4bc211a50b7232f4cfc90c8e",
        "candidate": "3d825f277caa1a3573b35e42e492cbb335a91b005eab452b4122781cb6a6b73e"
      },
      {
        "path": [
          "policy",
          "versions",
          "serverPipeline"
        ],
        "baseline": "190331bc7d9c826e2534920524aa55af9200772ea5210e2ccbd242905f1ac944",
        "candidate": "dc01e76600e0dab933f68122e3234d1c4bab2aa5a1ebf23b7fd6c1d9ef757222"
      }
    ],
    "additionalOfflineSources": [
      {
        "url": "https://www.uspto.gov/terms-use-uspto-websites",
        "sha256": "a1eda8e508a2770b9bb8edbdadec1522c2070531cfa6dd8ffd9b9fdaeab8b040"
      },
      {
        "url": "https://www.nist.gov/copyrights-disclaimers",
        "sha256": "66564691e940f3db4a7067929578d3ef8802c5978754bb48af6ac6737a130103"
      },
      {
        "url": "https://www.archives.gov/global-pages/privacy.html",
        "sha256": "ca086b238198b1d2ec218215ab6b5c675bc232adbf92419bd89bf8e70403f93d"
      },
      {
        "url": "https://www.federalreserve.gov/website-linking-policies.htm",
        "sha256": "b1fc2cf0e39b534da4cb5f5537b02a408db2a4270e0d3da03c2dea227b972939"
      }
    ]
  }],
  ['a89a91c18e2f0444db060383a9e8b8729d4a73921c5a18a9561654d48abec538', {
    "requiredProtocolVersion": 2,
    "builds": {
      "baseline": {
        "commit": "0347e313748ca0864ae36b0aad3282e039f2611a",
        "artifact": {
          "bytes": 266987520,
          "manifestDigest": "sha256:49313ce37edaf27c893f7c00e33668ab24ad0b2126d182fa57d1ac053378b93a",
          "sha256": "92ffd1300ad4b98487afea999604990b69133b8aa0732a8b62f17d32956f6a6c"
        },
        "configHash": "1ae951683cb4575415dab18c1327dcec53648ccd30a4a5bf6817189a8203de98"
      },
      "candidate": {
        "commit": "904bf1d507744d6b44a8eb1868bf96e3e46d9bf8",
        "artifact": {
          "bytes": 266997760,
          "manifestDigest": "sha256:13e4a7ceb28592e68a7fecdc13450a8f5155960360f1d67c12aec8a903a7a6af",
          "sha256": "9713b703a3cb3b9d8c385f6a57c4453892d1983ae5f32d162f3b1b374a02250b"
        },
        "configHash": "cc5c5402155dfe69e2476d5028eb958a380b44ac41e039c72869d7522b80e555"
      }
    },
    "changes": [
      {
        "path": [
          "policy",
          "promptHashes",
          "analyzer"
        ],
        "baseline": "b3f91f89df64b658f1e68d01ad54e17e2ca6a9944bf68160ff2d013cf8228664",
        "candidate": "6d2176811984e395686aa14f42bc997b2886143a3fea58c9d7445c9b82f517b9"
      },
      {
        "path": [
          "policy",
          "versions",
          "promptComposition"
        ],
        "baseline": "3d825f277caa1a3573b35e42e492cbb335a91b005eab452b4122781cb6a6b73e",
        "candidate": "74aad23c2983068fcd2ade8761d8e08c74455f625080a367e048d8bd11b70bb1"
      },
      {
        "path": [
          "policy",
          "versions",
          "serverPipeline"
        ],
        "baseline": "dc01e76600e0dab933f68122e3234d1c4bab2aa5a1ebf23b7fd6c1d9ef757222",
        "candidate": "af60c6c4b8d0a2e00a5a97e9199b7aa18bb6bb0b783336e64c6614d13808f389"
      }
    ],
    "additionalOfflineSources": [
      {
        "url": "https://www.uspto.gov/terms-use-uspto-websites",
        "sha256": "a1eda8e508a2770b9bb8edbdadec1522c2070531cfa6dd8ffd9b9fdaeab8b040"
      },
      {
        "url": "https://www.nist.gov/copyrights-disclaimers",
        "sha256": "66564691e940f3db4a7067929578d3ef8802c5978754bb48af6ac6737a130103"
      },
      {
        "url": "https://www.archives.gov/global-pages/privacy.html",
        "sha256": "ca086b238198b1d2ec218215ab6b5c675bc232adbf92419bd89bf8e70403f93d"
      },
      {
        "url": "https://www.federalreserve.gov/website-linking-policies.htm",
        "sha256": "b1fc2cf0e39b534da4cb5f5537b02a408db2a4270e0d3da03c2dea227b972939"
      },
      {
        "url": "https://studio.blender.org/terms-and-conditions/",
        "sha256": "4ce5363f5beafaecd64b33d3d36f83465d9be13d4e49c63e421327dcc5a93046"
      },
      {
        "url": "https://osmfoundation.org/wiki/Terms_of_Use",
        "sha256": "64de5cdea9e6ccb7571de332912d6c3689d78087f2a8bba12dc190aceab8154f"
      },
      {
        "url": "https://www.w3.org/policies/privacy/",
        "sha256": "b989d1d205e56fc602aa78440655cde55259e267054ceb754ee4700667b6be83"
      },
      {
        "url": "https://www.nsf.gov/policies/privacy",
        "sha256": "59ba5cd859931d014ec31cf79ba03a46d3f59ef3a125a0770fc7bbf5c86b4627"
      }
    ]
  }],
  ['50230ba4c11312b9c218bc03556bb6491092e26ba6ed6a49931921e6c1a48aa1', {
    "requiredProtocolVersion": 2,
    "builds": {
      "baseline": {
        "commit": "e3210fecf6b9debab96f99db5c3819dcfab11ac6",
        "artifact": {
          "manifestDigest": "sha256:75c56877379e1464555dcdc9010588fb944fad34877e73360f8539f0cb32fa85",
          "bytes": 267008000,
          "sha256": "2bc9afbcf0f04786906368286908471ad3d14f6d96576e818ce7b4cd4c925261"
        },
        "configHash": "3c067f0712ec229d42cc695aed6bff5d3c7c2d8bcaa86a7ad2fa1d3c37861878"
      },
      "candidate": {
        "commit": "6f40c590abdb240f08286a89608a7f0594e09be1",
        "artifact": {
          "manifestDigest": "sha256:074bcafca59bb3661e5e57d4e721e93ad4e6a537a06d967800099d455eab6768",
          "bytes": 267018240,
          "sha256": "d5c1490ff3e42bcf414143ba1dc6f0092fb14f823e956f6a3e7669a15507bb44"
        },
        "configHash": "0cfeddc630e5b126917d8dd90ec877849489137f4dcc3e850acfce7629a04682"
      }
    },
    "changes": [
      {
        "path": [
          "policy",
          "promptHashes",
          "analyzer"
        ],
        "baseline": "e8b97fc087b8a6ba3e83f8b17fa7aabfccc3a5f51dffa7e1f881e868a1b89907",
        "candidate": "b3e2a55e6d25b9ff18228d004f9fe50bcf9e543777d01ce864593a710feaea19"
      },
      {
        "path": [
          "policy",
          "versions",
          "promptComposition"
        ],
        "baseline": "5747402a6cb569ee988b098b3cdfb05f2968a485052e92bde07a2078d3624359",
        "candidate": "44cfbe8958134e19870202d21a69a53c61fa3bc7a00525661b86f6b31eabea6f"
      },
      {
        "path": [
          "policy",
          "versions",
          "serverPipeline"
        ],
        "baseline": "dcccbc1552e36372e316b58e2f35a389e1a9a7ad7ead6f7df7cf67b2d540bddd",
        "candidate": "8a47ba725d0fd04f40049b1ddc0918d7002c2f3e2b713e3e99f492b1e48e1b0d"
      }
    ],
    "additionalOfflineSources": [
      {
        "url": "https://www.uspto.gov/terms-use-uspto-websites",
        "sha256": "a1eda8e508a2770b9bb8edbdadec1522c2070531cfa6dd8ffd9b9fdaeab8b040"
      },
      {
        "url": "https://www.nist.gov/copyrights-disclaimers",
        "sha256": "66564691e940f3db4a7067929578d3ef8802c5978754bb48af6ac6737a130103"
      },
      {
        "url": "https://www.archives.gov/global-pages/privacy.html",
        "sha256": "ca086b238198b1d2ec218215ab6b5c675bc232adbf92419bd89bf8e70403f93d"
      },
      {
        "url": "https://www.federalreserve.gov/website-linking-policies.htm",
        "sha256": "b1fc2cf0e39b534da4cb5f5537b02a408db2a4270e0d3da03c2dea227b972939"
      },
      {
        "url": "https://studio.blender.org/terms-and-conditions/",
        "sha256": "4ce5363f5beafaecd64b33d3d36f83465d9be13d4e49c63e421327dcc5a93046"
      },
      {
        "url": "https://osmfoundation.org/wiki/Terms_of_Use",
        "sha256": "64de5cdea9e6ccb7571de332912d6c3689d78087f2a8bba12dc190aceab8154f"
      },
      {
        "url": "https://www.w3.org/policies/privacy/",
        "sha256": "b989d1d205e56fc602aa78440655cde55259e267054ceb754ee4700667b6be83"
      },
      {
        "url": "https://www.nsf.gov/policies/privacy",
        "sha256": "59ba5cd859931d014ec31cf79ba03a46d3f59ef3a125a0770fc7bbf5c86b4627"
      },
      {
        "url": "https://creativecommons.org/terms/",
        "sha256": "5271e36b0d571a1a1a8bb4f6775f3d236e9d046a0a1a2cd26ea0fe118083888d"
      },
      {
        "url": "https://www.house.gov/terms-of-use",
        "sha256": "3d25fa477c26767483c80c7f13bdd9aaf34dbe38a95e1ffd0b7ccfdcd573cff3"
      },
      {
        "url": "https://www.nasa.gov/privacy/",
        "sha256": "a229cf05389e844beae2ccddd106d906cd0836ee0137b71d2c0d65d675aa3908"
      },
      {
        "url": "https://www.consumerfinance.gov/privacy/website-privacy-policy/",
        "sha256": "28768a30016f731025012600a23a2fefb6af6954f34314200a5bb74d077b6527"
      },
      {
        "url": "https://obsidian.md/terms",
        "sha256": "4b66d51b964b6e885ea9058e3f8372f0ad3d2d6641659074b02e63b63c53e3ae"
      },
      {
        "url": "https://www.ucsf.edu/terms-of-use",
        "sha256": "c4376a4e4d9505185533a9e078f3d32b49ce4522d800faa38f4d88b9782b8e75"
      },
      {
        "url": "https://signal.org/legal/",
        "sha256": "102d5799daf885dc767792e4e99ec0227971bfb4e1807d7bd9e084cc288b1bcd"
      },
      {
        "url": "https://www.noaa.gov/protecting-your-privacy",
        "sha256": "0f56586b346a226d5e4ddb6863b48cf4e1f22a9b47bf29358b69cd0d11b7a82b"
      },
      {
        "url": "https://www.login.gov/policy/rules-of-use/",
        "sha256": "0dbb01f84fa41f5d22c3d673bad150993c6b1af2665c5a3ad119004b0c806b2f"
      }
    ]
  }],
  ['c5d0fe6718d719f51df5bd5fd5c6243e22940c7080a36e440e869619c1eb2869', {
    "requiredProtocolVersion": 2,
    "builds": {
      "baseline": {
        "commit": "6f40c590abdb240f08286a89608a7f0594e09be1",
        "artifact": {
          "bytes": 267018240,
          "manifestDigest": "sha256:074bcafca59bb3661e5e57d4e721e93ad4e6a537a06d967800099d455eab6768",
          "sha256": "d5c1490ff3e42bcf414143ba1dc6f0092fb14f823e956f6a3e7669a15507bb44"
        },
        "configHash": "0cfeddc630e5b126917d8dd90ec877849489137f4dcc3e850acfce7629a04682"
      },
      "candidate": {
        "commit": "3d8180c1458df7c4b9227dc0ce70a69b67b6a24d",
        "artifact": {
          "bytes": 267028480,
          "manifestDigest": "sha256:1ce1702148b3b1c29426a0cc63a63e16e9c6c9d36f4aa8fd7643761f197fd72f",
          "sha256": "59f746484f4b1c778ab74045733dc77134be32732994e0b17bd6f0b43895ab3f"
        },
        "configHash": "a779b06cc278ea8877e506676f2b785f6e30003b4fc9ae64bc3d37c70cdce9a2"
      }
    },
    "changes": [
      {
        "path": [
          "policy",
          "promptHashes",
          "analyzer"
        ],
        "baseline": "b3e2a55e6d25b9ff18228d004f9fe50bcf9e543777d01ce864593a710feaea19",
        "candidate": "4f7b440c80b95bc01d6cd67947929fdda553f56c00327ed3815c632d987dc579"
      },
      {
        "path": [
          "policy",
          "versions",
          "promptComposition"
        ],
        "baseline": "44cfbe8958134e19870202d21a69a53c61fa3bc7a00525661b86f6b31eabea6f",
        "candidate": "e2a945583772c2a69a540e33b577e6c13ae860f0226c67df74a5454c440e87db"
      },
      {
        "path": [
          "policy",
          "versions",
          "serverPipeline"
        ],
        "baseline": "8a47ba725d0fd04f40049b1ddc0918d7002c2f3e2b713e3e99f492b1e48e1b0d",
        "candidate": "d046cf603977aa5cf4ce4711b277e9fb16add999a713b1066db1b0b1ad740ef3"
      }
    ],
    "additionalOfflineSources": [
      {
        "url": "https://www.uspto.gov/terms-use-uspto-websites",
        "sha256": "a1eda8e508a2770b9bb8edbdadec1522c2070531cfa6dd8ffd9b9fdaeab8b040"
      },
      {
        "url": "https://www.nist.gov/copyrights-disclaimers",
        "sha256": "66564691e940f3db4a7067929578d3ef8802c5978754bb48af6ac6737a130103"
      },
      {
        "url": "https://www.archives.gov/global-pages/privacy.html",
        "sha256": "ca086b238198b1d2ec218215ab6b5c675bc232adbf92419bd89bf8e70403f93d"
      },
      {
        "url": "https://www.federalreserve.gov/website-linking-policies.htm",
        "sha256": "b1fc2cf0e39b534da4cb5f5537b02a408db2a4270e0d3da03c2dea227b972939"
      },
      {
        "url": "https://studio.blender.org/terms-and-conditions/",
        "sha256": "4ce5363f5beafaecd64b33d3d36f83465d9be13d4e49c63e421327dcc5a93046"
      },
      {
        "url": "https://osmfoundation.org/wiki/Terms_of_Use",
        "sha256": "64de5cdea9e6ccb7571de332912d6c3689d78087f2a8bba12dc190aceab8154f"
      },
      {
        "url": "https://www.w3.org/policies/privacy/",
        "sha256": "b989d1d205e56fc602aa78440655cde55259e267054ceb754ee4700667b6be83"
      },
      {
        "url": "https://www.nsf.gov/policies/privacy",
        "sha256": "59ba5cd859931d014ec31cf79ba03a46d3f59ef3a125a0770fc7bbf5c86b4627"
      },
      {
        "url": "https://creativecommons.org/terms/",
        "sha256": "5271e36b0d571a1a1a8bb4f6775f3d236e9d046a0a1a2cd26ea0fe118083888d"
      },
      {
        "url": "https://www.house.gov/terms-of-use",
        "sha256": "3d25fa477c26767483c80c7f13bdd9aaf34dbe38a95e1ffd0b7ccfdcd573cff3"
      },
      {
        "url": "https://www.nasa.gov/privacy/",
        "sha256": "a229cf05389e844beae2ccddd106d906cd0836ee0137b71d2c0d65d675aa3908"
      },
      {
        "url": "https://www.consumerfinance.gov/privacy/website-privacy-policy/",
        "sha256": "28768a30016f731025012600a23a2fefb6af6954f34314200a5bb74d077b6527"
      },
      {
        "url": "https://obsidian.md/terms",
        "sha256": "4b66d51b964b6e885ea9058e3f8372f0ad3d2d6641659074b02e63b63c53e3ae"
      },
      {
        "url": "https://www.ucsf.edu/terms-of-use",
        "sha256": "c4376a4e4d9505185533a9e078f3d32b49ce4522d800faa38f4d88b9782b8e75"
      },
      {
        "url": "https://signal.org/legal/",
        "sha256": "102d5799daf885dc767792e4e99ec0227971bfb4e1807d7bd9e084cc288b1bcd"
      },
      {
        "url": "https://www.noaa.gov/protecting-your-privacy",
        "sha256": "0f56586b346a226d5e4ddb6863b48cf4e1f22a9b47bf29358b69cd0d11b7a82b"
      },
      {
        "url": "https://www.login.gov/policy/rules-of-use/",
        "sha256": "0dbb01f84fa41f5d22c3d673bad150993c6b1af2665c5a3ad119004b0c806b2f"
      },
      {
        "url": "https://about.readthedocs.com/terms-of-service/",
        "sha256": "b2925297b77a82a977418906a49849e80f7c7d9c9fa603781d50a1c07094d070"
      },
      {
        "url": "https://store.godotengine.org/terms/",
        "sha256": "6c5ba0fd2a6118b6567167034db790a1966af41f08a046d8f4e89c09976f74e1"
      },
      {
        "url": "https://www.zotero.org/support/privacy",
        "sha256": "2e13a6dde4bd58d88d380328da4dcfb192b3bf263e1134d7d92d6f96d40ea6c1"
      },
      {
        "url": "https://www.loc.gov/legal/security-copyright-and-privacy/privacy-policy/",
        "sha256": "a05048ef0a5d1dbadf3b6322971877fa032fe2f8790a158204a9cb937a245b0a"
      }
    ]
  }],
  ['b88b3caea08f40b03b8b613e43d697870856c92c32fcc3207cee0ffa0c7b381c', {
    "requiredProtocolVersion": 2,
    "builds": {
      "baseline": {
        "commit": "3d8180c1458df7c4b9227dc0ce70a69b67b6a24d",
        "artifact": {
          "bytes": 267028480,
          "manifestDigest": "sha256:1ce1702148b3b1c29426a0cc63a63e16e9c6c9d36f4aa8fd7643761f197fd72f",
          "sha256": "59f746484f4b1c778ab74045733dc77134be32732994e0b17bd6f0b43895ab3f"
        },
        "configHash": "a779b06cc278ea8877e506676f2b785f6e30003b4fc9ae64bc3d37c70cdce9a2"
      },
      "candidate": {
        "commit": "a0f95219614b600eb84866706ddf0419afb3527b",
        "artifact": {
          "bytes": 267038720,
          "manifestDigest": "sha256:c262113e8ff80ebe8bb7e0974d894b64a46b97b9eaf22899ad391bfd83b6a7fc",
          "sha256": "369700f1019516e435b19d8e9cfd4bf379c79fd6f6b5824035db98d06b77da80"
        },
        "configHash": "efee862ee59c479dac124fab94b98739b5cba14dc3a776e2afc74048b489eb16"
      }
    },
    "changes": [
      {
        "path": [
          "policy",
          "promptHashes",
          "analyzer"
        ],
        "baseline": "4f7b440c80b95bc01d6cd67947929fdda553f56c00327ed3815c632d987dc579",
        "candidate": "c6410a3481c884adabcea843f88a2ba1bafcbf1393f65cf89c56e20f1f169658"
      },
      {
        "path": [
          "policy",
          "versions",
          "promptComposition"
        ],
        "baseline": "e2a945583772c2a69a540e33b577e6c13ae860f0226c67df74a5454c440e87db",
        "candidate": "60765f37a3009a520470a1553eacd61c4aa4791b24bfd9f2e14220d3ad57239e"
      },
      {
        "path": [
          "policy",
          "versions",
          "serverPipeline"
        ],
        "baseline": "d046cf603977aa5cf4ce4711b277e9fb16add999a713b1066db1b0b1ad740ef3",
        "candidate": "f13f97985f17d963519f450027e1ef75756f1b756fd6d753154f1582935fb875"
      }
    ],
    "additionalOfflineSources": [
      {
        "url": "https://www.uspto.gov/terms-use-uspto-websites",
        "sha256": "a1eda8e508a2770b9bb8edbdadec1522c2070531cfa6dd8ffd9b9fdaeab8b040"
      },
      {
        "url": "https://www.nist.gov/copyrights-disclaimers",
        "sha256": "66564691e940f3db4a7067929578d3ef8802c5978754bb48af6ac6737a130103"
      },
      {
        "url": "https://www.archives.gov/global-pages/privacy.html",
        "sha256": "ca086b238198b1d2ec218215ab6b5c675bc232adbf92419bd89bf8e70403f93d"
      },
      {
        "url": "https://www.federalreserve.gov/website-linking-policies.htm",
        "sha256": "b1fc2cf0e39b534da4cb5f5537b02a408db2a4270e0d3da03c2dea227b972939"
      },
      {
        "url": "https://studio.blender.org/terms-and-conditions/",
        "sha256": "4ce5363f5beafaecd64b33d3d36f83465d9be13d4e49c63e421327dcc5a93046"
      },
      {
        "url": "https://osmfoundation.org/wiki/Terms_of_Use",
        "sha256": "64de5cdea9e6ccb7571de332912d6c3689d78087f2a8bba12dc190aceab8154f"
      },
      {
        "url": "https://www.w3.org/policies/privacy/",
        "sha256": "b989d1d205e56fc602aa78440655cde55259e267054ceb754ee4700667b6be83"
      },
      {
        "url": "https://www.nsf.gov/policies/privacy",
        "sha256": "59ba5cd859931d014ec31cf79ba03a46d3f59ef3a125a0770fc7bbf5c86b4627"
      },
      {
        "url": "https://creativecommons.org/terms/",
        "sha256": "5271e36b0d571a1a1a8bb4f6775f3d236e9d046a0a1a2cd26ea0fe118083888d"
      },
      {
        "url": "https://www.house.gov/terms-of-use",
        "sha256": "3d25fa477c26767483c80c7f13bdd9aaf34dbe38a95e1ffd0b7ccfdcd573cff3"
      },
      {
        "url": "https://www.nasa.gov/privacy/",
        "sha256": "a229cf05389e844beae2ccddd106d906cd0836ee0137b71d2c0d65d675aa3908"
      },
      {
        "url": "https://www.consumerfinance.gov/privacy/website-privacy-policy/",
        "sha256": "28768a30016f731025012600a23a2fefb6af6954f34314200a5bb74d077b6527"
      },
      {
        "url": "https://obsidian.md/terms",
        "sha256": "4b66d51b964b6e885ea9058e3f8372f0ad3d2d6641659074b02e63b63c53e3ae"
      },
      {
        "url": "https://www.ucsf.edu/terms-of-use",
        "sha256": "c4376a4e4d9505185533a9e078f3d32b49ce4522d800faa38f4d88b9782b8e75"
      },
      {
        "url": "https://signal.org/legal/",
        "sha256": "102d5799daf885dc767792e4e99ec0227971bfb4e1807d7bd9e084cc288b1bcd"
      },
      {
        "url": "https://www.noaa.gov/protecting-your-privacy",
        "sha256": "0f56586b346a226d5e4ddb6863b48cf4e1f22a9b47bf29358b69cd0d11b7a82b"
      },
      {
        "url": "https://www.login.gov/policy/rules-of-use/",
        "sha256": "0dbb01f84fa41f5d22c3d673bad150993c6b1af2665c5a3ad119004b0c806b2f"
      },
      {
        "url": "https://about.readthedocs.com/terms-of-service/",
        "sha256": "b2925297b77a82a977418906a49849e80f7c7d9c9fa603781d50a1c07094d070"
      },
      {
        "url": "https://store.godotengine.org/terms/",
        "sha256": "6c5ba0fd2a6118b6567167034db790a1966af41f08a046d8f4e89c09976f74e1"
      },
      {
        "url": "https://www.zotero.org/support/privacy",
        "sha256": "2e13a6dde4bd58d88d380328da4dcfb192b3bf263e1134d7d92d6f96d40ea6c1"
      },
      {
        "url": "https://www.loc.gov/legal/security-copyright-and-privacy/privacy-policy/",
        "sha256": "a05048ef0a5d1dbadf3b6322971877fa032fe2f8790a158204a9cb937a245b0a"
      },
      {
        "url": "https://asia-archive.si.edu/terms-of-use/",
        "sha256": "cfcbe6e97c4888a3c37716bf4bbf4c348b17b71750b680a1310b9f959776e5f5"
      },
      {
        "url": "https://www.epa.gov/privacy/privacy-and-security-notice",
        "sha256": "c7f1bb2ba27ccc2bf94be9edb5be7702abce4a381bc1aef570d7f9d2938a15d0"
      },
      {
        "url": "https://linear.app/privacy",
        "sha256": "294f40baba99e30f06db4185fbfadb19ff05823493f794336602f6783be9343a"
      },
      {
        "url": "https://www.hetzner.com/legal/terms-and-conditions/",
        "sha256": "3a47a7d72680862432fe16f5bfd6831f54dc56381da596fba179ac127079eea9"
      }
    ]
  }],
]);
const OFFLINE_SOURCES = [
  {
    "url": "https://bsky.social/about/support/tos",
    "sha256": "842e5a387266908ea3f66d12cee9344f2dda54fdb65a5d648804f49f7dd841b3"
  },
  {
    "url": "https://proton.me/legal/terms",
    "sha256": "bcce3938850e79a151bcd6c00f999826c7388b2e17afe0c962ef3c72ab60eb3e"
  },
  {
    "url": "https://bandcamp.com/terms_of_use",
    "sha256": "99ec6cd5336252c79c8dbadc782401a0671d9960c49baa86d077d8f70fb10c46"
  },
  {
    "url": "https://www.nintendo.com/us/terms-of-use/",
    "sha256": "ece8bdbe9dbaee4823f8dda76eac5458f1939ea0c399ece58e21521019eef882"
  },
  {
    "url": "https://www.fastmail.com/policies/privacy/",
    "sha256": "dd48482c24fe958ec91c3c1cec716fef344dd298315e5ed789016b492ceff5d7"
  },
  {
    "url": "https://foundation.wikimedia.org/wiki/Policy:Privacy_policy",
    "sha256": "69a4999178b768d30d7c8949f05ee676c6bca7595e0b2dc26aeff81af5fa5b8d"
  }
];

function validateBuilds({ builds, mode, offlineComparisonHash, v }) {
  requireThat(exact(builds, ARMS) && C.isHash(offlineComparisonHash), 'Build pair and offline comparison hash required');
  const observed = mode === 'observed';
  const reviewedPair = OBSERVED_BUILD_PAIRS.get(offlineComparisonHash);
  if (observed) {
    requireThat(reviewedPair, 'Unknown offline comparison');
    requireThat(reviewedPair.requiredProtocolVersion === undefined || reviewedPair.requiredProtocolVersion === v,
      'Reviewed build pair requires the fixed-checklist protocol');
  }
  const changes = observed ? reviewedPair.changes : CHANGES;
  const fixed = {};
  for (const arm of ARMS) {
    const b = builds[arm];
    requireThat(exact(b, ['commit', 'release', 'artifact', 'runtime']) && /^[a-f0-9]{40}$/.test(b.commit) &&
      checkRelease(b.release, observed ? reviewedPair.builds[arm].configHash : null).valid, 'Invalid pinned ' + arm + ' release');
    const a = b.artifact;
    requireThat(exact(a, ['sha256', 'bytes', 'manifestDigest']) && C.isHash(a.sha256) &&
      positive(a.bytes) && a.bytes <= 256 * 1024 * 1024 && /^sha256:[a-f0-9]{64}$/.test(a.manifestDigest), 'Invalid OCI artifact');
    requireThat(exact(b.runtime, Object.keys(RUNTIME)) && Object.values(b.runtime).every(C.nonempty), 'Invalid runtime');
    if (observed) requireThat(same(a, reviewedPair.builds[arm].artifact) && b.commit === reviewedPair.builds[arm].commit && same(b.runtime, RUNTIME),
      'Observed build identity differs from reviewed ' + arm);
    fixed[arm] = clone(b.release.config);
    for (const change of changes) {
      const [, section, field] = change.path;
      const leaf = fixed[arm].policy[section][field];
      requireThat(C.isHash(leaf) && (!observed || leaf === change[arm]), 'Invalid changed release leaf ' + field);
      requireThat(leaf !== builds[arm === 'baseline' ? 'candidate' : 'baseline'].release.config.policy[section][field],
        'Both builds must differ on ' + field);
      delete fixed[arm].policy[section][field];
    }
  }
  const { baseline, candidate } = builds;
  requireThat(same(fixed.baseline, fixed.candidate) && same(baseline.runtime, candidate.runtime), 'Unexpected release or runtime change');
  requireThat(baseline.commit !== candidate.commit && baseline.artifact.sha256 !== candidate.artifact.sha256 &&
    baseline.artifact.manifestDigest !== candidate.artifact.manifestDigest, 'Distinct build identities required');
}

function sourceUrl(value) {
  const url = new URL(value);
  requireThat(url.protocol === 'https:' && !url.username && !url.password && !url.hash && url.href === value,
    'Canonical HTTPS source URL required');
  // Query parameters and trailing slashes cannot turn a reused source into a holdout.
  return url.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '') + decodeURIComponent(url.pathname).replace(/\/+$/, '');
}

function validateCorpus(protocol) {
  const { corpus, repetitions, declaredAt, mode, offlineComparisonHash } = protocol;
  const extraSources = OBSERVED_BUILD_PAIRS.get(offlineComparisonHash)?.additionalOfflineSources ?? [];
  const excludedSources = [...OFFLINE_SOURCES, ...extraSources];
  requireThat(exact(corpus, ['samples', 'requiredCoverage']) && uniqueTags(corpus.requiredCoverage) &&
    positive(repetitions) && Array.isArray(corpus.samples) && corpus.samples.length > 0 &&
    corpus.samples.length * repetitions * ARMS.length * PROVIDERS.length <= 1000, 'Bounded corpus and repetitions required');
  const ids = new Set(), hashes = new Set(), urls = new Set(), covered = new Set();
  for (const sample of corpus.samples) {
    requireThat(exact(sample, protocol.v === 2 ? ['id', 'coverage', 'source', 'provenance', 'checklist'] : ['id', 'coverage', 'source', 'provenance']) && id(sample.id) && !ids.has(sample.id) &&
      descriptor(sample.source) && !hashes.has(sample.source.sha256), 'Malformed or duplicate corpus sample');
    if (protocol.v === 2) requireThat(descriptor(sample.checklist), 'Invalid sample checklist descriptor');
    requireThat(uniqueTags(sample.coverage) && sample.coverage.every(tag => corpus.requiredCoverage.includes(tag)), 'Invalid sample coverage');
    sample.coverage.forEach(tag => covered.add(tag));
    const p = sample.provenance;
    requireThat(exact(p, ['url', 'capturedAt', 'method']) && stamp(p.capturedAt) && p.capturedAt <= declaredAt &&
      C.nonempty(p.method), 'Invalid capture provenance or capture time');
    const url = sourceUrl(p.url);
    requireThat(!urls.has(url), 'Duplicate corpus URL');
    if (mode === 'observed') {
      requireThat(p.method === 'official-capture', 'Official source capture required');
      requireThat(!excludedSources.some(s => s.sha256 === sample.source.sha256 || sourceUrl(s.url) === url), 'Offline comparison corpus cannot be reused');
    }
    ids.add(sample.id); hashes.add(sample.source.sha256); urls.add(url);
  }
  requireThat(corpus.requiredCoverage.every(tag => covered.has(tag)), 'Missing declared coverage');
}

function protocolFields(spec) {
  return [...SPEC, ...['anthropicInputCheck', 'analyzerOutputLimitPolicy'].filter(key => Object.hasOwn(spec ?? {}, key))];
}

function validatePromptQualityProtocol(protocol) {
  try {
    const fields = protocolFields(protocol);
    requireThat(exact(protocol, [...fields, 'v', 'kind', 'hash']) && [1, 2].includes(protocol.v) &&
      protocol.kind === 'maintenance-prompt-quality-protocol' && C.bodyHash(protocol) === protocol.hash, 'Invalid prompt quality protocol seal or shape');
    if (Object.hasOwn(protocol, 'anthropicInputCheck')) {
      requireThat(same(protocol.anthropicInputCheck, ANTHROPIC_INPUT_CHECK), 'Invalid Anthropic input check');
    }
    requireThat(['fixture', 'observed'].includes(protocol.mode) && stamp(protocol.declaredAt), 'Invalid protocol mode or declaration time');
    validateBuilds(protocol);
    validateCorpus(protocol);
    const c = protocol.criteria;
    const unit = v => Number.isFinite(v) && v >= 0 && v <= 1;
    requireThat(exact(c, ['minAccuracy', 'minCompleteness', 'maxFabrications', 'maxMeanRegression']) &&
      [c.minAccuracy, c.minCompleteness, c.maxMeanRegression].every(unit) && c.minAccuracy > 0 &&
      c.minCompleteness > 0 && c.maxFabrications === 0, 'Invalid preregistered criteria');
    if (protocol.v === 2) requireThat(same(c, {
      minAccuracy: 0.9, minCompleteness: 0.8, maxFabrications: 0, maxMeanRegression: 0.05,
    }), 'Fixed grading thresholds required');
    const judge = protocol.independentJudge;
    const legacyJudge = exact(judge, ['model', 'prompt']);
    const passageJudge = protocol.v === 2 && exact(judge, ['model', 'prompt', 'findingsFormat', 'reasoningEffort']) &&
      judge.model === 'gpt-6-luna' && ['numbered-passages', 'claim-ids'].includes(judge.findingsFormat) && judge.reasoningEffort === 'low';
    requireThat(descriptor(protocol.rubric) && (legacyJudge || passageJudge) &&
      modelId(judge.model) && descriptor(judge.prompt), 'Invalid rubric or independent judge');
    if (Object.hasOwn(protocol, 'analyzerOutputLimitPolicy')) {
      requireThat(protocol.analyzerOutputLimitPolicy === 'continue' && passageJudge && judge.findingsFormat === 'claim-ids',
        'Analyzer output-limit continuation requires deferred claim-ID grading');
    }
    requireThat(exact(protocol.reviewers, ROLES) && Object.values(protocol.reviewers).every(id) &&
      new Set(Object.values(protocol.reviewers)).size === ROLES.length, 'Distinct reviewer identities required');
    return { valid: true, reasons: [] };
  } catch (error) { return { valid: false, reasons: [error.message] }; }
}

function createPromptQualityProtocol(spec) {
  const fields = protocolFields(spec);
  const version = spec?.v === 2 ? 2 : 1;
  requireThat(exact(spec, version === 2 ? [...fields, 'v'] : fields), 'Exact protocol specification required');
  const protocol = C.seal({ v: version, kind: 'maintenance-prompt-quality-protocol', ...clone(spec) });
  const checked = validatePromptQualityProtocol(protocol);
  requireThat(checked.valid, checked.reasons.join(', '));
  return protocol;
}

function promptQualityCallId(run, stage) {
  return [run.provider, run.arm, run.sampleId, run.repetition, stage].join(':');
}

// Claim IDs are supplied by a reviewer after capture. This plan authorizes only
// the image pipeline; the independent request is prepared from archived bytes.
function promptQualityCaptureStages(protocol) {
  return protocol.independentJudge.findingsFormat === 'claim-ids' ? PIPELINE_STAGES : STAGES;
}

function validateRate(rate, model, stage, provider, protocol) {
  requireThat(exact(rate, RATE) && modelId(rate.responseModel) && (rate.responseModel === model ||
    (rate.responseModel.startsWith(model + '-') && /^(?:\d{4}-\d{2}-\d{2}|\d{8})$/.test(rate.responseModel.slice(model.length + 1)))),
    'Response model must match the pinned request model or its dated snapshot');
  if (provider === 'anthropic' && protocol.anthropicInputCheck) {
    requireThat(rate.maxInputTokens === protocol.anthropicInputCheck.maxInputTokens,
      'Anthropic pricing must reserve the full checked token allowance');
  } else if (protocol.mode === 'observed') {
    requireThat(Object.hasOwn(CONTEXT[provider], model) && rate.maxInputTokens >= CONTEXT[provider][model],
      'Observed pricing must reserve the full audited model context');
  }
  requireThat(RATE.slice(1).every(key => positive(rate[key])) &&
    (stage === 'independent' ? rate.maxOutputTokens <= TOKENS[stage] : rate.maxOutputTokens === TOKENS[stage]), 'Invalid pricing or stage token cap');
}

function createPromptQualityPlan(input) {
  requireThat(exact(input, PLAN), 'Exact plan input required');
  const journal = localPath(input.journalDirectory);
  requireThat(journal === input.journalDirectory && fs.statSync(journal).isDirectory() &&
    !sameLocalDirectory(journal, path.join(os.homedir(), 'AppData', 'Local', 'ToSGuardian', 'dependency-smoke-live')),
    'Existing canonical journal directory distinct from the smoke checkpoint required');
  return computePromptQualityPlan(input);
}

function computePromptQualityPlan(input) {
  const value = clone(input);
  const { protocol, pricing } = value;
  const checked = validatePromptQualityProtocol(protocol);
  requireThat(checked.valid, checked.reasons.join(', '));
  requireThat(exact(pricing, [...PROVIDERS, 'independent']), 'Pricing for both providers and the independent judge required');
  validateRate(pricing.independent, protocol.independentJudge.model, 'independent', 'independent', protocol);
  const runs = [];
  for (const provider of PROVIDERS) {
    requireThat(exact(pricing[provider], PIPELINE_STAGES), 'Three pipeline stages required per provider');
    for (const arm of ARMS) {
      const models = protocol.builds[arm].release.config.policy.models[provider];
      for (const stage of PIPELINE_STAGES) validateRate(pricing[provider][stage], models[stage === 'judge' ? 'jury' : 'default'], stage, provider, protocol);
      for (const { id: sampleId } of protocol.corpus.samples) {
        for (let repetition = 1; repetition <= protocol.repetitions; repetition++) runs.push({ provider, arm, sampleId, repetition });
      }
    }
  }
  requireThat(lexicalPath(value.journalDirectory) === value.journalDirectory, 'Canonical journal path required');
  const calls = runs.flatMap(run => promptQualityCaptureStages(protocol).map(stage => {
    const { responseModel, ...rate } = stage === 'independent' ? pricing.independent : pricing[run.provider][stage];
    return { id: promptQualityCallId(run, stage), ...rate };
  }));
  const binding = C.seal({ v: 1, kind: 'maintenance-prompt-quality-plan', ...value, runs, calls });
  const budget = createObservedBudgetPlan({ approvalId: value.approvalId, planHash: binding.hash, limitMicrodollars: value.limitMicrodollars,
    overheadMicrodollars: value.overheadMicrodollars, calls,
    ...(protocol.analyzerOutputLimitPolicy && { analyzerOutputLimitPolicy: protocol.analyzerOutputLimitPolicy }) });
  return { ...binding, budget };
}

function validatePromptQualityPlan(plan, approvedPlanHash) {
  return verifyPlan(plan, approvedPlanHash, createPromptQualityPlan);
}

function validateArchivedPromptQualityPlan(plan, approvedPlanHash) {
  // An archived review uses the historical journal path only as sealed data.
  return verifyPlan(plan, approvedPlanHash, computePromptQualityPlan);
}

function verifyPlan(plan, approvedPlanHash, compute) {
  requireThat(C.isHash(approvedPlanHash) && plan?.hash === approvedPlanHash, 'Approved plan hash required');
  const computed = compute(Object.fromEntries(PLAN.map(k => [k, plan[k]])));
  requireThat(same(computed, plan), 'Prompt quality plan changed after approval');
  return computed;
}

function readQualityAttachment(attachments, descriptorValue, label) {
  requireThat(descriptor(descriptorValue), label + ': invalid descriptor');
  const data = attachments instanceof Map ? attachments.get(descriptorValue.sha256) : undefined;
  requireThat(Buffer.isBuffer(data) || typeof data === 'string', label + ': missing bytes');
  const bytes = Buffer.from(data);
  requireThat(bytes.length === descriptorValue.bytes && sha(bytes) === descriptorValue.sha256, label + ': changed bytes');
  return bytes;
}

function promptQualityPreregistrationMessage(payload) {
  return 'tos-guardian.prompt-quality-preregistration.v1\n' + C.canonicalJson(payload);
}

function verifyPromptQualityPreregistration({ protocol, preregistration, reviewerRegistry, attachments, now }) {
  const checked = validatePromptQualityProtocol(protocol);
  requireThat(checked.valid, checked.reasons.join(', '));
  requireThat(stamp(now) && exact(preregistration, ['payload', 'signature']), 'Signature envelope and trusted clock required');
  const { payload, signature } = preregistration;
  requireThat(exact(payload, ['v', 'kind', 'protocolHash', 'reviewer', 'observedAt', 'outcome', 'attachment', 'hash']) &&
    payload.v === 1 && payload.kind === 'preregistration' && payload.outcome === 'pass' && payload.protocolHash === protocol.hash &&
    payload.reviewer === protocol.reviewers.protocol && stamp(payload.observedAt) && payload.observedAt >= protocol.declaredAt &&
    payload.observedAt <= now && C.bodyHash(payload) === payload.hash, 'Invalid preregistration declaration');
  const fingerprints = new Set();
  let protocolKey;
  for (const role of ROLES) {
    const name = protocol.reviewers[role];
    const entry = reviewerRegistry && Object.hasOwn(reviewerRegistry, name) && reviewerRegistry[name];
    requireThat(exact(entry, ['publicKey', 'roles']) && uniqueTags(entry.roles) && entry.roles.includes(role) &&
      entry.roles.every(r => ROLES.includes(r)), 'Trusted ' + role + ' reviewer required');
    const key = crypto.createPublicKey(entry.publicKey);
    const fingerprint = sha(key.export({ format: 'der', type: 'spki' }));
    requireThat(key.asymmetricKeyType === 'ed25519' && !fingerprints.has(fingerprint), 'Independent Ed25519 reviewer keys required');
    fingerprints.add(fingerprint);
    if (role === 'protocol') protocolKey = key;
  }
  const raw = Buffer.from(String(signature), 'base64');
  requireThat(raw.length === 64 && raw.toString('base64') === signature &&
    crypto.verify(null, Buffer.from(promptQualityPreregistrationMessage(payload)), protocolKey, raw), 'Invalid preregistration signature');
  readQualityAttachment(attachments, payload.attachment, 'preregistration');
  return payload;
}

module.exports = { PROVIDERS, ARMS, STAGES, ANTHROPIC_FULL_CONTEXT_TOKENS, createPromptQualityProtocol, validatePromptQualityProtocol, createPromptQualityPlan,
  validatePromptQualityPlan, promptQualityPreregistrationMessage, verifyPromptQualityPreregistration, readQualityAttachment, promptQualityCallId,
  promptQualityCaptureStages, validateArchivedPromptQualityPlan };
