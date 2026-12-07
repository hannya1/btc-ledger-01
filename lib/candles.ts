// Kit dataset loading: the practice window as the kit froze it —
// dataset/candles/{BTC,ETH,SOL,RAY}.ndjson.gz, one 15-minute candle per
// line in USDC at usd_scale 12 (USDC x 10^12), fields t (close ms), o, h,
// l, c as decimal integer strings.
//
// The loader quotes each asset's candle in BTC exactly as the harness does
// (sim/btc-ledger/ledger.ts btcQuotedCandle): o = floor(o_a x 10^12 / o_btc)
// and c = floor(c_a x 10^12 / c_btc), the only prices anything fills or
// marks at; h = max(o, c, floor(h_a x 10^12 / l_btc)) and
// l = min(o, c, floor(l_a x 10^12 / h_btc)), information only; volume is
// always "0". Lines come out grouped by step, in the universe's order
// ETH, SOL, RAY — the order the harness sends them.

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { WireLine } from "./ledger.ts";

export const KIT_UNIVERSE = ["ETH", "SOL", "RAY"] as const;

export interface KitDataset {
  lines: WireLine[];
  steps: number;
  startMs: number;
  endMs: number;
  datasetSha256: string;
}

interface QuoteCandle {
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
}

function readCandles(path: string): Map<number, QuoteCandle> {
  const raw = gunzipSync(readFileSync(path)).toString("utf8");
  const out = new Map<number, QuoteCandle>();
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const row = JSON.parse(trimmed) as Record<string, unknown>;
    const t = row.t as number;
    out.set(t, {
      t,
      o: BigInt(row.o as string),
      h: BigInt(row.h as string),
      l: BigInt(row.l as string),
      c: BigInt(row.c as string),
    });
  }
  return out;
}

/** Quote one asset candle in BTC, the harness's btcQuotedCandle, floored. */
export function btcQuotedCandle(asset: string, a: QuoteCandle, btc: QuoteCandle): WireLine {
  const PBTC = 1000000000000n;
  const o = (a.o * PBTC) / btc.o;
  const c = (a.c * PBTC) / btc.c;
  const hi = (a.h * PBTC) / btc.l;
  const lo = (a.l * PBTC) / btc.h;
  const h = o > c ? (o > hi ? o : hi) : c > hi ? c : hi;
  const l = o < c ? (o < lo ? o : lo) : c < lo ? c : lo;
  return { asset, t: a.t, open: o.toString(), high: h.toString(), low: l.toString(), close: c.toString(), volume: "0" };
}

export function loadKitDataset(kitDir: string): KitDataset {
  const candlesDir = join(kitDir, "dataset", "candles");
  const manifest = JSON.parse(readFileSync(join(kitDir, "dataset", "manifest.json"), "utf8")) as {
    window: { start_ms: number; end_ms: number; steps: number };
    dataset_sha256: string;
  };
  const btc = readCandles(join(candlesDir, "BTC.ndjson.gz"));
  const series = new Map<string, Map<number, QuoteCandle>>();
  for (const asset of KIT_UNIVERSE) {
    const file = join(candlesDir, `${asset}.ndjson.gz`);
    if (existsSync(file)) series.set(asset, readCandles(file));
  }
  const lines: WireLine[] = [];
  const times = [...btc.keys()].sort((a, b) => a - b);
  for (const t of times) {
    const b = btc.get(t)!;
    for (const asset of KIT_UNIVERSE) {
      const a = series.get(asset)?.get(t);
      if (a === undefined) continue; // no candle for this asset at this step
      lines.push(btcQuotedCandle(asset, a, b));
    }
  }
  return {
    lines,
    steps: manifest.window.steps,
    startMs: manifest.window.start_ms,
    endMs: manifest.window.end_ms,
    datasetSha256: manifest.dataset_sha256,
  };
}
