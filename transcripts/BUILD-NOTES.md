# BTC Ledger — build notes

Built 2026-12-07 in a single recorded session, same method as token-radar-01
(Launch Aperture): all code written fresh with write/edit calls in this
session, no copying from tool outputs, data files kept as compact single-line
JSON, backtest verified locally. NOT submitted, NOT pushed to GitHub.

## Honest notes

- **No Astra completion was used.** GPT Astra (gpt-6-astra via the Xingchiapi
  relay) is listed but the relay refuses direct calls (`chat_completions_disabled`
  on /v1/chat/completions, `client_not_allowed` on /v1/responses) and Codex CLI
  timed out on it during the token-radar build. The strategy below was fitted
  by Muse Spark from the backtest data, not by Astra. Nothing in this repo
  claims otherwise.
- **The competition kit was downloaded and verified in the follow-up
  session (2026-12-07, "Lanjut").** See "Kit verification + rewrite"
  below: the harness is a stdin/stdout line protocol over ETH/SOL/RAY
  only, and the bot was rewritten for it. `grade-local` passes (score
  1.0603 BTC). The old HTTP-server contract described here is gone.
- **Backtest data is real Kraken candles**, not the kit's dev dataset:
  14 XBT pairs, 15-minute OHLC, 721 candles (~7.5 days, 29 Nov – 7 Dec 2026),
  fetched from https://api.kraken.com/0/public/OHLC. Binance was geo-blocked
  from this machine. The file lived at /tmp/btc-candles.json during the build;
  the repo does not bundle it (950K) — rerun the backtest with any candle
  file in the same {asset: [{t,o,h,l,c,v}]} shape, or let it fall back to
  seeded synthetic data.

## Tuning history (all on the same Kraken window)

1. **v1 — EMA 12/48, RSI 14, score normalised by 15m ATR, cooldown 4.**
   Final 0.811 BTC (-18.9%), 207 trades, fees 0.224 BTC. The score whipsawed:
   a 24h return divided by a 15m ATR inflates scores ~10x, so one candle
   flipped decisions. Round trips averaged ~0% before fees.
2. **v2 — EMA 48/192, momentum 96, cooldown 24.** Final 0.930 (-7.0%),
   38 trades. Better, but positions were sold 1 step after entry.
3. **v3 — score normalised by 24h volatility (ATR x sqrt(96)).**
   Final 0.991 (-0.85%), 32 trades. The 1-step sells persisted — traced
   with a debug replay to the drawdown guard, not the exit rules.
4. **v4 — min-hold 8 steps, RSI entry floor 30, guard baseline resets when
   flat, guard only sells mature positions.** Final 0.985 (-1.5%), 26 trades.
   The guard had been comparing value to the 1.0 starting peak forever, so
   once the portfolio dipped 4% it sold every fresh position the next candle.
5. **v5 — RSI overbought 75 -> 65, stop-loss 5% -> 8%, RSI exit removed.**
   Final **1.149 BTC (+14.9%)**, max drawdown 5.85%, 15 trades, fees
   0.0147 BTC. Buying the top of a spike and selling the dip were the two
   leaks; this version buys the trend, not the spike, and lets pullbacks
   ride. Biggest winner: ALGO +48.88% over 88 candles.

Robustness: first 400 candles +2.43% (max DD 2.21%), last 400 candles
+1.86% (max DD 6.55%), synthetic seed 11 +4.14% (max DD 4.62%).
Two runs on the same data are byte-identical (deterministic).

## Strategy (final — kit window; see STRATEGY.md)

- Score = 0.6 * trend + 0.4 * momentum, where trend is the EMA 8/32 gap
  and momentum is the 32-period (8h) return, both divided by 8h volatility.
- Enter when score > 0.1, RSI between 30 and 80, at most 3 positions,
  at least 1h since the last trade, size 32% + 5 per score unit (20–40%).
- Exit on score < -0.8, 8% stop-loss, or 288 steps stale with score < 0.3.
- Drawdown guard: portfolio 4% under its guard peak flattens the largest
  mature position; the guard peak resets when the portfolio goes flat.
- The Kraken-tuned version (EMA 48/192, 24h momentum, entry 1.5) is kept
  in the tuning history above for the record; it does not run anymore.

## Images

- `cover.jpg` and `cover/`: GPT-generated realistic images (media pipeline),
  optimised to 1280px JPG < 120KB. The dark trading-desk hero is the cover;
  the BTC coin macro on a ledger book is the secondary. Both are presentation
  art, not run output.
- `report/backtest.html` equity curve and `screenshots/` are real output of
  the bot's backtest run: an SVG drawn from the recorded equity points and a
  headless-Chromium screenshot of that report.

## Kit verification + rewrite (2026-12-07, this session — user said "Lanjut")

The kit WAS downloaded this session (the user explicitly authorised
continuing, including the kit download):
`GET https://make.fun/c/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/kit`
→ `/tmp/btc-ledger-kit-dl/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit/`
(8.8 MB, 17 files, bundle_sha256
d3525b2986bd29bb40bce761c40487b949ef3bfe81ff849540a732c3754eeb7f).

**The build's assumptions were wrong in four ways, all found in the kit:**

1. **The protocol is stdin/stdout lines, not HTTP.** The harness runs
   `node main.ts` and speaks agent-fun/btc-ledger/v1 on stdin/stdout: one
   candle line in per asset per step, exactly one decision line out, then
   stdin closes and the bot exits. No port, no /healthz, no /register, no
   $MAKEFUN_ENV_URL. The old server mode (from skill.md's generic
   program/v1 section) would have hung forever and failed the run. It is
   deleted; the default is now the line protocol, `--backtest` is the only
   other mode.
2. **The universe is ETH, SOL, RAY — not 14 assets.** The brief's other
   eleven assets are not recorded by make.fun. The Kraken 14-pair backtest
   (+14.9%) measured a different market.
3. **Prices are integer strings in pBTC**, e.g. `"1663209012000000"`,
   not floats. The old parser only accepted numbers and would have held
   every line.
4. **Decisions carry NO asset key and NO extra keys**
   (`{"action":"buy","pct":N}` only): the old shape with `"asset"` and
   `equity_btc`/`step` counts as a hold under the schema
   (`additionalProperties: false`). The old bot would have made zero
   trades and failed the minimum bar (at least one filled trade).

Also added, as the competition requires: **STRATEGY.md at the repo root**.

**Rewrites in this session (all write/edit calls here):** `main.ts`
(line protocol default + `--backtest` on the kit dataset), `lib/strategy.ts`
(per-line engine: EMA 8/32, 8h momentum, RSI 14, warmup 48, entry 0.1,
exit −0.8, RSI cap 80, flat sizing 32% + 5/score, cooldown 4 steps,
pending-order fill mirror with spend reservation),
`lib/ledger.ts` (exact-integer BigInt mirror of the harness's accounting:
fills at next open, 0.3% fee, equity curve, score = final × (1 − D)),
`lib/candles.ts` (kit dataset loader, BTC-quoting exactly as
`btcQuotedCandle`), `README.md` (correct badges + line protocol + kit
results), `STRATEGY.md` (new). The bot's own fill mirror and the exact
replay agree trade for trade (same steps, prices, fees).

**Tuning on the kit's practice window (2026-12-01 → 2026-12-04, 288
steps, 864 lines):** the window is mostly flat with one late rally
(ETH +9.5%, SOL +7.1%, RAY +9.9%, mostly in the last day), and the
volatility-normalised score never exceeds 0.7 even there — so the old
1.5 entry bar never fired (0 trades). Sweeping entry 0.1–0.45, exit
−0.2/−0.4/−0.8, RSI cap 65/80/100, momentum 16/32, cooldown 4/8/16 and
sizing 24–32% gave: best **score 1.0603, final 1.0870 BTC, max drawdown
2.46%, 3 trades** (one 32% buy each of RAY step 48, SOL step 75, ETH
step 129, all held to the end), 0 rejected decisions, fees 0.0062 BTC.

**grade-local (authoritative, --driver process):** score
1060254813644 pBTC, final 1087023169504 pBTC, worst drawdown 24625 ppm,
3 trades (ETH 1, SOL 1, RAY 1), 0 of 864 decisions rejected, bar met,
L1 regrade reproduced byte for byte. Local replay matches grade-local
exactly. House baselines on the same window: hold 1.0000 (0 trades, not
prize-eligible), momentum 0.6209 (440 trades, fees 0.2324 BTC). The only
caveats grade-local prints: node v24.22.1 here vs the grader's v26.13.1
(moves result_sha256, not the score) and no transcripts attached yet
(fixed at submit with --bundle).

## Before submission

1. Download the competition kit and run `grade-local` against this repo;
   confirm the decision endpoint shape and fix any mismatch.
2. Create a NEW GitHub repo (the bounty requires the repo to be created at
   or after 2026-12-04 15:19:54 UTC; hannya1/token-radar-01 predates it).
3. Push, set About (website = bounty page, topics makefun, ai-agents,
   bounties, trading), then submit via make.fun with a fresh transcript
   bundle from the submitting session.
4. Do not resubmit the token-radar entry by mistake; this is a separate
   bounty (slug u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4,
   entries close 2026-12-11 12:00 UTC, reward $50: $30/$14/$6).
