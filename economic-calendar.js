'use strict';
/* Read-only public economic calendar adapter for the Lens Bot macro desk.
   TradingView's public calendar endpoint; no credentials, trading actions, or persistence. */
const ENDPOINT = 'https://economic-calendar.tradingview.com/events';
const COUNTRIES = ['US', 'EU', 'GB', 'JP', 'CA', 'AU', 'NZ', 'CH', 'CN', 'IN', 'WW'];
const TTL_MS = 5 * 60 * 1000;
const DAY_MS = 864e5;
let cached = null, inflight = null;

function clean(value, max = 220) { return String(value == null ? '' : value).replace(/<[^>]*>/g, ' ').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max); }
function nullable(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const s = String(value).trim();
  if (!s || /^(?:n\/a|na|—|-|null)$/i.test(s)) return null;
  const n = Number(s.replace(/,/g, '').replace(/[%$€£¥]/g, ''));
  return Number.isFinite(n) ? n : s.slice(0, 80);
}
function impact(value) {
  if (typeof value === 'string' && /^(?:high|medium|low|holiday)$/i.test(value)) return value.toLowerCase() === 'holiday' ? 'low' : value.toLowerCase();
  const n = Number(value);
  return !Number.isFinite(n) ? 'medium' : n >= 1 ? 'high' : n < 0 ? 'low' : 'medium';
}
function normalizeEvent(row) {
  if (!row || typeof row !== 'object') return null;
  const rawDate = row.date || row.dateTimeUtc || row.datetime || row.time || row.timestamp || row.ts;
  const ts = typeof rawDate === 'number' ? (rawDate < 1e12 ? rawDate * 1000 : rawDate) : Date.parse(String(rawDate || ''));
  const title = clean(row.title || row.name || row.indicator);
  if (!Number.isFinite(ts) || !title) return null;
  const currency = clean(row.currency || row.country || '').toUpperCase().slice(0, 8);
  return {
    id: clean(row.id || row.eventId || `${ts}-${currency}-${title}`, 120),
    ts, dateTimeUtc: new Date(ts).toISOString(), title, currency,
    country: clean(row.countryName || row.country || '', 80),
    importance: impact(row.importance == null ? (row.impact == null ? row.impactLevel : row.impact) : row.importance),
    actual: nullable(row.actual), forecast: nullable(row.forecast), previous: nullable(row.previous),
    unit: clean(row.unit || '', 30), scale: clean(row.scale || '', 12),
    category: clean(row.category || '', 30), indicator: clean(row.indicator || '', 120),
    period: clean(row.period || row.referencePeriod || '', 60),
    source: clean(row.source || 'TradingView', 100),
    sourceUrl: /^https:\/\//i.test(String(row.source_url || row.sourceUrl || '')) ? clean(row.source_url || row.sourceUrl, 300) : null
  };
}
function eventChannel(event) {
  const currency = event && event.currency || 'unknown currency';
  if (currency === 'USD') return 'USD / DXY / USD pairs; possible spillover to gold and crypto through yields and dollar liquidity';
  return `${currency} and related currency pairs first; spillover to crypto and metals is usually indirect`;
}
function buildCalendarUrl({ from, to, countries = COUNTRIES } = {}) {
  const now = Date.now();
  const start = Number.isFinite(+from) ? +from : now - DAY_MS;
  const end = Number.isFinite(+to) ? +to : now + 8 * DAY_MS;
  if (end <= start || end - start > 31 * DAY_MS) throw new Error('calendar range must be positive and no longer than 31 days');
  const list = Array.isArray(countries) ? countries : String(countries || '').split(',');
  const cc = [...new Set(list.map(x => String(x).trim().toUpperCase()).filter(Boolean))];
  if (!cc.length || cc.length > 20 || cc.some(x => !/^(?:[A-Z]{2}|WW)$/.test(x))) throw new Error('invalid calendar country filter');
  const u = new URL(ENDPOINT);
  u.searchParams.set('from', new Date(start).toISOString());
  u.searchParams.set('to', new Date(end).toISOString());
  u.searchParams.set('countries', cc.join(','));
  return u;
}
async function fetchEconomicCalendar(options = {}) {
  const now = Number.isFinite(+options.now) ? +options.now : Date.now();
  if (!options.force && cached && cached.data && cached.data.status === 'ok' && now >= cached.fetchedAt && now - cached.fetchedAt < TTL_MS) return cached.data;
  if (!options.force && cached && cached.retryAfter && now < cached.retryAfter) return cached.data;
  if (inflight) return inflight;
  const start = options.from == null ? now - DAY_MS : options.from, end = options.to == null ? now + 8 * DAY_MS : options.to;
  let url;
  try { url = buildCalendarUrl({ from: start, to: end, countries: options.countries || COUNTRIES }); }
  catch (e) { return { status: 'unavailable', source: 'TradingView public economic calendar', asOf: null, from: null, to: null, eventCount: 0, events: [], warning: e.message }; }
  const fetcher = options.fetch || globalThis.fetch, old = cached;
  const work = (async () => {
    try {
      if (typeof fetcher !== 'function') throw new Error('fetch is unavailable');
      const ctl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctl ? setTimeout(() => ctl.abort(), Number(options.timeoutMs) || 10000) : null;
      let response;
      try { response = await fetcher(url.href, { headers: { Accept: 'application/json', Origin: 'https://www.tradingview.com' }, ...(ctl ? { signal: ctl.signal } : {}) }); }
      finally { if (timer) clearTimeout(timer); }
      if (!response || !response.ok) throw new Error('economic calendar HTTP ' + (response && response.status || 'error'));
      const payload = await response.json();
      if (!payload || !Array.isArray(payload.result)) throw new Error('economic calendar response has no result array');
      const events = payload.result.map(normalizeEvent).filter(Boolean).sort((a, b) => a.ts - b.ts).slice(0, 750);
      const data = { status: 'ok', source: 'TradingView public economic calendar', asOf: new Date(now).toISOString(), from: url.searchParams.get('from'), to: url.searchParams.get('to'), eventCount: events.length, events };
      cached = { fetchedAt: now, data };
      return data;
    } catch (e) {
      if (old && old.data) { const data = Object.assign({}, old.data, { status: 'stale', warning: 'Calendar refresh failed; showing cached events. ' + String(e.message || e).slice(0, 180) }); cached = { fetchedAt: old.fetchedAt, retryAfter: now + 60 * 1000, data }; return data; }
      const data = { status: 'unavailable', source: 'TradingView public economic calendar', asOf: null, from: url.searchParams.get('from'), to: url.searchParams.get('to'), eventCount: 0, events: [], warning: String(e.message || e).slice(0, 180) };
      cached = { fetchedAt: now, retryAfter: now + 60 * 1000, data };
      return data;
    }
  })();
  inflight = work;
  try { return await work; } finally { if (inflight === work) inflight = null; }
}
function compactCalendar(data, now = Date.now(), limit = 45) {
  const end = now + 7 * DAY_MS, all = data && Array.isArray(data.events) ? data.events : [];
  const upcoming = all.filter(e => e && Number.isFinite(e.ts) && e.ts >= now && e.ts <= end).sort((a, b) => a.ts - b.ts);
  const prioritized = upcoming.filter(e => e.importance === 'high').concat(upcoming.filter(e => e.importance === 'medium'));
  const relevant = prioritized.slice(0, Math.max(0, limit)).sort((a, b) => a.ts - b.ts);
  return { status: data && data.status || 'unavailable', source: data && data.source || 'TradingView public economic calendar', asOf: data && data.asOf || null, window: { fromUTC: new Date(now).toISOString(), toUTC: new Date(end).toISOString() }, providerEventCount: Number(data && data.eventCount) || upcoming.length, upcomingEventCount: upcoming.length, includedEvents: relevant.length, notIncludedCount: Math.max(0, upcoming.length - relevant.length), scopeNote: 'Only high/medium-impact upcoming events are supplied; low-impact rows or rows beyond the context cap are not listed.', events: relevant.map(e => ({ atUTC: e.dateTimeUtc || new Date(e.ts).toISOString(), event: e.title, currency: e.currency || null, country: e.country || null, impact: e.importance, actual: e.actual, forecast: e.forecast, previous: e.previous, unit: e.unit || null, scale: e.scale || null, period: e.period || null, actualStatus: e.actual == null ? 'not_published_or_unavailable' : 'published', potentialChannel: eventChannel(e) })), warning: data && data.warning || null, missingValues: 'null means the provider did not supply the value or it is unavailable; never estimate or replace it.' };
}
function riskSummary(data, now = Date.now()) {
  const c = compactCalendar(data, now, 100), next = c.events.find(e => e.impact === 'high') || null;
  const high24 = c.events.filter(e => e.impact === 'high' && Date.parse(e.atUTC) <= now + DAY_MS);
  return { status: c.status, source: c.source, asOf: c.asOf, highImpactNext24h: high24.slice(0, 8), nextHighImpact: next, upcomingEvents: c.upcomingEventCount };
}
function clearCache() { cached = null; inflight = null; }
module.exports = { ENDPOINT, COUNTRIES, normalizeEvent, eventChannel, buildCalendarUrl, fetchEconomicCalendar, compactCalendar, riskSummary, clearCache };
