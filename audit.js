/* Versioned tamper-evident audit chain.
   v1 records are verified with their legacy serializer for continuity, but are
   explicitly reported as legacy because nested objects inside arrays were not
   canonicalized. v2 recursively canonicalizes objects and preserves array order.
   Git staging/commits belong in the caller's workflow, never in this module. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const FILE = process.env.AUDIT_FILE || path.join(__dirname, 'audit.jsonl');

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map(v => v === undefined ? 'null' : canonical(v)).join(',') + ']';
  }
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

// Exact v1 behavior, retained only so old chain links can be checked.
function flattenLegacy(o, p = '', out = {}) {
  if (o && typeof o === 'object' && !Array.isArray(o)) {
    Object.keys(o).forEach(k => {
      out[k] = 1;
      flattenLegacy(o[k], p + k + '.', out);
    });
  }
  return out;
}
const canonicalLegacy = o => JSON.stringify(o, Object.keys(flattenLegacy(o)).sort());
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const hashV2 = (prev, d, t, ev) => sha('v2|' + prev + '|' + canonical(d) + '|' + t + '|' + ev);
let tail = null;

function last() {
  if (tail) return tail;
  try {
    const lines = fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean);
    if (lines.length) tail = JSON.parse(lines[lines.length - 1]);
  } catch (e) { /* absent or unreadable log: start a new chain only if append succeeds */ }
  return tail;
}

function append(ev, d) {
  try {
    // Never extend a broken chain. Also refresh the tail so a prior in-process
    // cache cannot hide external truncation or a valid append by another run.
    const integrity = verify(FILE);
    if (!integrity.ok) { tail = null; return null; }
    tail = null;
    const previous = last();
    const seq = previous ? previous.seq + 1 : 1;
    const prev = previous ? previous.hash : 'GENESIS';
    const t = new Date().toISOString();
    const rec = { seq, t, prev, hash: hashV2(prev, d, t, ev), ev, d, cv: 2 };
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.appendFileSync(FILE, JSON.stringify(rec) + '\n');
    tail = rec;
    return rec;
  } catch (e) {
    return null;
  }
}

function verify(file = FILE) {
  let prev = 'GENESIS', n = 0, seq = 0, legacy = 0, v2 = 0;
  let lines = [];
  try {
    if (fs.existsSync(file)) lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch (e) { return { ok: false, at: 0, why: 'read error' }; }
  for (const line of lines) {
    let r;
    try { r = JSON.parse(line); } catch (e) { return { ok: false, at: n + 1, why: 'bad json' }; }
    if (r.seq !== seq + 1) return { ok: false, at: r.seq, why: 'seq gap' };
    if (r.prev !== prev) return { ok: false, at: r.seq, why: 'prev mismatch' };
    let expected;
    if (r.cv === 2) {
      expected = hashV2(prev, r.d, r.t, r.ev);
      v2++;
    } else if (r.cv == null || r.cv === 1) {
      expected = sha(prev + canonicalLegacy(r.d) + r.t + r.ev);
      legacy++;
    } else {
      return { ok: false, at: r.seq, why: 'unsupported canonicalization version' };
    }
    if (r.hash !== expected) return { ok: false, at: r.seq, why: 'hash mismatch' };
    prev = r.hash;
    seq = r.seq;
    n++;
  }
  return {
    ok: true,
    n,
    head: prev,
    versionedV2: v2,
    legacyV1: legacy,
    tamperProtected: legacy === 0,
    warning: legacy ? 'legacy rows use v1 canonicalization; nested objects inside arrays are not fully protected' : null
  };
}

module.exports = { append, verify, FILE, canonical };
if (require.main === module && process.argv.includes('--verify')) {
  const result = verify();
  console.log(JSON.stringify(result));
  process.exit(result.ok ? (result.legacyV1 ? 2 : 0) : 1);
}
