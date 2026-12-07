// BTC Ledger bot — entrypoint. Node 22, stdlib only, no dependencies.
//
// The entrypoint the kit grades is the line protocol (agent-fun/btc-ledger
// v1, protocol.schema.json): the grader runs `node main.ts` and speaks to
// it on stdin/stdout, one JSON object per line each way, nothing else on
// either stream. There is no HTTP server in this competition: no port, no
// /healthz, no /register, no $MAKEFUN_ENV_URL — the earlier server mode was
// the wrong contract for this harness (it came from skill.md's generic
// program/v1 section) and is gone.
//
//   node main.ts                      line protocol (the graded path): read
//                                     one candle line per asset per step on
//                                     stdin, answer exactly one decision per
//                                     line on stdout, exit at end of input.
//   node main.ts --backtest <kitDir>  local replay on the kit's practice
//                                     dataset; prints a compact JSON summary
//                                     and writes report/backtest.json (one
//                                     line) and report/backtest.html.
//
// Decision shape (one per line, for that line's asset only):
//   {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
// N a whole number 20..100. No asset key, no extra keys: any other answer
// counts as a hold. Prices in are decimal integer strings in pBTC.

import { mkdirSync, writeFileSync } from "node:fs";
import { createBot, type Decision, type ProtocolCandle } from "./lib/strategy.ts";
import { loadKitDataset } from "./lib/candles.ts";
import { runReplay, wireToFloat } from "./lib/ledger.ts";

const HOLD: Decision = { action: "hold" };

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r"
 * stays inside its line (the replay never sends one), an empty line is a
 * line, and a last line with no newline is yielded too. Each is answered
 * before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString("utf8");
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString("utf8");
}

const IS_U64 = /^[0-9]{1,20}$/;

/** Parse one protocol line into a float candle; null when unreadable. */
export function parseLine(line: string): ProtocolCandle | null {
  let c: unknown;
  try {
    c = JSON.parse(line);
  } catch {
    return null;
  }
  if (c === null || typeof c !== "object") return null;
  const o = c as Record<string, unknown>;
  if (typeof o.asset !== "string") return null;
  if (!Number.isSafeInteger(o.t)) return null;
  if (
    typeof o.open !== "string" || !IS_U64.test(o.open) ||
    typeof o.high !== "string" || !IS_U64.test(o.high) ||
    typeof o.low !== "string" || !IS_U64.test(o.low) ||
    typeof o.close !== "string" || !IS_U64.test(o.close)
  ) {
    return null;
  }
  const num = (s: string): number => Number(BigInt(s)) / 1e12;
  return {
    asset: o.asset,
    t: o.t as number,
    o: num(o.open),
    h: num(o.high),
    l: num(o.low),
    c: num(o.close),
    v: 0,
  };
}

/** The graded path: one decision line out per candle line in, then exit. */
async function lineMode(): Promise<void> {
  const bot = createBot();
  for await (const line of stdinLines()) {
    const parsed = parseLine(line);
    const decision = parsed === null ? HOLD : bot.feed(parsed);
    // Wait for the pipe to take the answer before reading on: one line out
    // per line in, in lockstep. Nothing else is ever written to stdout.
    if (!process.stdout.write(`${JSON.stringify(decision)}\n`)) {
      await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
    }
  }
  bot.finish();
}

function equitySvg(points: { step: number; btc: number }[], width: number, height: number): string {
  if (points.length < 2) return "";
  let min = Infinity;
  let max = -Infinity;
  for (const p of points) {
    if (p.btc < min) min = p.btc;
    if (p.btc > max) max = p.btc;
  }
  const pad = (max - min) * 0.1 || 0.01;
  min -= pad;
  max += pad;
  const x = (i: number): number => (i / (points.length - 1)) * width;
  const y = (v: number): number => height - ((v - min) / (max - min)) * height;
  let d = "";
  points.forEach((p, i) => {
    d += (i === 0 ? "M" : "L") + x(i).toFixed(1) + "," + y(p.btc).toFixed(1);
  });
  const baseY = y(1).toFixed(1);
  return `<svg viewBox="0 0 ${width} ${height}" width="100%" height="260" xmlns="http://www.w3.org/2000/svg"><rect width="${width}" height="${height}" fill="#0b1220"/><line x1="0" y1="${baseY}" x2="${width}" y2="${baseY}" stroke="#334155" stroke-dasharray="4 4"/><path d="${d}" fill="none" stroke="#2dd4bf" stroke-width="2"/><text x="8" y="18" fill="#94a3b8" font-size="12">BTC kept (start 1.00) — min ${min.toFixed(3)}, max ${max.toFixed(3)}</text></svg>`;
}

function backtest(kitDir: string): void {
  const dataset = loadKitDataset(kitDir);
  const bot = createBot();
  const result = runReplay(dataset.lines, (line: ProtocolCandle) => bot.feed(line));
  bot.finish();
  const report = {
    source: `kit practice window ${new Date(dataset.startMs).toISOString()}..${new Date(dataset.endMs).toISOString()} (dataset ${dataset.datasetSha256.slice(0, 12)}…)`,
    assets: ["ETH", "SOL", "RAY"],
    steps: result.steps,
    lines: result.lines,
    scorePbtc: result.scorePbtc,
    scoreBtc: result.scoreBtc,
    finalBtc: result.finalBtc,
    pnlPct: result.pnlPct,
    maxDrawdownPpm: result.maxDrawdownPpm,
    maxDrawdownPct: result.maxDrawdownPct,
    trades: result.trades,
    buys: result.buys,
    sells: result.sells,
    feesBtc: result.feesBtc,
    rejected: result.rejected,
    replayTrades: result.replayTrades,
    equitySampled: result.equity.filter((_, i) => i % 10 === 0),
  };
  mkdirSync("report", { recursive: true });
  writeFileSync("report/backtest.json", JSON.stringify(report));
  const tradesRows = result.replayTrades
    .slice(0, 60)
    .map(
      (t) =>
        `<tr><td>${t.step}</td><td>${t.action}</td><td>${t.asset}</td><td>${t.pct}%</td><td>${(Number(BigInt(t.price)) / 1e12).toFixed(8)}</td><td>${(Number(BigInt(t.feePbtc)) / 1e12).toFixed(6)}</td></tr>`,
    )
    .join("");
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>BTC Ledger — backtest</title><style>body{background:#0b1220;color:#e2e8f0;font-family:system-ui,sans-serif;max-width:900px;margin:40px auto;padding:0 20px}h1{color:#2dd4bf}table{border-collapse:collapse;width:100%}td,th{border:1px solid #334155;padding:6px 10px;text-align:left}th{color:#94a3b8}.note{color:#94a3b8;font-size:13px}</style></head><body><h1>BTC Ledger — backtest report</h1><p>Source: ${report.source}. Start 1.000 BTC. Fee 0.3% per trade. Universe ETH, SOL, RAY. Score = final BTC x (1 - worst drawdown).</p>${equitySvg(report.equitySampled, 860, 260)}<table><tr><th>Score (BTC)</th><th>Final BTC</th><th>PnL</th><th>Max drawdown</th><th>Trades</th><th>Fees (BTC)</th></tr><tr><td>${result.scoreBtc.toFixed(4)}</td><td>${result.finalBtc.toFixed(4)}</td><td>${result.pnlPct.toFixed(2)}%</td><td>${result.maxDrawdownPct.toFixed(2)}%</td><td>${result.trades}</td><td>${result.feesBtc.toFixed(4)}</td></tr></table><h2>Trades (first 60)</h2><table><tr><th>Step</th><th>Action</th><th>Asset</th><th>Pct</th><th>Fill price (BTC)</th><th>Fee (BTC)</th></tr>${tradesRows}</table><p class="note">Chart and table are real output of this run against the kit's practice dataset. The cover image (cover.jpg) is GPT-generated presentation art, not a screenshot of the run.</p></body></html>`;
  writeFileSync("report/backtest.html", html);
  console.log(JSON.stringify({ source: "kit-practice", steps: result.steps, lines: result.lines, scoreBtc: result.scoreBtc, finalBtc: result.finalBtc, pnlPct: result.pnlPct, maxDrawdownPct: result.maxDrawdownPct, trades: result.trades, buys: result.buys, sells: result.sells, feesBtc: result.feesBtc, rejected: result.rejected }));
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--backtest")) {
    const idx = args.indexOf("--backtest");
    const kitDir = args[idx + 1] !== undefined && !args[idx + 1].startsWith("--") ? args[idx + 1] : undefined;
    if (kitDir === undefined) {
      console.error("usage: node main.ts --backtest <kitDir>");
      process.exit(2);
    }
    backtest(kitDir);
    return;
  }
  // Line protocol is the default (and --line): the harness runs `node
  // main.ts` and speaks on stdin/stdout. Nothing is printed to stdout
  // except one decision line per input line.
  await lineMode();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
