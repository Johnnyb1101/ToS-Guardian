'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { canonicalJson, digest, isHash, seal } = require('./final-corpus-lib');
const { localPath } = require('./maintenance-local-path');

const PLAN_KEYS = ['approvalId', 'planHash', 'limitMicrodollars', 'overheadMicrodollars', 'calls'];
const CALL_KEYS = ['id', 'maxInputTokens', 'maxOutputTokens', 'inputMicrodollarsPerMillion', 'outputMicrodollarsPerMillion'];
const USAGE_KEYS = ['inputTokens', 'outputTokens'];
const RECOVERY_KEYS = ['journalHash', 'journalTailHash', 'requestHash', 'authorizationHash'];
// The observed builder ships without the host smoke-policy module.
const RECOVERY_APPROVAL_ID = 'dep-smoke-live-d6e429083b0d745526b9ed42e80f6e4c0acd2fe9a131637c85b5804d3b4b540a';
const RECOVERY_CAP = 6_080_000;
const JOURNAL_MAX_BYTES = 10000000;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;

function cost(call, inputTokens, outputTokens) {
  const input = BigInt(inputTokens) * BigInt(call.inputMicrodollarsPerMillion);
  const output = BigInt(outputTokens) * BigInt(call.outputMicrodollarsPerMillion);
  return (input + 999999n) / 1000000n + (output + 999999n) / 1000000n;
}

function maximumCost(call) {
  return cost(call, call.maxInputTokens, call.maxOutputTokens);
}

function planKeys(value) {
  return value?.analyzerOutputLimitPolicy === 'continue' ? [...PLAN_KEYS, 'analyzerOutputLimitPolicy'] : PLAN_KEYS;
}

function dependentIds(id) {
  if (!/^(anthropic|openai):(baseline|candidate):[a-zA-Z0-9_-]{1,128}:[1-9][0-9]*:analyzer$/.test(id)) {
    throw new Error('Planned Analyzer required for output-limit settlement');
  }
  const prefix = id.slice(0, -'analyzer'.length);
  return [prefix + 'critic', prefix + 'judge'];
}

function createObservedBudgetPlan(input) {
  const copy = JSON.parse(canonicalJson(input));
  if (!exact(copy, planKeys(copy)) || typeof copy.approvalId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(copy.approvalId)
      || !isHash(copy.planHash) || !nonnegativeInteger(copy.limitMicrodollars) || copy.limitMicrodollars === 0
      || !nonnegativeInteger(copy.overheadMicrodollars) || !Array.isArray(copy.calls) || copy.calls.length === 0) {
    throw new Error('Invalid observed budget plan');
  }
  const ids = new Set();
  let total = BigInt(copy.overheadMicrodollars);
  for (const call of copy.calls) {
    if (!exact(call, CALL_KEYS) || typeof call.id !== 'string' || !call.id.trim() || ids.has(call.id)
        || !CALL_KEYS.slice(1).every(key => nonnegativeInteger(call[key]))) throw new Error('Invalid observed budget call');
    ids.add(call.id);
    total += maximumCost(call);
  }
  if (copy.analyzerOutputLimitPolicy) {
    for (let index = 0; index < copy.calls.length; index += 3) {
      const expected = dependentIds(copy.calls[index].id);
      if (!expected.every((id, offset) => copy.calls[index + offset + 1]?.id === id)) {
        throw new Error('Adjacent planned Critic and Judge dependencies required');
      }
    }
  }
  if (total > MAX_SAFE || total > BigInt(copy.limitMicrodollars)) throw new Error('Full observed reservation exceeds approved limit');
  const plan = seal({ ...copy, totalMicrodollars: Number(total) });
  plan.calls.forEach(Object.freeze);
  Object.freeze(plan.calls);
  return Object.freeze(plan);
}

function checkBudgetPlan(value) {
  const copy = JSON.parse(canonicalJson(value));
  if (!exact(copy, [...planKeys(copy), 'totalMicrodollars', 'hash'])) throw new Error('Sealed observed budget plan required');
  const { totalMicrodollars, hash, ...input } = copy;
  const plan = createObservedBudgetPlan(input);
  if (hash !== plan.hash || totalMicrodollars !== plan.totalMicrodollars) throw new Error('Observed budget plan seal mismatch');
  return plan;
}

class ObservedBudget {
  #plan;
  #attempts = [];
  #skippedCalls = [];
  #halted = false;
  #recovery;
  #fd;
  #lockFd;
  #lock;
  #previous = null;
  #sequence = 0;
  #closed = false;
  #poisoned = false;

  constructor(directory, budgetPlan) {
    this.#plan = checkBudgetPlan(budgetPlan);
    const root = localPath(directory);
    if (!fs.statSync(root).isDirectory()) throw new Error('Existing local observed budget directory required');
    const name = `maintenance-observed-budget-${this.#plan.approvalId}`;
    this.#lock = localPath(path.join(root, `${name}.lock`), { allowMissing: true });
    this.#lockFd = fs.openSync(this.#lock, 'wx', 0o600);
    try {
      fs.writeFileSync(this.#lockFd, 'Exclusive observed evaluation budget lock. Reconcile stale locks before removing them.\n');
      fs.fsyncSync(this.#lockFd);
      const file = localPath(path.join(root, `${name}.jsonl`), { allowMissing: true });
      if (fs.existsSync(file)) {
        this.#fd = fs.openSync(file, 'r+');
        this.#replay();
      } else {
        this.#fd = fs.openSync(file, 'wx+', 0o600);
        this.#append(this.#header());
      }
    } catch (error) {
      this.#releaseDescriptors();
      throw error;
    }
  }

  #header() {
    return { type: 'header', mode: 'observed-v1', budgetPlanHash: this.#plan.hash, reservedMicrodollars: this.#plan.totalMicrodollars };
  }

  #replay() {
    const stat = fs.fstatSync(this.#fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > JOURNAL_MAX_BYTES) throw new Error('Invalid observed budget journal file');
    const raw = fs.readFileSync(this.#fd);
    const bytes = raw.toString('utf8');
    if (!raw.equals(Buffer.from(bytes))) throw new Error('Invalid observed journal encoding');
    let prefixBytes = 0;
    if (!bytes.endsWith('\n')) throw new Error('Incomplete observed budget journal');
    for (const line of bytes.slice(0, -1).split('\n')) {
      const record = JSON.parse(line);
      if (!exact(record, ['sequence', 'previous', 'event', 'hash']) || canonicalJson(record) !== line
          || record.sequence !== this.#sequence || record.previous !== this.#previous
          || record.hash !== digest({ sequence: record.sequence, previous: record.previous, event: record.event })) {
        throw new Error('Observed budget journal integrity mismatch');
      }
      const { event } = record;
      if (this.#sequence === 0) {
        if (canonicalJson(event) !== canonicalJson(this.#header())) throw new Error('Observed budget plan mismatch');
      } else if (event?.type === 'recover-before-dispatch') {
        const { type, ...proof } = event;
        this.#checkRecovery(proof, raw.subarray(0, prefixBytes));
        this.#applyRecovery(proof);
      } else {
        this.#apply(event);
      }
      this.#previous = record.hash;
      this.#sequence++;
      prefixBytes += Buffer.byteLength(line) + 1;
    }
    if (this.#pending()) throw new Error('Unresolved observed attempt requires reconciliation');
  }

  #pending() {
    const last = this.#attempts.at(-1);
    return last?.status === 'reserved' ? last : undefined;
  }

  #ready() {
    if (this.#closed || this.#poisoned) throw new Error('Observed budget closed or poisoned');
  }

  #append(event) {
    const record = seal({ sequence: this.#sequence, previous: this.#previous, event });
    const bytes = Buffer.from(canonicalJson(record) + '\n');
    try {
      const end = fs.fstatSync(this.#fd).size;
      if (end + bytes.length > JOURNAL_MAX_BYTES) throw new Error('Observed budget journal size exceeded');
      for (let offset = 0; offset < bytes.length;) {
        const written = fs.writeSync(this.#fd, bytes, offset, bytes.length - offset, end + offset);
        if (written <= 0) throw new Error('Observed budget journal write made no progress');
        offset += written;
      }
      fs.fsyncSync(this.#fd);
      this.#previous = record.hash;
      this.#sequence++;
    } catch (error) {
      this.#poisoned = true;
      throw error;
    }
  }

  get #plannedCursor() {
    return this.#attempts.length + this.#skippedCalls.length;
  }

  #requireNext(id, requestHash) {
    if (this.#halted) throw new Error('Observed budget halted');
    if (this.#pending()) throw new Error('Unresolved observed attempt');
    const call = this.#plan.calls[this.#plannedCursor];
    if (!call || call.id !== id || !isHash(requestHash)) throw new Error('Next planned observed call and exact request hash required');
    if (this.#recovery && !this.#attempts.length && this.#recovery.requestHash !== requestHash) throw new Error('Recovered request hash mismatch');
    return call;
  }

  #requirePending(id) {
    const attempt = this.#pending();
    if (!attempt || attempt.id !== id) throw new Error('Matching pending observed attempt required');
    return attempt;
  }

  #validUsage(usage) {
    const call = this.#plan.calls[this.#plannedCursor - 1];
    return exact(usage, USAGE_KEYS) && nonnegativeInteger(usage.inputTokens) && usage.inputTokens <= call.maxInputTokens
      && nonnegativeInteger(usage.outputTokens) && usage.outputTokens <= call.maxOutputTokens;
  }

  #checkOutputLimit(event) {
    this.#requirePending(event.id);
    const call = this.#plan.calls[this.#plannedCursor - 1];
    if (this.#plan.analyzerOutputLimitPolicy !== 'continue' || !isHash(event.evidenceHash)
        || !this.#validUsage(event.usage) || event.usage.inputTokens === 0 || event.usage.outputTokens !== call.maxOutputTokens
        || call.maxOutputTokens === 0 || !Array.isArray(event.skippedIds)
        || canonicalJson(event.skippedIds) !== canonicalJson(dependentIds(event.id))
        || !event.skippedIds.every((id, offset) => this.#plan.calls[this.#plannedCursor + offset]?.id === id)) {
      throw new Error('Invalid observed Analyzer output-limit settlement');
    }
  }

  #apply(event) {
    if (exact(event, ['type', 'id', 'requestHash']) && event.type === 'reserve') {
      const call = this.#requireNext(event.id, event.requestHash);
      const reservedMicrodollars = Number(maximumCost(call));
      this.#attempts.push({ id: event.id, requestHash: event.requestHash, reservedMicrodollars, status: 'reserved' });
      return reservedMicrodollars;
    }
    const outputLimit = event?.type === 'settle-analyzer-output-limit'
      && exact(event, ['type', 'id', 'usage', 'evidenceHash', 'skippedIds']);
    if (outputLimit || (exact(event, ['type', 'id', 'usage']) && event.type === 'settle')) {
      if (outputLimit) this.#checkOutputLimit(event);
      const attempt = this.#requirePending(event.id);
      if (!this.#validUsage(event.usage)) throw new Error('Invalid observed usage in journal');
      const call = this.#plan.calls[this.#plannedCursor - 1];
      attempt.status = 'settled';
      attempt.usage = event.usage;
      attempt.actualMicrodollars = Number(cost(call, event.usage.inputTokens, event.usage.outputTokens));
      if (outputLimit) {
        attempt.outcome = 'output-limit';
        attempt.evidenceHash = event.evidenceHash;
        this.#skippedCalls.push(...event.skippedIds.map(id => ({ id, analyzerId: event.id, evidenceHash: event.evidenceHash })));
      }
      return;
    }
    if (exact(event, ['type', 'id']) && event.type === 'fail') {
      this.#requirePending(event.id).status = 'unknown-cost';
      this.#halted = true;
      return;
    }
    throw new Error('Unsupported observed budget journal event');
  }

  #checkRecovery(proof, prefix) {
    if (!exact(proof, RECOVERY_KEYS) || !RECOVERY_KEYS.every(key => isHash(proof[key]))
        || this.#plan.approvalId !== RECOVERY_APPROVAL_ID || this.#plan.limitMicrodollars !== RECOVERY_CAP
        || this.#sequence !== 3 || this.#recovery || !this.#halted || this.#attempts.length !== 1
        || this.#attempts[0].status !== 'unknown-cost' || this.#attempts[0].requestHash !== proof.requestHash
        || this.#previous !== proof.journalTailHash || createHash('sha256').update(prefix).digest('hex') !== proof.journalHash) {
      throw new Error('Exact failed first Checkpoint E reservation and recovery proof required');
    }
  }

  #applyRecovery(proof) {
    this.#recovery = proof;
    this.#attempts.pop();
    this.#halted = false;
  }

  recoverBeforeDispatch(input) {
    this.#ready();
    const proof = structuredClone(input);
    const size = fs.fstatSync(this.#fd).size;
    if (size > JOURNAL_MAX_BYTES) throw new Error('Invalid observed budget journal size');
    const bytes = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const read = fs.readSync(this.#fd, bytes, offset, size - offset, offset);
      if (!read) throw new Error('Incomplete observed budget journal');
      offset += read;
    }
    this.#checkRecovery(proof, bytes);
    this.#append({ type: 'recover-before-dispatch', ...proof });
    this.#applyRecovery(proof);
  }

  reserve(id, requestHash) {
    this.#ready();
    this.#requireNext(id, requestHash);
    const event = { type: 'reserve', id, requestHash };
    this.#append(event);
    return this.#apply(event);
  }

  settle(id, usage) {
    this.#ready();
    this.#requirePending(id);
    let copy;
    try { copy = JSON.parse(canonicalJson(usage)); } catch { /* Unusable usage must durably halt the budget. */ }
    if (!this.#validUsage(copy)) {
      this.fail(id);
      throw new Error('Missing, invalid or over-cap observed usage');
    }
    const event = { type: 'settle', id, usage: copy };
    this.#append(event);
    this.#apply(event);
  }

  settleAnalyzerOutputLimit(id, usage, evidenceHash) {
    this.#ready();
    const event = { type: 'settle-analyzer-output-limit', id, usage: JSON.parse(canonicalJson(usage)),
      evidenceHash, skippedIds: dependentIds(id) };
    this.#checkOutputLimit(event);
    this.#append(event);
    this.#apply(event);
  }

  fail(id) {
    this.#ready();
    this.#requirePending(id);
    const event = { type: 'fail', id };
    this.#append(event);
    this.#apply(event);
  }

  snapshot() {
    this.#ready();
    return {
      limitMicrodollars: this.#plan.limitMicrodollars,
      overheadMicrodollars: this.#plan.overheadMicrodollars,
      reservedMicrodollars: this.#plan.totalMicrodollars,
      halted: this.#halted,
      attempts: structuredClone(this.#attempts),
      ...(this.#plan.analyzerOutputLimitPolicy && { plannedCursor: this.#plannedCursor, skippedCalls: structuredClone(this.#skippedCalls) }),
      ...(this.#recovery && { recovery: structuredClone(this.#recovery) }),
    };
  }

  #releaseDescriptors() {
    this.#closed = true;
    try { if (this.#fd !== undefined) fs.closeSync(this.#fd); }
    finally { fs.closeSync(this.#lockFd); }
  }

  close() {
    if (this.#closed) throw new Error('Observed budget closed');
    this.#releaseDescriptors();
    if (this.#poisoned || this.#pending()) throw new Error('Poisoned or unresolved observed budget requires reconciliation; lock retained');
    fs.unlinkSync(localPath(this.#lock));
  }
}

function openObservedBudget(directory, budgetPlan) {
  return new ObservedBudget(directory, budgetPlan);
}

module.exports = { createObservedBudgetPlan, openObservedBudget, observedCallCost: cost };
