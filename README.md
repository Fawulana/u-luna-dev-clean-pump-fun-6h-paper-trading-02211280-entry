# Quiet Accumulation — Pump.fun 6H Paper Trading

[![make.fun](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/Fawulana/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280-entry/rank.svg)](https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/Fawulana/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280-entry/reward.svg)](https://make.fun/c/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic, offline, dependency-free `agent-fun/replay/v2` bot (`main.ts`, Node 22
type-stripping, no SDK shim — the NDJSON protocol is implemented directly).

## Approach

Analysis of the kit's dev window (24h, 1,222 sampled coins) showed that after the
125 bps/side curve fees plus transaction fees, most obvious strategies lose in every
quarter: momentum chasing, buying first reserve crossings, burst/buyer-count momentum,
dip-buying mature coins, and scaling into pumps were all deeply negative, and a ridge
model over launch features had no out-of-quarter edge. The least-bad pocket was quiet
accumulation — a young coin that has attracted real money and broad buying without its
price running up yet:

- **Entry (once per mint):** coin created in-window, age 25–100 slots, real reserve
  3–20 SOL, at least 8 distinct recent buyers, sell volume ≤ 45% of buy volume, and
  price ≤ 1.22× its first trade. Stake is the minimum of 0.15 SOL, 98% of the
  1%-of-real-reserve order cap, and a 2 SOL total-cost cap. Buy slippage limit 200 bps.
  No scaling in (it was the single most destructive rule in testing).
- **Exits:** sell half at +35% liquidation return; trail the rest (−28% from peak once
  +30% over entry was reached); stop-loss at −14%; forced exit after 500 slots.
  Sell slippage limit 800 bps so exits actually fill.
- **Guardrail filler:** a paced sleeve buys 0.012 SOL of liquid coins (real reserve
  2–80 SOL, 80-slot hold) to top distinct-coin round trips toward 26, so the
  ≥20-coin / ≥0.01 SOL guardrail holds with buffer even if few strategy entries fire.

## Dev validation (own simulator, kit fees/caps/latency)

The dev window was split into four 6-hour quarters (matching the final window length),
capital reset to 10 SOL each, fills at decision slot + 2 against post-event reserves,
125 bps curve fees, 0.000105 SOL tx fee per order, own-fill reserve impact applied:

| Window | Net PnL (SOL) | Round trips (distinct) | Max drawdown | Top-3 coins' PnL |
|---|---|---|---|---|
| Q1 | +0.096 | 35 | 0.95% | +0.211 |
| Q2 | +0.052 | 30 | 0.53% | +0.115 |
| Q3 | −0.173 | 29 | 1.78% | +0.008 |
| Q4 | −0.048 | 32 | 1.17% | +0.069 |
| Full 24h | −0.024 | 67 | 2.94% | +0.252 |

Honestly stated: expectancy is approximately zero — two quarters up, two down, and
profits are concentrated in a few coins (without the top 3, every window is negative).
The design goal is capital preservation with right-tail exposure: drawdown stays under
2% per quarter, far inside the 50% guardrail, while the partial-take-profit plus
trailing exit keeps upside from the occasional runner. Results were essentially
unchanged with a simulated 2% failed-transaction rate (three seeds). Two identical
runs over the same quarter produced byte-identical replies.
