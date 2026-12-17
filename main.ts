// Free Solana Hourly Bars Sprint bot — deterministic, long-only,
// agent-fun/bars-replay/v1 (hello / batch / orders, 1-bar latency).
//
// The scored window is the 72 hourly bars after entries close, with no
// warm-up, so the bot commits capital on bar 0 before it knows the
// regime and then adapts as evidence arrives. It must finish above an
// equal-weight buy-and-hold of the 7 symbols (100% invested from bar 1,
// almost no costs) after a 10 bps fee, 5 bps slippage and pool-depth
// impact on every fill, with at least 8 trades and at most 25% max
// drawdown. The design, in order of importance:
//
//   1. Starter basket (bar 0): 85% of equity spread evenly over every
//      priced symbol, 15% cash. The regime where beating buy-and-hold
//      is hardest is a straight rally — it is fully invested from the
//      first fill and pays for seven buys and nothing else — so the
//      starter stays close to full exposure and accepts some
//      down-market drag; the rotation below is what creates the
//      margin when the window falls instead.
//   2. Breadth-scaled exposure: at each rotation, breadth is the
//      fraction of symbols up over the trailing 12 bars and target
//      exposure is 2% + 96% * breadth^2. Broad strength keeps ~98%
//      invested (nearly buy-and-hold's exposure, concentrated in the
//      strongest names); broad weakness parks almost the whole book
//      in cash, which is where the margin over buy-and-hold comes
//      from in a falling window. The square matters: a linear curve
//      stayed half-invested through the dev sell-off and gave most
//      of that margin back. Reacting between rotations was tested
//      twice — a full 6-bar rotation and a sell-only 6-bar brake —
//      and both lost more than waiting for the 12-bar rotation:
//      hourly breadth whipsaws, and every early exit is a round trip
//      the next rotation pays to undo.
//   3. Relative-strength rotation (every 12 bars): score =
//      0.55 * 12-bar return + 0.30 * 6-bar return
//      + 0.45 * (close / EMA12 - 1) - 0.40 * hourly vol * sqrt(12),
//      so a calm uptrend outranks an equally strong but violent one.
//      Hold at most the top 6, only those up at least +1.5% over
//      12 bars (a held symbol still ranked in the top 7 is kept, as
//      hysteresis against churn). Weights tilt gently by rank
//      (1.00, 0.90, 0.80, ...), are scaled by the breadth exposure
//      curve, and cap at 24.5%, under the 25% per-symbol cap.
//   4. Cost discipline: a rebalance trade fires only when the gap to
//      target exceeds 3% of equity, because a round trip costs roughly
//      45-60 bps once pool-depth impact is included, so small
//      adjustments never pay for themselves. Rotation sells settle at
//      the next open and cannot fund same-reply buys, so a rotation's
//      buys go out on the following bar.
//   5. Guardrails: a 9% trailing stop per position (from the highest
//      close, or the entry fill if higher, since entry — far outside
//      hourly noise, it banks most of a spike that reverses and keeps
//      a single-symbol crash away from the 25% drawdown limit), and a
//      trade-count backstop that trims half of the weakest holding if
//      fewer than 10 fills have landed by bar 30 (rechecked against
//      the 8-trade floor at bar 54), so a flat window where nothing
//      rotates still meets the minimum.
//
// Determinism: no clock, environment, network, filesystem or
// randomness — only the bars and account state the harness sends.
// Iteration follows the hello symbol order with explicit tie-breaks,
// so two executions emit byte-identical replies.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const STARTER_EXPOSURE = 0.85;
const ROTATION_EVERY = 12;
const LOOKBACK = 12;
const SHORT_LOOKBACK = 6;
const EMA_SPAN = 12;
const MAX_HOLDINGS = 6;
const KEEP_RANK = 7;
const MIN_RETURN_12 = 0.015;
const EXPOSURE_MIN = 0.02;
const EXPOSURE_MAX = 0.98;
const WEIGHT_CAP = 0.245;
const BAND = 0.03;
const TRAILING_STOP = 0.09;
const VOL_PENALTY = 0.4;
const MAX_SLIPPAGE_BPS = 1000;

/** Close history per symbol, one entry per batch seen. */
const history = new Map<string, number[]>();
/** Highest reference price since entry (entry fill, then closes). */
const peakPrice = new Map<string, number>();
/** Target weights to buy next bar, once this bar's sells have settled. */
let pendingBuys: Map<string, number> | null = null;
let started = false;
let filledTrades = 0;

function priceOf(state: BarsState, symbol: string): number | null {
  const close = state.close(symbol);
  if (close === null) return null;
  const meta = state.symbols.get(symbol);
  if (meta === undefined) return null;
  return Number(close) / 10 ** meta.price_scale;
}

function trailingReturn(hist: number[], bars: number): number | null {
  if (hist.length <= bars) return null;
  const then = hist[hist.length - 1 - bars]!;
  if (then <= 0) return null;
  return hist[hist.length - 1]! / then - 1;
}

function ema(hist: number[], span: number): number {
  const alpha = 2 / (span + 1);
  let value = hist[0]!;
  for (let i = 1; i < hist.length; i++) {
    value = alpha * hist[i]! + (1 - alpha) * value;
  }
  return value;
}

/** Stdev of the last `bars` hourly log returns (0 with too little data). */
function hourlyVol(hist: number[], bars: number): number {
  const n = Math.min(bars, hist.length - 1);
  if (n < 3) return 0;
  const rs: number[] = [];
  for (let i = hist.length - n; i < hist.length; i++) {
    if (hist[i - 1]! > 0 && hist[i]! > 0) {
      rs.push(Math.log(hist[i]! / hist[i - 1]!));
    }
  }
  if (rs.length < 3) return 0;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  return Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length);
}

/** Exposure the breadth reading earns: near-full when most symbols rise. */
function exposureFor(breadth: number): number {
  return EXPOSURE_MIN + (EXPOSURE_MAX - EXPOSURE_MIN) * breadth * breadth;
}


/** Current market value of a held position, in quote units (0 if none). */
function heldValue(state: BarsState, symbol: string): number {
  const held = state.positions.get(symbol);
  return held === undefined ? 0 : Number(state.value(symbol, held.qty));
}

/** Buy orders that move each target weight within reach, cash permitting. */
function buyOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  const wanted: { symbol: string; notional: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const weight = targets.get(symbol);
    if (weight === undefined) continue;
    if (priceOf(state, symbol) === null) continue;
    const room = Number(state.weightRoom(symbol));
    const delta = Math.min(weight * equity - heldValue(state, symbol), room);
    if (delta > BAND * equity && delta >= minNotional) {
      wanted.push({ symbol, notional: delta });
    }
  }
  // Scale pro-rata if the cash on hand cannot fund every buy in this reply.
  const total = wanted.reduce((sum, w) => sum + w.notional, 0);
  const cash = Number(state.cash) * 0.995;
  const scale = total > cash && total > 0 ? cash / total : 1;
  const orders: OrderInput[] = [];
  for (const w of wanted) {
    const notional = BigInt(Math.floor(w.notional * scale));
    if (notional >= BigInt(state.hello.fees.min_notional_quote_units)) {
      orders.push({
        side: 'buy',
        symbol: w.symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

/** Sell `fraction` of a position (1 = all of it); null if nothing to sell. */
function sellFraction(state: BarsState, symbol: string, fraction: number): OrderInput | null {
  const position = state.positions.get(symbol);
  if (position === undefined || fraction <= 0) return null;
  const qty = fraction >= 1
    ? position.qty
    : (position.qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
  if (qty <= 0n) return null;
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/**
 * Rotation targets: the strongest symbols by the score above, weighted
 * by rank tilt inside the exposure the current breadth earns. An empty
 * map means "hold cash" — no symbol cleared the trend filter.
 */
function rotationTargets(state: BarsState): Map<string, number> {
  const scored: { symbol: string; score: number; ret12: number }[] = [];
  let positive = 0;
  for (const { symbol } of state.hello.symbols) {
    const hist = history.get(symbol) ?? [];
    const ret12 = trailingReturn(hist, LOOKBACK);
    const ret6 = trailingReturn(hist, SHORT_LOOKBACK);
    if (ret12 === null || ret6 === null || hist.length === 0) continue;
    if (ret12 > 0) positive++;
    const trend = hist[hist.length - 1]! / ema(hist, EMA_SPAN) - 1;
    const vol = hourlyVol(hist, LOOKBACK) * Math.sqrt(LOOKBACK);
    scored.push({
      symbol,
      score: 0.55 * ret12 + 0.3 * ret6 + 0.45 * trend - VOL_PENALTY * vol,
      ret12,
    });
  }
  const breadth = scored.length === 0 ? 0 : positive / scored.length;
  const exposure = exposureFor(breadth);
  scored.sort((a, b) => (b.score - a.score) || (a.symbol < b.symbol ? -1 : 1));
  const chosen: string[] = [];
  for (let rank = 0; rank < scored.length && chosen.length < MAX_HOLDINGS; rank++) {
    const entry = scored[rank]!;
    const heldThroughFilter = state.positions.has(entry.symbol) && rank < KEEP_RANK;
    if (entry.ret12 >= MIN_RETURN_12 || heldThroughFilter) chosen.push(entry.symbol);
  }
  const targets = new Map<string, number>();
  if (chosen.length > 0) {
    const tilts = chosen.map((_, i) => 1 - 0.1 * i);
    const tiltSum = tilts.reduce((a, b) => a + b, 0);
    chosen.forEach((symbol, i) => {
      targets.set(symbol, Math.min(WEIGHT_CAP, (exposure * tilts[i]!) / tiltSum));
    });
  }
  return targets;
}


await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledTrades++;
      if (fill.side === 'buy') {
        const meta = state.symbols.get(fill.symbol);
        if (meta !== undefined && !peakPrice.has(fill.symbol)) {
          peakPrice.set(fill.symbol, Number(BigInt(fill.price)) / 10 ** meta.price_scale);
        }
      } else if (!state.positions.has(fill.symbol)) {
        peakPrice.delete(fill.symbol);
      }
    }
    for (const { symbol } of state.hello.symbols) {
      const hist = history.get(symbol) ?? [];
      const price = priceOf(state, symbol);
      hist.push(price ?? hist[hist.length - 1] ?? 0);
      history.set(symbol, hist);
      if (price !== null && state.positions.has(symbol)) {
        const peak = peakPrice.get(symbol);
        if (peak === undefined || price > peak) peakPrice.set(symbol, price);
      }
    }
    if (state.warmingUp) return [];
    const localSeq = batch.seq - state.warmupBars;
    const equity = Number(state.equity);

    // Buys queued by the previous bar's rotation, now that sells settled.
    if (pendingBuys !== null) {
      const targets = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, targets);
    }

    // Trailing stop, checked every bar before anything else trades.
    const stops: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const peak = peakPrice.get(symbol);
      const price = priceOf(state, symbol);
      if (peak !== undefined && price !== null && price < peak * (1 - TRAILING_STOP)) {
        stops.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        peakPrice.delete(symbol);
      }
    }
    if (stops.length > 0) return stops;

    if (!started) {
      started = true;
      // With a long warm-up the first tradable bar already has history:
      // go straight to the rotation targets instead of the starter basket.
      const histLen = history.get(state.hello.symbols[0]!.symbol)?.length ?? 0;
      if (histLen > LOOKBACK) {
        const orders = buyOrders(state, rotationTargets(state));
        if (orders.length > 0) return orders;
      }
      const priced = state.hello.symbols
        .map((s) => s.symbol)
        .filter((s) => priceOf(state, s) !== null);
      if (priced.length === 0) return [];
      const targets = new Map<string, number>();
      for (const symbol of priced) targets.set(symbol, STARTER_EXPOSURE / priced.length);
      return buyOrders(state, targets);
    }

    // Trade-count guardrail backstop (second check at bar 54 in case
    // early orders were rejected, e.g. by the slippage cap on a gap).
    if (((localSeq === 30 && filledTrades < 10) || (localSeq === 54 && filledTrades < 8))
        && state.positions.size > 0) {
      let weakest: string | null = null;
      let weakestRet = Infinity;
      for (const symbol of state.positions.keys()) {
        const r = trailingReturn(history.get(symbol) ?? [], LOOKBACK) ?? 0;
        if (r < weakestRet) {
          weakestRet = r;
          weakest = symbol;
        }
      }
      if (weakest !== null) {
        const order = sellFraction(state, weakest, 0.5);
        if (order !== null) return [order];
      }
    }

    // Rotation every 12 bars: sell what fell out of the target set (or
    // is overweight past the band), queue the buys for the next bar.
    if (localSeq >= ROTATION_EVERY && localSeq % ROTATION_EVERY === 0) {
      const targets = rotationTargets(state);
      const sells: OrderInput[] = [];
      for (const symbol of state.positions.keys()) {
        if (priceOf(state, symbol) === null) continue;
        const value = heldValue(state, symbol);
        const targetValue = (targets.get(symbol) ?? 0) * equity;
        if (!targets.has(symbol)) {
          const order = sellFraction(state, symbol, 1);
          if (order !== null) sells.push(order);
          peakPrice.delete(symbol);
        } else if (value > targetValue + BAND * equity && value > 0) {
          const order = sellFraction(state, symbol, (value - targetValue) / value);
          if (order !== null) sells.push(order);
        }
      }
      if (sells.length > 0) {
        pendingBuys = targets;
        return sells;
      }
      return buyOrders(state, targets);
    }

    return [];
  },
});
