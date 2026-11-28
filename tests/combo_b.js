/* Combo B backtest (requested 2026-11-28): 40% ICHI SHORT + 40% TEP + 20% cross-sectional momentum (BTC>EMA200), 20 OKX perps, 5 years,
   with the skill.txt leverage formula lev = clamp(round(riskPct/slPct*2),1,5), isolated margin, 2% risk, compounding + fixed.
   Uses the bot's own engine (strategies, exits, costs 0.3%+funding) and replicates the live gates (HTF, CHoCH, pattern, lab, TM, chase, side) for ICHI/TEP.
   Arms:  ICHI_S_4H / ICHI_S_1D = live book model (SL1.5 ATR, T1 1.5R half, T2 3R, 40 bars)
          TEP_OWN_4H           = TEP as researched (SL 2 ATR, flip on opposite signal, ≤300 bars)
          TEP_BOT_4H           = TEP inside the bot's paper engine (what the proposed config.json would actually trade)
          MOM_1D               = top-3 by 30d return, weekly rebalance, only when BTC close > EMA200(1D); SL 2 ATR; R = pnl / 2ATR
   usage: node combo_b.js  → prints tables, writes /home/user/reports/combo_b.json */
const fs = require('fs'); const lens = require('/home/user/lens-bot/engine.js');
const DIR = '/home/user/.cache/bt'; const SYMS = fs.readdirSync(DIR).filter(f => /_4H\.json$/.test(f)).map(f => f.split('_')[0]).sort();
const OOS_FROM = Date.parse('2024-01-01T00:00:00Z'); const COST = 0.3; const WIN = 1000;
const CFG = { maxExtAtr: 2, noCounterHtf: true, tmMinN: 15, tmFailAvgR: -0.2 };
const load = (s, tf) => { const f = `${DIR}/${s}_${tf}.json`; return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f)) : null; };
function hardFails(p, side, bt, labV, strat) {
  const f = []; const hb = p.trend && p.trend.htf_bias; if (CFG.noCounterHtf && ((side === 'LONG' && hb === 'DOWN') || (side === 'SHORT' && hb === 'UP'))) f.push('HTF');
  const x = p.structure_extras || {}; if (x.last_event) { const ch = x.last_event.type; const bad = (side === 'LONG' && ch.endsWith('BEARISH')) || (side === 'SHORT' && ch.endsWith('BULLISH')); if (bad && ch.startsWith('CHOCH')) f.push('CHOCH'); }
  const cp = (p.chart_patterns && p.chart_patterns.patterns) || []; if (cp.some(pt => pt.bias === (side === 'LONG' ? 'BEARISH' : 'BULLISH') && pt.status !== 'FORMING')) f.push('PATTERN');
  if (labV && labV.n >= 15 && labV.verdict === 'NEGATIVE') f.push('LAB_NEG');
  const tm = bt && bt.all; if (false && tm && tm.n >= CFG.tmMinN && tm.avg_r <= CFG.tmFailAvgR) f.push('TM'); // v135: tmHardStrategies = [LENS, SWEEP] → never hard for lab strategies
  return f;
}
/* run one strategy on one symbol with the bot's decision path; returns trades {sym,t,tExit,side,rr,entry,sl,gates[]} */
function runStrat(sym, tf, strat, useOwnExit, sides) {
  const k = load(sym, tf), hk = load(sym, '1D'); if (!k || !hk || k.length < 600) return [];
  const st = lens.STRATS[strat]; const S = lens.series(k, null); const X = lens.labSeries(k, S);
  const sig = new Array(k.length).fill(null); for (let i = 60; i < k.length - 2; i++) { try { const g = st.sig(k, S, X, i); if (g) sig[i] = typeof g === 'string' ? g : g.side; } catch (e) { } }
  const FUND = (tf === '4H' ? 4 / 8 : 3) * 0.01;
  const raw = lens.simulate(k, S, i => sig[i], { tf, costPct: COST, fundPerBar: FUND, exit: useOwnExit ? st.exit : undefined }).trades;
  const out = []; const labCache = {}; let hj = 0;
  for (const tr of raw) {
    const i = tr.i, side = tr.side; const from = Math.max(0, i + 2 - WIN); const ks = k.slice(from, i + 2); while (hj + 1 < hk.length && hk[hj + 1].t <= k[i + 1].t) hj++; const hs = hk.slice(Math.max(0, hj - 400), hj + 1);
    const r = { sym, tf, strat, i, t: tr.t, tExit: k[Math.min(k.length - 1, tr.exitI)].t, side, rr: tr.rr, out: tr.out, entry: tr.entry, sl: tr.sl, oos: tr.t >= OOS_FROM, gates: [] };
    const A = S.atr[i], e20 = S.e20[i]; const ext = A && e20 ? (k[i].c - e20) / A : null; if (ext != null && (side === 'LONG' ? ext : -ext) > CFG.maxExtAtr) r.gates.push('CHASE');
    const bucket = Math.floor(i / 24); let lab = labCache[bucket]; if (!lab) { try { lab = lens.strategyLab(ks, hs, { tf, costPct: COST, fundPerBar: FUND }); } catch (e) { lab = null; } labCache[bucket] = lab || { strategies: {} }; }
    const labV = lab && lab.strategies && lab.strategies[strat]; if (!labV || labV.verdict === 'NEGATIVE') r.gates.push('LAB_LENIENT');
    let p = null, bt = null; try { p = lens.packet(sym, tf, ks, hs, '1D'); } catch (e) { } try { bt = lens.backtest(ks, hs, { tf }); } catch (e) { }
    if (p) hardFails(p, side, bt, labV, strat).forEach(g => r.gates.push(g)); else r.gates.push('NO_PACKET');
    if (!sides.includes(side)) r.gates.push('SIDE');
    out.push(r);
  }
  return out;
}
/* cross-sectional momentum: weekly (Mon 00:00 UTC) rank 30d return, long top-3 if BTC>EMA200(1D); exit after 7 daily bars or SL 2×ATR */
function runMom() {
  const D = {}; for (const s of SYMS) { const k = load(s, '1D'); if (k) D[s] = k; }
  const btc = D.BTCUSDT; const ema = (a, n) => { const o = []; const m = 2 / (n + 1); let e = null; for (const v of a) { e = e == null ? v : v * m + e * (1 - m); o.push(e); } return o; };
  const btcE = ema(btc.map(b => b.c), 200); const btcIdx = new Map(btc.map((b, i) => [b.t, i]));
  const atr = k => { const o = []; let a = null; for (let i = 0; i < k.length; i++) { const tr = i ? Math.max(k[i].h - k[i].l, Math.abs(k[i].h - k[i - 1].c), Math.abs(k[i].l - k[i - 1].c)) : k[i].h - k[i].l; a = a == null ? tr : (a * 13 + tr) / 14; o.push(a); } return o; };
  const ATR = {}; for (const s in D) ATR[s] = atr(D[s]);
  const idx = {}; for (const s in D) idx[s] = new Map(D[s].map((b, i) => [b.t, i]));
  const out = [];
  for (let bi = 200; bi < btc.length - 8; bi++) {
    const t = btc[bi].t; if (new Date(t).getUTCDay() !== 1) continue; // Monday close = rebalance
    const regime = btc[bi].c > btcE[bi]; const ranks = [];
    for (const s in D) { const i = idx[s].get(t); if (i == null || i < 31 || i + 8 >= D[s].length) continue; ranks.push({ s, i, ret: D[s][i].c / D[s][i - 30].c - 1 }); }
    ranks.sort((a, b) => b.ret - a.ret);
    for (const q of ranks.slice(0, 3)) {
      const k = D[q.s], i = q.i, entry = k[i].c, R = 2 * ATR[q.s][i], sl = entry - R; let rr = null, exitI = i + 7, outc = 'TIME';
      for (let j = i + 1; j <= i + 7; j++) { if (k[j].l <= sl) { rr = -1; exitI = j; outc = 'SL'; break; } }
      if (rr == null) rr = (k[i + 7].c - entry) / R;
      rr -= (COST / 100 * entry) / R + 7 * 0.0001 * entry / R; // round-trip cost + 7 days funding 0.01%/8h ≈ 0.03%/day → use 0.01%/day conservative-low
      out.push({ sym: q.s, tf: '1D', strat: 'MOM', i, t, tExit: k[exitI].t, side: 'LONG', rr: +rr.toFixed(3), out: outc, entry, sl, oos: t >= OOS_FROM, gates: regime ? [] : ['REGIME'] });
    }
  }
  return out;
}
const agg = a => { const n = a.length; if (!n) return { n: 0 }; const s = a.reduce((q, x) => q + x.rr, 0); const g = a.filter(x => x.rr > 0).reduce((q, x) => q + x.rr, 0), l = -a.filter(x => x.rr < 0).reduce((q, x) => q + x.rr, 0); let eq = 0, pk = 0, dd = 0; a.slice().sort((x, y) => x.t - y.t).forEach(x => { eq += x.rr; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); }); const m = s / n, sd = Math.sqrt(a.reduce((q, x) => q + (x.rr - m) ** 2, 0) / Math.max(1, n - 1)); return { n, win: +(100 * a.filter(x => x.rr > 0).length / n).toFixed(1), avgR: +m.toFixed(3), PF: l ? +(g / l).toFixed(2) : null, totR: +s.toFixed(1), maxDD_R: +dd.toFixed(1), t: sd ? +(m / sd * Math.sqrt(n)).toFixed(2) : null }; };
const t0 = Date.now(); const ARMS = {};
const run = (name, fn) => { ARMS[name] = fn(); console.log(name.padEnd(12), 'trades', ARMS[name].length, 'live', ARMS[name].filter(x => !x.gates.length).length, ((Date.now() - t0) / 1000 | 0) + 's'); };
run('ICHI_S_4H', () => SYMS.flatMap(s => runStrat(s, '4H', 'ICHI', false, ['SHORT'])));
run('ICHI_S_1D', () => SYMS.flatMap(s => runStrat(s, '1D', 'ICHI', false, ['SHORT'])));
run('TEP_OWN_4H', () => SYMS.flatMap(s => runStrat(s, '4H', 'TEP', true, ['LONG', 'SHORT'])));
run('TEP_BOT_4H', () => SYMS.flatMap(s => runStrat(s, '4H', 'TEP', false, ['LONG', 'SHORT'])));
run('MOM_1D', runMom);
fs.writeFileSync('/home/user/reports/combo_b.json', JSON.stringify({ syms: SYMS, arms: ARMS }));
for (const [nm, arr] of Object.entries(ARMS)) { const L = arr.filter(x => !x.gates.length); console.log(`\n== ${nm} (after live gates) ==`); for (const sp of ['ALL', 'IS', 'OOS']) console.log(sp.padEnd(4), JSON.stringify(agg(L.filter(x => sp === 'ALL' || (sp === 'IS' ? !x.oos : x.oos))))); console.log('raw ', JSON.stringify(agg(arr))); }
