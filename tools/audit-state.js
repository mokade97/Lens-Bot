#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

function timestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.abs(value) < 1e11 ? value * 1000 : value;
  if (typeof value !== 'string' || !value.trim()) return NaN;
  const text = value.trim();
  if (/^\d{10,13}$/.test(text)) { const n = Number(text); return text.length === 10 ? n * 1000 : n; }
  return Date.parse(text);
}

function persistedTimestampCount(data, asOf = Date.now(), toleranceMs = 5 * 60 * 1000) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 0;
  const cutoff = Number(asOf) + Math.max(0, Number(toleranceMs) || 0);
  let count = 0;
  const check = value => { const t = timestampMs(value); if (Number.isFinite(t) && t > cutoff) count++; };
  check(data.lastRun);
  ['initializedAt', 'updatedAt'].forEach(k => check(data.riskLedger && data.riskLedger[k]));
  // firstManageBarT is a planned candle boundary, not an observed event timestamp;
  // it is expected to be in the future for open positions and pending shadow rows.
  const rowFields = ['openedAt', 'closedAt', 'signalAt', 'barTime', 'paperFillAt', 'entryTimeMs', 'lastBarT'];
  ['closed', 'shadowClosed', 'shadow', 'positions', 'alerts', 'signals'].forEach(name => {
    if (Array.isArray(data[name])) data[name].forEach(row => { if (row && typeof row === 'object') rowFields.forEach(k => check(row[k])); });
  });
  if (data.noteAlerts && data.noteAlerts.lastRun) check(data.noteAlerts.lastRun.at);
  ['mom', 'aiSig'].forEach(name => {
    const obj = data[name]; if (!obj || typeof obj !== 'object') return;
    if (obj.lastRun && typeof obj.lastRun === 'object') { check(obj.lastRun.at); check(obj.lastRun.bar); }
    ['open', 'closed', 'history'].forEach(k => { if (Array.isArray(obj[k])) obj[k].forEach(row => { if (row && typeof row === 'object') ['ts', 'at', 'openedAt', 'closedAt', 'bar'].forEach(f => check(row[f])); }); });
  });
  if (Array.isArray(data.funnelHistory)) data.funnelHistory.forEach(x => { if (x) check(x.at); });
  return count;
}

function numberStats(rows, valueKey = 'rr', timestampKey = 'closedAt') {
  const valid = (Array.isArray(rows) ? rows : []).filter(x => x && typeof x[valueKey] === 'number' && Number.isFinite(x[valueKey]));
  if (!valid.length) return { n: 0, winRate: null, avgR: null, sumR: 0, profitFactor: null, maxDrawdownR: 0 };
  const values = valid.map(x => x[valueKey]);
  const sum = values.reduce((a, b) => a + b, 0);
  const wins = values.filter(x => x > 0), losses = values.filter(x => x < 0);
  const grossWin = wins.reduce((a, b) => a + b, 0), grossLoss = -losses.reduce((a, b) => a + b, 0);
  const time = x => timestampMs(x[timestampKey] || x.closedAt || x.openedAt || x.barTime || '');
  const ordered = valid.slice();
  const allTimed = ordered.every(x => Number.isFinite(time(x)));
  if (allTimed) ordered.sort((a, b) => time(a) - time(b));
  else ordered.reverse();
  let equity = 0, peak = 0, maxDD = 0;
  for (const row of ordered) {
    equity += +row[valueKey];
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, peak - equity);
  }
  return {
    n: valid.length,
    winRate: +((wins.length / valid.length) * 100).toFixed(2),
    avgR: +(sum / valid.length).toFixed(4),
    sumR: +sum.toFixed(4),
    profitFactor: grossLoss ? +(grossWin / grossLoss).toFixed(4) : (grossWin ? null : 0),
    maxDrawdownR: +maxDD.toFixed(4),
    drawdownOrder: allTimed ? 'timestamp-ascending' : 'input-reversed-fallback'
  };
}

function auditSnapshot(state, config = {}, auditAsOf = Date.now()) {
  const S = state && typeof state === 'object' ? state : {};
  const parsedAuditTime = timestampMs(auditAsOf);
  const auditTime = Number.isFinite(parsedAuditTime) ? parsedAuditTime : Date.now();
  const skewToleranceMs = 5 * 60 * 1000;
  const futureTimestamps = persistedTimestampCount(S, auditTime, skewToleranceMs);
  const rows = Array.isArray(S.shadowClosed) ? S.shadowClosed : [];
  const paperRows = Array.isArray(S.closed) ? S.closed : [];
  const keep = Number(config.keepShadow) > 0 ? Number(config.keepShadow) : 600;
  const ids = new Set();
  let duplicateIds = 0, missingIds = 0, invalidR = 0, missingTimestamps = 0;
  const strategies = Object.create(null);
  const clusters = Object.create(null);
  const identity = row => {
    if (!row || typeof row !== 'object') return null;
    const parts = [row.sym, row.tf, row.strategy, row.side].map(value => typeof value === 'string' ? value.trim().toUpperCase() : '');
    const time = timestampMs(row.barTime || row.signalAt || row.openedAt || '');
    return parts.every(Boolean) && Number.isFinite(time)
      ? 'signal:' + JSON.stringify(parts.concat([time]))
      : (row.id ? 'id:' + String(row.id).trim() : null);
  };
  const paperIdentities = new Set(paperRows.map(identity).filter(Boolean));
  const paperShadowOverlaps = rows.filter(row => { const key = identity(row); return key && paperIdentities.has(key); }).length;

  for (const row of rows) {
    if (!row || typeof row.rr !== 'number' || !Number.isFinite(row.rr)) invalidR++;
    if (!row || typeof row.id !== 'string' || !row.id.trim()) missingIds++;
    else if (ids.has(row.id)) duplicateIds++;
    else ids.add(row.id);
    if (!row || !Number.isFinite(timestampMs(row.openedAt || row.signalAt || row.barTime || '')) || !Number.isFinite(timestampMs(row.closedAt || ''))) missingTimestamps++;
    if (!row || typeof row.rr !== 'number' || !Number.isFinite(row.rr)) continue;
    const key = `${row.strategy || 'UNKNOWN'}|${row.tf || 'UNKNOWN'}`;
    (strategies[key] ||= []).push(row);
    const openedMs = timestampMs(row.openedAt || row.signalAt || row.barTime || '');
    const day = Number.isFinite(openedMs) ? new Date(openedMs).toISOString().slice(0, 10) : 'INVALID_DATE';
    const clusterKey = `${day}|${row.side || 'UNKNOWN'}`;
    (clusters[clusterKey] ||= []).push(+row.rr);
  }

  const clusterRows = Object.entries(clusters).map(([key, values]) => ({
    key,
    rr: values.reduce((a, b) => a + b, 0) / values.length,
    closedAt: key.slice(0, 10) + 'T23:59:59.999Z'
  }));
  const strategyTf = {};
  Object.entries(strategies).sort(([a], [b]) => a.localeCompare(b)).forEach(([key, values]) => {
    strategyTf[key] = numberStats(values);
  });
  const atRetentionLimit = rows.length >= keep;
  const ledger = S.riskLedger && typeof S.riskLedger === 'object' ? S.riskLedger : null;
  const riskHistoryComplete = !!(ledger && ledger.historyComplete === true);
  const warnings = [];
  if (futureTimestamps) warnings.push(`${futureTimestamps} persisted timestamps exceed the audit clock by more than five minutes; reconcile state before resuming`);
  if (invalidR) warnings.push(`${invalidR} shadow rows have invalid R`);
  if (missingIds || duplicateIds) warnings.push(`${missingIds} rows lack IDs; ${duplicateIds} IDs are duplicated`);
  if (missingTimestamps) warnings.push(`${missingTimestamps} shadow rows lack valid open/close timestamps`);
  if (atRetentionLimit) warnings.push(`shadowClosed is at the ${keep}-row retention limit; this is not proof of complete history`);
  if (paperShadowOverlaps) warnings.push(`${paperShadowOverlaps} paper/shadow signal identities overlap; calibration deduplicates them, but review source records`);
  if (!riskHistoryComplete) warnings.push('riskLedger history is incomplete; do not seed/mark complete without an independently reconciled source ledger');

  const noteRun = S.noteAlerts && S.noteAlerts.lastRun || {};
  return {
    readOnly: true,
    asOf: S.lastRun || null,
    auditedAt: new Date(auditTime).toISOString(),
    clockSkew: { futureTimestampFields: futureTimestamps, toleranceMs: skewToleranceMs },
    status: warnings.length ? 'DEGRADED' : 'OK',
    paperShadowOverlap: { duplicateObservations: paperShadowOverlaps, identity: 'symbol × timeframe × strategy × side × signal/open time' },
    shadow: {
      retainedRows: rows.length,
      retentionLimit: keep,
      atRetentionLimit,
      invalidR,
      missingIds,
      duplicateIds,
      missingTimestamps,
      tradeWeighted: numberStats(rows),
      equalWeightedUtcDaySideClusters: numberStats(clusterRows),
      weightingNote: 'The cluster statistic gives each UTC entry-day × side mean one observation; its sum is not total trade R and is not directly comparable with tradeWeighted.',
      byStrategyTimeframe: strategyTf
    },
    riskLedger: {
      historyComplete: riskHistoryComplete,
      closedCount: ledger && Number.isFinite(+ledger.closedCount) ? +ledger.closedCount : null,
      legacyRows: ledger && Number.isFinite(+ledger.legacyRows) ? +ledger.legacyRows : null,
      source: ledger && typeof ledger.source === 'string' ? ledger.source : null
    },
    noteAlerts: { status: typeof noteRun.status === 'string' ? noteRun.status : null, errors: Array.isArray(noteRun.errors) ? noteRun.errors.length : 0, persistedLogRows: Array.isArray(S.noteAlerts && S.noteAlerts.log) ? S.noteAlerts.log.length : 0 },
    warnings
  };
}

function main() {
  const statePath = path.resolve(process.argv[2] || path.join(__dirname, '..', 'state.json'));
  const configPath = path.resolve(process.argv[3] || path.join(__dirname, '..', 'config.json'));
  const auditAsOf = process.argv[4] == null ? Date.now() : timestampMs(process.argv[4]);
  if (!Number.isFinite(auditAsOf)) throw new Error('invalid audit as-of timestamp');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  let config = {};
  try { config = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch (_) { /* caller may supply a state-only audit */ }
  const report = auditSnapshot(state, config, auditAsOf);
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (report.status !== 'OK') process.exitCode = 2;
}

if (require.main === module) {
  try { main(); }
  catch (err) {
    console.error('State audit failed:', err && err.message ? err.message : 'invalid input');
    process.exitCode = 1;
  }
}

module.exports = { auditSnapshot, numberStats, timestampMs, persistedTimestampCount };
