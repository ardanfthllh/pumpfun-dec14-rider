# Pump.fun 6H Paper Sprint (Dec 14) — Trend Rider

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/ardanfthllh/pumpfun-dec14-rider/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/ardanfthllh/pumpfun-dec14-rider/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2`
template: 10 SOL paper capital, 6-hour forward window, ranked by net PnL,
with guardrails of a ≥0.01 SOL round trip on ≥20 coins and ≤50% max
drawdown. Paper money only; no real funds are traded.

## Strategy

Trend rider, not scalper — with ~1.25% round-trip fees, churning small
moves is how bots bleed. This bot trades rarely and deliberately:

- **Enter** small (0.10–0.15 SOL, capped at 92% of the 1%-of-real-reserve
  order limit) only on a coin already moving hard: price up strongly over
  ~1–6 minutes with a rising longer trend behind it, buys dominating
  volume, many distinct buyers, price pressing its window high, and
  18–55 SOL of real reserve so the stake is meaningful but the move is
  not already over. Blow-off tops and vertical last-minute spikes are
  skipped, and a coin is never re-entered after a round trip.
- **Add** once, only after a position is up ≥15% and still rising.
  Winners get bigger; losers are never averaged down.
- **Exit** fast when wrong: −6% stop-loss, trailing exit off the peak,
  staged take-profits at +18% and +55%, a sell-pressure-flip exit, and
  time stops for anything that goes sideways.
- **Guardrail probes:** if the distinct-coin round-trip pace lags the
  20-coin bar, a tiny 0.015 SOL probe buys a liquid, actively traded coin
  and sells it back within a few minutes. Probes use the spare position
  slot and never block a main entry.
- **Risk:** at most 3 main positions plus 1 probe and 12 main entries in
  total, cash reserve kept, entry size halved past 5% equity drawdown and
  stopped past 10% — far
  inside the 50% drawdown guardrail.

Deterministic: no clock, no randomness, no network, no environment reads.
Decisions depend only on the harness batches, with score-then-mint
tie-breaking, so both grading executions produce identical action logs.

## Run

```sh
node main.ts
```

Speaks `agent-fun/replay/v2` on stdin/stdout via the vendored SDK shim in
`vendor/makefun-bot.ts` (byte-for-byte from the competition kit).
`main.ts` validates the strategy parameters before starting; all trading
logic is in `strategy.ts`. Node standard library only.

## Gate

Grade locally from the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker --bundle <transcripts.tar.gz>
```
