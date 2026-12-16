# Strategy

Breadth-scaled multi-horizon momentum rotation for the 72-hour forward
window of hourly Solana bars (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH,
WIF), long only, 25% harness weight cap per asset, 10bps fee plus 5bps
slippage plus pool impact per side, orders decided on one bar filling at
the next bar's open.

- Score: volatility-normalised momentum over 3/6/12/24h horizons,
  hard-gated to zero below the asset's EMA trend, so falling assets are
  never averaged into.
- Book: top 3 positive scores, inverse-volatility weights capped just
  under 25% each.
- Exposure: 10% to 92% of equity scaled by breadth (share of assets
  with a positive score), so a broad decline parks the book mostly in
  cash and a broad advance is nearly fully invested; this asymmetry is
  what beats the buy-and-hold baseline in a falling tape while still
  participating in a rising one.
- Turnover rationing: rebalances at most every 4 bars, a 14% drift
  deadband, and a hold bonus for incumbents, because at 15bps+ per side
  churn is the main controllable cost.
- Risk: drawdown brake halves exposure past -6% from peak equity and
  quarters it past -11%; exposure ramps in over the first 18 bars since
  the window opens without warm-up history.

Parameters were chosen for stability across 72-hour splits of the dev
window rather than the best single dev score, and the bot is fully
deterministic: no clock, no randomness, no environment reads.
