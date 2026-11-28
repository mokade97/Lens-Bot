# Combo B backtest — 20 OKX USDT perps, 2021-11-28 → 2026-11-25, leverage & margin modelled
Script: `tests/combo_b.js` (bot engine, costs 0.3 % + funding, live gates replicated: CHASE, LAB_LENIENT, HTF, CHoCH, PATTERN, SIDE; TM not hard for lab strategies per `tmHardStrategies`). Portfolio sim: `reports/combo_b_portfolio.json` (risk 2 %, maxOpen 6, isolated margin, liquidation = 1/lev − 0.5 %).
Symbols: ADA APT ARB ATOM AVAX BNB BTC DOGE DOT ETC ETH FIL LINK LTC NEAR OP SOL TRX UNI XRP (APT/ARB/OP shorter history). IS = ≤2023, OOS = 2024+.

## Arms after live gates (R per trade, 1R = stop distance)
| arm | ALL n / avgR / PF / t / maxDD | IS | OOS |
|---|---|---|---|
| ICHI SHORT 4H (live book model) | 690 / +0.245 / 1.48 / 4.6 / 35R | 272 / +0.263 / 1.52 | 418 / +0.233 / 1.45 |
| ICHI SHORT 1D | 122 / +0.042 / 1.08 / 0.4 | 34 / −0.01 | 88 / +0.06 |
| TEP 4H own exit (flip, ≤300 bars) | 1011 / +0.007 / 1.01 / 0.07 / 161R | 442 / +0.018 | 569 / −0.002 |
| TEP 4H inside bot paper engine (40-bar exit) = proposed config | 2315 / −0.102 / 0.84 / −3.7 / 286R | 948 / −0.065 | 1367 / −0.128 |
| MOM top-3 30d/7d, BTC>EMA200 | 426 / +0.041 / 1.11 / 0.8 / 20R | 138 / +0.149 / 1.52 | 288 / −0.011 / 0.97 |
TEP raw (no gates, own exit): n1963 +0.215R PF 1.24 — the LAB_LENIENT gate removes 800 trades averaging +0.45R and keeps +0.05R: the bot's decision path and TEP are incompatible as-is.
Yearly R (live gates): ICHI_S_4H 2022 +61.6 · 2023 +10.0 · 2024 +8.2 · 2025 +30.3 · 2026 +59.1 — every year positive. TEP_BOT: every year negative (−22 … −70). MOM: 2023 +20.6, 2024 +4.3, 2025 −8.5, 2026 +1.0.

## $1,000, risk 2 % per trade, 5 years, maxOpen 6
Weights 0.4/0.4/0.2 → per-trade risk 2 % / 2 % / 1 %. "skill lev" = `clamp(round(risk%/SL%×2),1,5)` (mostly 1x → margin ≈ 50 % of account per trade → most signals skipped for lack of margin). "sane lev" = smallest lev with margin ≤ account/6 (cap 5x).
| portfolio | skill lev, fixed | skill lev, compound | sane lev, fixed | sane lev, compound | liquidations |
|---|---|---|---|---|---|
| A current: ICHI SHORT 4H | $3,293 (+229 %), DD 17 %, 483 trades, 207 skipped | $2,982, DD 29 % | $3,935 (+294 %), DD 18 % | $8,836, DD 39 % | 0 |
| B proposed Combo B | $582 (−42 %), DD 63 % | $731 (−27 %) | $51 (−95 %), DD 98 % | $119 (−88 %) | 0–1 |
| B2 Combo B with TEP own exit | $325 (−68 %) | $535 (−47 %) | $132 (−87 %) | $318 (−68 %) | 0–1 |
| C ICHI SHORT + MOM | $3,504 (+250 %), DD 13 % | $3,527 | $4,001 (+300 %), DD 15 % | $11,643, DD 29 % | 0 |
Caveats: 20 surviving symbols (survivorship), shorts across alts are correlated (one bet), compounding numbers assume perfect fills on 4H closes; treat fixed-risk rows as the realistic ones. MOM adds +0.04R/trade with t<1 — not evidence, only "does not hurt".

## Decision
Combo B is rejected: TEP inside the bot loses in every year; with its own exit it is flat after the bot's gates. Keep `liveStrategies: ["ICHI"]`, `liveSides: {ICHI:["SHORT"]}`. Leverage: replace the skill formula with margin-based sizing (lev = ceil(notional / (account/maxOpen)), cap 5, isolated) so trades are not skipped; liquidation stays ≥ 19.5 % away vs SL median 3.7 % / p90 6.7 % / max 13 %.
