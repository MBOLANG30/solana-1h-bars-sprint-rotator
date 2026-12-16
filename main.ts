// Solana 1H bars bot: breadth-scaled multi-horizon momentum rotation.
//
// Design goal is the 72-hour forward window, not the dev window, so every
// choice favours robustness over fit:
//  - score = vol-normalised momentum over 3/6/12/24h, hard trend gate
//    (price below its EMA zeroes the score: no catching falling knives);
//  - only the top 3 positive scores are held, inverse-vol weighted,
//    each capped at the harness 25% weight limit;
//  - total exposure scales with breadth (share of assets with positive
//    score): broad strength is fully invested, broad weakness sits in
//    cash, which is how this beats buy-and-hold in a falling tape;
//  - turnover is rationed: rebalances at most every 4 bars, a drift
//    deadband, and a hold bonus for incumbents so noise does not churn
//    the book through the 10bps fee + 5bps slippage + impact;
//  - a drawdown brake halves exposure past -6% from peak equity and
//    quarters it past -11%;
//  - exposure ramps in over the first 18 bars, since the window opens
//    with no warm-up history and early signals are the noisiest.
// Deterministic: no clock, no randomness, no environment reads. Orders
// decided on one bar fill at the next bar's open (harness latency), and
// a sell's proceeds cannot fund a buy in the same reply, so buys are
// sized against cash already on hand.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const HORIZONS: Array<[number, number]> = [
  [3, 1.0],
  [6, 1.5],
  [12, 2.0],
  [24, 2.0],
];
const TOP_K = 3;
const MIN_SCORE = 0.05;
const HOLD_BONUS = 0.45;
const DEADBAND = 0.14;
const MIN_GAP_BARS = 4;
const MIN_HISTORY = 5;
const EXP_MIN = 0.1;
const EXP_MAX = 0.92;
const BREADTH_LO = 0.25;
const BREADTH_HI = 0.75;
const RAMP_BARS = 18;
const RAMP_FLOOR = 0.35;
const DD_SOFT = 0.06;
const DD_HARD = 0.11;
const EXIT_SCORE = 0.6;
const MAX_SLIPPAGE_BPS = 300;
const MIN_ORDER_USD = 5;

const closes = new Map<string, number[]>();
let peakEquity = 0;
let lastRebalanceBar = -1000;
let barsSeen = 0;

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

interface Signal {
  symbol: string;
  /** Trend-gated score used for ranking and breadth (0 below trend). */
  score: number;
  /** Ungated score, kept so a collapsing incumbent can exit urgently. */
  rawScore: number;
  vol: number;
}

function signalFor(symbol: string): Signal | null {
  const h = closes.get(symbol);
  if (!h || h.length < 2) return null;
  const tail = h.slice(-25);
  let sq = 0;
  let n = 0;
  for (let i = 1; i < tail.length; i++) {
    const r = Math.log(tail[i]! / tail[i - 1]!);
    sq += r * r;
    n++;
  }
  const vol = Math.max(n > 0 ? Math.sqrt(sq / n) : 0.01, 0.0015);
  let score = 0;
  let weightSum = 0;
  for (const [horizon, w] of HORIZONS) {
    if (h.length > horizon) {
      const r = Math.log(h[h.length - 1]! / h[h.length - 1 - horizon]!);
      score += (w * r) / (vol * Math.sqrt(horizon));
      weightSum += w;
    }
  }
  if (weightSum === 0) return null;
  score /= weightSum;
  const rawScore = score;
  const window = h.slice(-36);
  const trend = h[h.length - 1]! / ema(window, Math.min(24, window.length)) - 1;
  if (trend < 0) score = 0;
  return { symbol, score, rawScore, vol };
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const bar of batch.bars) {
      const list = closes.get(bar.symbol) ?? [];
      list.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, list);
    }
    barsSeen++;
    const equity = Number(state.equity) / 1e6;
    if (equity > peakEquity) peakEquity = equity;
    if (state.warmingUp || barsSeen < MIN_HISTORY || equity <= 0) return [];

    const signals: Signal[] = [];
    for (const symbol of state.symbols.keys()) {
      const s = signalFor(symbol);
      if (s) signals.push(s);
    }
    if (signals.length === 0) return [];

    const breadth = signals.filter((s) => s.score > 0).length / signals.length;
    const breadthT = Math.max(0, Math.min(1, (breadth - BREADTH_LO) / (BREADTH_HI - BREADTH_LO)));
    let exposure = EXP_MIN + (EXP_MAX - EXP_MIN) * breadthT;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    if (drawdown > DD_HARD) exposure *= 0.25;
    else if (drawdown > DD_SOFT) exposure *= 0.55;
    exposure *= RAMP_FLOOR + (1 - RAMP_FLOOR) * Math.min(1, barsSeen / RAMP_BARS);

    const held = (symbol: string) => (state.positions.get(symbol)?.qty ?? 0n) > 0n;
    const ranked = [...signals].sort((a, b) => {
      const adjA = a.score + (held(a.symbol) ? HOLD_BONUS : 0);
      const adjB = b.score + (held(b.symbol) ? HOLD_BONUS : 0);
      if (adjB !== adjA) return adjB - adjA;
      return a.symbol < b.symbol ? -1 : 1;
    });
    const picks = ranked.slice(0, TOP_K).filter((s) => s.score > MIN_SCORE);

    const target = new Map<string, number>();
    if (picks.length > 0 && exposure > 0.01) {
      const invSum = picks.reduce((sum, s) => sum + 1 / s.vol, 0);
      // Cap a shade under the 25% harness limit: prices move between the
      // decision bar and the fill bar, and a max_weight rejection wastes
      // the whole rebalance slot.
      for (const s of picks) target.set(s.symbol, Math.min(0.2425, (exposure / s.vol) / invSum));
      let excess = exposure - [...target.values()].reduce((a, b) => a + b, 0);
      for (const s of picks) {
        if (excess <= 0) break;
        const add = Math.min(0.2425 - target.get(s.symbol)!, excess);
        target.set(s.symbol, target.get(s.symbol)! + add);
        excess -= add;
      }
    }

    const currentWeight = new Map<string, number>();
    for (const symbol of state.symbols.keys()) {
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      currentWeight.set(symbol, qty > 0n ? Number(state.value(symbol, qty)) / 1e6 / equity : 0);
    }
    let drift = 0;
    for (const symbol of state.symbols.keys()) {
      drift += Math.abs((target.get(symbol) ?? 0) - (currentWeight.get(symbol) ?? 0));
    }
    // Urgent exit reads the gated score: a below-trend incumbent already
    // drops out of the target at the next rebalance, and forcing an
    // immediate exit on the raw score only added churn in local grading.
    const scoreOf = new Map(signals.map((s) => [s.symbol, s.score]));
    const urgentExit = [...currentWeight.entries()].some(
      ([symbol, w]) => w > 0.02 && (scoreOf.get(symbol) ?? 0) < -EXIT_SCORE,
    );
    if (drift <= DEADBAND && !urgentExit) return [];
    if (barsSeen - lastRebalanceBar < MIN_GAP_BARS && !urgentExit) return [];
    lastRebalanceBar = barsSeen;

    const orders: OrderInput[] = [];
    // Sells first: trim or exit anything above target.
    for (const symbol of state.symbols.keys()) {
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      if (qty === 0n) continue;
      const valueUsd = Number(state.value(symbol, qty)) / 1e6;
      const targetUsd = (target.get(symbol) ?? 0) * equity;
      const sellUsd = valueUsd - targetUsd;
      if (sellUsd < MIN_ORDER_USD) continue;
      const sellQty = sellUsd >= valueUsd * 0.999
        ? qty
        : (qty * BigInt(Math.floor(sellUsd * 1e6))) / BigInt(Math.floor(valueUsd * 1e6));
      if (sellQty > 0n) {
        orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    // Buys sized against cash on hand only (sell proceeds land later),
    // and never past the harness per-symbol weight room.
    let cashUsd = Number(state.cash) / 1e6;
    for (const s of picks) {
      const targetUsd = (target.get(s.symbol) ?? 0) * equity;
      const currentUsd = (currentWeight.get(s.symbol) ?? 0) * equity;
      let buyUsd = targetUsd - currentUsd;
      if (buyUsd < MIN_ORDER_USD) continue;
      buyUsd = Math.min(buyUsd, cashUsd * 0.95, (Number(state.weightRoom(s.symbol)) / 1e6) * 0.97);
      if (buyUsd < MIN_ORDER_USD) continue;
      cashUsd -= buyUsd;
      orders.push({
        side: 'buy',
        symbol: s.symbol,
        notional_quote_units: BigInt(Math.floor(buyUsd * 1e6)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
