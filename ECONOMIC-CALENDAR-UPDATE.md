# Lens Bot — economic-calendar update (manual overlay)

This is a four-file update for the existing Lens Bot repository. Copy these paths to the repository root, replacing files with the same names:

- `bot.js`
- `desk.js`
- `economic-calendar.js` (new read-only adapter)
- `tests/bot.test.js`

Then, if you want to validate locally, run `npm test` (no new package dependency); the prepared update passed **126 tests, 0 failed**. This update archive does **not** include or modify `.github/workflows/`, `config.json`, `state.json`, API keys, or bot secrets. Do not replace `state.json`; it is the bot's persisted state. No workflow or GitHub push was run by the assistant.

## What changes

- Macro/fundamental brief receives a compact, structured seven-day event schedule from the public TradingView economic-calendar endpoint.
- The roundtable risk manager, bull/bear debate and standalone judge receive the same schedule; high-impact events are assessed as timing/volatility/gap risk, not directional signals.
- Calendar reads are GET-only, bounded to 31 days, limited to selected country codes and cached for five minutes. Failed refreshes are labeled stale/unavailable; cached values are not represented as current.
- Provider nulls remain null. The prompts prohibit fabricating event dates, Actual/Forecast/Previous values, or substituting zero. Real-order execution remains hard-locked (`realOrders: false`, `executionMode: dry-run-only`).

## Provider note

The public endpoint returned structured JSON during development, but is not a documented contractual feed in this package. Browser/server availability, long-term stability, and redistribution rights have not been independently verified. Review the provider's current terms before public redistribution or production reliance.
