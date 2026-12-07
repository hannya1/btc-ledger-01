# BTC Ledger — strategy

## What the bot does

The bot trades ETH, SOL and RAY against BTC on 15-minute candles, starting
from 1 BTC of paper money. It answers one line per asset per step with
`hold`, `buy N` or `sell N` (N = 20–100% of total holdings), under the
kit's line protocol (agent-fun/btc-ledger/v1). Every trade pays a 0.3% fee
and fills at the open of the asset's next candle.

The score is **final BTC × (1 − worst drawdown)**, so the strategy is
built to protect the BTC balance first and only take a position when an
asset is clearly outperforming BTC.

## The signal

Per asset, from its own close history (all in BTC per unit):

- **Trend:** EMA-8 (2h) minus EMA-32 (8h), divided by 8h volatility.
- **Momentum:** the 8h return, divided by the same 8h volatility.
- **Score:** `0.6 × trend + 0.4 × momentum`.
- **RSI-14** as a sanity filter, and **ATR-14** for the volatility scale.

Volatility is measured on the same timescale as the moves it normalises:
an 8h return divided by a 15-minute ATR inflates scores ~6× and whipsaws
on a single candle — that bug cost the first version 18.9% on its first
backtest, and fixing the timescale was the single biggest improvement.

## The rules

- **Enter** when the score is above **0.1**, RSI is between 30 and 80,
  fewer than 3 positions are open, and at least 4 steps (1h) have passed
  since the last trade. The bar is low on purpose: on the kit's practice
  window the whole move is one late rally, and the volatility-normalised
  score never exceeds 0.7 even there — a 1.5 bar (fitted on a different
  dataset) never fires at all.
- **Size:** 32% of total holdings plus 5 points per unit of score,
  clamped to 20–40%. Flat sizing: volatility sizing was tried and dropped,
  because volatility spikes exactly during the rally and shrank the buys
  that mattered most.
- **Exit** on a strong reversal (score below −0.8), on a stop-loss of 8%
  under the fill price, or when a position goes stale (288 steps with a
  score under 0.3). There is deliberately **no RSI exit**: an RSI dip
  inside an uptrend is usually the local bottom, and selling it locks in
  the pullback. Positions are otherwise held to the end of the window,
  where the harness sells them at the latest close anyway.
- **Drawdown guard:** if the portfolio falls 4% under its guard peak, the
  bot flattens its mature positions, one sell per line. The guard's
  baseline resets when the portfolio is flat, so a dip early in the window
  does not trip the guard on every later step.
- **Fill mirror:** an order fills at the next candle's open, so the bot
  reserves a pending buy's spend against its BTC balance at decision time
  (mirroring the harness's insufficient-BTC rejection) and only counts a
  position as held once its fill candle arrives. A pending order whose next
  candle never comes is dropped, unfilled.

## What it does not do

- No leverage, no shorting, no martingale: at most one position per asset,
  at most three positions, at most one trade per hour.
- No randomness, no wall clock, no network: the same candle stream always
  gives the same decisions, so the two grading runs match byte for byte.
- No model calls, no external data: the decision is pure arithmetic on the
  candles the harness sends.

## Practice-window result (kit dataset, 2026-12-01 → 2026-12-04, 288 steps)

`node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process`:

- **Score 1.0603 BTC** (final 1.0870 BTC × (1 − 2.46% drawdown))
- 3 trades (one buy each of ETH, SOL, RAY, all held to the end of the
  window), 0 rejected decisions, fees 0.0062 BTC
- House baselines on the same window: hold 1.0000 (0 trades, not
  prize-eligible), momentum 0.6209 (440 trades, fees ate it)

Tuning history: v1 −18.9% (score whipsaw from mismatched volatility
timescale), v2 −7%, v3 −0.85% (drawdown-guard lock bug), v4 −1.5%,
v5 +14.9% on Kraken 14-pair data — then the kit showed the real harness
is 3 assets on a 288-step window with a line protocol, so the strategy
was re-derived for that window (shorter horizons, lower entry bar, flat
sizing). The final numbers above are on the kit's own practice dataset,
not on the Kraken data.
