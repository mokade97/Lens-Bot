/* v160 (#377, after autonomous-audit / falsification-ledger): tamper-evident hash chain of every bot decision.
   Each line of audit.jsonl = {seq, t, prev, hash, ev, d}; hash = sha256(prev + canonical(d) + t + ev). Any edit or deletion in the middle breaks the chain.
   Usage: const audit = require('./audit.js'); audit.append('SHADOW_OPEN', {...}); node audit.js --verify */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const FILE = process.env.AUDIT_FILE || path.join(__dirname, 'audit.jsonl');
const canon = o => JSON.stringify(o, Object.keys(flatten(o)).sort());
function flatten(o, p = '', out = {}) { if (o && typeof o === 'object' && !Array.isArray(o)) { Object.keys(o).forEach(k => { out[k] = 1; flatten(o[k], p + k + '.', out); }); } return out; }
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
let tail = null;
function last() { if (tail) return tail; try { const buf = fs.readFileSync(FILE, 'utf8'); const lines = buf.trim().split('\n'); for (let i = lines.length - 1; i >= 0; i--) { if (lines[i]) { tail = JSON.parse(lines[i]); return tail; } } } catch (e) { } return null; }
let staged = false;
function append(ev, d) { try { if (!staged) { staged = true; try { require('child_process').execSync('git add -- ' + JSON.stringify(FILE), { stdio: 'ignore', cwd: path.dirname(FILE) }); } catch (e) { } } /* GitHub Actions: the workflow commits whatever is staged (PAT lacks workflow scope to edit bot.yml) */ const L = last(); const seq = L ? L.seq + 1 : 1; const prev = L ? L.hash : 'GENESIS'; const t = new Date().toISOString(); const rec = { seq, t, prev, hash: sha(prev + canon(d) + t + ev), ev, d }; fs.appendFileSync(FILE, JSON.stringify(rec) + '\n'); tail = rec; return rec; } catch (e) { return null; } }
function verify(file = FILE) { let prev = 'GENESIS', n = 0, seq = 0; const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []; for (const l of lines) { let r; try { r = JSON.parse(l); } catch (e) { return { ok: false, at: n + 1, why: 'bad json' }; } if (r.seq !== seq + 1) return { ok: false, at: r.seq, why: 'seq gap' }; if (r.prev !== prev) return { ok: false, at: r.seq, why: 'prev mismatch' }; if (r.hash !== sha(prev + canon(r.d) + r.t + r.ev)) return { ok: false, at: r.seq, why: 'hash mismatch' }; prev = r.hash; seq = r.seq; n++; } return { ok: true, n, head: prev }; }
module.exports = { append, verify, FILE };
if (require.main === module && process.argv.includes('--verify')) { const v = verify(); console.log(JSON.stringify(v)); process.exit(v.ok ? 0 : 1); }
