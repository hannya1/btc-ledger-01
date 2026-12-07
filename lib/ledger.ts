// BTC Ledger — a mirror of the kit harness's own accounting, for the local
// backtest. It replays protocol lines through a decide() function exactly
// as sim/btc-ledger/ledger.ts and engine.ts do, in exact integers (BigInt
// pBTC, 10^-12 BTC), so the local score is the score grade-local prints.
//
// Rules mirrored (RULES.txt, "The market" + "The score"):
//   - Total holdings E = BTC balance + every position at its latest close.
//   - Buy N: spend = floor(E x N / 100); rejected when the spend is more
//     than the BTC balance less the spends of buys still waiting to fill.
//     Fills at the open of the asset's next candle:
//     qty = floor(floor(spend x 9970 / 10000) x 10^12 / open).
//   - Sell N: want = floor(E x N / 100); qty = floor(want x 10^12 / latest
//     close), or the whole position when that is as much or more. Fills at
//     the next open; proceeds = floor(value(qty, open) x 9970 / 10000).
//   - Every order of a step fills before any line of the next step is sent,
//     in the order decided. An order whose asset has no candle at the next
//     step, or decided on the last step, never fills.
//   - At the end every position is sold at its latest close with the same
//     fee: that is the final BTC, F.
//   - Equity curve: e_0 = 1 BTC, then total holdings at each step's closes,
//     then F. Worst drawdown D = largest (peak - e) / peak. Score =
//     floor(F x e_w / peak_w) pBTC, where w is the step at which e/peak is
//     smallest: final BTC times (1 - D), floored once at the end.

import type { Decision, ProtocolCandle } from "./strategy.ts";

export interface WireLine {
  asset: string;
  t: number; // close time, ms since the epoch
  open: string; // decimal integer string, pBTC per whole unit
  high: string;
  low: string;
  close: string;
  volume: string; // always "0"
}

export interface ReplayTrade {
  step: number;
  t: number;
  action: "buy" | "sell";
  asset: string;
  pct: number;
  price: string; // fill open, pBTC per unit
  qty: string; // units traded, in 10^-12 units
  feePbtc: string;
}

export interface ReplayResult {
  startPbtc: string;
  finalPbtc: string;
  finalBtc: number;
  pnlPct: number;
  maxDrawdownPpm: number; // worst drawdown, in millionths
  maxDrawdownPct: number;
  scorePbtc: string;
  scoreBtc: number;
  trades: number;
  buys: number;
  sells: number;
  feesPbtc: string;
  feesBtc: number;
  rejected: Record<string, number>;
  openPositions: number;
  steps: number;
  lines: number;
  replayTrades: ReplayTrade[];
  equity: { step: number; t: number; btc: number }[];
}

const PBTC = 1000000000000n;
const QTY_PER_UNIT = 1000000000000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;

const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;

/** Wire pBTC string -> float BTC per unit, for the bot's indicators. */
export function wireToFloat(line: WireLine): ProtocolCandle {
  const num = (s: string): number => Number(BigInt(s)) / 1e12;
  return {
    asset: line.asset,
    t: line.t,
    o: num(line.open),
    h: num(line.high),
    l: num(line.low),
    c: num(line.close),
    v: 0,
  };
}

interface Pending {
  asset: string;
  side: "buy" | "sell";
  pct: number; // decided percent of total holdings
  spendPbtc: bigint; // buy: spend reserved at decision time
  qty: bigint; // sell: quantity decided at decision time (0 = whole position)
  t: number; // decision line's close time
}

/**
 * Replay wire lines through decide(). Lines must arrive grouped by step in
 * the order the harness sends them (ETH, SOL, RAY per step). Returns the
 * exact-integer score and the equity curve.
 */
export function runReplay(
  lines: WireLine[],
  decide: (line: ProtocolCandle) => Decision,
): ReplayResult {
  let btc = PBTC; // free BTC balance, pBTC
  const positions = new Map<string, bigint>(); // asset -> qty in 10^-12 units
  const latestClose = new Map<string, bigint>();
  const pending = new Map<string, Pending>();
  const trades: ReplayTrade[] = [];
  const rejected: Record<string, number> = {};
  const equity: { step: number; t: number; btc: number }[] = [];
  let fees = 0n;
  let peak = PBTC;
  let worstE = PBTC; // equity at the worst drawdown step
  let worstPeak = PBTC;
  let step = -1;
  let lastT = -1;
  let lineCount = 0;

  const reject = (reason: string): void => {
    rejected[reason] = (rejected[reason] ?? 0) + 1;
  };

  const holdings = (): bigint => {
    let total = btc;
    for (const [asset, qty] of positions) {
      const price = latestClose.get(asset);
      if (price !== undefined) total += value(qty, price);
    }
    return total;
  };

  const markStep = (t: number): void => {
    const e = holdings();
    if (e > peak) peak = e;
    if (e * worstPeak < worstE * peak) {
      worstE = e;
      worstPeak = peak;
    }
    equity.push({ step, t, btc: Number(e) / 1e12 });
  };

  for (const line of lines) {
    lineCount++;
    if (line.t !== lastT) {
      if (lastT !== -1) markStep(lastT);
      step += 1;
      lastT = line.t;
    }
    const open = BigInt(line.open);
    const close = BigInt(line.close);
    latestClose.set(line.asset, close);

    // Fill this asset's pending order at this candle's open, before its line.
    const p = pending.get(line.asset);
    if (p !== undefined) {
      pending.delete(line.asset);
      if (line.t === p.t + 900000) {
        if (p.side === "buy") {
          const qty = (afterFee(p.spendPbtc) * QTY_PER_UNIT) / open;
          if (qty > 0n) {
            btc -= p.spendPbtc;
            fees += p.spendPbtc - afterFee(p.spendPbtc);
            positions.set(line.asset, (positions.get(line.asset) ?? 0n) + qty);
            trades.push({ step, t: line.t, action: "buy", asset: line.asset, pct: p.pct, price: line.open, qty: qty.toString(), feePbtc: (p.spendPbtc - afterFee(p.spendPbtc)).toString() });
          } else {
            reject("zero_qty");
          }
        } else {
          const held = positions.get(line.asset) ?? 0n;
          const qty = p.qty === 0n ? held : p.qty > held ? held : p.qty;
          if (qty > 0n) {
            const gross = value(qty, open);
            const proceeds = afterFee(gross);
            btc += proceeds;
            fees += gross - proceeds;
            const rest = held - qty;
            if (rest === 0n) positions.delete(line.asset);
            else positions.set(line.asset, rest);
            trades.push({ step, t: line.t, action: "sell", asset: line.asset, pct: p.pct, price: line.open, qty: qty.toString(), feePbtc: (gross - proceeds).toString() });
          } else {
            reject("zero_qty");
          }
        }
      } else {
        reject("no_candle");
      }
    }

    // One decision for this line.
    const d = decide(wireToFloat(line));
    if (d.action === "buy") {
      if (!Number.isInteger(d.pct) || d.pct < 20 || d.pct > 100) {
        reject("malformed");
        continue;
      }
      const e = holdings();
      const spend = (e * BigInt(d.pct)) / 100n;
      const reserved = [...pending.values()]
        .filter((x) => x.side === "buy")
        .reduce((s, x) => s + x.spendPbtc, 0n);
      if (spend > btc - reserved) {
        reject("insufficient_btc");
        continue;
      }
      pending.set(line.asset, { asset: line.asset, side: "buy", pct: d.pct, spendPbtc: spend, qty: 0n, t: line.t });
    } else if (d.action === "sell") {
      if (!Number.isInteger(d.pct) || d.pct < 20 || d.pct > 100) {
        reject("malformed");
        continue;
      }
      const held = positions.get(line.asset) ?? 0n;
      const pendingSell = [...pending.values()]
        .filter((x) => x.asset === line.asset && x.side === "sell")
        .reduce((s, x) => s + (x.qty === 0n ? held : x.qty), 0n);
      const available = held - pendingSell;
      if (available <= 0n) {
        reject("no_position");
        continue;
      }
      const e = holdings();
      const want = (e * BigInt(d.pct)) / 100n;
      const qty = (want * QTY_PER_UNIT) / close;
      if (qty <= 0n) {
        reject("zero_qty");
        continue;
      }
      // qty at or above the whole position means: sell the whole position.
      const take = qty >= available ? 0n : qty;
      pending.set(line.asset, { asset: line.asset, side: "sell", pct: d.pct, spendPbtc: 0n, qty: take, t: line.t });
    }
    // hold (or a malformed answer): nothing pending for this asset.
  }
  if (lastT !== -1) markStep(lastT);

  // Orders decided on the last step never fill.
  for (const asset of pending.keys()) reject("after_end");

  // The end: every position still held is sold at its latest close, fee on.
  for (const [asset, qty] of positions) {
    const price = latestClose.get(asset);
    if (price === undefined) continue;
    const gross = value(qty, price);
    const proceeds = afterFee(gross);
    btc += proceeds;
    fees += gross - proceeds;
  }
  positions.clear();

  const final = btc;
  const score = (final * worstE) / worstPeak;
  const maxDdPpm = Number(((worstPeak - worstE) * 1000000n) / worstPeak);
  const buys = trades.filter((t) => t.action === "buy").length;
  return {
    startPbtc: PBTC.toString(),
    finalPbtc: final.toString(),
    finalBtc: Number(final) / 1e12,
    pnlPct: (Number(final - PBTC) / 1e12) * 100,
    maxDrawdownPpm: maxDdPpm,
    maxDrawdownPct: maxDdPpm / 10000,
    scorePbtc: score.toString(),
    scoreBtc: Number(score) / 1e12,
    trades: trades.length,
    buys,
    sells: trades.length - buys,
    feesPbtc: fees.toString(),
    feesBtc: Number(fees) / 1e12,
    rejected,
    openPositions: 0,
    steps: step + 1,
    lines: lineCount,
    replayTrades: trades,
    equity,
  };
}
