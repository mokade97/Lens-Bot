/* Deterministic, price-only policy for automatic notebook alerts. Shared by the app and Lens-Bot. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.NoteAlertPolicy = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const NUMBER = '(?:\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)(?:\\s*(?:[kmb]|هزار|میلیون))?';
  const DIGITS = { '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4', '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9', '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9' };
  const NON_PRICE = /\b(?:rsi|ema\d*|sma\d*|atr|adx|macd|stoch(?:astic)?|vwap|obv|mfi|funding|open\s+interest|oi|volume|bollinger|ichimoku|cci|percent)\b|[%٪]|حجم|فاندینگ|شاخص\s+قدرت|قدرت\s+نسبی|اوپن\s+اینترست/i;
  const TFMS = { '15m': 9e5, '1H': 36e5, '4H': 144e5, '1D': 864e5 };

  function normalizeText(value) {
    return String(value == null ? '' : value)
      .replace(/[۰-۹٠-٩]/g, d => DIGITS[d] || d)
      .replace(/[٫]/g, '.')
      .replace(/[٬]/g, ',')
      .replace(/[≥]/g, '>=')
      .replace(/[≤]/g, '<=')
      .replace(/[−–—‐‑‒]/g, '-')
      .replace(/[\u200c\u200f\u200e]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function parseNumber(value) {
    let s = String(value).replace(/,/g, '').trim().toLowerCase(), mult = 1;
    if (/میلیون$/.test(s) || /m$/.test(s)) { mult = 1e6; s = s.replace(/(?:\s*میلیون|m)$/i, ''); }
    else if (/هزار$/.test(s) || /k$/.test(s)) { mult = 1e3; s = s.replace(/(?:\s*هزار|k)$/i, ''); }
    else if (/b$/.test(s)) { mult = 1e9; s = s.replace(/b$/i, ''); }
    const n = Number(s) * mult;
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function conditionKey(sym, tf, id, text) {
    const base = id == null || String(id).trim() === '' ? String(text || '') : String(id);
    return `${String(sym || '').toUpperCase()}|${String(tf || '4H')}|${base}`;
  }

  function allMatches(text, re, make) {
    const out = [];
    let m;
    while ((m = re.exec(text)) !== null) {
      const row = make(m);
      if (row) out.push(row);
      if (!re.global) break;
      if (m[0] === '') re.lastIndex++;
    }
    return out;
  }

  function unsupported(reason) {
    return { supported: false, reason: reason || 'no supported numeric price trigger' };
  }

  /*
   * Supported forms are intentionally narrow: one explicit price-level crossing/touch/range.
   * Indicator rules, mixed conditions, vague plans, and ambiguous notes fail closed.
   */
  function parsePriceCondition(note) {
    const text = normalizeText(note);
    if (!text) return unsupported('empty note');
    if (NON_PRICE.test(text)) return unsupported('non-price indicator or mixed condition');

    const prefix = '(?:(?:\\b(?:close(?:s|d)?|closing|candle(?:\\s+close)?|price)\\s*(?:is\\s+)?)|(?:قیمت|کلوز|بسته\\s*(?:شدن|شود|شد)?|کندل)\\s*)?';
    const aboveRe = new RegExp(prefix + '(?:(?:\\b(?:break(?:s|out)?|cross(?:es)?)\\s+))?(?:\\b(?:above|over|higher\\s+than|greater\\s+than|more\\s+than)\\b|بالای|بالاتر\\s+از|بیشتر\\s+از|عبور\\s+از)\\s*[:=]?\\s*(' + NUMBER + ')', 'gi');
    const belowRe = new RegExp(prefix + '(?:(?:\\b(?:break(?:s|out)?|cross(?:es)?)\\s+))?(?:\\b(?:below|under|lower\\s+than|less\\s+than)\\b|زیر|پایین(?:تر)?\\s+از|کمتر\\s+از)\\s*[:=]?\\s*(' + NUMBER + ')', 'gi');
    const compareRe = new RegExp('(?:^|[^\\w])([<>]=?)\\s*(' + NUMBER + ')', 'g');
    const directional = [];
    allMatches(text, aboveRe, m => { const level = parseNumber(m[1]); return level ? { mode: 'closeAbove', level, inclusive: false } : null; }).forEach(x => directional.push(x));
    allMatches(text, belowRe, m => { const level = parseNumber(m[1]); return level ? { mode: 'closeBelow', level, inclusive: false } : null; }).forEach(x => directional.push(x));
    allMatches(text, compareRe, m => { const level = parseNumber(m[2]); if (!level) return null; return { mode: m[1][0] === '>' ? 'closeAbove' : 'closeBelow', level, inclusive: m[1].length === 2 }; }).forEach(x => directional.push(x));

    const rangeKeywordRe = new RegExp('(?:\\bbetween\\b|\\bwithin\\b|\\binside\\b|\\bin\\s+(?:the\\s+)?range(?:\\s+of)?\\b|\\brange\\b|\\bfrom\\b|بین|بازه(?:ی|ٔ)?|محدوده(?:ی|ٔ)?)\\s*[:=]?\\s*(' + NUMBER + ')\\s*(?:to|through|and|تا|و|-)\\s*(' + NUMBER + ')', 'i');
    const rangeMatch = rangeKeywordRe.exec(text);
    let range = null;
    if (rangeMatch) {
      const a = parseNumber(rangeMatch[1]), b = parseNumber(rangeMatch[2]);
      if (a && b && a !== b) range = { mode: 'range', low: Math.min(a, b), high: Math.max(a, b) };
    } else {
      const bareRangeRe = new RegExp('(?:^|[^\\d])(' + NUMBER + ')\\s*-\\s*(' + NUMBER + ')(?=$|[^\\d])');
      const bare = bareRangeRe.exec(text);
      const numericTokens = text.match(new RegExp(NUMBER, 'g')) || [];
      if (bare && numericTokens.length === 2) {
        const a = parseNumber(bare[1]), b = parseNumber(bare[2]);
        if (a && b && a !== b) range = { mode: 'range', low: Math.min(a, b), high: Math.max(a, b) };
      }
    }

    const touchRe = new RegExp('(?:\\b(?:touch(?:es|ed)?|test(?:s|ed)?|tap(?:s|ped)?|hit(?:s)?|reach(?:es|ed)?|around|near|at)\\b|لمس|تاچ|تست|برخورد|برسد|رسیدن|حدود|نزدیک|اطراف)(?:\\s+(?:the\\s+)?(?:price\\s+)?(?:level\\s+of\\s+)?(?:at|to|around|near)?\\s*)(' + NUMBER + ')', 'gi');
    const touchReversed = new RegExp('(?:به|حدود|نزدیک|اطراف)\\s*(' + NUMBER + ')\\s*(?:برسد|برخورد|لمس|تست)', 'gi');
    const touches = allMatches(text, touchRe, m => { const level = parseNumber(m[1]); return level ? { mode: 'touch', level, approximate: /(?:around|near|حدود|نزدیک|اطراف)/.test(m[0]) } : null; });
    allMatches(text, touchReversed, m => { const level = parseNumber(m[1]); return level ? { mode: 'touch', level, approximate: /حدود|نزدیک|اطراف/.test(m[0]) } : null; }).forEach(x => touches.push(x));

    if (directional.length > 1 || touches.length > 1 || (range && (directional.length || touches.length)) || (directional.length && touches.length)) return unsupported('ambiguous or compound condition');
    if (directional.length === 1) return Object.assign({ supported: true, source: 'explicit-level' }, directional[0]);
    if (touches.length === 1) return Object.assign({ supported: true, source: 'explicit-touch' }, touches[0]);
    if (range) return Object.assign({ supported: true, source: 'explicit-range' }, range);
    return unsupported('no explicit numeric price trigger');
  }

  function validBar(bar) {
    return !!bar && Number.isFinite(+bar.t) && Number.isFinite(+bar.o) && Number.isFinite(+bar.h) && Number.isFinite(+bar.l) && Number.isFinite(+bar.c) && +bar.h >= +bar.l;
  }

  function priceText(value) {
    return Number.isFinite(+value) ? String(+Number(value).toPrecision(8)) : 'n/a';
  }

  function timeText(t) {
    const n = Number(t);
    return Number.isFinite(n) ? new Date(n).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'time unavailable';
  }

  function formatTrigger(rule, current, tolerancePct) {
    const px = priceText(current.c), when = timeText(current.t);
    if (rule.mode === 'closeAbove') return `Closed-candle close ${px} crossed above ${priceText(rule.level)}${rule.inclusive ? ' (inclusive threshold)' : ''} at ${when}`;
    if (rule.mode === 'closeBelow') return `Closed-candle close ${px} crossed below ${priceText(rule.level)}${rule.inclusive ? ' (inclusive threshold)' : ''} at ${when}`;
    if (rule.mode === 'range') return `Closed-candle close ${px} entered range ${priceText(rule.low)}–${priceText(rule.high)} at ${when}`;
    const rawBand = tolerancePct == null ? 0.3 : Number(tolerancePct);
    const band = rule.approximate ? Math.max(0, Number.isFinite(rawBand) ? rawBand : 0.3) : 0;
    const lo = rule.level * (1 - band / 100), hi = rule.level * (1 + band / 100);
    return `Closed-candle wick [${priceText(current.l)}, ${priceText(current.h)}] touched ${rule.approximate ? 'approximately ' : ''}${priceText(rule.level)}${rule.approximate ? ` (±${band}%)` : ''} at ${when}`;
  }

  function evaluatePriceCondition(ruleOrText, candles, options) {
    const rule = typeof ruleOrText === 'string' ? parsePriceCondition(ruleOrText) : ruleOrText;
    if (!rule || rule.supported !== true) return Object.assign({ met: false }, rule || unsupported());
    if (!Array.isArray(candles) || candles.length < 2) return { supported: false, met: false, reason: 'need two closed candles' };
    const current = candles[candles.length - 1], previous = candles[candles.length - 2];
    if (!validBar(current) || !validBar(previous) || +current.t <= +previous.t) return { supported: false, met: false, reason: 'invalid or unordered candles' };
    let met = false;
    if (rule.mode === 'closeAbove') met = rule.inclusive ? (+previous.c < rule.level && +current.c >= rule.level) : (+previous.c <= rule.level && +current.c > rule.level);
    else if (rule.mode === 'closeBelow') met = rule.inclusive ? (+previous.c > rule.level && +current.c <= rule.level) : (+previous.c >= rule.level && +current.c < rule.level);
    else if (rule.mode === 'range') {
      const inNow = +current.c >= rule.low && +current.c <= rule.high;
      const inPrev = +previous.c >= rule.low && +previous.c <= rule.high;
      met = inNow && !inPrev;
    } else if (rule.mode === 'touch') {
      const rawTolerance = (options || {}).tolerancePct;
      const numericTolerance = rawTolerance == null ? 0.3 : Number(rawTolerance);
      const tolerance = rule.approximate ? Math.max(0, Number.isFinite(numericTolerance) ? numericTolerance : 0.3) : 0;
      const low = rule.level * (1 - tolerance / 100), high = rule.level * (1 + tolerance / 100);
      const touches = bar => +bar.h >= low && +bar.l <= high;
      met = touches(current) && !touches(previous);
    } else return { supported: false, met: false, reason: 'unsupported parsed rule' };
    return {
      supported: true,
      met,
      mode: rule.mode,
      level: rule.level == null ? null : rule.level,
      low: rule.low == null ? null : rule.low,
      high: rule.high == null ? null : rule.high,
      barTime: +current.t,
      price: +current.c,
      trigger: met ? formatTrigger(rule, current, (options || {}).tolerancePct) : '',
      reason: met ? 'deterministic closed-candle price rule matched' : 'no fresh edge on the latest closed candle'
    };
  }

  function isConfidence(value) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 && n <= 100;
  }

  return { TFMS, normalizeText, conditionKey, parsePriceCondition, evaluatePriceCondition, formatTrigger, isConfidence, priceText, timeText };
});
