'use strict';

const { createHash } = require('node:crypto');
const releases = require('./fixtures/model-migration-releases.json');

// Real policy snapshots, synthetic artifacts. These bytes are never deployed.
function makeBuilds() {
  const commits = {
    baseline: '72ffcedd9070956f078f815e00d4ee5699479ddc',
    candidate: '01d4ca236d388d5bb0ddce0e31dde5c66366273c'
  };
  const builds = {}, artifacts = {};
  for (const [arm, commit] of Object.entries(commits)) {
    const bytes = Buffer.from('Fixture archive for ' + arm);
    artifacts[arm] = bytes;
    builds[arm] = {
      commit, release: structuredClone(releases[arm]),
      artifact: { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length }
    };
  }
  return { builds, artifacts };
}

module.exports = { makeBuilds };
