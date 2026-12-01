#!/usr/bin/env node
/* ma-bridge (v159 #365) — a tiny Gemini-REST-compatible server in front of Google's Antigravity CLI (`agy`).
   Why: since 2026-06-18 Gemini CLI no longer serves personal Google accounts; Antigravity CLI is the official replacement and
   its "Sign in with Google" (Free / AI Pro / Ultra) quota is far above a free API key. The OAuth token stays inside `agy`
   (what Google's terms require); the app and the bot keep calling the normal Gemini REST shape
   (POST /v1beta/models/<model>:generateContent) — only the Base URL changes — and this bridge turns each call into
   `agy -p … --output-format json` on the machine where YOU signed in once. No password, no token ever enters the app.

   Run:   node bridge.js            (env: BRIDGE_PORT=8787  BRIDGE_TOKEN=<secret, auto-generated once>  BRIDGE_DAILY_CAP=900
                                           BRIDGE_CONCURRENCY=2  AGY_BIN=agy  BRIDGE_DEFAULT_MODEL=<unset = CLI default>  BRIDGE_EFFORT=low|medium|high)
   Install/login: curl -fsSL https://antigravity.google/cli/install.sh | bash  →  run `agy` once (over SSH it prints a URL;
                  open it on your laptop, sign in with Google, paste the code back).
   App:   Settings → Gemini Base URL = http://127.0.0.1:8787 (or https://<vps>:8443/bridge) · API key = the bridge token.
*/
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto'), { spawn } = require('child_process');
const HOME = path.join(os.homedir(), '.ma-bridge'); fs.mkdirSync(path.join(HOME, 'work'), { recursive: true });
const PORT = +process.env.BRIDGE_PORT || 8787, CAP = +process.env.BRIDGE_DAILY_CAP || 900, CONC = +process.env.BRIDGE_CONCURRENCY || 2, BIN = process.env.AGY_BIN || process.env.GEMINI_BIN || 'agy', EFFORT = process.env.BRIDGE_EFFORT || '', TIMEOUT = +process.env.BRIDGE_TIMEOUT_MS || 150000;
const tokenFile = path.join(HOME, 'token'); let TOKEN = (process.env.BRIDGE_TOKEN || '').trim();
if (!TOKEN) { if (fs.existsSync(tokenFile)) TOKEN = fs.readFileSync(tokenFile, 'utf8').trim(); else { TOKEN = 'mab_' + crypto.randomBytes(18).toString('base64url'); fs.writeFileSync(tokenFile, TOKEN, { mode: 0o600 }); } }
const stateFile = path.join(HOME, 'state.json'); let ST = { day: '', used: 0, ok: 0, fail: 0, last: null, models: null, modelsAt: 0 };
try { ST = Object.assign(ST, JSON.parse(fs.readFileSync(stateFile, 'utf8'))); } catch (e) { }
const today = () => new Date().toISOString().slice(0, 10); const roll = () => { if (ST.day !== today()) { ST.day = today(); ST.used = 0; ST.ok = 0; ST.fail = 0; } };
const save = () => { try { fs.writeFileSync(stateFile, JSON.stringify(ST)); } catch (e) { } };
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

/* ---- run the CLI: prompt on stdin, headless, read-only, no workspace trust prompts ---- */
let running = 0; const queue = [];
function runCli(prompt, model) {
  return new Promise((resolve, reject) => {
    const go = () => {
      running++; if (Buffer.byteLength(prompt) > 120000) prompt = prompt.slice(0, 118000) + '\n…[truncated by bridge: prompt over 120 kB]'; /* single-argv limit on Linux is 128 kB */
      const args = ['-p', prompt, '--output-format', 'json', '--disable-slash-commands', '--print-timeout', Math.round(TIMEOUT / 1000) + 's', '--settings', JSON.stringify({ artifactReviewPolicy: 'always-proceed', showTips: false, showFeedbackSurvey: false, notifications: false })];
      if (model) args.push('--model', model); if (EFFORT) args.push('--effort', EFFORT);
      const env = Object.assign({}, process.env, { NO_COLOR: '1', CI: '1', TERM: 'dumb' }); delete env.GEMINI_API_KEY; /* force the Google-login auth, never a key */
      const ch = spawn(BIN, args, { cwd: path.join(HOME, 'work'), env, stdio: ['pipe', 'pipe', 'pipe'] }); let out = '', err = ''; let done = false;
      const t = setTimeout(() => { if (!done) { done = true; try { ch.kill('SIGKILL'); } catch (e) { } finish(new Error('agy timeout')); } }, TIMEOUT);
      const finish = (e, v) => { clearTimeout(t); running--; if (queue.length) queue.shift()(); e ? reject(e) : resolve(v); };
      ch.stdout.on('data', d => out += d); ch.stderr.on('data', d => err += d);
      ch.on('error', e => { if (!done) { done = true; finish(new Error(`cannot start "${BIN}": ${e.message} — install with: curl -fsSL https://antigravity.google/cli/install.sh | bash`)); } });
      ch.on('close', code => { if (done) return; done = true; let J = null; for (const src of [out, err]) { const j = src.indexOf('{'); if (j < 0) continue; try { J = JSON.parse(src.slice(j)); break; } catch (e) { } }
        if (J && (J.status === 'ERROR' || J.error)) { const m = String(J.error || (J.error && J.error.message) || J.status); const auth = /auth|login|credential|sign in/i.test(m + ' ' + err); return finish(Object.assign(new Error(m), { status: auth ? 401 : /quota|rate|exhaust/i.test(m) ? 429 : 502, auth })); }
        if (!J || J.response == null) { const auth = /authentication required|sign in|log in/i.test(err); return finish(Object.assign(new Error(auth ? 'authentication required' : 'cli exit ' + code + ': ' + (err || out).slice(-600)), { status: auth ? 401 : 502, auth })); }
        finish(null, J); });
      ch.stdin.on('error', () => { }); ch.stdin.end(); /* agy ignores stdin for the prompt */
    };
    running < CONC ? go() : queue.push(go);
  });
}
/* ---- Gemini REST body → one text prompt (system + transcript) ---- */
function toPrompt(body) {
  const parts = []; const sys = body.systemInstruction || body.system_instruction; const txt = c => ((c && c.parts) || []).map(p => p.text || (p.inlineData ? '[image omitted — the bridge is text-only]' : '')).filter(Boolean).join('\n');
  if (sys) parts.push('SYSTEM INSTRUCTIONS:\n' + txt(sys) + '\n');
  const C = body.contents || []; if (C.length === 1) parts.push(txt(C[0])); else C.forEach(c => parts.push((c.role === 'model' ? 'ASSISTANT: ' : 'USER: ') + txt(c)));
  const gc = body.generationConfig || {}; if (gc.responseMimeType === 'application/json' || gc.response_mime_type === 'application/json') parts.push('\nRespond with a single valid JSON value only — no markdown fences, no prose before or after.');
  parts.push('\n(You are answering through an API bridge: do not use tools, do not read or write files, do not ask questions — answer the request above directly and completely.)');
  return parts.join('\n');
}
function toRest(J, model) { const text = String(J.response || ''); const u = J.usage || {};
  return { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: u.input_tokens || 0, candidatesTokenCount: u.output_tokens || 0, thoughtsTokenCount: u.thinking_tokens || 0, totalTokenCount: u.total_tokens || 0 }, modelVersion: model || 'antigravity-cli', bridge: { usedToday: ST.used, cap: CAP, seconds: J.duration_seconds } }; }
const gerr = (res, status, message, reason) => send(res, status, { error: { code: status, message, status: reason || (status === 401 ? 'UNAUTHENTICATED' : status === 429 ? 'RESOURCE_EXHAUSTED' : 'UNAVAILABLE') } });
function send(res, status, obj) { const b = JSON.stringify(obj); res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-goog-api-key', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Content-Length': Buffer.byteLength(b) }); res.end(b); }
const authed = (req, u) => { const h = req.headers['authorization'] || ''; const k = req.headers['x-goog-api-key'] || u.searchParams.get('key') || (h.startsWith('Bearer ') ? h.slice(7) : ''); return k && k === TOKEN; };
async function listModels() { if (ST.models && Date.now() - ST.modelsAt < 864e5) return ST.models; try { const out = await new Promise((ok, no) => { const ch = spawn(BIN, ['models'], { cwd: path.join(HOME, 'work'), env: Object.assign({}, process.env, { NO_COLOR: '1' }) }); let o = ''; ch.stdout.on('data', d => o += d); ch.on('error', no); ch.on('close', () => ok(o)); });
  const names = Array.from(new Set((out.match(/(?:gemini|claude|gpt)-[a-z0-9.\-]+/gi) || []).map(x => x.toLowerCase()))); if (names.length) { ST.models = names; ST.modelsAt = Date.now(); save(); } } catch (e) { }
  return ST.models || ['gemini-3-pro', 'gemini-3-flash', 'gemini-2.5-pro', 'gemini-2.5-flash']; }

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'); const p = u.pathname.replace(/^\/bridge(?=\/|$)/, '') || '/';
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (p === '/' || p === '/health') { roll(); return send(res, 200, { ok: true, service: 'ma-bridge', day: ST.day, usedToday: ST.used, cap: CAP, ok: ST.ok, fail: ST.fail, last: ST.last, running, queued: queue.length, login: ST.loginOk === false ? 'run `agy` once and sign in with Google' : (ST.loginOk ? 'ok' : 'unknown — make one request') }); }
  if (!authed(req, u)) return gerr(res, 401, 'bridge token missing or wrong (send it as the Gemini API key)');
  if (req.method === 'GET' && /^\/v1(beta)?\/models\/?$/.test(p)) { const names = await listModels(); return send(res, 200, { models: names.map(n => ({ name: 'models/' + n, displayName: n + ' (via Antigravity login)', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1000000, outputTokenLimit: 65536 })) }); }
  const m = p.match(/^\/v1(?:beta)?\/models\/([^:/]+):(generateContent|streamGenerateContent)$/);
  if (req.method === 'POST' && m) {
    let raw = ''; req.on('data', d => { raw += d; if (raw.length > 4e6) req.destroy(); }); req.on('end', async () => {
      let body; try { body = JSON.parse(raw || '{}'); } catch (e) { return gerr(res, 400, 'bad json', 'INVALID_ARGUMENT'); }
      roll(); if (ST.used >= CAP) return gerr(res, 429, `bridge daily cap ${CAP} reached — resets at 00:00 UTC`);
      const model = process.env.BRIDGE_FORCE_MODEL || (m[1] === 'default' ? '' : m[1]); const prompt = toPrompt(body); const t0 = Date.now(); ST.used++; save();
      try { let J; try { J = await runCli(prompt, model); } catch (e) { if (model && e.status === 502 && /model|not found|invalid/i.test(e.message)) { log('model', model, 'rejected → CLI default'); J = await runCli(prompt, process.env.BRIDGE_DEFAULT_MODEL || ''); } else throw e; }
        ST.ok++; ST.loginOk = true; ST.last = { at: new Date().toISOString(), ms: Date.now() - t0, model: Object.keys((J.stats && J.stats.models) || {})[0] || model }; save(); log('ok', model || 'default', (Date.now() - t0) + 'ms', 'used', ST.used + '/' + CAP);
        const rest = toRest(J, model); return send(res, 200, m[2] === 'streamGenerateContent' ? [rest] : rest);
      } catch (e) { ST.fail++; if (e.auth) ST.loginOk = false; save(); log('FAIL', e.status || 500, e.message.slice(0, 200)); return gerr(res, e.status || 500, e.auth ? 'Antigravity CLI is not signed in on the bridge machine — run `agy` once there and choose Google OAuth' : e.message); }
    }); return; }
  gerr(res, 404, 'unknown route ' + p, 'NOT_FOUND');
});
server.listen(PORT, process.env.BRIDGE_HOST || '127.0.0.1', () => { log(`ma-bridge on http://${process.env.BRIDGE_HOST || '127.0.0.1'}:${PORT}  token=${TOKEN}  cap=${CAP}/day  cli=${BIN}`); });
