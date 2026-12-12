'use strict';
const assert = require('assert');
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Isolate all audit-chain side effects before loading bot.js/audit.js.
const priorAuditFile = process.env.AUDIT_FILE;
const auditTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lens-remediation-audit-'));
const auditFile = path.join(auditTestDir, 'audit.jsonl');
const testStateFile = path.join(auditTestDir, 'state.json');
fs.writeFileSync(testStateFile, '{}');
process.env.AUDIT_FILE = auditFile;
process.env.LENS_STATE_FILE = testStateFile;
process.on('exit', () => {
  try { fs.rmSync(auditTestDir, { recursive: true, force: true }); } catch (_) { }
  if (priorAuditFile === undefined) delete process.env.AUDIT_FILE;
  else process.env.AUDIT_FILE = priorAuditFile;
});

const bot = require('../bot.js');
const audit = require('../audit.js');
const live = require('../live.js');
const noteAlerts = require('../notealerts.js');
const { auditSnapshot } = require('../tools/audit-state.js');
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

function lintWorkflows() {
  const dir = path.join(__dirname, '..', '.github', 'workflows');
  const files = fs.readdirSync(dir).filter(x => /\.ya?ml$/i.test(x));
  assert(files.length > 0, 'workflow files found');
  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    assert(!/uses:\s*actions\/(?:checkout|setup-node)@v\d/i.test(text), `${file}: actions should be pinned to full commit SHA`);
    assert(!/OKX_API_(?:KEY|SECRET|PASSPHRASE)/i.test(text), `${file}: exchange credentials must not be injected`);
  }
  const botWorkflow = fs.readFileSync(path.join(dir, 'bot.yml'), 'utf8');
  assert(/npm test/.test(botWorkflow), 'offline tests must precede bot run');
  assert(/NOTES_JSON:\s*\$\{\{\s*secrets\.NOTES_JSON\s*\}\}/.test(botWorkflow), 'private notes secret is provided');
  assert(/audit\.jsonl/.test(botWorkflow), 'audit chain is persisted when present');
  assert(/timeout-minutes:\s*20/.test(botWorkflow), 'workflow has a bounded job timeout');
}

test('safeAlertLog is exported and strips private content and prices', () => {
  assert.strictEqual(typeof noteAlerts.safeAlertLog, 'function');
  const digest = 'a'.repeat(64), opaqueCondition = { noteId: digest, legacyId: 'opaque', legacyCompositeId: 'BTCUSDT|4H|opaque', id: 'BTCUSDT|4H|' + digest, sym: 'BTCUSDT', tf: '4H' };
  const safe = noteAlerts.safeAlertLog([
    { id: 'BTCUSDT|4H|opaque|10', noteId: 'opaque', bar: 10, ts: 20, sym: 'BTCUSDT', tf: '4H', note: 'secret phrase', trigger: 'at 100', px: 100, confidence: 90, reason: 'private' }
  ], [opaqueCondition]);
  assert.strictEqual(safe.length, 1);
  assert(!JSON.stringify(safe).includes('secret phrase'));
  assert(!JSON.stringify(safe).includes('at 100'));
  assert(!JSON.stringify(safe).includes('opaque'));
  assert.strictEqual(safe[0].noteId, digest);
  assert(!('note' in safe[0]) && !('px' in safe[0]));
});

test('note-alert LLM access is injected from the shared budget; no direct provider client exists', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'notealerts.js'), 'utf8');
  assert(!/generativelanguage\.googleapis\.com|openrouter\.ai\/api\/v1|https?\.request|\bfetch\s*\(/i.test(source));
});

test('NOTES_JSON wins, Actions refuses plaintext, and malformed LLM output is an error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lens-remediation-notes-'));
  try {
    fs.writeFileSync(path.join(dir, 'notes.json'), JSON.stringify({ notes: { BTCUSDT: [{ id: 'file-id', txt: 'private' }] } }));
    const secretDocument = { notes: { ETHUSDT: [{ id: 'secret-id', txt: 'close above 100', alert: true }] } };
    const fromSecret = noteAlerts.loadNotes(dir, { NOTES_JSON: JSON.stringify(secretDocument), GITHUB_ACTIONS: 'true' });
    assert.strictEqual(fromSecret.status, 'ok');
    assert.strictEqual(fromSecret.source, 'NOTES_JSON secret');
    assert(fromSecret.notes.ETHUSDT);
    const invalidShape = noteAlerts.loadNotes(dir, { NOTES_JSON: JSON.stringify({ notes: [] }) });
    assert(/invalid shape/.test(invalidShape.status));
    const refused = noteAlerts.loadNotes(dir, { GITHUB_ACTIONS: 'true' });
    assert(!Object.keys(refused.notes || {}).length);
    assert(/refused plaintext/.test(refused.status));

    const alertNotes = { BTCUSDT: [{ id: 'stable', txt: 'close above 100', alert: true, tf: '4H' }] };
    const rows = noteAlerts.conditions(alertNotes);
    const st = {};
    const bars = Array.from({ length: 62 }, (_, i) => {
      const close = i === 60 ? 101 : 99;
      return { t: i * 144e5, o: close, h: close + 0.6, l: close - 0.6, c: close, v: 100 };
    });
    let llmCalls = 0;
    const deps = {
      klinesAny: async () => bars,
      llm: async () => { llmCalls++; return { results: [{ id: rows[0].id, met: 'yes', confidence: 95 }] }; }
    };
    const env = { NOTES_JSON: JSON.stringify({ notes: alertNotes }) };
    await noteAlerts.run(st, { noteAlerts: { enabled: true, minConf: 70 } }, deps, dir, env);
    assert.strictEqual(st.noteAlerts.lastRun.status, 'partial');
    assert(st.noteAlerts.lastRun.errors.length);
    assert.strictEqual(st.noteAlerts.lastRun.hits, 0);
    const seen = st.noteAlerts.seen[rows[0].id];
    assert.strictEqual(seen.status, 'llm-error');
    assert.strictEqual(seen.attempts, 1);
    assert(seen.retryAt > Date.now());
    await noteAlerts.run(st, { noteAlerts: { enabled: true, minConf: 70 } }, deps, dir, env);
    assert.strictEqual(llmCalls, 1, 'same-bar LLM errors must respect the persisted backoff');
    st.noteAlerts.seen[rows[0].id].retryAt = Date.now() - 1;
    await noteAlerts.run(st, { noteAlerts: { enabled: true, minConf: 70 } }, deps, dir, env);
    assert.strictEqual(llmCalls, 2);
    assert.strictEqual(st.noteAlerts.seen[rows[0].id].attempts, 2);

    const unsafeErrorState = {};
    await noteAlerts.run(unsafeErrorState, { noteAlerts: { enabled: true } }, {
      klinesAny: async () => bars,
      llm: async () => { throw new Error('Bearer fake-secret-token-12345678901234567890'); }
    }, dir, env);
    assert(!JSON.stringify(unsafeErrorState.noteAlerts).includes('fake-secret-token'));
    assert(/details redacted/.test(unsafeErrorState.noteAlerts.lastRun.errors[0]));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('audit chain verifies v1/v2 continuity, refuses tampering, and missing state remains fail-closed', () => {
  assert.strictEqual(audit.FILE, auditFile, 'audit writes must use the isolated test file');
  const legacyData = { simple: 1 };
  const legacyTime = '2026-01-01T00:00:00.000Z';
  const legacyEvent = 'LEGACY_TEST';
  const legacyHash = crypto.createHash('sha256').update('GENESIS' + JSON.stringify(legacyData) + legacyTime + legacyEvent).digest('hex');
  fs.writeFileSync(auditFile, JSON.stringify({ seq: 1, t: legacyTime, prev: 'GENESIS', hash: legacyHash, ev: legacyEvent, d: legacyData }) + '\n');
  const legacy = audit.verify(auditFile);
  assert.strictEqual(legacy.ok, true);
  assert.strictEqual(legacy.legacyV1, 1);
  assert.strictEqual(legacy.tamperProtected, false);

  const next = audit.append('V2_AFTER_V1', { nested: [{ x: 1, y: { b: 2, a: 3 } }] });
  const mixed = audit.verify(auditFile);
  assert(next && next.cv === 2);
  assert.strictEqual(mixed.ok, true);
  assert.strictEqual(mixed.legacyV1, 1);
  assert.strictEqual(mixed.versionedV2, 1);
  assert.strictEqual(mixed.tamperProtected, false);
  assert(bot.stateHistoryConflict({ data: {}, error: null, missing: false }, auditFile));

  const before = fs.readFileSync(auditFile, 'utf8');
  const rows = before.trim().split('\n').map(JSON.parse);
  rows[1].d.nested[0].y.a = 999;
  fs.writeFileSync(auditFile, rows.map(x => JSON.stringify(x)).join('\n') + '\n');
  const tampered = audit.verify(auditFile);
  assert.strictEqual(tampered.ok, false);
  assert.strictEqual(tampered.why, 'hash mismatch');
  const damaged = fs.readFileSync(auditFile, 'utf8');
  assert.strictEqual(audit.append('MUST_NOT_EXTEND_BROKEN_CHAIN', { safe: false }), null);
  assert.strictEqual(fs.readFileSync(auditFile, 'utf8'), damaged);

  const saved = { runs: bot.S.runs, lastRun: bot.S.lastRun, closed: bot.S.closed, riskLedger: bot.S.riskLedger };
  try {
    bot.S.runs = 1;
    bot.S.lastRun = '2026-01-02T00:00:00.000Z';
    bot.S.closed = [{ rr: 1 }];
    bot.S.riskLedger = null;
    const ledger = bot.ensureRiskLedger();
    assert.strictEqual(ledger.historyComplete, false);
    assert.strictEqual(ledger.source, 'legacy-retained-closed');
  } finally { Object.assign(bot.S, saved); }
});

test('persisted timestamps beyond the accepted clock skew make state fail closed', () => {
  const asOf = Date.parse('2026-09-20T23:59:59.999Z');
  const state = { lastRun: '2026-12-12T11:31:08.930Z', closed: [{ openedAt: '2026-11-17T16:00:00.000Z' }] };
  assert.strictEqual(bot.futureTimestampCount(state, asOf), 2);
  assert.strictEqual(bot.stateFutureConflict(state, asOf), true);
  assert.strictEqual(bot.futureTimestampCount({ lastRun: '2026-09-20T23:55:00.000Z' }, asOf), 0);
  assert.strictEqual(bot.stateFutureConflict({ lastRun: '2026-09-20T23:55:00.000Z' }, asOf), false);

  const futureSchedule = {
    lastRun: '2026-09-20T23:55:00.000Z',
    shadow: [{ openedAt: '2026-09-20T20:00:00.000Z', firstManageBarT: Date.parse('2026-09-21T00:00:00.000Z') }]
  };
  assert.strictEqual(bot.futureTimestampCount(futureSchedule, asOf), 0);
  assert.strictEqual(bot.stateFutureConflict(futureSchedule, asOf), false);
  assert.strictEqual(auditSnapshot(futureSchedule, { keepShadow: 600 }, asOf).clockSkew.futureTimestampFields, 0);
});

test('unsafe state guard returns a failing process status instead of a green workflow', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lens-remediation-unsafe-state-'));
  try {
    const stateFile = path.join(dir, 'unsafe.json');
    fs.writeFileSync(stateFile, JSON.stringify({ lastRun: '2099-01-01T00:00:00.000Z' }));
    const child = spawnSync(process.execPath, [path.join(__dirname, '..', 'bot.js')], {
      encoding: 'utf8',
      env: { ...process.env, LENS_STATE_FILE: stateFile, AUDIT_FILE: path.join(dir, 'audit.jsonl') }
    });
    assert.ifError(child.error);
    assert.strictEqual(child.status, 1, child.stderr);
    assert.match(child.stderr, /FATAL: state initialization is unsafe/);
    assert(!child.stdout.includes('universe:'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('malformed risk-ledger metadata cannot be auto-marked complete', () => { 
  const saved = { runs: bot.S.runs, lastRun: bot.S.lastRun, closed: bot.S.closed, riskLedger: bot.S.riskLedger };
  try {
    bot.S.runs = 0;
    bot.S.lastRun = null;
    bot.S.closed = [];
    bot.S.riskLedger = { version: 1, weightedClosedR: 0, historyComplete: 'true' };
    const ledger = bot.ensureRiskLedger();
    assert.strictEqual(ledger.historyComplete, false);
    assert.strictEqual(ledger.source, 'invalid-ledger-rebuilt-incomplete');
  } finally { Object.assign(bot.S, saved); }
});

test('LLM diagnostics redact provider bodies without resetting usage counters', async () => {
  const desk = require('../desk.js');
  const names = ['GEMINI_API_KEYS', 'GEMINI_API_KEY', 'GEMINI_API_KEY_2', 'GEMINI_API_KEY_3', 'GEMINI_API_KEY_4', 'GEMINI_API_KEY_5', 'OPENROUTER_API_KEY'];
  const savedEnv = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const priorFetch = global.fetch;
  const secret = 'fake-secret-token-12345678901234567890';
  names.forEach(name => { delete process.env[name]; });
  process.env.GEMINI_API_KEY = secret;
  global.fetch = async () => ({ ok: false, status: 429, text: async () => JSON.stringify({ error: { message: `API key ${secret} exceeded your current quota; limit: 0` } }) });
  try {
    const today = new Date().toISOString().slice(0, 10);
    const state = { llm: { day: today, v: 6, calls: 7, slots: { 'k1:test-model': { calls: 2, lastErr: `old ${secret}`, reason: `HTTP 403 ${secret}`, exhausted: false } }, raw: [`old ${secret}`] } };
    const llm = desk.makeLLM({ geminiModel: 'test-model', geminiModels: ['test-model'], providerOrder: ['gemini'], dailyLLMBudget: 10, probeMax: 10, maxLLMPerRun: 2, llmMinGapMs: 0 }, state);
    assert.strictEqual(state.llm.calls, 7);
    assert.strictEqual(state.llm.slots['k1:test-model'].calls, 2);
    assert.deepStrictEqual(state.llm.raw, []);
    assert(!JSON.stringify(state.llm).includes(secret));
    try { await llm.call('offline redaction test'); } catch (_) { }
    assert(!JSON.stringify(state.llm).includes(secret));
    assert(state.llm.raw.length > 0 && state.llm.raw.every(row => !row.includes(secret)));
    assert(!state.llm.slots['k1:test-model'].lastErr?.includes(secret));
  } finally {
    global.fetch = priorFetch;
    names.forEach(name => savedEnv[name] === undefined ? delete process.env[name] : process.env[name] = savedEnv[name]);
  }
});

test('calibration deduplicates an overlapping paper/shadow observation', () => {
  const rows = [
    { id: 'paper', sym: 'ETCUSDT', tf: '4H', strategy: 'ICHI', side: 'SHORT', barTime: '2026-12-02T12:00:00.000Z', rr: 1, score: 85 },
    { id: 'shadow', sym: 'etcusdt', tf: '4h', strategy: 'ichi', side: 'short', signalAt: Date.parse('2026-12-02T12:00:00.000Z'), rr: -1, score: 85 }
  ];
  const report = bot.calibration(rows);
  assert(report);
  assert.strictEqual(report.n, 1);
  assert.strictEqual(report.duplicatesRemoved, 1);
});

test('exchange execution has no signing, credential, network, or order-dispatch path', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'live.js'), 'utf8');
  assert(!/createHmac|OKX_API_(?:KEY|SECRET|PASSPHRASE)|\bfetch\s*\(|https?\.request|api\/v5\/(?:trade|account)/i.test(source));
  const gate = live.gate({}, { live: { enabled: true, dryRun: false } });
  assert.strictEqual(gate.ok, false);
  assert(/execution hard-locked/.test(gate.why));
});

test('AI shadow schema is fail-closed; calibration sizing is opt-in and live is disabled', () => {
  const valid = { asset: 'BTCUSDT', timeframe: '1D', side: 'LONG', score: 80, stop_loss: 90, horizon_days: 5 };
  assert.strictEqual(bot.validateAiShadowSignal(valid, 'BTCUSDT', 100).ok, true);
  assert.strictEqual(bot.validateAiShadowSignal({ ...valid, side: 'SELL' }, 'BTCUSDT', 100).ok, false);
  assert.strictEqual(bot.validateAiShadowSignal({ ...valid, stop_loss: 101 }, 'BTCUSDT', 100).ok, false);
  assert.strictEqual(bot.validateAiShadowSignal({ ...valid, asset: 'ETHUSDT' }, 'BTCUSDT', 100).ok, false);
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
  assert.strictEqual(config.applyCalibSizing, false);
  assert.strictEqual(config.live.enabled, false);
  assert.strictEqual(bot.calibMult(85), 1);
});

test('independence weighting is labeled and audit reports cannot leak note text', () => {
  const rows = [
    { id: '1', sym: 'BTCUSDT', tf: '4H', strategy: 'ICHI', side: 'LONG', rr: 1, openedAt: '2026-01-01T01:00:00Z', closedAt: '2026-01-01T02:00:00Z' },
    { id: '2', sym: 'ETHUSDT', tf: '4H', strategy: 'ICHI', side: 'LONG', rr: 1, openedAt: '2026-01-01T03:00:00Z', closedAt: '2026-01-01T04:00:00Z' }
  ];
  const report = bot.independence(rows);
  assert.strictEqual(report.weighting.directlyComparable, false);
  assert.strictEqual(report.tradeStats.total, 2);
  assert.strictEqual(report.clusterStats.total, 1);
  const auditReport = auditSnapshot({ shadowClosed: rows, riskLedger: { historyComplete: false }, noteAlerts: { log: [{ note: 'SHOULD_NOT_LEAK' }] } }, { keepShadow: 2 });
  assert.strictEqual(auditReport.status, 'DEGRADED');
  assert(!JSON.stringify(auditReport).includes('SHOULD_NOT_LEAK'));
});

test('workflow files are SHA-pinned, test before running, and never receive exchange keys', lintWorkflows);

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log('✓', name); }
    catch (error) { failed++; console.error('✗', name, '\n ', error && error.stack || error); }
  }
  console.log(`\nremediation suite: ${tests.length - failed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
