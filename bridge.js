#!/usr/bin/env node
/* ma-bridge (v159 #365) — a tiny Gemini-REST-compatible server in front of the official Gemini CLI.
   Why: the CLI's "Login with Google" tier gives 1,000 model requests/day (vs ~20–250 for a free API key) and keeps the OAuth
   token inside the CLI, which is what Google's terms require. The app and the bot keep calling the normal Gemini REST shape
   (POST /v1beta/models/<model>:generateContent) — only the Base URL changes — and this bridge turns each call into
   `gemini -p` on the machine where YOU logged in once with your Google account. No password, no token ever enters the app.

   Run:   node bridge.js            (env: BRIDGE_PORT=8787  BRIDGE_TOKEN=<secret, auto-generated once>  BRIDGE_DAILY_CAP=900
                                           BRIDGE_CONCURRENCY=2  GEMINI_BIN=gemini  BRIDGE_DEFAULT_MODEL=<unset = CLI default>)
   Login: run `gemini` once in a terminal (or NO_BROWSER=true gemini on a headless server) and choose "Login with Google".
   App:   Settings → Gemini Base URL = http://127.0.0.1:8787 (or https://<vps>:8443/bridge) · API key = the bridge token.
*/
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto'), { spawn } = require('child_process');
const HOME = path.join(os.homedir(), '.ma-bridge'); fs.mkdirSync(path.join(HOME, 'work'), { recursive: true });
const PORT = +process.env.BRIDGE_PORT || 8787, CAP = +process.env.BRIDGE_DAILY_CAP || 900, CONC = +process.env.BRIDGE_CONCURRENCY || 2, BIN = process.env.GEMINI_BIN || 'gemini', TIMEOUT = +process.env.BRIDGE_TIMEOUT_MS || 150000;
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
      running++; const args = ['-p', '', '-o', 'json', '--approval-mode', 'plan', '--skip-trust']; if (model) args.push('-m', model);
      const env = Object.assign({}, process.env, { NO_COLOR: '1', CI: '1' }); delete env.GEMINI_API_KEY; /* force the Google-login auth, never a key */
      const ch = spawn(BIN, args, { cwd: path.join(HOME, 'work'), env, stdio: ['pipe', 'pipe', 'pipe'] }); let out = '', err = ''; let done = false;
      const t = setTimeout(() => { if (!done) { done = true; try { ch.kill('SIGKILL'); } catch (e) { } finish(new Error('gemini cli timeout')); } }, TIMEOUT);
      const finish = (e, v) => { clearTimeout(t); running--; if (queue.length) queue.shift()(); e ? reject(e) : resolve(v); };
      ch.stdout.on('data', d => out += d); ch.stderr.on('data', d => err += d);
      ch.on('error', e => { if (!done) { done = true; finish(new Error(`cannot start "${BIN}": ${e.message} — install with: npm i -g @google/gemini-cli`)); } });
      ch.on('close', code => { if (done) return; done = true; let J = null; for (const src of [out, err]) { const j = src.indexOf('{'); if (j < 0) continue; try { J = JSON.parse(src.slice(j)); break; } catch (e) { } }
        if (J && J.error) { const m = J.error.message || ''; const auth = /auth|login|credential|GOOGLE_GENAI|sign in/i.test(m); return finish(Object.assign(new Error(m), { status: auth ? 401 : 502, auth })); }
        if (!J || J.response == null) return finish(Object.assign(new Error('cli exit ' + code + ': ' + (err || out).slice(-600)), { status: 502 }));
        finish(null, J); });
      ch.stdin.on('error', () => { }); ch.stdin.end(prompt);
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
function toRest(J, model) { const text = String(J.response || ''); const st = (J.stats && J.stats.models) || {}; const u = Object.values(st)[0] || {}; const tok = (u.tokens || {});
  return { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: tok.prompt || 0, candidatesTokenCount: tok.candidates || 0, totalTokenCount: tok.total || 0 }, modelVersion: Object.keys(st)[0] || model || 'gemini-cli', bridge: { usedToday: ST.used, cap: CAP } }; }
const gerr = (res, status, message, reason) => send(res, status, { error: { code: status, message, status: reason || (status === 401 ? 'UNAUTHENTICATED' : status === 429 ? 'RESOURCE_EXHAUSTED' : 'UNAVAILABLE') } });
function send(res, status, obj) { const b = JSON.stringify(obj); res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-goog-api-key', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Content-Length': Buffer.byteLength(b) }); res.end(b); }
const authed = (req, u) => { const h = req.headers['authorization'] || ''; const k = req.headers['x-goog-api-key'] || u.searchParams.get('key') || (h.startsWith('Bearer ') ? h.slice(7) : ''); return k && k === TOKEN; };
async function listModels() { if (ST.models && Date.now() - ST.modelsAt < 864e5) return ST.models; try { const out = await new Promise((ok, no) => { const ch = spawn(BIN, ['--list-models'], { cwd: path.join(HOME, 'work'), env: Object.assign({}, process.env, { NO_COLOR: '1' }) }); let o = ''; ch.stdout.on('data', d => o += d); ch.on('error', no); ch.on('close', () => ok(o)); });
  const names = Array.from(new Set((out.match(/gemini-[a-z0-9.\-]+/gi) || []).map(x => x.toLowerCase()))); if (names.length) { ST.models = names; ST.modelsAt = Date.now(); save(); } } catch (e) { }
  return ST.models || ['gemini-3-pro', 'gemini-3-flash', 'gemini-2.5-pro', 'gemini-2.5-flash']; }

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'); const p = u.pathname.replace(/^\/bridge(?=\/|$)/, '') || '/';
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (p === '/' || p === '/health') { roll(); return send(res, 200, { ok: true, service: 'ma-bridge', day: ST.day, usedToday: ST.used, cap: CAP, ok: ST.ok, fail: ST.fail, last: ST.last, running, queued: queue.length, login: ST.loginOk === false ? 'run `gemini` once and choose Login with Google' : (ST.loginOk ? 'ok' : 'unknown — make one request') }); }
  if (!authed(req, u)) return gerr(res, 401, 'bridge token missing or wrong (send it as the Gemini API key)');
  if (req.method === 'GET' && /^\/v1(beta)?\/models\/?$/.test(p)) { const names = await listModels(); return send(res, 200, { models: names.map(n => ({ name: 'models/' + n, displayName: n + ' (via Gemini CLI login)', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1000000, outputTokenLimit: 65536 })) }); }
  const m = p.match(/^\/v1(?:beta)?\/models\/([^:/]+):(generateContent|streamGenerateContent)$/);
  if (req.method === 'POST' && m) {
    let raw = ''; req.on('data', d => { raw += d; if (raw.length > 4e6) req.destroy(); }); req.on('end', async () => {
      let body; try { body = JSON.parse(raw || '{}'); } catch (e) { return gerr(res, 400, 'bad json', 'INVALID_ARGUMENT'); }
      roll(); if (ST.used >= CAP) return gerr(res, 429, `bridge daily cap ${CAP} reached — resets at 00:00 UTC`);
      const model = process.env.BRIDGE_FORCE_MODEL || (m[1] === 'default' ? '' : m[1]); const prompt = toPrompt(body); const t0 = Date.now(); ST.used++; save();
      try { let J; try { J = await runCli(prompt, model); } catch (e) { if (model && e.status === 502 && /model|not found|invalid/i.test(e.message)) { log('model', model, 'rejected → CLI default'); J = await runCli(prompt, process.env.BRIDGE_DEFAULT_MODEL || ''); } else throw e; }
        ST.ok++; ST.loginOk = true; ST.last = { at: new Date().toISOString(), ms: Date.now() - t0, model: Object.keys((J.stats && J.stats.models) || {})[0] || model }; save(); log('ok', model || 'default', (Date.now() - t0) + 'ms', 'used', ST.used + '/' + CAP);
        const rest = toRest(J, model); return send(res, 200, m[2] === 'streamGenerateContent' ? [rest] : rest);
      } catch (e) { ST.fail++; if (e.auth) ST.loginOk = false; save(); log('FAIL', e.status || 500, e.message.slice(0, 200)); return gerr(res, e.status || 500, e.auth ? 'Gemini CLI is not logged in on the bridge machine — run `gemini` once there and choose "Login with Google"' : e.message); }
    }); return; }
  gerr(res, 404, 'unknown route ' + p, 'NOT_FOUND');
});
server.listen(PORT, process.env.BRIDGE_HOST || '127.0.0.1', () => { log(`ma-bridge on http://${process.env.BRIDGE_HOST || '127.0.0.1'}:${PORT}  token=${TOKEN}  cap=${CAP}/day  cli=${BIN}`); });
