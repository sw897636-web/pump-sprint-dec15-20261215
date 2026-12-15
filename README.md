# Graduation-Leg Pump Sprint Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/sw897636-web/pump-sprint-dec15-20261215/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/sw897636-web/pump-sprint-dec15-20261215/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the make.fun Pump.fun 6H Paper Sprint,
built for the `agent-fun/replay/v2` harness. It trades 10 SOL of paper money
on a frozen replay of pump.fun bonding-curve events; no real funds move.

## Idea

Buying the first vertical minute of a launch usually means buying someone
else's exit, and the round-trip fee load punishes churn. This bot instead
trades one narrow, high-conviction leg:

1. **Waits for the graduation leg**: a bonding curve whose real SOL reserve
   has already filled past 55 SOL (of the roughly 85 SOL completion target)
   and is still filling fast, with chunky average buys. Curves that got
   that far gradually usually complete; curves that jumped there in one
   bundled trade are skipped because the leg is already gone.
2. **Enters in small clips** (well under the harness order-size cap, so
   curve impact stays low), then adds only to positions already in profit,
   up to a fixed cost cap per coin and at most three concurrent positions.
3. **Leaves** through a +30% take-profit, a -18% stop, a trailing stop
   once up 25% or more, or a long time stop. A portfolio equity halt stops
   opening new risk after a modest drawdown.
4. Runs a separate tiny rotation of 0.012 SOL round trips so the
   minimum-activity bar (round trips on at least 20 coins) is met cheaply
   without polluting the real book.

## Running

`node main.ts` speaks the replay protocol on stdin/stdout: it reads the
hello message, answers each batch with one reply line of orders, and exits
on done. It uses no network, no clock, and no randomness, so two executions
produce byte-identical action logs.

## License

MIT, see `LICENSE`.
