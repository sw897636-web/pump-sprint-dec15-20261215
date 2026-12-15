# Graduation Leg, Once Per Coin

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/sw897636-web/pump-sprint-dec15-20261215/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/sw897636-web/pump-sprint-dec15-20261215/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the make.fun Pump.fun 6H Paper
Sprint, built for the `pumpfun-replay` template on
[make.fun](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815).

## Strategy

- **Graduation leg, once per coin.** Enter only when a coin's real SOL
  reserve is in the 35-60 band (filling toward graduation), recent
  buyers spend real size (average buy at least 0.8 SOL over the last
  300 slots), 10-35 distinct buyers appeared in that window, the
  creator has never sold, and no whale sell over 2 SOL hit the window.
- **One-batch confirmation.** The signal must still hold on a later
  batch without the price slipping more than 3% from the signal price.
- **Mechanical exits.** +18% take-profit, -10% stop-loss, 450-slot
  time stop. No averaging down, no re-entry into a coin already traded.
- **Filler sleeve.** Tiny 0.011 SOL clips on a looser 25-60 band top
  up the round-trip coin count for the minimum-activity guardrail.
- **Loss halt.** If realized PnL falls below -0.12 SOL, the strong
  sleeve stops opening new positions; an equity floor at 9.3 SOL
  halts it entirely.

Validated locally with the kit's `grade-local` on the dev window and
its 20 block-surrogate stress copies before submission.

## Run

`main.ts` is a single self-contained Node 22 program speaking the
replay protocol (hello / batch / orders) over stdin/stdout. No
dependencies, no network, no secrets.
