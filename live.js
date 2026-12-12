/* ==== Exchange execution is hard-locked in this build.
   This module may return an inert local dry-run request preview for compatibility,
   but it has no credentials, signing code, network client, or order-dispatch path. ==== */
'use strict';

function gate(_state, config) {
  const live = config && config.live || {};
  const why = live.enabled === true
    ? 'execution hard-locked: this build does not support exchange requests or order execution'
    : 'live.enabled is not boolean true; exchange execution remains disabled';
  return { ok: false, why };
}

async function req(config, method, requestPath, body) {
  if (!config || config.enabled !== true) {
    throw new Error('execution locked: live.enabled must be true for a local dry-run preview');
  }
  if (config.dryRun !== true) {
    throw new Error('execution hard-locked: only a local dry-run preview is available');
  }
  if (typeof method !== 'string' || typeof requestPath !== 'string' || !requestPath.startsWith('/')) {
    throw new Error('invalid local dry-run preview request');
  }
  return {
    ok: false,
    preview: true,
    dryRun: true,
    localOnly: true,
    request: { method: method.toUpperCase(), path: requestPath, body: body == null ? null : body }
  };
}

function ensureLiveState(state) {
  state.live = state.live && typeof state.live === 'object'
    ? state.live
    : { events: [], errors: [], open: 0 };
  if (!Array.isArray(state.live.events)) state.live.events = [];
  if (!Array.isArray(state.live.errors)) state.live.errors = [];
  return state.live;
}

async function open(state, config, _position, log = () => {}) {
  const liveState = ensureLiveState(state);
  const result = gate(state, config);
  liveState.gate = result.why;
  log('LIVE', 'open refused', result.why);
  return null;
}

async function close(state, config, position, why, log = () => {}) {
  if (!position || !position.live || position.live.status !== 'OPEN') return { ok: true, skipped: true };
  const liveState = ensureLiveState(state);

  // Never pretend a legacy exchange position was closed: this build has no reconciliation API.
  if (position.live.dryRun !== true) {
    const message = 'execution hard-locked: legacy exchange position was not changed; reconcile it directly at the exchange';
    liveState.gate = message;
    liveState.errors.unshift({ t: new Date().toISOString(), sym: position.sym || null, err: message });
    liveState.errors = liveState.errors.slice(0, 30);
    liveState.unmanaged = Array.isArray(liveState.unmanaged) ? liveState.unmanaged : [];
    liveState.unmanaged.unshift({ t: new Date().toISOString(), sym: position.sym || null, instId: position.live.instId || null, ordId: position.live.ordId || null, reason: message });
    liveState.unmanaged = liveState.unmanaged.slice(0, 30);
    liveState.events.unshift({ t: new Date().toISOString(), kind: 'CLOSE_BLOCKED', sym: position.sym || null, why: message, dryRun: false });
    liveState.events = liveState.events.slice(0, 60);
    log('LIVE', 'close blocked', position.sym || '', message);
    return { ok: false, blocked: true, why: message };
  }

  // A locally simulated position can be closed locally, without contacting an exchange.
  position.live.status = 'CLOSED';
  position.live.closedAt = new Date().toISOString();
  position.live.closeWhy = String(why || 'unspecified');
  position.live.localOnly = true;
  liveState.open = Math.max(0, (Number(liveState.open) || 0) - 1);
  liveState.events.unshift({ t: position.live.closedAt, kind: 'CLOSE_LOCAL_DRYRUN', sym: position.sym || null, why: position.live.closeWhy, dryRun: true });
  liveState.events = liveState.events.slice(0, 60);
  log('LIVE', 'local dry-run close', position.sym || '', position.live.closeWhy);
  return { ok: true, dryRun: true, localOnly: true };
}

module.exports = { gate, open, close, _req: req };
