// BTC Ledger strategy — per-line decision engine for the kit's protocol
// (agent-fun/btc-ledger/v1). Pure, deterministic maths: no I/O, no wall
// clock, no unseeded randomness. The same candle stream always gives the
// same decisions, so two runs on the same data produce the same action log.
//
// The protocol, as the kit's RULES.txt and protocol.schema.json state it:
//   - In: one line per asset per 15-minute step, in the order ETH, SOL, RAY:
//       {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit.
//   - Out: exactly one decision for that line's asset, before the next line:
//       {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//     N a whole number 20..100. Any other shape counts as a hold, so the
//     decision carries NO asset key and NO extra keys.
//   - An order fills at the open of its asset's next candle, with a 0.3%
//     fee. An order decided on the last step, or whose asset has no candle
//     at the next step, never fills.
//   - Score = final BTC x (1 - worst drawdown). The score is the whole game:
//     we keep the BTC we started with unless an asset is clearly
//     outperforming BTC, and we get out fast when it stops.
//
// Idea: trade ETH/SOL/RAY against BTC only when the trend is strong, size
// by volatility, protect the BTC balance first. The practice window is 288
// steps of 15 minutes (3 days), so the horizons are short: EMA 8/32 (2h/8h),
// 8h momentum, RSI 14. The old 48/192 EMAs and 200-candle warmup belonged
// to a different dataset and would leave ~88 tradeable steps here.

export interface ProtocolCandle {
  asset: string;
  t: number; // close time, ms since the epoch
  o: number; // BTC per 1 unit of the asset (float, from the pBTC string)
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface Candle {
  t: number; // ms since the epoch
  o: number;
  h: number;
  l: number;
  c: number; // close, in BTC per 1 unit of the asset
  v: number;
}

export interface Position {
  asset: string;
  amount: number; // units of the asset held
  entry: number; // price in BTC at entry (the fill open)
  entryStep: number; // step index at entry
}

export type Decision =
  | { action: "hold" }
  | { action: "buy"; pct: number }
  | { action: "sell"; pct: number };

export interface AssetScore {
  asset: string;
  close: number;
  emaFast: number;
  emaSlow: number;
  trend: number; // (emaFast - emaSlow) in 8h-volatility units
  momentum: number; // 8h return in 8h-volatility units
  rsi: number;
  atrPct: number; // 14-period ATR as a fraction of close
  vol8h: number; // 8h volatility estimate: 15m ATR scaled by sqrt(32)
  score: number; // 0.6 * trend + 0.4 * momentum
}

export const STRATEGY = {
  fee: 0.003, // 0.3% per trade, as the rules state
  maxPositions: 3, // the universe is ETH, SOL, RAY: at most 3 open at once
  minTradePct: 20, // a trade must use at least 20% of total holdings
  maxTradePct: 40,
  entryScore: 0.1, // score above this to open a position: the kit's
  // practice window is mostly flat with one late rally, and the score's
  // volatility normalisation keeps even that rally under 0.7. A 1.5 bar
  // (fitted on a different dataset) never fires here at all.
  exitScore: -0.8, // score below this to close a position (strong reversal
  // only: the position is held through ordinary pullbacks to the end of
  // the window, where the harness sells it at the latest close anyway)
  rsiOverbought: 80, // never open above this: a strong multi-hour rally
  // runs RSI into the 70s and keeps going; 65 blocked the best entries.
  rsiEntryMin: 30, // never open into a falling knife
  minHoldSteps: 8, // 2h: a fresh position only exits on the hard stop, never on noise
  stopLossPct: 0.08, // close a position 8% under its entry (in BTC terms).
  maxHoldSteps: 288, // 72h of 15m candles; stale positions get reviewed
  drawdownGuard: 0.04, // portfolio 4% under its peak -> flatten, one sell per line
  cooldownSteps: 4, // 1h between trades (fee discipline: a round trip costs 0.6%)
  warmup: 48, // candles of history before any trade (EMA 32 needs room)
  emaFast: 8, // 2h trend
  emaSlow: 32, // 8h trend — multi-hour moves, not 15m noise
  rsiPeriod: 14,
  momentumPeriod: 32, // 8h return, in 8h-volatility units
  atrPeriod: 14,
  sizeBase: 32, // base buy size, % of total holdings
  sizePerScore: 5, // extra % per unit of score above the bar
  stepMs: 900000, // 15 minutes
} as const;

export function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

export function rsi(closes: number[], period: number): number {
  if (closes.length < period + 1) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  const rs = gain / loss;
  return 100 - 100 / (1 + rs);
}

export function atrPct(candles: Candle[], period: number): number {
  const n = Math.min(period, candles.length - 1);
  if (n <= 0) return 0.02;
  let sum = 0;
  for (let i = candles.length - n; i < candles.length; i++) {
    const prev = candles[i - 1].c;
    const tr = Math.max(
      candles[i].h - candles[i].l,
      Math.abs(candles[i].h - prev),
      Math.abs(candles[i].l - prev),
    );
    sum += tr / prev;
  }
  return sum / n;
}

export function scoreAsset(asset: string, candles: Candle[]): AssetScore | null {
  if (candles.length < STRATEGY.warmup) return null;
  const closes = candles.map((c) => c.c);
  const close = closes[closes.length - 1];
  const emaFast = ema(closes.slice(-STRATEGY.emaSlow * 2), STRATEGY.emaFast);
  const emaSlow = ema(closes.slice(-STRATEGY.emaSlow * 2), STRATEGY.emaSlow);
  const atr = atrPct(candles, STRATEGY.atrPeriod);
  const atrSafe = atr > 0 ? atr : 0.02;
  // Normalise multi-hour moves by 8h volatility, not by a 15-minute ATR:
  // dividing an 8h return by a 15m ATR inflates scores ~6x and makes them
  // whipsaw on a single candle. vol8h is the matching timescale.
  const vol8h = atrSafe * Math.sqrt(STRATEGY.momentumPeriod);
  const trend = (emaFast - emaSlow) / (close * vol8h);
  const lookback = Math.min(STRATEGY.momentumPeriod, closes.length - 1);
  const momentum =
    (closes[closes.length - 1] / closes[closes.length - 1 - lookback] - 1) /
    vol8h;
  const rsiValue = rsi(closes, STRATEGY.rsiPeriod);
  const score = 0.6 * trend + 0.4 * momentum;
  return { asset, close, emaFast, emaSlow, trend, momentum, rsi: rsiValue, atrPct: atr, vol8h, score };
}

interface AssetView {
  history: Candle[];
  held: boolean; // a filled position exists (the bot's own mirror of fills)
  amount: number; // units of the asset held
  entry: number; // fill price of the held position, BTC per unit
  entryStep: number;
  pending: { side: "buy" | "sell"; t: number; spendBtc: number } | null;
  latestClose: number;
}

export interface BotTrade {
  step: number;
  t: number;
  action: "buy" | "sell";
  asset: string;
  pct: number;
  price: number; // fill open, BTC per unit
  amount: number; // units traded
  feeBtc: number;
}

/**
 * The per-line bot. One feed() call per protocol line, in the order the
 * harness sends them; one decision back, for that line's asset only.
 *
 * Fill mirror: an order decided on a line fills at the open of its asset's
 * next candle (the next line for that asset exactly one step later). The
 * bot reserves a pending buy's spend against its BTC balance at decision
 * time, exactly as the harness rejects a buy whose spend exceeds the
 * balance less the spends of buys still waiting to fill — so the bot never
 * believes in a position the harness rejected. A pending order whose next
 * line never comes (gap, or the last step) is dropped, unfilled.
 */
export class Bot {
  views = new Map<string, AssetView>();
  btc = 1; // free BTC (pending buys are reserved, not yet deducted)
  step = -1; // current step index; -1 until the first line
  lastT = -1;
  trades: BotTrade[] = [];
  feesBtc = 0;
  peakBtc = 1; // all-time high of the bot's own equity estimate
  guardPeakBtc = 1; // peak the drawdown guard measures against; reset when flat
  maxDrawdown = 0;
  lastTradeStep = -STRATEGY.cooldownSteps - 1;
  equity: { step: number; t: number; btc: number }[] = [];

  private view(asset: string): AssetView {
    let v = this.views.get(asset);
    if (v === undefined) {
      v = { history: [], held: false, amount: 0, entry: 0, entryStep: 0, pending: null, latestClose: 0 };
      this.views.set(asset, v);
    }
    return v;
  }

  /** Total holdings estimate: free BTC + positions at latest closes. */
  equityBtc(): number {
    let total = this.btc;
    for (const v of this.views.values()) {
      if (v.held) total += v.amount * v.latestClose;
    }
    return total;
  }

  private positionsCount(): number {
    let n = 0;
    for (const v of this.views.values()) if (v.held) n++;
    return n;
  }

  /** Mark the equity point when a step closes; updates peaks and drawdown. */
  private markEquity(t: number): void {
    const value = this.equityBtc();
    if (value > this.peakBtc) this.peakBtc = value;
    if (value > this.guardPeakBtc) this.guardPeakBtc = value;
    const dd = this.peakBtc > 0 ? (this.peakBtc - value) / this.peakBtc : 0;
    if (dd > this.maxDrawdown) this.maxDrawdown = dd;
    this.equity.push({ step: this.step, t, btc: value });
  }

  feed(line: ProtocolCandle): Decision {
    const v = this.view(line.asset);
    // A new step begins when the close time advances: mark the old step's
    // equity first, then count the step.
    if (this.lastT !== -1 && line.t !== this.lastT) {
      this.markEquity(this.lastT);
      this.step += 1;
    }
    if (this.lastT === -1) this.step = 0;
    this.lastT = line.t;

    // Resolve the pending order for this asset: it filled at this candle's
    // open only when this is the very next step after the decision.
    if (v.pending !== null) {
      const p = v.pending;
      v.pending = null;
      if (line.t === p.t + STRATEGY.stepMs) {
        if (p.side === "buy") {
          const fee = p.spendBtc * STRATEGY.fee;
          const amount = (p.spendBtc - fee) / line.o;
          if (amount > 0) {
            this.btc -= p.spendBtc;
            v.held = true;
            v.amount = amount;
            v.entry = line.o;
            v.entryStep = this.step;
            this.trades.push({ step: this.step, t: line.t, action: "buy", asset: line.asset, pct: Math.round((p.spendBtc / this.equityBeforeFill) * 100), price: line.o, amount, feeBtc: fee });
            this.feesBtc += fee;
          }
        } else {
          // sell 100%: the whole position, at this open, less the fee.
          const proceeds = v.amount * line.o;
          const fee = proceeds * STRATEGY.fee;
          this.btc += proceeds - fee;
          this.trades.push({ step: this.step, t: line.t, action: "sell", asset: line.asset, pct: 100, price: line.o, amount: v.amount, feeBtc: fee });
          this.feesBtc += fee;
          v.held = false;
          v.amount = 0;
          // Once flat, the guard's baseline resets to what we actually
          // hold now. Without this, a portfolio that once dipped 4% under
          // its peak trips the guard on every later step and sells each
          // fresh position the next candle.
          if (this.positionsCount() === 0) this.guardPeakBtc = this.equityBtc();
        }
      }
      // Otherwise the order never filled (gap / no candle next step):
      // the reservation simply lapses; nothing was deducted.
    }

    const candle: Candle = { t: line.t, o: line.o, h: line.h, l: line.l, c: line.c, v: line.v };
    v.history.push(candle);
    if (v.history.length > 600) v.history.splice(0, v.history.length - 600);
    v.latestClose = line.c;

    const score = scoreAsset(line.asset, v.history);
    const total = this.equityBtc();

    // 1. Exit: a held position that turned, stopped out, or went stale.
    // A fresh position only exits on the hard stop: without this, a noisy
    // first candle after entry flips the exit rules and the round trip
    // costs 0.6% in fees for nothing.
    if (v.held) {
      const downFromEntry = line.c / v.entry - 1;
      const age = this.step - v.entryStep;
      const stale = age > STRATEGY.maxHoldSteps && (score === null || score.score < 0.3);
      // No RSI exit: an RSI dip inside an uptrend is usually the local
      // bottom, and selling it locks in the pullback. Real reversals show
      // up in the score (8h momentum turns negative) or hit the stop.
      if (
        (age >= STRATEGY.minHoldSteps &&
          ((score !== null && score.score < STRATEGY.exitScore) || stale)) ||
        downFromEntry < -STRATEGY.stopLossPct
      ) {
        v.pending = { side: "sell", t: line.t, spendBtc: 0 };
        this.lastTradeStep = this.step;
        return { action: "sell", pct: 100 };
      }
    }

    // 2. Drawdown guard: portfolio 4% under its guard peak -> flatten this
    // asset if held and mature. A fresh buy cannot be the cause of a 4%
    // portfolio fall, and selling it next candle is exactly the churn this
    // guard is meant to prevent.
    if (
      v.held &&
      this.step - v.entryStep >= STRATEGY.minHoldSteps &&
      total < this.guardPeakBtc * (1 - STRATEGY.drawdownGuard)
    ) {
      v.pending = { side: "sell", t: line.t, spendBtc: 0 };
      this.lastTradeStep = this.step;
      return { action: "sell", pct: 100 };
    }

    // 3. Entry: this asset only (a decision answers its own line), at most
    // 3 positions, cooled down, score above the bar, RSI in range.
    if (
      !v.held &&
      v.pending === null &&
      this.positionsCount() < STRATEGY.maxPositions &&
      this.step - this.lastTradeStep >= STRATEGY.cooldownSteps &&
      score !== null &&
      score.score >= STRATEGY.entryScore &&
      score.rsi < STRATEGY.rsiOverbought &&
      score.rsi >= STRATEGY.rsiEntryMin
    ) {
      // Flat sizing with a small score tilt, always 20-40%. Volatility
      // sizing was tried and dropped: on this data the volatility spikes
      // exactly during the rally, so it shrank the buys that mattered most.
      const pct = Math.round(
        Math.min(
          STRATEGY.maxTradePct,
          Math.max(STRATEGY.minTradePct, STRATEGY.sizeBase + STRATEGY.sizePerScore * score.score),
        ),
      );
      // Reserve the spend against the free balance, mirroring the
      // harness's insufficient_btc rejection: never decide a buy the
      // replay cannot fill.
      const spend = total * (pct / 100);
      const reserved = [...this.views.values()].reduce(
        (s, x) => s + (x.pending !== null && x.pending.side === "buy" ? x.pending.spendBtc : 0),
        0,
      );
      if (spend <= this.btc - reserved && spend > 0) {
        this.equityBeforeFill = total;
        v.pending = { side: "buy", t: line.t, spendBtc: spend };
        this.lastTradeStep = this.step;
        return { action: "buy", pct };
      }
    }

    return { action: "hold" };
  }

  /** Total holdings at the moment of the last buy decision (for reporting). */
  private equityBeforeFill = 1;

  /** Close the run: mark the final step's equity point. */
  finish(): void {
    if (this.lastT !== -1) this.markEquity(this.lastT);
  }
}

export function createBot(): Bot {
  return new Bot();
}
