'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const CONFIG = 'e0adb4c690c7644dd00bcfb4624d5191af9a11b2bdd40820446d843f8fcaf8af';
const BASELINE = '2afe5ea938fe138ee68f2880bfcd3d65131431a49c5da121e81955dfddaab085';
const CLIENT = '512d03a28ab4dd534c72c88907f36c57452bc0be7562820006580b882837c1d4';
const SOURCE = '68ca84a9151e67a9a444de0fd10dd844eaa724b3d984e3456f380ae4a20719e3';
const SAVED_POLICY = '2ef1dccd6c790f8b56d075b645a35b3abacb7c5e0b6cf7711a61fa1379c3f706';
const POLICY_URL = 'https://www.gov.uk/help/terms-conditions';
const IMAGE = 'aea17d48af7c39e5090f14797731c6fdcefa5bc5de20a6c20bbb30ab7129fb08';
const IMAGE_MANIFEST = 'sha256:03ea83c81a47b1f85df69fa2b194445d4854ec6a6c319c5387833521baf28deb';
const CELLS = ['loopback-anthropic', 'loopback-openai', 'registrable-anthropic', 'registrable-openai'];
const SCENARIOS = ['mismatch', 'match', 'incompleteCritic'];
const { digest } = require('../final-corpus-lib');
const { checkRelease } = require('../sites-lib');
const WIRE = {
  anthropic: {host: 'api.anthropic.com', path: '/v1/messages', model: 'claude-sonnet-4-6', stop: 'end_turn', truncated: 'max_tokens'},
  openai: {host: 'api.openai.com', path: '/v1/chat/completions', model: 'gpt-4o-mini', stop: 'stop', truncated: 'length'}
};
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function insist(condition, reason) {
  if (!condition) throw new Error(reason);
}

function checkInventory(manifest) {
  insist(manifest?.version === 1 && manifest.fixtureOnly === true && manifest.providerCalls === 0,
    'Matrix must describe an offline fixture with zero external provider calls');
  const names = manifest.cells?.map(cell => cell.name);
  insist(Array.isArray(names) && names.length === CELLS.length && CELLS.every(name => names.includes(name)),
    'Matrix inventory requires each of the four site/provider coordinates exactly once');
  for (const cell of manifest.cells) {
    insist(cell.file === 'browser-receipt.json' && /^[a-f0-9]{64}$/.test(cell.sha256), 'Invalid browser receipt descriptor');
  }
}

function readAttachment(directory, descriptor) {
  insist(descriptor && typeof descriptor.file === 'string' && /^[a-f0-9]{64}$/.test(descriptor.sha256),
    'Invalid attachment descriptor');
  const parts = descriptor.file.split(/[\\/]/);
  insist(parts.every(part => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..'), 'Invalid relative attachment path');
  const root = fs.realpathSync(directory);
  const filename = fs.realpathSync(path.join(root, ...parts));
  const relative = path.relative(root, filename);
  insist(relative && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative), 'Attachment escaped its evidence directory');
  const stat = fs.statSync(filename);
  insist(stat.isFile() && stat.size <= 16 * 1024 * 1024, 'Invalid fixture attachment size or type');
  const bytes = fs.readFileSync(filename);
  insist(sha(bytes) === descriptor.sha256, 'Attachment hash mismatch for ' + descriptor.file);
  return bytes;
}

function readJson(directory, descriptor) {
  return JSON.parse(readAttachment(directory, descriptor).toString('utf8'));
}

function verifyNativeCall(directory, provider, call, stage, truncated) {
  const expected = WIRE[provider];
  insist(call.stage === stage && call.provider === provider && call.model === expected.model &&
    call.path === expected.path && call.host === expected.host, 'Unexpected provider stage, endpoint or model');
  const request = readJson(directory, call.request);
  const response = readJson(directory, call.response);
  insist(call.request.sha256 === call.requestSha256 && call.response.sha256 === call.responseSha256 &&
    request.model === expected.model && response.model === expected.model, 'Provider wire binding mismatch');
  const messages = request.messages;
  const stop = truncated ? expected.truncated : expected.stop;
  let system, text, reason;
  if (provider === 'anthropic') {
    insist(messages?.length === 1 && messages[0].role === 'user' && response.type === 'message' &&
      response.role === 'assistant' && response.content?.length === 1 && response.content[0].type === 'text',
      'Unexpected Anthropic Messages format');
    system = request.system;
    text = response.content[0].text;
    reason = response.stop_reason;
  } else {
    insist(messages?.length === 2 && messages[0].role === 'system' && messages[1].role === 'user' &&
      response.object === 'chat.completion' && response.choices?.length === 1 && response.choices[0].message?.role === 'assistant',
      'Unexpected OpenAI Chat Completions format');
    system = messages[0].content;
    text = response.choices[0].message.content;
    reason = response.choices[0].finish_reason;
  }
  const user = messages.at(-1).content;
  insist(request.max_tokens === (stage === 'analyzer' ? 1200 : 1000) &&
    sha(system) === call.systemSha256 && sha(user) === call.userSha256 &&
    typeof text === 'string' && !!text && reason === stop && call.stopReason === reason,
    'Native prompt, token cap or stop reason mismatch');
  return { user, text };
}

function checkScenario(directory, cell, name, savedHtml) {
  const result = cell.scenarios[name];
  const prefix = cell.site + '-' + cell.provider + '/' + name;
  const check = (pass, message) => insist(pass, prefix + ': ' + message);
  check(result?.scenario === name && result.freshProfile === true && result.installed?.policyHash === CLIENT &&
    result.installed.provider === cell.provider, 'incorrect browser identity or provider');
  const host = new URL(result.fixtureUrl).hostname;
  check(host === (cell.site === 'loopback' ? '127.0.0.1' : 'agreement-fixture.guardian-offline-lab.com'), 'incorrect fixture origin');
  check(result.loading?.visible && result.loading.text.includes('Analyzing this agreement'), 'loading indicator missing');
  check(result.overlay.visible === true && result.underlyingHandlerRuns === 0, 'visible overlay or agreement click did not match');
  const screenshot = readAttachment(directory, result.screenshot);
  check(screenshot.subarray(0, 8).toString('hex') === '89504e470d0a1a0a', 'missing PNG');
  const routes = result.routes.map(row => ({row, request: row.request ? readJson(directory,row.request) : null,
    responseBytes: readAttachment(directory,row.response)}));
  for (const {row} of routes) {
    check(row.method !== 'POST' || row.origin === 'chrome-extension://' + result.extensionId, 'unexpected browser origin');
    check(row.path !== '/write' || row.status >= 400, 'shared result cache accepted a write');
  }
  const siteLookup = routes.some(({row}) => row.path === '/site/guardian-offline-lab.com');
  check(siteLookup === (cell.site === 'registrable'), 'domain lookup behavior differs from the expected browser case');
  const session = routes.filter(({row}) => row.path === '/learning/session');
  check(session.length === 1 && session[0].request?.clientPolicyHash === CLIENT &&
    session[0].request.provider === cell.provider, 'session request mismatch');
  const answer = JSON.parse(session[0].responseBytes);
  const analyze = routes.filter(({row}) => row.path === '/v2/analyze');
  const fetches = routes.filter(({row}) => row.path === '/fetch-document');
  const reads = result.databaseReads;
  const expectedActive = name === 'mismatch' ? BASELINE : CONFIG;
  check(Array.isArray(reads) && reads.length > 0 && reads.every(item => item.configHash === expectedActive), 'wrong projected release');
  if (name === 'mismatch') {
    check(session[0].row.status === 503 && answer.error === 'release_unavailable' &&
      !answer.releaseToken && !answer.configHash && !analyze.length && !result.providerCalls.length && !fetches.length,
      'mismatched release proceeded past session');
    check(/could not verify/i.test(result.overlay.text), 'missing blocking message');
    return { sessionStatus: session[0].row.status, analyzerAndCriticCalls: 0, summaryVisible: false };
  }
  check(session[0].row.status === 200 && answer.configHash === CONFIG && typeof answer.releaseToken === 'string' &&
    answer.releaseToken.length > 0, 'expected exact session release');
  check(fetches.length === 1 && fetches[0].request?.url === POLICY_URL && fetches[0].row.status === 200,
    'incorrect GOV.UK capture');
  const fetched = JSON.parse(fetches[0].responseBytes);
  check(fetched.method === 'saved-offline-text' && fetched.text === savedHtml, 'browser received different policy HTML');
  check(analyze.length === 2 && result.providerCalls.length === 2, 'expected one Analyzer and one Critic call');
  const document = readAttachment(directory, result.sourceFile).toString('utf8');
  check(sha(document) === SOURCE, 'incorrect exact Analyzer source');
  let analyzerReply;
  let expectedToken = answer.releaseToken;
  for (const [index, stage] of ['analyzer','critic'].entries()) {
    const {row,request,responseBytes} = analyze[index];
    check(row.status === 200 && request.operation === stage && request.provider === cell.provider &&
      request.configHash === CONFIG && request.clientPolicyHash === CLIENT && request.releaseToken === expectedToken,
      'analysis request not bound to the observed session');
    check((stage === 'analyzer' ? request.documentText : request.sourceText) === document, 'analysis source differs from fixture');
    const call = verifyNativeCall(directory, cell.provider, result.providerCalls[index], stage, index === 1 && name === 'incompleteCritic');
    const relayed = JSON.parse(responseBytes);
    check(relayed.text === call.text && relayed.stopReason === result.providerCalls[index].stopReason &&
      relayed.provider === cell.provider && relayed.model === WIRE[cell.provider].model,
      'proxy output differs from native provider response');
    if (stage === 'analyzer') {
      check(call.user.includes(document), 'native Analyzer input differs from the browser source');
      check(relayed.configHash === CONFIG && typeof relayed.releaseToken === 'string' &&
        relayed.releaseToken.length > 0 && relayed.releaseToken !== answer.releaseToken,
        'Analyzer did not advance the session token to the analysis phase');
      check(sha(relayed.text) === '34bab5b021ce98fb2b48c868e550ac5ff1d2d2dddfe38c5d30d08af234fac1f8', 'Analyzer fixture text differs');
      expectedToken = relayed.releaseToken;
      analyzerReply = relayed;
    } else {
      // The installed client removes blank lines from this fixture before passing it to the Critic.
      const normalized = analyzerReply.text.split('\n').filter(Boolean).join('\n');
      check(request.analysisSummary === normalized && call.user.includes(normalized) && call.user.includes(document),
        'Critic received a different summary or source');
      const proofFields = ['analysisReceipt', 'providerAnalysis', 'cacheContext'];
      check(proofFields.every(field => Object.hasOwn(request, field) === (cell.site === 'registrable')),
        'Critic provenance fields differ from the expected domain behavior');
      if (cell.site === 'registrable') {
        check(request.analysisReceipt === analyzerReply.analysisReceipt && request.providerAnalysis === analyzerReply.text &&
          request.cacheContext.domain === 'guardian-offline-lab.com', 'Critic provenance is not bound to the Analyzer result');
      }
    }
  }
  check(/courts of England and Wales/i.test(result.overlay.bottomLine) && /Moderate concern/.test(result.overlay.risk),
    'GOV.UK bottom line or risk rating missing');
  const headings = result.overlay.sections.map(section => section.heading);
  check(headings.join('|') === 'WHAT THEY COLLECT|DATA SELLING & SHARING|OPT-OUT RIGHTS|HOW TO OPT OUT RIGHT NOW|DATA DELETION RIGHTS',
    'visible section headings differ');
  if (name === 'match') {
    check(result.overlay.confidence === 'Analysis confidence: Strong (100/100)' && !result.overlay.warning, 'complete summary did not render');
  } else {
    check(result.overlay.confidence === 'Analysis confidence: Adequate (90/100)' && /could not fully verify/i.test(result.overlay.warning),
      'incomplete Critic appeared fully verified');
  }
  return { sessionStatus: 200, analyzerAndCriticCalls: 2, summaryVisible: true, risk: result.overlay.risk,
    confidence: result.overlay.confidence, verificationWarning: !!result.overlay.warning, visibleSections: headings.length };
}

function verifyBrowserMatrix(directory, builds) {
  const rawManifest = fs.readFileSync(path.join(directory, 'matrix-receipt.json'));
  const manifest = JSON.parse(rawManifest.toString('utf8'));
  checkInventory(manifest);
  insist(manifest.release.configHash === CONFIG && manifest.release.baselineConfigHash === BASELINE &&
    manifest.extension.policyHash === CLIENT && manifest.source.policyUrl === POLICY_URL &&
    manifest.source.exactAnalyzerSha256 === SOURCE, 'Matrix inputs differ from the pinned release and source');
  insist(manifest.source.savedPolicy.sha256 === SAVED_POLICY, 'Wrong saved GOV.UK document');
  const savedText = readAttachment(directory, manifest.source.savedPolicy).toString('utf8');
  const savedHtml = savedText.split('\n').map(line =>
    '<p>' + line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</p>').join('\n');
  const control = readJson(directory, manifest.release.baselineRecord);
  const { release: target } = readJson(directory, manifest.release.targetRecord);
  insist(checkRelease(control, BASELINE).valid && checkRelease(target, CONFIG).valid, 'Captured release snapshot differs');
  const historic = manifest.historicNegative;
  const negativePins = {
    click: '3de84e527ed8f77d496c64d0ca27e2a0e99c742e9607dedb110bde64018d3540',
    providerResponse: '914c740a8ed1a0d5638a45e6fb736054e67d634818c5612cc495ac3e641930af',
    deterministicReplay: '4aa7a2c4cb9a0effa8a3f909075f31326b4a2a1269f091f003c0daeeff4fbf4d'
  };
  for (const [key, hash] of Object.entries(negativePins)) {
    insist(historic[key].sha256 === hash, 'Historical control differs: ' + key);
    readAttachment(directory, historic[key]);
  }
  if (builds) {
    const measured = new Map(builds.candidate.extension.files.map(entry => [entry.path, entry.sha256]));
    const files = manifest.extension.files;
    insist(manifest.extension.commit === builds.candidate.extension.commit &&
      files.length === 11 && new Set(files.map(entry => entry.file)).size === files.length &&
      files.every(entry => entry.sha256 === measured.get(entry.file)), 'Captured Chrome files differ from the audited build');
  }
  const cells = [];
  for (const name of CELLS) {
    const item = manifest.cells.find(cell => cell.name === name);
    const cellDir = path.join(directory, name);
    const cell = readJson(cellDir,item);
    const [site,provider] = name.split('-');
    insist(cell.site === site && cell.provider === provider && cell.fixtureOnly === true && cell.configHash === CONFIG &&
      digest(cell.extension) === digest(manifest.extension) && digest(cell.source) === digest(manifest.source) &&
      cell.runtime.commit === '6b818e7a13f0f8575d20bc4a5df9b01521c90edf' && cell.runtime.archiveSha256 === IMAGE && cell.runtime.manifestDigest === IMAGE_MANIFEST &&
      cell.runtime.networkInterfaces?.length === 1 && cell.runtime.networkInterfaces[0] === 'lo', 'Browser cell pins differ');
    insist(Object.keys(cell.scenarios).length === SCENARIOS.length, 'Expected all three browser scenarios');
    const observations = {};
    for (const scenario of SCENARIOS) {
      observations[scenario] = checkScenario(path.join(cellDir, scenario), cell, scenario, savedHtml);
    }
    cells.push({ site, provider, receiptSha256: item.sha256, observations });
  }
  return { fixtureOnly:true, configHash:CONFIG, caseCount:cells.length, scenariosPerCase:SCENARIOS.length,
    corpus: { policyUrl: POLICY_URL, savedPolicySha256: SAVED_POLICY, analyzerSourceSha256: SOURCE },
    receiptSha256: sha(rawManifest), cells };
}

module.exports = { checkInventory, readAttachment, verifyBrowserMatrix };
