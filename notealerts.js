/* ==== notealerts.js (bot v138): AI-confirmed alerts from the trader's notebook, independent of the app.
   Source: notes.json in this repo (written by the app's sync; plaintext {notes:{SYM:[...]}} or AES-GCM {enc:true,salt,iv,data}
   — decrypted with env NOTES_PASSPHRASE). A note with alert=true (and tf) is a CONDITION. Each run: for every symbol|tf with
   conditions fetch closed candles, build a compact context, ask the LLM (JSON) whether each condition is MET now, push matches
   (confidence ≥ minConf) to Telegram and record them in S.noteAlerts (state.json) → published in public/bot.json → shown in the app's
   🔔 alerts page with 🤖. De-dup: one alert per note per closed bar + cooldown bars. Report-only. ==== */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const TFMS = { '15m': 9e5, '1H': 36e5, '4H': 144e5, '1D': 864e5 };
function decrypt(doc, pass) { const salt = Buffer.from('fc-notes:' + doc.salt, 'utf8'); const key = crypto.pbkdf2Sync(Buffer.from(pass, 'utf8'), salt, 150000, 32, 'sha256'); const data = Buffer.from(doc.data, 'base64'); const iv = Buffer.from(doc.iv, 'base64'); const tag = data.subarray(data.length - 16), ct = data.subarray(0, data.length - 16); const d = crypto.createDecipheriv('aes-256-gcm', key, iv); d.setAuthTag(tag); return JSON.parse(Buffer.concat([d.update(ct), d.final()]).toString('utf8')); }
function loadNotes(root, env) { const f = path.join(root, 'notes.json'); if (!fs.existsSync(f)) return { notes: {}, status: 'no notes.json' }; let doc; try { doc = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return { notes: {}, status: 'notes.json unreadable' }; }
  if (doc.enc) { const pass = (env.NOTES_PASSPHRASE || '').trim(); if (!pass) return { notes: {}, status: 'notes.json is encrypted; set secret NOTES_PASSPHRASE' }; try { doc = decrypt(doc, pass); } catch (e) { return { notes: {}, status: 'wrong NOTES_PASSPHRASE' }; } }
  return { notes: doc.notes || {}, status: 'ok' }; }
function conditions(notes) { const out = []; Object.keys(notes || {}).forEach(sym => (notes[sym] || []).forEach(n => { if (n && n.alert && !n.del && n.txt) out.push({ sym, tf: TFMS[n.tf] ? n.tf : '4H', id: n.id, txt: n.txt }); })); return out; }
const emaA = (a, p) => { const k = 2 / (p + 1); let e = null; return a.map(v => e = e == null ? v : v * k + e * (1 - k)); };
const rsiA = (c, p = 14) => { let g = 0, l = 0; const out = [null]; for (let i = 1; i < c.length; i++) { const d = c[i] - c[i - 1]; if (i <= p) { g += Math.max(d, 0); l += Math.max(-d, 0); if (i === p) { g /= p; l /= p; } out.push(null); continue; } g = (g * (p - 1) + Math.max(d, 0)) / p; l = (l * (p - 1) + Math.max(-d, 0)) / p; out.push(l ? 100 - 100 / (1 + g / l) : 100); } return out; };
function context(sym, tf, k) { const n = k.length; const c = k.map(x => x.c); const e20 = emaA(c, 20), e50 = emaA(c, 50), e200 = emaA(c, 200), r = rsiA(c); let atr = 0; for (let i = n - 14; i < n; i++) atr += Math.max(k[i].h - k[i].l, Math.abs(k[i].h - k[i - 1].c), Math.abs(k[i].l - k[i - 1].c)); atr /= 14;
  const piv = []; for (let i = Math.max(2, n - 60); i < n - 2; i++) { if (k[i].h > k[i - 1].h && k[i].h > k[i - 2].h && k[i].h > k[i + 1].h && k[i].h > k[i + 2].h) piv.push('H ' + k[i].h + ' (' + (n - 1 - i) + ' bars ago)'); if (k[i].l < k[i - 1].l && k[i].l < k[i - 2].l && k[i].l < k[i + 1].l && k[i].l < k[i + 2].l) piv.push('L ' + k[i].l + ' (' + (n - 1 - i) + ' bars ago)'); }
  const p = x => +(+x).toPrecision(7); const last = k[n - 1]; const rows = k.slice(-40).map(x => `${new Date(x.t).toISOString().slice(0, 16).replace('T', ' ')} O${p(x.o)} H${p(x.h)} L${p(x.l)} C${p(x.c)} V${Math.round(x.v || 0)}`).join('\n');
  const hi20 = Math.max(...k.slice(-20).map(x => x.h)), lo20 = Math.min(...k.slice(-20).map(x => x.l));
  return `SYMBOL ${sym} TF ${tf} (UTC, closed candles only; the LAST row is the most recent CLOSED candle)\nlast_close ${p(last.c)} · EMA20 ${p(e20[n - 1])} · EMA50 ${p(e50[n - 1])} · EMA200 ${p(e200[n - 1])} · RSI14 ${r[n - 1] == null ? '-' : r[n - 1].toFixed(1)} · ATR14 ${p(atr)} · 20-bar high ${p(hi20)} low ${p(lo20)}\nrecent swing pivots: ${piv.slice(-8).join('; ') || '-'}\nLAST 40 CANDLES:\n${rows}`; }
function prompt(ctx, conds) { return `You are a strict trade-alert checker. Below is the market context and a list of CONDITIONS written by the trader in their notebook (Persian or English, free text — levels, scenarios, "if X then Y", invalidation rules). For EACH condition decide whether it is MET RIGHT NOW on the closed candles (not "might be soon"). Rules: a close-above/below condition needs an actual CLOSE beyond the level; "touch/test" needs a wick reaching it; a level given approximately (e.g. "around 61k") tolerates ±0.3%; a condition that describes a plan with no checkable trigger → met=false, reason "no trigger". Never infer levels that are not in the note. Be conservative: when unsure, met=false.\n\n${ctx}\n\nCONDITIONS:\n${conds.map((c, i) => `${i + 1}. [id ${c.id}] ${c.txt.replace(/\s+/g, ' ').slice(0, 400)}`).join('\n')}\n\nReturn ONLY JSON: {"results":[{"id":"...","met":true|false,"confidence":0-100,"trigger":"what exactly happened with prices and candle time","reason":"one short sentence in the language of the note"}]}`; }
/* main entry: deps = { klinesAny, llm, tgSend, log } */
async function run(S, CFG, deps, root, env) {
  const NA = S.noteAlerts = S.noteAlerts || { seen: {}, log: [] }; NA.lastRun = { at: new Date().toISOString(), status: '', checked: 0, hits: 0, errors: [] };
  const { notes, status } = loadNotes(root, env || process.env); NA.lastRun.status = status; const conds = conditions(notes); NA.lastRun.conditions = conds.length; if (!conds.length) return NA;
  const minConf = (CFG.noteAlerts && CFG.noteAlerts.minConf) || 70, cool = (CFG.noteAlerts && CFG.noteAlerts.cooldownBars) || 6, maxGroups = (CFG.noteAlerts && CFG.noteAlerts.maxGroupsPerRun) || 12;
  const groups = {}; conds.forEach(c => (groups[c.sym + '|' + c.tf] = groups[c.sym + '|' + c.tf] || []).push(c));
  for (const gk of Object.keys(groups).slice(0, maxGroups)) { const [sym, tf] = gk.split('|'); try {
      const raw = await deps.klinesAny(sym, tf, 260); if (!raw || raw.length < 60) { NA.lastRun.errors.push(sym + ' ' + tf + ': no klines'); continue; }
      const k = raw.slice(0, -1); const barT = k[k.length - 1].t;
      const due = groups[gk].filter(cd => { const s = NA.seen[cd.id]; return !(s && (s.bar === barT || (s.until && barT < s.until))); }); if (!due.length) continue;
      const d = await deps.llm(prompt(context(sym, tf, k), due)); const res = d && Array.isArray(d.results) ? d.results : []; NA.lastRun.checked += due.length;
      for (const r of res) { const cd = due.find(x => x.id === r.id); if (!cd) continue; const conf = +r.confidence || 0; NA.seen[cd.id] = { bar: barT, until: (NA.seen[cd.id] || {}).until || 0, at: Date.now() }; if (!(r.met === true && conf >= minConf)) continue;
        NA.seen[cd.id] = { bar: barT, until: barT + cool * TFMS[tf], at: Date.now() }; NA.lastRun.hits++; const px = k[k.length - 1].c;
        const e = { id: cd.id + '|' + barT, ts: Date.now(), bar: barT, sym, tf, note: cd.txt, conf, trigger: String(r.trigger || '').slice(0, 300), reason: String(r.reason || '').slice(0, 300), px, src: 'bot', tg: null };
        const txt = `🔔 ${sym} ${tf} · ✅ تطابق ${conf}%\n📝 ${cd.txt.replace(/\s+/g, ' ').slice(0, 300)}\n✅ ${e.trigger}\n💬 ${e.reason}\n💵 ${px} · ${new Date(barT).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
        try { await deps.tgSend(txt); e.tg = 'ok'; } catch (err) { e.tg = 'fail: ' + (err.message || err); }
        NA.log.unshift(e); if (deps.log) deps.log('note-alert', sym, tf, conf + '%', e.tg); }
    } catch (err) { NA.lastRun.errors.push(sym + ' ' + tf + ': ' + (err.message || err)); } }
  /* prune */ NA.log = NA.log.slice(0, 100); const cutoff = Date.now() - 30 * 864e5; Object.keys(NA.seen).forEach(id => { const s = NA.seen[id]; if (!s || (s.at || 0) < cutoff) delete NA.seen[id]; });
  return NA; }
module.exports = { run, loadNotes, conditions, context, prompt, decrypt };
