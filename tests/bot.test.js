// Offline tests for lens-bot (v111b). Run: node tests/bot.test.js   (no network, no state.json writes)
const path = require('path'); const fs = require('fs'); const os = require('os'); const crypto = require('crypto');
process.chdir(path.join(__dirname, '..'));
// Tests must never append to the production audit log or stage repository files.
const testAuditDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lens-bot-audit-test-'));
process.env.AUDIT_FILE = path.join(testAuditDir, 'audit.jsonl');
const testStateFile = path.join(testAuditDir, 'state.json');
fs.writeFileSync(testStateFile, '{}');
process.env.LENS_STATE_FILE = testStateFile;
process.on('exit', () => { try { fs.rmSync(testAuditDir, { recursive: true, force: true }); } catch (e) { } });
const bot = require('../bot.js'); const audit = require('../audit.js'); const live = require('../live.js'); const noteAlerts = require('../notealerts.js'); const economicCalendar = require('../economic-calendar.js'); const macroDesk = require('../desk.js'); const stateAudit = require('../tools/audit-state.js'); const { CFG, S, nominate, ruleCheck, manage, lossWindows, riskRail, wR, lens } = bot;
let pass = 0, fail = 0; const ok = (name, cond, info) => { if (cond) { pass++; console.log('  ✓', name); } else { fail++; console.log('  ✗', name, info == null ? '' : JSON.stringify(info).slice(0, 300)); } };
const fx = n => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', n + '.json')));


async function testNoteAlerts() {
  const rows = noteAlerts.conditions({ BTCUSDT: [
    { id: 'note123', txt: 'close above 100', alert: true, tf: '4H' },
    { txt: 'close above 101', alert: true, tf: '4H' },
    { id: 'bad id', txt: 'close above 102', alert: true, tf: '4H' },
    { id: 'deleted', txt: 'close above 103', alert: true, del: true }
  ] });
  ok('note alerts require stable opaque IDs; no ID/text fallback is persisted', rows.length === 1 && rows[0].noteId !== 'note123' && /^[a-f0-9]{64}$/.test(rows[0].noteId) && rows[0].id === 'BTCUSDT|4H|' + rows[0].noteId, rows);
  const redacted = noteAlerts.safeAlertLog([{ id: 'BTCUSDT|4H|note123|300', noteId: 'note123', bar: 300, ts: 400, sym: 'BTCUSDT', tf: '4H', conf: 90, note: 'private close above 100', trigger: 'private level 100', px: 101, tg: 'ok' }], rows);
  ok('persisted/public bot alert log redacts note IDs, note text, exact trigger, and price', redacted.length === 1 && !('note' in redacted[0]) && !('px' in redacted[0]) && !/private|note123/.test(JSON.stringify(redacted[0])) && !/100/.test(redacted[0].trigger) && redacted[0].noteId === rows[0].noteId);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lens-note-alert-test-'));
  try {
    const passphrase = 'test-passphrase-only';
    const saltText = 'c2FsdC1maXh0dXJl';
    const iv = crypto.randomBytes(12);
    const key = crypto.pbkdf2Sync(Buffer.from(passphrase, 'utf8'), Buffer.from('fc-notes:' + saltText, 'utf8'), 150000, 32, 'sha256');
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plain = Buffer.from(JSON.stringify({ notes: { BTCUSDT: [{ id: 'enc-note', txt: 'close above 100', alert: true }] } }), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString('base64');
    fs.writeFileSync(path.join(dir, 'notes.json'), JSON.stringify({ v: 1, enc: true, salt: saltText, iv: iv.toString('base64'), data: encrypted }));
    const decrypted = noteAlerts.loadNotes(dir, { NOTES_PASSPHRASE: passphrase });
    ok('encrypted app notes decrypt only with the matching NOTES_PASSPHRASE', decrypted.status === 'ok' && decrypted.notes.BTCUSDT[0].id === 'enc-note' && noteAlerts.loadNotes(dir, {}).status.includes('NOTES_PASSPHRASE') && noteAlerts.loadNotes(dir, { NOTES_PASSPHRASE: 'wrong' }).status === 'wrong NOTES_PASSPHRASE or invalid encrypted notes');
    const secretLoaded = noteAlerts.loadNotes(dir, { NOTES_JSON: JSON.stringify({ notes: { BTCUSDT: [{ id: 'secret-note', txt: 'close above 100', alert: true }] } }), GITHUB_ACTIONS: 'true' });
    ok('private NOTES_JSON secret takes precedence and is accepted by Actions without writing a file', secretLoaded.status === 'ok' && secretLoaded.source === 'NOTES_JSON secret' && secretLoaded.notes.BTCUSDT[0].id === 'secret-note');

    const bars = Array.from({ length: 62 }, (_, i) => {
      const c = i === 60 ? 101 : 99;
      return { t: i * 144e5, o: c, h: c + 0.6, l: c - 0.6, c, v: 100 };
    });
    fs.writeFileSync(path.join(dir, 'notes.json'), JSON.stringify({ notes: { BTCUSDT: [{ id: 'note123', txt: 'close above 100', alert: true, tf: '4H' }] } }));
    const refusedPlaintext = noteAlerts.loadNotes(dir, { GITHUB_ACTIONS: 'true' });
    ok('plaintext notes.json is refused in GitHub Actions', refusedPlaintext.notes && !Object.keys(refusedPlaintext.notes).length && /refused plaintext/.test(refusedPlaintext.status));
    const state = { noteAlerts: { seen: { 'BTCUSDT|4H|note123': { bar: 0, until: 0, at: Date.now(), status: 'private close above 100' }, 'private note text': { bar: 1, at: Date.now() } }, log: [{ id: 'BTCUSDT|4H|note123|0', noteId: 'note123', bar: 0, ts: 1, sym: 'BTCUSDT', tf: '4H', conf: 80, note: 'old private text', trigger: 'level 100', px: 100 }] } };
    let promptText = '', tgText = '', llmCalls = 0, tgCalls = 0;
    const deps = {
      klinesAny: async () => bars,
      llm: async prompt => { promptText = prompt; llmCalls++; return { results: [{ id: rows[0].id, met: true, confidence: 92, reason: 'aligned' }] }; },
      tgSend: async text => { tgText = text; tgCalls++; },
      log: () => {}
    };
    await noteAlerts.run(state, { noteAlerts: { enabled: true, minConf: 70, cooldownBars: 6 } }, deps, dir, {});
    const hit = state.noteAlerts.log[0];
    ok('bot note alert triggers locally on a fresh closed-candle crossing before secondary AI confirmation', llmCalls === 1 && state.noteAlerts.lastRun.hits === 1 && /CHECKED_RULE/.test(promptText) && /close above 100/.test(promptText));
    ok('Telegram may include the private note and exact trigger, but persisted state/public feed contains neither', tgCalls === 1 && /close above 100/.test(tgText) && /100/.test(tgText) && !!hit && !('note' in hit) && !('px' in hit) && !/private note text|close above 100|level 100/.test(JSON.stringify(state.noteAlerts)));
    ok('legacy note-alert state is scrubbed and dedup keys are constrained to current stable IDs', Object.keys(state.noteAlerts.seen).every(k => k === rows[0].id) && !JSON.stringify(state.noteAlerts).includes('note123') && !JSON.stringify(state.noteAlerts).includes('private note text') && !JSON.stringify(state.noteAlerts).includes('private close above 100'));
    await noteAlerts.run(state, { noteAlerts: { enabled: true, minConf: 70, cooldownBars: 6 } }, deps, dir, {});
    ok('a repeated run on the same closed bar does not call AI or Telegram again', llmCalls === 1 && tgCalls === 1);
    const vetoState = {}; let vetoTelegram = 0;
    await noteAlerts.run(vetoState, { noteAlerts: { enabled: true, minConf: 70 } }, {
      klinesAny: async () => bars,
      llm: async () => ({ results: [{ id: rows[0].id, met: false, confidence: 99 }] }),
      tgSend: async () => { vetoTelegram++; }
    }, dir, {});
    ok('AI is only a secondary veto: a local trigger is not alerted when AI returns met=false', vetoState.noteAlerts.lastRun.hits === 0 && vetoState.noteAlerts.log.length === 0 && vetoTelegram === 0);
    const malformedState = {};
    await noteAlerts.run(malformedState, { noteAlerts: { enabled: true, minConf: 70 } }, { klinesAny: async () => bars, llm: async () => ({ results: [{ id: rows[0].id, met: 'true', confidence: 99 }] }) }, dir, {});
    ok('malformed note-alert AI schema is reported as partial and never becomes an alert', malformedState.noteAlerts.lastRun.status === 'partial' && malformedState.noteAlerts.lastRun.errors.length > 0 && malformedState.noteAlerts.lastRun.hits === 0);
    const missingProviderState = {};
    await noteAlerts.run(missingProviderState, { noteAlerts: { enabled: true } }, { klinesAny: async () => bars }, dir, {});
    ok('missing deps.llm fails closed instead of bypassing the shared LLM budget', missingProviderState.noteAlerts.lastRun.status === 'error' && missingProviderState.noteAlerts.lastRun.errors.some(x => /shared LLM provider not configured/.test(x)) && !JSON.stringify(missingProviderState.noteAlerts).includes('deps.llm is not a function'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function testDataQualityAndCalibration() {
  const previousApply = CFG.applyCalibSizing, previousCalibration = S.calibration;
  S.calibration = { n: 100, minN: 60, overConfident: ['80-89'], bins: [{ bin: '80-89', lo: 80, hi: 90 }], sizeMult: 0.7 };
  CFG.applyCalibSizing = false;
  ok('in-sample calibration is report-only and cannot change sizing by default', bot.calibMult(85) === 1);
  CFG.applyCalibSizing = true;
  ok('calibration sizing requires an explicit opt-in', bot.calibMult(85) === 0.7);
  CFG.applyCalibSizing = previousApply;
  S.calibration = previousCalibration;

  const duplicateRows = [
    { id: 'paper-row', sym: 'BTCUSDT', tf: '4H', strategy: 'ICHI', side: 'SHORT', barTime: '2026-01-01T00:00:00.000Z', rr: 1, score: 85 },
    { id: 'shadow-row', sym: 'BTCUSDT', tf: '4H', strategy: 'ICHI', side: 'SHORT', barTime: '2026-01-01T00:00:00.000Z', rr: -1, score: 85 }
  ];
  const calibration = bot.calibration(duplicateRows);
  ok('calibration removes duplicate paper/shadow signal identities and reports the count', calibration && calibration.n === 1 && calibration.duplicatesRemoved === 1);
  const malformedRows = bot.uniqueCalibrationRows([{ rr: 1, score: 85 }, { rr: '1', score: 85 }, {}]);
  ok('calibration reports invalid and unkeyed inputs instead of silently coercing them', malformedRows.rows.length === 1 && malformedRows.invalid === 2 && malformedRows.unkeyed === 1);

  const response = { asset: 'BTCUSDT', timeframe: '1D', side: 'LONG', score: 82, stop_loss: 90, horizon_days: 5, reasons: ['valid'] };
  ok('AI shadow accepts a well-formed LONG schema', bot.validateAiShadowSignal(response, 'BTCUSDT', 100).ok);
  ok('AI shadow accepts explicit NONE but rejects unknown sides and malformed JSON', bot.validateAiShadowSignal({ asset: 'BTCUSDT', timeframe: '1D', side: 'NONE', score: 40, horizon_days: 5 }, 'BTCUSDT', 100).ok && !bot.validateAiShadowSignal({ ...response, side: 'BUY' }, 'BTCUSDT', 100).ok && !bot.validateAiShadowSignal({ raw: '{broken' }, 'BTCUSDT', 100).ok);
  ok('AI shadow requires numeric score/horizon/stop fields instead of coercing strings or null', !bot.validateAiShadowSignal({ ...response, score: '82' }, 'BTCUSDT', 100).ok && !bot.validateAiShadowSignal({ ...response, score: null }, 'BTCUSDT', 100).ok && !bot.validateAiShadowSignal({ ...response, horizon_days: '5' }, 'BTCUSDT', 100).ok && !bot.validateAiShadowSignal({ ...response, stop_loss: '90' }, 'BTCUSDT', 100).ok);
  ok('AI shadow rejects a stop on the wrong side and a mismatched asset', !bot.validateAiShadowSignal({ ...response, stop_loss: 101 }, 'BTCUSDT', 100).ok && !bot.validateAiShadowSignal({ ...response, asset: 'ETHUSDT' }, 'BTCUSDT', 100).ok);

  const outOfOrder = [
    { rr: -1, closedAt: '2026-01-03T00:00:00.000Z' },
    { rr: -1, closedAt: '2026-01-02T00:00:00.000Z' },
    { rr: 2, closedAt: '2026-01-01T00:00:00.000Z' }
  ];
  const chronological = bot.stats(outOfOrder);
  ok('max drawdown uses chronological timestamps, not the stored array order', chronological && chronological.maxDD === 2 && chronological.drawdownBasis === 'timestamp-ascending', chronological);
  const numericChronological = bot.stats([{ rr: -3, closedAt: Date.parse('2026-01-01T00:00:00Z') }, { rr: 2, closedAt: Date.parse('2026-01-02T00:00:00Z') }]);
  ok('chronological drawdown accepts numeric epoch timestamps', numericChronological && numericChronological.maxDD === 3 && numericChronological.drawdownBasis === 'timestamp-ascending', numericChronological);

  const rows = [
    { id: 'a', sym: 'BTCUSDT', tf: '4H', strategy: 'ICHI', side: 'LONG', rr: 1, openedAt: '2026-01-01T01:00:00Z', closedAt: '2026-01-01T02:00:00Z' },
    { id: 'b', sym: 'ETHUSDT', tf: '4H', strategy: 'ICHI', side: 'LONG', rr: 1, openedAt: '2026-01-01T03:00:00Z', closedAt: '2026-01-01T04:00:00Z' },
    { id: 'c', sym: 'SOLUSDT', tf: '1D', strategy: 'LENS', side: 'SHORT', rr: -2, openedAt: '2026-01-02T01:00:00Z', closedAt: '2026-01-02T02:00:00Z' }
  ];
  const independent = bot.independence(rows);
  ok('trade-weighted and equal-weight cluster metrics are explicitly labelled non-comparable', independent && independent.weighting.directlyComparable === false && independent.note.includes('not total trade R'));
  const quality = bot.metricsAudit(rows, { historyComplete: false, closedCount: 3, legacyRows: 3 }, 3, [rows[0]]);
  ok('data quality marks capped shadow rows, paper/shadow overlap and incomplete risk history', quality.status === 'DEGRADED' && quality.shadowClosed.atRetentionLimit && quality.paperShadowOverlap.duplicateObservations === 1 && !quality.riskLedger.historyComplete && quality.warnings.length >= 3);

  const audited = stateAudit.auditSnapshot({
    lastRun: '2026-01-02T03:00:00Z', shadowClosed: rows, closed: [rows[0]],
    riskLedger: { historyComplete: false, closedCount: 3, legacyRows: 3 },
    noteAlerts: { lastRun: { status: 'redacted' }, log: [{ note: 'PRIVATE_NOTE_MUST_NOT_LEAK' }] }
  }, { keepShadow: 3 });
  ok('offline state audit exposes aggregates/overlap warnings but never serializes note text', audited.readOnly && audited.status === 'DEGRADED' && audited.shadow.tradeWeighted.sumR === 0 && audited.shadow.equalWeightedUtcDaySideClusters.sumR === -1 && audited.paperShadowOverlap.duplicateObservations === 1 && !JSON.stringify(audited).includes('PRIVATE_NOTE_MUST_NOT_LEAK'));
  const normalizedOverlap = stateAudit.auditSnapshot({
    shadowClosed: [{ ...rows[0], id: 'shadow-copy', sym: 'btcusdt', tf: '4h', strategy: 'ichi', side: 'long', signalAt: Date.parse('2026-01-01T01:00:00.000Z'), openedAt: undefined }],
    closed: [rows[0]]
  }, { keepShadow: 10 });
  ok('paper/shadow audit normalizes symbol casing and ISO/epoch timestamp formats', normalizedOverlap.paperShadowOverlap.duplicateObservations === 1);
  const clockAudit = stateAudit.auditSnapshot({ lastRun: '2026-12-12T11:31:08.930Z', shadowClosed: [{ rr: 1, openedAt: '2026-11-17T16:00:00.000Z' }], riskLedger: { historyComplete: true } }, { keepShadow: 600 }, Date.parse('2026-09-20T23:59:59.999Z'));
  ok('read-only state audit flags future timestamps against an explicit as-of clock', clockAudit.clockSkew.futureTimestampFields === 2 && clockAudit.warnings.some(x => /persisted timestamps/.test(x)));
}

async function testEconomicCalendar() {
  const now = Date.UTC(2026, 8, 20, 12), rows = [
    { date: new Date(now + 2 * 3600000).toISOString(), title: 'CPI year over year', currency: 'USD', country: 'US', importance: 1, actual: null, forecast: null, previous: 3.2, unit: '%' },
    { date: new Date(now + 4 * 3600000).toISOString(), title: 'Low impact survey', currency: 'EUR', country: 'EU', importance: -1, actual: null, forecast: 0, previous: 1 }
  ];
  economicCalendar.clearCache(); let calls = 0, requested = null;
  const mockFetch = async url => { calls++; requested = new URL(String(url)); return { ok: true, status: 200, json: async () => ({ status: 'ok', result: rows }) }; };
  const data = await economicCalendar.fetchEconomicCalendar({ now, from: now - 86400000, to: now + 8 * 86400000, countries: ['US', 'EU'], force: true, fetch: mockFetch });
  ok('economic calendar requests a bounded provider URL with explicit dates and country scope', requested && requested.origin === 'https://economic-calendar.tradingview.com' && requested.pathname === '/events' && requested.searchParams.get('countries') === 'US,EU' && data.status === 'ok' && calls === 1);
  ok('calendar normalizer maps provider importance 1/0/-1 and preserves unpublished values as null', data.events[0].importance === 'high' && data.events[0].actual === null && data.events[0].forecast === null && data.events[0].previous === 3.2 && data.events[1].importance === 'low');
  const compact = economicCalendar.compactCalendar(data, now, 30), risk = economicCalendar.riskSummary(data, now);
  ok('macro context excludes low-impact noise while retaining high-impact event and null fields verbatim', compact.events.length === 1 && compact.events[0].actual === null && compact.events[0].forecast === null && compact.events[0].actualStatus === 'not_published_or_unavailable' && /null means/.test(compact.missingValues));
  ok('risk summary highlights the next high-impact event within 24 hours without forecasting direction', risk.nextHighImpact && risk.nextHighImpact.impact === 'high' && risk.highImpactNext24h.length === 1);
  const ctx = { sym: 'BTCUSDT', tf: '4H', side: 'LONG', metal: false, live: {}, calendar: compact, packet: { _strategy: 'ICHI', trade: { entry: 100, stop: 98, target_1: 104, target_2: 106 }, scores: { long: 80, short: 20 }, trend: { htf_bias: 'UP' }, regime: 'TREND', regime_quadrant: { quadrant: 'Q1' }, candle: { c: 100 }, structure: {}, levels: {}, volatility: { atr: 1 } }, bt: null };
  const macroText = macroDesk.macroPrompt(ctx), judgeText = macroDesk.judgePrompt(ctx, { tech: {}, macro: {}, sent: {} }, {}, bot.CFG, { fails: [], warns: [] }), debateText = macroDesk.debatePrompt(ctx, { tech: {}, macro: {}, sent: {} });
  ok('macro analyst receives structured calendar dates, impact and null actual/forecast as canonical data',macroText.includes('ECONOMIC_CALENDAR')&&macroText.includes('CPI year over year')&&macroText.includes('"forecast":null')&&/never invent/i.test(macroText));
  ok('risk manager and bull/bear debate receive the same upcoming calendar context',judgeText.includes('ECONOMIC_CALENDAR')&&judgeText.includes('CPI year over year')&&/holding horizon/i.test(judgeText)&&/gap\/slippage/i.test(judgeText)&&debateText.includes('ECONOMIC_CALENDAR'));
  const cached = await economicCalendar.fetchEconomicCalendar({ now: now + 60000, fetch: async () => { calls++; throw new Error('must use cache'); } });
  ok('economic calendar is cached for five minutes to avoid repeated bot/API calls', cached.status === 'ok' && calls === 1);
  const stale = await economicCalendar.fetchEconomicCalendar({ now: now + 600000, force: true, fetch: async () => { throw new Error('offline test'); } });
  ok('calendar refresh failure marks cached data stale instead of pretending it is current', stale.status === 'stale' && stale.events.length === 2 && /offline test/.test(stale.warning));
  const invalid = await economicCalendar.fetchEconomicCalendar({ now, from: now, to: now + 32 * 86400000, force: true, fetch: mockFetch });
  ok('invalid calendar ranges fail closed and never trigger a provider request', invalid.status === 'unavailable' && calls === 1);
  economicCalendar.clearCache(); let outageCalls = 0;
  const unavailable = await economicCalendar.fetchEconomicCalendar({ now, force: true, fetch: async () => { outageCalls++; throw new Error('offline'); } });
  const backoff = await economicCalendar.fetchEconomicCalendar({ now: now + 30000, fetch: async () => { outageCalls++; throw new Error('retry should be deferred'); } });
  ok('unavailable calendar fetches use a short retry backoff instead of hammering the provider per candidate', unavailable.status === 'unavailable' && backoff.status === 'unavailable' && outageCalls === 1);
  economicCalendar.clearCache();
}

async function testBotRiskJudgeCalendar() {
  const oldFetch = global.fetch, oldKeys = macroDesk.geminiKeys, oldMakeLLM = macroDesk.makeLLM, oldUse = bot.CFG.useGemini, oldRequire = bot.CFG.requireAI;
  const now = Date.now(); let promptText = '', calls = 0;
  economicCalendar.clearCache();
  macroDesk.geminiKeys = () => ['test-key'];
  macroDesk.makeLLM = () => ({ model: 'test-model', call: async prompt => { promptText = prompt; return { decision: 'WAIT', confidence: 80 }; } });
  global.fetch = async url => { calls++; return { ok: true, status: 200, json: async () => ({ result: [{ date: new Date(now + 3600000).toISOString(), title: 'CPI TEST', currency: 'USD', country: 'US', importance: 1, actual: null, forecast: null, previous: 3.1, unit: '%' }] }) }; };
  bot.CFG.useGemini = true; bot.CFG.requireAI = true;
  try {
    const packet = { trade: { entry: 100, stop: 98, target_1: 104, target_2: 106 }, scores: { long: 80, short: 20 } };
    const d = await bot.judge(packet, 'LONG', { fails: [], warns: [] }, null);
    ok('standalone bot risk judge reads the schedule, includes it in its prompt, and returns a compact risk summary',calls===1&&promptText.includes('ECONOMIC_CALENDAR')&&promptText.includes('CPI TEST')&&promptText.includes('"forecast":null')&&d.calendarRisk?.nextHighImpact?.event==='CPI TEST');
    ok('standalone judge explicitly treats high impact as event risk, not a directional forecast',/CALENDAR_RISK/.test(promptText)&&/do not infer direction from impact/i.test(promptText));
  } finally { global.fetch = oldFetch; macroDesk.geminiKeys = oldKeys; macroDesk.makeLLM = oldMakeLLM; bot.CFG.useGemini = oldUse; bot.CFG.requireAI = oldRequire; economicCalendar.clearCache(); }
}

async function testLiveRequestLock() {
  const priorFetch = global.fetch; let fetchCalls = 0; global.fetch = async () => { fetchCalls++; throw new Error('network should not be called'); };
  try {
    const preview = await live._req({ enabled: true, dryRun: true }, 'POST', '/local-only-preview', { size: '1' });
    ok('dry-run bridge returns only a local preview without signing credentials or network access', preview.dryRun === true && preview.localOnly === true && preview.request.path === '/local-only-preview' && !('signature' in preview.request) && fetchCalls === 0);
    let blocked = false; try { await live._req({ enabled: true, dryRun: false }, 'POST', '/local-only-preview', { size: '1' }); } catch (e) { blocked = /execution hard-locked/.test(e.message); }
    ok('dryRun:false is hard-rejected before any network access', blocked && fetchCalls === 0);
    const state = { positions: [], live: { events: [], errors: [], open: 0 } };
    const opened = await live.open(state, { live: { enabled: true, dryRun: true } }, { sym: 'BTCUSDT', cls: 'crypto' }, () => {});
    ok('open never creates a live position even if config mistakenly enables the flag', opened === null && /execution hard-locked/.test(state.live.gate) && fetchCalls === 0);
    const legacy = { sym: 'BTCUSDT', live: { status: 'OPEN', dryRun: false, ordId: 'legacy-order' } };
    const legacyClose = await live.close(state, { live: { enabled: false, dryRun: true } }, legacy, 'SL', () => {});
    ok('legacy non-dry-run positions remain OPEN and are surfaced as unmanaged', legacyClose.blocked === true && legacy.live.status === 'OPEN' && state.live.unmanaged.length === 1 && fetchCalls === 0);
    const simulated = { sym: 'ETHUSDT', live: { status: 'OPEN', dryRun: true } };
    const localClose = await live.close(state, { live: { enabled: false, dryRun: true } }, simulated, 'SL', () => {});
    ok('local simulation positions can be closed without network access', localClose.ok === true && localClose.localOnly === true && simulated.live.status === 'CLOSED' && fetchCalls === 0);
  } finally { global.fetch = priorFetch; }
}
{
  const invalidStatePath = path.join(testAuditDir, 'invalid-state.json'); fs.writeFileSync(invalidStatePath, '{malformed');
  const invalidState = bot.readStateFile(invalidStatePath);
  ok('malformed persisted state is reported, not silently treated as a fresh account', invalidState.data === null && !!invalidState.error);
  const auditHistoryPath = path.join(testAuditDir, 'existing-audit.jsonl'); fs.writeFileSync(auditHistoryPath, 'fixture history');
  ok('empty/missing state plus nonempty audit history requires reconciliation', bot.stateHistoryConflict({ data: {}, error: null, missing: false }, auditHistoryPath));
  ok('empty state without audit history remains distinguishable as fresh bootstrap', !bot.stateHistoryConflict({ data: {}, error: null, missing: true }, path.join(testAuditDir, 'absent-audit.jsonl')));
}
{
  ok('audit tests use a temporary file, not production audit.jsonl', audit.FILE === process.env.AUDIT_FILE && audit.FILE !== path.join(path.dirname(__dirname), 'audit.jsonl'));
  const rec = audit.append('TEST_CANON', { arr: [{ x: 1, nested: { b: 2, a: 3 } }] });
  const before = fs.readFileSync(audit.FILE, 'utf8'); const good = audit.verify();
  ok('audit v2 verifies recursively canonicalized nested arrays', !!rec && good.ok && good.tamperProtected && good.versionedV2 === 1, good);
  const row = JSON.parse(before.trim()); row.d.arr[0].nested.b = 999;
  fs.writeFileSync(audit.FILE, JSON.stringify(row) + '\n');
  const changed = audit.verify();
  ok('audit v2 rejects a nested-array payload mutation', !changed.ok && changed.why === 'hash mismatch', changed);
  const damaged = fs.readFileSync(audit.FILE, 'utf8');
  const refused = audit.append('MUST_NOT_EXTEND_BROKEN_CHAIN', { safe: false });
  ok('audit append refuses to extend a broken chain', refused === null && fs.readFileSync(audit.FILE, 'utf8') === damaged);
  fs.writeFileSync(audit.FILE, before);
  const next = audit.append('TEST_AFTER_RESTORE', { safe: true });
  ok('audit append refreshes its tail after a verified restore', !!next && next.seq === 2 && audit.verify().ok);
  const legacyData = { simple: 1 }, legacyTime = '2026-01-01T00:00:00.000Z', legacyEv = 'LEGACY_TEST';
  const legacyHash = crypto.createHash('sha256').update('GENESIS' + JSON.stringify(legacyData) + legacyTime + legacyEv).digest('hex');
  fs.writeFileSync(audit.FILE, JSON.stringify({ seq: 1, t: legacyTime, prev: 'GENESIS', hash: legacyHash, ev: legacyEv, d: legacyData }) + '\n');
  const legacyCheck = audit.verify();
  ok('audit verifier retains continuity for a valid v1 record with an explicit legacy warning', legacyCheck.ok && legacyCheck.legacyV1 === 1 && !legacyCheck.tamperProtected);
  const migrated = audit.append('TEST_V2_AFTER_V1', { nested: [{ x: 1 }] }); const mixed = audit.verify();
  ok('v2 records can extend a verified legacy chain without hiding its warning', !!migrated && migrated.cv === 2 && mixed.ok && mixed.legacyV1 === 1 && mixed.versionedV2 === 1, mixed);
}
{
  const cfg = { live: { enabled: true, minShadowClusters: 1, minTrades: 1, demo: true, dryRun: true } };
  const state = { shadowIndep: { clusters: 1 }, stats: { all: { n: 1, avg: 0.2, pf: 1.1 } }, halted: null };
  const enabled = live.gate(state, cfg);
  ok('exchange gate stays hard-locked even when evidence and dry-run settings pass', !enabled.ok && /execution hard-locked/.test(enabled.why), enabled);
  const disabled = live.gate(state, { live: { enabled: false, dryRun: true } });
  ok('live.enabled=false remains explicitly disabled', !disabled.ok && /not boolean true/.test(disabled.why), disabled);
  const nonDry = live.gate(state, { live: { ...cfg.live, dryRun: false } });
  ok('non-dry-run exchange request is hard-rejected', !nonDry.ok && /execution hard-locked/.test(nonDry.why), nonDry);
}
{
  ok('crypto paper entry is refused when no executable ticker price exists', !bot.paperFillGate('BTCUSDT', null, true).ok);
  ok('crypto paper entry is allowed only with a valid ticker and explicit liveFill', bot.paperFillGate('BTCUSDT', 100, true).ok);
  ok('disabling executable ticker fills fails closed for crypto', !bot.paperFillGate('BTCUSDT', null, false).ok);
  ok('non-crypto signal-reference mode is labelled, not called an exchange fill', bot.paperFillGate('EURUSD', null, true).source === 'signal-reference-no-executable-ticker');
}

const nom = (f) => { S.seen = {}; S.lastCard = {}; const p = lens.packet(f.sym, f.tf, f.k, null, 'N/A'); return nominate(f.sym, 'crypto', f.tf, f.k, p, { extendedN: 0 }); };

console.log('\nphase B nomination (real ETHUSDT 4H windows from the 5y backtest)');
{ const f = fx('lens'); const c = nom(f); const ids = c.map(x => x.strategy + ':' + x.side);
  ok('LENS setup bar: ICHI is nominated alongside LENS (was blocked before v111)', c.some(x => x.strategy === 'ICHI' && x.side === f.side) && c.some(x => x.strategy === 'LENS'), ids);
  ok('barKey contains the strategy', c.every(x => x.barKey.split('|')[2] === x.strategy), c.map(x => x.barKey)); }
{ const f = fx('stalesweep'); const c = nom(f); const ids = c.map(x => x.strategy + ':' + x.side);
  ok('old sweep entry in window: no SWEEP card (entryI fix) and ICHI nominated', !c.some(x => x.strategy === 'SWEEP') && c.some(x => x.strategy === 'ICHI' && x.side === f.side), ids); }
{ const f = fx('plain'); const c = nom(f); ok('plain ICHI bar nominated with expected side', c.some(x => x.strategy === 'ICHI' && x.side === f.side), c.map(x => x.strategy + ':' + x.side));
  // per-strategy cooldown: a LENS card 2 bars ago must not block ICHI; an ICHI card must
  S.lastCard = { [f.sym + '|4H|LENS']: { t: f.k[f.k.length - 2].t - 2 * 144e5, side: f.side } }; S.seen = {};
  const p = lens.packet(f.sym, f.tf, f.k, null, 'N/A'); let c2 = nominate(f.sym, 'crypto', f.tf, f.k, p, { extendedN: 0 });
  ok('LENS cooldown does not block ICHI', c2.some(x => x.strategy === 'ICHI'));
  S.lastCard = { [f.sym + '|4H|ICHI']: { t: f.k[f.k.length - 2].t - 2 * 144e5, side: f.side } }; S.seen = {}; c2 = nominate(f.sym, 'crypto', f.tf, f.k, p, { extendedN: 0 });
  ok('ICHI cooldown blocks ICHI same side', !c2.some(x => x.strategy === 'ICHI')); S.lastCard = {}; }
{ // chase → flagged, not dropped
  const f = fx('plain'); const k = f.k.map(b => ({ ...b })); const L = k.length - 2; const S0 = lens.series(k, null); const e20 = S0.e20[L], A = S0.atr[L];
  const push = f.side === 'LONG' ? e20 + 3 * A : e20 - 3 * A; k[L] = { ...k[L], c: push, h: Math.max(k[L].h, push), l: Math.min(k[L].l, push) }; k[L + 1] = { ...k[L + 1], o: push, c: push, h: Math.max(k[L + 1].h, push), l: Math.min(k[L + 1].l, push) };
  S.seen = {}; const ctx = { extendedN: 0 }; const p = lens.packet(f.sym, f.tf, k, null, 'N/A'); const c = nominate(f.sym, 'crypto', f.tf, k, p, ctx);
  ok('extended entry is kept as a chase-flagged card (shadow), counter incremented', ctx.extendedN > 0 && c.every(x => x.chase === true), { n: c.length, ext: ctx.extendedN }); }

{ const f = fx('plain'); const old = CFG.labStrategies; CFG.labStrategies = []; S.seen = {}; const p = lens.packet(f.sym, f.tf, f.k, null, 'N/A'); const c = nominate(f.sym, 'crypto', f.tf, f.k, p, { extendedN: 0 }); CFG.labStrategies = old;
  ok('no signal → returns an empty array (never undefined)', Array.isArray(c) && c.length === 0, c); }

console.log('\nruleCheck');
{ const p = { regime_quadrant: { quadrant: 'Q1', size_multiplier: 1 }, trend: { htf_bias: 'DOWN' }, extension_atr_from_ema50: -4.5, structure_extras: {}, chart_patterns: { patterns: [] }, trade: { entry: 100, stop: 103, target_1: 95.5, target_2: 91 }, _strategy: 'ICHI' };
  const rc = ruleCheck(p, 'SHORT', { all: { n: 20, avg_r: -0.3 } });
  ok('ext50 ≥4 is a warn, not a fail', !rc.fails.some(f => /EMA50/.test(f)) && rc.warns.some(f => /EMA50/.test(f)), rc);
  ok('v135: TM for ICHI is a WARN (labelled as the LENS record), not a fail', !rc.fails.some(f => /Time Machine/.test(f)) && rc.warns.some(f => /Time Machine \(رکورد ستاپ LENS/.test(f)), rc);
  { const pl = Object.assign({}, p, { _strategy: 'LENS' }); const r3 = ruleCheck(pl, 'SHORT', { all: { n: 20, avg_r: -0.3 } }); ok('TM stays a hard fail for LENS', r3.fails.some(f => /Time Machine/.test(f)), r3.fails); }
  ok('no minRR fail (T2 = 3R by construction)', !rc.fails.some(f => /R:R/.test(f)) && rc.rr === 3, rc);
  const rc2 = ruleCheck(p, 'LONG', null); ok('counter-HTF LONG fails; wrong-side plan fails (sanity gate)', rc2.fails.length >= 2, rc2.fails); }

console.log('\nmanage: base + shadow A/B exits');
{ const mk = (c, i) => ({ t: i * 144e5, o: c, h: c + 0.4, l: c - 0.4, c, v: 1 }); const px = [100, 99, 97, 95.2, 97, 99.5, 100.3, 99, 96, 93, 90.5, 90]; const k = px.map(mk); k.push(mk(90, px.length));
  const pos = { side: 'SHORT', entry: 100, stop: 103, t1: 95.5, t2: 91, tf: '4H', sym: 'X', lastBarT: 0, bars: 0, t1hit: false }; const r = manage(pos, k);
  ok('base: T1 then T2 = 2.25 gross', r && r.out === 'T2' && r.gross === 2.25, r);
  ok('altBE: stopped at entry after T1 → 0.75 gross (−cost)', r.altBE && r.altBE.out === 'T1_THEN_SL' && Math.abs(r.altBE.rr - (0.75 - (r.costR * 6 / 10 + 0.02))) < 0.1, r.altBE);
  ok('altTR: 3×ATR trail never tighter than initial here → T2', r.altTR && r.altTR.out === 'T2', r.altTR);
  const k2 = [mk(100, 0), mk(101, 1), mk(102, 2), mk(103.5, 3), mk(104, 4)]; const p2 = { side: 'SHORT', entry: 100, stop: 103, t1: 95.5, t2: 91, tf: '4H', sym: 'X', lastBarT: 0, bars: 0, t1hit: false }; const r2 = manage(p2, k2);
  ok('straight SL: all three variants −1 gross', r2.gross === -1 && r2.altBE.out === 'SL' && r2.altTR.out === 'SL', r2); }

console.log('\nmanage: skip candles that began before the recorded paper fill');
{ const step = 36e5, t0 = Date.UTC(2026, 0, 1, 12); const mkb = (i, h, l, c) => ({ t: t0 + i * step, o: c, h, l, c, v: 1 });
  const k = [mkb(0, 101, 99, 100), mkb(1, 104, 99, 100), mkb(2, 105, 99, 100), mkb(3, 106, 99, 100), mkb(4, 101, 99, 100), mkb(5, 102, 99, 100), mkb(6, 101, 99, 100), mkb(7, 101, 99, 100), mkb(8, 101, 99, 100)];
  const entryTimeMs = Date.UTC(2026, 0, 1, 17, 1); const firstManageBarT = Date.UTC(2026, 0, 1, 18);
  const pos = { side: 'SHORT', entry: 100, stop: 103, t1: 97, t2: 94, tf: '1H', sym: 'X', entryTimeMs, firstManageBarT, lastBarT: t0, bars: 0, t1hit: false };
  const r = manage(pos, k);
  ok('pre-fill stop-touching candles are not managed; only full post-fill bars count', r === null && pos.bars === 2 && pos.lastBarT === Date.UTC(2026, 0, 1, 19), { r, bars: pos.bars, lastBarT: pos.lastBarT }); }

console.log('\nrails: historical risk units and persistent stop rule');
{ const base = CFG.account * CFG.riskPct / 100; const oldDaily = CFG.dailyLossR, oldWeekly = CFG.weeklyLossR, oldRuns = S.runs, oldLastRun = S.lastRun, oldHalted = S.halted, oldLedger = S.riskLedger;
  S.closed = [{ rr: -1, riskUSD: base / 4, closedAt: new Date().toISOString() }];
  ok('wR weights by risk taken when legacy record lacks riskBaseUSD', Math.abs(wR(S.closed[0]) + 0.25) < 1e-9, wR(S.closed[0]));
  ok('wR uses the risk base captured at entry, not today\'s config', Math.abs(wR({ rr: -1, riskUSD: 10, riskBaseUSD: 5 }) + 2) < 1e-9, wR({ rr: -1, riskUSD: 10, riskBaseUSD: 5 }));
  const lw = lossWindows(); ok('lossWindows uses the stored historical risk base when present', Math.abs(lw.dayR + 0.25) < 1e-9, lw);
  S.runs = 0; S.lastRun = null; S.closed = []; S.riskLedger = null; const freshLedger = bot.ensureRiskLedger();
  bot.addClosedRisk({ rr: 1, riskUSD: base / 2, riskBaseUSD: base });
  ok('new risk ledger persists weighted R independently of retained closed rows', freshLedger.historyComplete && freshLedger.closedCount === 1 && Math.abs(freshLedger.weightedClosedR - 0.5) < 1e-9, freshLedger);
  S.positions = []; S.closed = Array.from({ length: 16 }, () => ({ rr: -1, riskUSD: base, riskBaseUSD: base, closedAt: new Date().toISOString() }));
  S.riskLedger = { version: 1, weightedClosedR: -16, closedCount: 16, historyComplete: true, legacyRows: 0 }; S.halted = null; CFG.dailyLossR = null; CFG.weeklyLossR = null;
  const rail = riskRail(1, 50, 'crypto', 'SHORT'); ok('stop rule fires from persistent weighted ledger and latches', rail && rail.status === 'ALERT_ONLY_STOPRULE' && S.halted && S.halted.totalR === -16, rail);
  const latched = riskRail(1, 50, 'crypto', 'SHORT'); ok('latched stop blocks later entries even if the rolling total changes', latched && latched.status === 'ALERT_ONLY_STOPRULE');
  const appendAudit = audit.append; audit.append = () => null; S.halted = null;
  const auditFail = riskRail(1, 50, 'crypto', 'SHORT');
  ok('risk halt stays latched when its audit write fails', auditFail && S.halted && S.halted.auditFailed && /ثبت audit ناموفق/.test(auditFail.why), auditFail);
  let resumeFailedClosed = false; try { bot.resumeRiskHalt('unit-test audit failure'); } catch (e) { resumeFailedClosed = /Audit write failed/.test(e.message); }
  ok('risk halt cannot resume when the audit write fails', resumeFailedClosed && !!S.halted);
  audit.append = appendAudit; S.halted = null;
  const retryHalt = riskRail(1, 50, 'crypto', 'SHORT');
  ok('risk halt only resumes with an explicit reason', retryHalt && S.halted && bot.resumeRiskHalt('unit-test-only explicit resume') && S.halted === null);
  S.runs = 1; S.lastRun = new Date().toISOString(); S.closed = [{ rr: 1, riskUSD: base }]; S.riskLedger = { version: 1, weightedClosedR: 1, closedCount: 1, historyComplete: false, legacyRows: 1 }; S.halted = null;
  const incomplete = riskRail(1, 50, 'crypto', 'SHORT'); ok('incomplete legacy risk history fails closed', incomplete && incomplete.status === 'ALERT_ONLY_STOPRULE' && /تاریخچهٔ ریسک کامل/.test(incomplete.why), incomplete);
  S.closed = []; S.halted = oldHalted; S.riskLedger = oldLedger; S.runs = oldRuns; S.lastRun = oldLastRun; CFG.dailyLossR = oldDaily; CFG.weeklyLossR = oldWeekly; }

console.log('\ndrift: paused state must not disappear into collecting');
{ const oldClosed = S.closed, oldShadowClosed = S.shadowClosed, oldDrift = S.drift, oldResume = CFG.driftResume, oldResumeReason = CFG.driftResumeReason;
  S.closed = Array.from({ length: 26 }, (_, i) => ({ id: 'drift-' + i, strategy: 'ICHI', tf: '4H', rr: 0.1, closedAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString() })); S.shadowClosed = [];
  S.drift = { paused: { 'ICHI|4H': { since: '2026-01-01T00:00:00.000Z', why: 'test pause', rollAvg: -0.32, rollPF: 0.59 } }, report: {} };
  CFG.driftResume = ['ICHI|4H']; CFG.driftResumeReason = '';
  let d = bot.driftGuard();
  ok('drift pause remains effective until resume has an explicit reason', !!d.paused['ICHI|4H'] && /fresh non-sensitive.*required/.test(d.report['ICHI|4H'].status), d.report['ICHI|4H']);
  CFG.driftResumeReason = 'API key: REDACTED'; d = bot.driftGuard();
  ok('sensitive-looking drift reasons are refused without being audited', !!d.paused['ICHI|4H'] && /fresh non-sensitive.*required/.test(d.report['ICHI|4H'].status), d.report['ICHI|4H']);
  CFG.driftResumeReason = 'unit-test-only approved resume'; d = bot.driftGuard();
  ok('reasoned drift resume is audited and clears the latch once', !d.paused['ICHI|4H'] && d.report['ICHI|4H'].status === 'COLLECTING (26/30)', d.report['ICHI|4H']);
  d.paused['ICHI|4H'] = { since: '2026-02-01T00:00:00.000Z', why: 'test re-pause' }; d = bot.driftGuard();
  ok('a consumed drift reason cannot silently resume a later pause', !!d.paused['ICHI|4H'] && /already consumed/.test(d.report['ICHI|4H'].status), d.report['ICHI|4H']);
  S.closed = oldClosed; S.shadowClosed = oldShadowClosed; S.drift = oldDrift;
  if (oldResume === undefined) delete CFG.driftResume; else CFG.driftResume = oldResume;
  if (oldResumeReason === undefined) delete CFG.driftResumeReason; else CFG.driftResumeReason = oldResumeReason; }

console.log('\nengine');
{ ok('THR follows config.minScore', lens.setThr(CFG.minScore) === CFG.minScore);
  // HTF boundary: daily closes flat 100 for 70 days then 200 → bias flips UP from day 70; 4H bars on day 70 must still see day 69 (NEUTRAL), bars on day 71 see day 70 (UP)
  const d0 = Date.UTC(2024, 0, 1); const hk = Array.from({ length: 80 }, (_, i) => { const c = i < 70 ? 100 : 200; return { t: d0 + i * 864e5, o: c, h: c, l: c, c, v: 1 }; });
  const k = []; for (let i = 0; i < 80; i++) for (let h = 0; h < 6; h++) k.push({ t: d0 + i * 864e5 + h * 144e5, o: 1, h: 1, l: 1, c: 1, v: 1 });
  const bias = lens.series(k, hk).htf; const at = (day, h) => bias[day * 6 + h];
  ok('HTF: last 4H bar of day 70 uses day 69 (closed) → NEUTRAL', at(70, 5) === 'NEUTRAL', at(70, 5));
  ok('HTF: first 4H bar of day 71 (t == day-71 open) uses day 70 → UP', at(71, 0) === 'UP', at(71, 0));
  ok('HTF: no bar on day 70 is UP (no look-ahead into the forming day)', [0, 1, 2, 3, 4, 5].every(h => at(70, h) !== 'UP')); }

/* v132e: setup score (shadow field) */
{ const mk = (n, f) => Array.from({ length: n }, (_, i) => { const c = f(i); return { t: i * 3600e3, o: c - 0.2, h: c + 0.5, l: c - 0.5, c, v: 100 }; });
  const up = mk(400, i => 100 + i * 0.3); const r = bot.setupScore(up, 'LONG'), r2 = bot.setupScore(up, 'SHORT');
  ok('setupScore: uptrend LONG gets EMA+HTF points', r && r.why.includes('EMA') && r.why.includes('HTF'), JSON.stringify(r));
  ok('setupScore: uptrend SHORT lower than LONG', r2 && r2.sc < r.sc, JSON.stringify(r2));
  ok('setupScore: short history → null', bot.setupScore(up.slice(0, 100), 'LONG') === null);
  const fr = bot.filterReport([{ side: 'LONG', rr: 1, setupScore: 5, closedAt: '2026-01-01' }, { side: 'LONG', rr: -1, setupScore: null, closedAt: '2026-01-02' }]);
  ok('filterReport: setup score ≥5 filter present and scoped to rows with a score', fr.allTime['setup score ≥5'] && fr.allTime['setup score ≥5'].all.n === 1, JSON.stringify(fr.allTime['setup score ≥5'] && fr.allTime['setup score ≥5'].all)); }

/* v133: order-flow shadow + day-gate A/B */
{ const OF = require('../orderflow.js');
  ok('orderflow: symbol base', OF.base('BTC-USDT-SWAP') === 'BTC' && OF.base('XAUUSDT') === 'XAU' && OF.base('1000PEPEUSDT') === '1000PEPE');
  ok('orderflow: usd parse', OF.usd('$5.64M') === 5640000 && OF.usd('$4.8K') === 4800 && OF.usd(null) === null);
  const fr = bot.filterReport([{ side: 'LONG', rr: 1, closedAt: '2026-01-01', of: { flowAligned: true, bookAligned: null, absorbAgainst: false, bigAligned: true } }, { side: 'LONG', rr: -1, closedAt: '2026-01-02', of: null }]);
  ok('filterReport: orderflow arms present, scoped to rows with data', fr.allTime['orderflow: 5m flow aligned'].all.n === 1 && fr.allTime['orderflow: book (OBI) aligned'].all.n === 0 && fr.allTime['orderflow: no absorption against'].kept.n === 1);
  const S0 = { closed: [{ openedAt: '2026-11-25T01:00:00Z', rr: -1 }, { openedAt: '2026-11-25T03:00:00Z', rr: 0.8 }], positions: [] };
  ok('dayGate: skip after first win of the UTC day', bot.dayGate(S0, '2026-11-25T05:00:00Z') === 'SKIP_AFTER_WIN');
  ok('dayGate: skip after 3 tries (closed+open)', bot.dayGate({ closed: [{ openedAt: '2026-11-25T01:00:00Z', rr: -1 }, { openedAt: '2026-11-25T02:00:00Z', rr: -1 }], positions: [{ openedAt: '2026-11-25T03:00:00Z' }] }, '2026-11-25T05:00:00Z') === 'SKIP_MAX_TRIES');
  ok('dayGate: new day resets', bot.dayGate(S0, '2026-11-26T05:00:00Z') === 'TAKEN');
  const rep = bot.dayGateReport([{ openedAt: '2026-11-25T01:00:00Z', rr: 1, dayGate: 'TAKEN' }, { openedAt: '2026-11-25T05:00:00Z', rr: -1, dayGate: 'SKIP_AFTER_WIN' }, { openedAt: '2026-11-26T05:00:00Z', rr: -1, dayGate: 'TAKEN' }]);
  ok('dayGateReport: base 3 trades / variant 2 / skipped 1', rep.n === 3 && rep.variant.n === 2 && rep.skipped.n === 1 && rep.days === 2); }


/* v135 #245: signal ≠ paper trade; seen/retry; expiry; dedupe */
console.log('\nv135 signals / funnel / seen');
{ const { sigRecord, sigStatusMap, FUN } = bot;
  const m = sigStatusMap('ALERT_ONLY_CAP'); ok('CAP-blocked valid setup stays ACTIVE (paperResult=CAP)', m.setupValid && m.publishPolicy === 'ACTIVE' && m.paperResult === 'CAP', m);
  ok('shadow-only is SHADOW, not ACTIVE', sigStatusMap('ALERT_ONLY_SHADOW').publishPolicy === 'SHADOW');
  ok('rules-rejected is setupValid=false', sigStatusMap('REJECTED_RULES').setupValid === false && sigStatusMap('REJECTED_LAB').setupValid === false);
  ok('opened paper → ACTIVE/OPENED', sigStatusMap('OPENED_PAPER').paperResult === 'OPENED');
  S.signals = []; const bar = '2026-01-01T00:00:00.000Z'; const al = { ts: new Date().toISOString(), barTime: bar, sym: 'BTCUSDT', cls: 'crypto', tf: '4H', side: 'SHORT', strategy: 'ICHI', status: 'ALERT_ONLY_CAP', entry: 100, stop: 103, t1: 95.5, t2: 91, rr: 3, reasons: ['cap'] };
  const cnd = { barKey: 'BTCUSDT|4H|ICHI|SHORT|' + bar }; const p0 = FUN.published; sigRecord(al, cnd, { time: bar }); sigRecord(al, cnd, { time: bar });
  ok('re-running the same bar does not duplicate the signal (stable id)', S.signals.length === 1 && S.signals[0].id === cnd.barKey, S.signals.map(x => x.id));
  ok('expiresAt = next candle close (bar open + 2×TF)', Date.parse(S.signals[0].expiresAt) - Date.parse(bar) === 2 * 144e5, S.signals[0].expiresAt);
  ok('barClose = bar open + TF', Date.parse(S.signals[0].barClose) - Date.parse(bar) === 144e5);
  ok('entry zone ±0.25R around entry', S.signals[0].entryZone[0] === 99.25 && S.signals[0].entryZone[1] === 100.75, S.signals[0].entryZone);
  ok('pushed flag set once → no duplicate notifications', S.signals[0].pushed === true && FUN.published === p0 + 2 /* counter counts evaluations, record is single */);
  al.status = 'OPENED_PAPER'; sigRecord(al, cnd, { time: bar }); ok('later status update overwrites in place (CAP → OPENED)', S.signals.length === 1 && S.signals[0].paperResult === 'OPENED');
  S.signals = []; }
{ // open candle never signals: nominate() evaluates L = k.length-2 (last CLOSED bar); mutating the forming bar must not change the nomination
  const f = fx('plain'); const k = f.k.map(b => ({ ...b })); const L = k.length - 1; k[L] = { ...k[L], c: k[L].c * 1.05, h: k[L].h * 1.05 }; S.seen = {}; S.lastCard = {};
  const p1 = lens.packet(f.sym, f.tf, f.k, null, 'N/A'); const c1 = nominate(f.sym, 'crypto', f.tf, f.k, p1, { extendedN: 0 }); S.seen = {}; S.lastCard = {};
  const p2 = lens.packet(f.sym, f.tf, k, null, 'N/A'); const c2 = nominate(f.sym, 'crypto', f.tf, k, p2, { extendedN: 0 });
  ok('forming (open) candle does not change the nomination', JSON.stringify(c1.map(x => x.barKey)) === JSON.stringify(c2.map(x => x.barKey)), [c1.length, c2.length]); S.seen = {}; S.lastCard = {}; }
{ // seen/retry semantics (unit): the deep phase now sets seen only after a packet; a data failure increments retry and keeps the candidate re-nominatable
  const src = fs.readFileSync(path.join(__dirname, '..', 'bot.js'), 'utf8'); const i1 = src.indexOf("const k = await klinesAny(sym, tf, 1000)"), i2 = src.indexOf("S.seen[cnd.barKey] = Date.now(); delete S.retry[cnd.barKey];");
  ok('seen is written AFTER deep data + packet (source order)', i1 > 0 && i2 > i1 && src.slice(i1, i2).includes('S.retry[cnd.barKey] = (S.retry[cnd.barKey] || 0) + 1'));
  const f = fx('plain'); S.seen = {}; S.lastCard = {}; S.retry = {}; const p = lens.packet(f.sym, f.tf, f.k, null, 'N/A'); const a = nominate(f.sym, 'crypto', f.tf, f.k, p, { extendedN: 0 }); const key = a[0] && a[0].barKey;
  S.retry[key] = 1; S.lastCard = {}; const b = nominate(f.sym, 'crypto', f.tf, f.k, p, { extendedN: 0 });
  ok('candidate with a transient data failure (retry=1, not seen) is re-nominated next run', key && b.some(x => x.barKey === key));
  S.seen[key] = Date.now(); S.lastCard = {}; const c = nominate(f.sym, 'crypto', f.tf, f.k, p, { extendedN: 0 }); ok('once seen, the same bar is not re-nominated', !c.some(x => x.barKey === key)); S.seen = {}; S.retry = {}; }


/* v136 #250: one policy predicate + shadow cap in the deep pick */
console.log('\nv136 policy predicate / shadow cap');
{ const sw = bot.shadowWhy;
  ok('ICHI 4H SHORT crypto → live-eligible (null)', sw('crypto', '4H', 'ICHI', 'SHORT', false) === null);
  ok('ICHI 4H LONG → shadow by side', /LONG/.test(sw('crypto', '4H', 'ICHI', 'LONG', false) || ''));
  ok('LENS 4H SHORT → shadow by strategy', /LENS/.test(sw('crypto', '4H', 'LENS', 'SHORT', false) || ''));
  ok('ICHI 1H SHORT → shadow by timeframe', /1H/.test(sw('crypto', '1H', 'ICHI', 'SHORT', false) || ''));
  ok('metal → shadow by class', /metal/.test(sw('metal', '4H', 'ICHI', 'SHORT', false) || ''));
  ok('chase → shadow', /ATR/.test(sw('crypto', '4H', 'ICHI', 'SHORT', true) || ''));
  // pick simulation: same loop as phase C
  const mk = (sym, tf, strategy, side) => ({ sym, cls: 'crypto', tf, strategy, side, chase: false, pre: { time: '2026-01-01T00:00:00Z' } });
  const cands = [mk('A', '1H', 'LENS', 'SHORT'), mk('B', '1H', 'LENS', 'SHORT'), mk('C', '1H', 'LENS', 'LONG'), mk('D', '1H', 'ICHI', 'SHORT'), mk('E', '4H', 'ICHI', 'SHORT'), mk('F', '4H', 'ICHI', 'LONG'), mk('G', '1D', 'ICHI', 'SHORT')];
  const prio = c => (bot.PRIO[c.strategy] || 0) * 100 - (c.chase ? 50 : 0) - (sw(c.cls, c.tf, c.strategy, c.side, c.chase) ? 25 : 0);
  cands.sort((a, b) => prio(b) - prio(a) || (a.sym < b.sym ? -1 : 1));
  ok('live-eligible ICHI 4H/1D SHORT rank first', cands[0].sym === 'E' && cands[1].sym === 'G', cands.map(x => x.sym));
  const picked = []; let shadowN = 0; const maxShadow = 2;
  for (const x of cands) { if (picked.length >= 4) break; if (sw(x.cls, x.tf, x.strategy, x.side, x.chase)) { if (shadowN >= maxShadow) continue; shadowN++; } picked.push(x); }
  ok('pick of 4: 2 live + at most 2 shadow', picked.length === 4 && picked.filter(x => sw(x.cls, x.tf, x.strategy, x.side, x.chase)).length === 2 && picked.some(x => x.sym === 'E') && picked.some(x => x.sym === 'G'), picked.map(x => x.sym));
  ok('FUN has shadowDeferred counter', 'shadowDeferred' in bot.FUN); }

/* v136b #255 flow snapshot */
console.log('\nv136b flow snapshot (REST, shadow-only)');
{ const FS = require('../flowsnap.js');
  ok('flags SHORT: +funding, crowded long, taker selling → aligned', (() => { const f = FS.flags({ funding: 0.0003, lsRatio: 1.4, taker1h: 0.4, oiChg1hPct: 1.2 }, 'SHORT'); return f.fundAligned === true && f.crowdAligned === true && f.takerAligned === true && f.oiRising === true; })());
  ok('flags LONG with same picture → not aligned', (() => { const f = FS.flags({ funding: 0.0003, lsRatio: 1.4, taker1h: 0.4, oiChg1hPct: -0.2 }, 'LONG'); return f.fundAligned === false && f.crowdAligned === false && f.takerAligned === false && f.oiRising === false; })());
  ok('neutral band → null (no opinion)', (() => { const f = FS.flags({ funding: 0.00001, lsRatio: 1.05, taker1h: 0.52, oiChg1hPct: null }, 'SHORT'); return f.fundAligned === null && f.crowdAligned === null && f.takerAligned === null && f.oiRising === null; })());
  // offline snapshot through an injected fetcher (OKX response shapes as of 2026-11-27)
  FS.use(async u => { if (/funding-rate/.test(u)) return { data: [{ fundingRate: '0.0002' }] }; if (/open-interest\?/.test(u)) return { data: [{ oiUsd: '1904755112.2' }] }; if (/long-short/.test(u)) return { data: [['1', '2.89'], ['0', '2.9']] };
    if (/taker-volume/.test(u)) return { data: Array.from({ length: 12 }, () => ['t', '150', '100']) }; if (/open-interest-volume/.test(u)) return { data: Array.from({ length: 13 }, (_, i) => ['t', String(1000 - i * 2), '1']) }; return { data: [] }; });
  const p = FS.snapshot({}, 'BTCUSDT', 'SHORT', null); p.then(async r => { ok('snapshot: parsed funding/oi/ls/taker/oiChg', r.funding === 0.0002 && r.oiUsd === 1904755112 && r.lsRatio === 2.89 && r.taker1h === 0.4 && Math.abs(r.oiChg1hPct - 2.46) < 0.01, r);
    ok('snapshot flags for SHORT all aligned', r.fundAligned && r.crowdAligned && r.takerAligned && r.oiRising, r); FS.use(null);
    const fr = bot.filterReport([{ side: 'SHORT', rr: 1, closedAt: '2026-01-01', fs: { fundAligned: true } }, { side: 'SHORT', rr: -1, closedAt: '2026-01-02', fs: { fundAligned: false } }, { side: 'SHORT', rr: 0.5, closedAt: '2026-01-03', fs: null }]);
    const a = fr.allTime['flow: funding aligned (contrarian)']; ok('filterReport flow arm: kept=1 win, dropped=1 loss, null skipped', a && a.kept.n === 1 && a.dropped.n === 1, a);
    const fs2 = bot.filterReport([{ side: 'SHORT', tf: '4H', hourUtc: 0, rr: 1, closedAt: '2026-01-01' }, { side: 'SHORT', tf: '4H', hourUtc: 16, rr: -1, closedAt: '2026-01-02' }, { side: 'SHORT', tf: '1D', hourUtc: 0, rr: 1, closedAt: '2026-01-03' }]);
    const s1 = fs2.allTime['session: exclude 16:00 UTC candle'], s2 = fs2.allTime['session: 00:00 UTC candle only']; ok('session arms: 4H only, 16:00 dropped / 00:00 kept, 1D skipped', s1 && s1.kept.n === 1 && s1.dropped.n === 1 && s2 && s2.kept.n === 1 && s2.dropped.n === 1, [s1, s2]);
    const fr3 = bot.filterReport([{ side: 'SHORT', rr: 1, closedAt: '2026-01-01', aiSize: 'FULL' }, { side: 'SHORT', rr: -1, closedAt: '2026-01-02', aiSize: 'HALF' }, { side: 'SHORT', rr: 0.5, closedAt: '2026-01-03' }]);
    const h = fr3.allTime['AI size: drop HALF-size calls']; ok('v136d AI size arm: FULL kept, HALF dropped, missing skipped', h && h.kept.n === 1 && h.dropped.n === 1, h);
    { const r = bot.shadowRecord; ok('shadowRecord exported', typeof r === 'function'); const a = { sym: 'T1USDT', cls: 'crypto', tf: '4H', side: 'SHORT', strategy: 'ICHI', barTime: '2026-01-01T00:00:00Z', entry: 100, stop: 102, t1: 97, t2: 94, aiSize: 'HALF' }; bot.S.shadow = []; r(a, 'RULES_REJECTED', { decision: 'SHORT', size: 'HALF', confidence: 60 }); ok('shadow record stores aiSize HALF', bot.S.shadow[0] && bot.S.shadow[0].aiSize === 'HALF', bot.S.shadow[0]); }
    { const mk = (n, volFn) => { const k = []; let c = 100; const t0 = Date.UTC(2026, 0, 1); for (let i = 0; i < n; i++) { const r = volFn(i) * (Math.sin(i * 1.7) > 0 ? 1 : -1); c *= Math.exp(r); k.push({ t: t0 + i * 144e5, o: c, h: c, l: c, c, v: 1 }); } return k; };
      const calm = bot.harRv(mk(400, () => 0.004)); const spike = bot.harRv(mk(400, i => i > 394 ? 0.03 : 0.004));
      ok('HAR-RV: constant vol → ratio ≈ 1, not hot', calm && Math.abs(calm.ratio - 1) < 0.05 && calm.hot === false, calm);
      ok('HAR-RV: last-day spike → hot', spike && spike.ratio > 1.25 && spike.hot === true, spike);
      ok('HAR-RV: too few bars → null', bot.harRv(mk(40, () => 0.004)) === null);
      const fr4 = bot.filterReport([{ side: 'SHORT', rr: 1, closedAt: '2026-01-01', volF: { hot: false } }, { side: 'SHORT', rr: -1, closedAt: '2026-01-02', volF: { hot: true } }, { side: 'SHORT', rr: 0.5, closedAt: '2026-01-03' }]);
      const v = fr4.allTime['vol forecast: drop hot days (HAR-RV)']; ok('vol forecast arm: calm kept, hot dropped, missing skipped', v && v.kept.n === 1 && v.dropped.n === 1, v); }
    await testNoteAlerts();
    testDataQualityAndCalibration();
    await testEconomicCalendar();
    await testBotRiskJudgeCalendar();
    await testLiveRequestLock();
    console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); }); }


/* v133b */
{ const fr = bot.filterReport([{ side: 'LONG', rr: 1, closedAt: '2026-01-01', of: { deltaDivAgainst: false } }, { side: 'LONG', rr: -1, closedAt: '2026-01-02', of: { deltaDivAgainst: true } }, { side: 'SHORT', rr: 1, closedAt: '2026-01-03', of: { deltaDivAgainst: null } }]);
  const a = fr.allTime['orderflow: no delta/price divergence against'];
  ok('filterReport: deltaDiv arm — kept=1 win, dropped=1 loss, null skipped', a && a.all.n === 2 && a.kept.n === 1 && a.kept.avg > 0 && a.dropped.n === 1, JSON.stringify(a)); }

{ const b = bot.bufferMult; ok('bufferMult: inside ±10% band keeps the previous multiplier, outside it moves, first value passes through', b(1.0, 1.05) === 1.0 && b(1.0, 1.2) === 1.2 && b(null, 0.8) === 0.8 && b(0.5, 0.56, 0.1) === 0.56 && b(0.5, 0.54, 0.1) === 0.5); }

{ const H = bot.corrHeat([{ riskUSD: 10, rho: 0.9 }, { riskUSD: 10, rho: 0.5 }, { riskUSD: 10, rho: -0.4 }], 10, 10, 2); const H2 = bot.corrHeat([{ riskUSD: 10, rho: 0.2 }], 10, 10, 3);
  ok('corrHeat: Σ risk×ρ⁺ (negative ρ ignored) + candidate vs cap → scale to fit', Math.abs(H.openR - 1.4) < 1e-9 && H.exceeded && Math.abs(H.scale - 0.6) < 1e-9 && !H2.exceeded && H2.scale === 1, H); }
