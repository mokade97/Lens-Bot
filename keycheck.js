// Key/quota check: node keycheck.js. Never print raw provider errors or credentials to Actions logs.
'use strict';
const desk = require('./desk.js');
let CFG = {};
try { CFG = JSON.parse(require('fs').readFileSync(__dirname + '/config.json', 'utf8')); } catch (_) { }
const models = CFG.geminiModels || [CFG.geminiModel || 'gemini-3.5-flash-lite'];
const keys = desk.geminiKeys();
const secrets = keys.concat(process.env.OPENROUTER_API_KEY || '').filter(Boolean);
function redact(value) {
  let text = String(value == null ? '' : value);
  for (const secret of secrets) {
    text = text.split(secret).join('[REDACTED]');
    text = text.split(encodeURIComponent(secret)).join('[REDACTED]');
  }
  return text.replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/Bearer\s+[^\s]+/gi, 'Bearer [REDACTED]')
    .slice(0, 180);
}
function errorSummary(err, provider) {
  const status = Number.isFinite(+err.status) ? +err.status : null;
  const result = { status: status || 'request_failed' };
  if (provider === 'gemini' && status === 429) {
    const q = desk.classify429(redact(err.message || ''));
    result.quota = q.zero ? 'limit_zero' : q.kind;
    if (q.limit != null) result.limit = q.limit;
    if (q.retry != null) result.retrySeconds = q.retry;
  }
  return result;
}

(async () => {
  if (!keys.length && !process.env.OPENROUTER_API_KEY) { console.log('NO KEYS: configure a Gemini or OpenRouter secret to run this manual check.'); process.exit(1); }
  console.log(`Gemini keys configured: ${keys.length} · models: ${models.join(', ')}`);
  const rows = [];
  for (let ki = 0; ki < keys.length; ki++) for (const model of models) {
    const slot = `k${ki + 1}:${model}`, t0 = Date.now();
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(keys[ki])}`;
      const response = await desk.J(url, 30000, {
        method: 'POST',
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Reply with the single word OK' }] }], generationConfig: { maxOutputTokens: 5 } })
      });
      const text = (response.candidates && response.candidates[0] && response.candidates[0].content && response.candidates[0].content.parts || []).map(x => x.text || '').join('').trim();
      rows.push({ slot, status: 'OK', detail: `${text.slice(0, 20)} · ${Date.now() - t0}ms` });
    } catch (error) {
      const summary = errorSummary(error, 'gemini');
      rows.push({ slot, status: summary.status === 429 ? `429 ${summary.quota}` : `HTTP ${summary.status}`, detail: JSON.stringify(summary) });
    }
    await new Promise(resolve => setTimeout(resolve, 1500));
  }

  if (process.env.OPENROUTER_API_KEY) {
    const openRouterModels = await desk.resolveOpenRouter(CFG, {});
    console.log('OpenRouter model IDs:', openRouterModels.join(', '));
    for (const model of openRouterModels) {
      const t0 = Date.now();
      try {
        const response = await desk.J('https://openrouter.ai/api/v1/chat/completions', 60000, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + process.env.OPENROUTER_API_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with the single word OK' }], max_tokens: 5 })
        });
        if (response.error) throw Object.assign(new Error('provider error'), { status: response.error.code });
        const text = (((response.choices || [])[0] || {}).message || {}).content || '';
        rows.push({ slot: 'or:' + model, status: 'OK', detail: `${text.slice(0, 20)} · ${Date.now() - t0}ms` });
      } catch (error) {
        rows.push({ slot: 'or:' + model, status: `HTTP ${Number.isFinite(+error.status) ? +error.status : 'request_failed'}`, detail: 'provider response redacted' });
      }
    }
    try {
      const result = await desk.J('https://openrouter.ai/api/v1/key', 20000, { headers: { Authorization: 'Bearer ' + process.env.OPENROUTER_API_KEY } });
      const data = result.data || {};
      const safeInfo = {};
      for (const field of ['label', 'limit', 'limit_remaining', 'usage', 'is_free_tier']) if (data[field] != null) safeInfo[field] = data[field];
      console.log('OpenRouter key metadata (allowlisted fields):', JSON.stringify(safeInfo));
    } catch (_) { console.log('OpenRouter key metadata: unavailable (provider response redacted)'); }
  }

  console.table(rows);
  const passed = rows.filter(row => row.status === 'OK').length;
  console.log(`\n${passed}/${rows.length} slots answered OK.`);
  console.log('Provider quotas vary by project, model and account. Check the provider dashboard for current limits.');
})().catch(() => {
  console.error('Key check failed; provider error details were redacted.');
  process.exitCode = 1;
});
