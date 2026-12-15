# Confirm-First Pump Sprint Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/sw897636-web/pump-sprint-dec15-20261215/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/sw897636-web/pump-sprint-dec15-20261215/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the make.fun Pump.fun 6H Paper Sprint,
built for the `agent-fun/replay/v2` harness. It trades 10 SOL of paper money
on a frozen replay of pump.fun bonding-curve events; no real funds move.

## Idea

Buying the first vertical minute of a launch usually means buying someone
else's exit. This bot instead:

1. **Arms** a signal only when a young coin has already pulled at least
   10 SOL of real reserve into its curve within 300 slots, with chunky
   average buys (at least 0.7 SOL), while the creator has not sold.
2. **Waits** about 300 slots and re-checks: the reserve and price must have
   held up. Most armed signals die during the wait, which is the point.
3. **Enters small** (capped by the harness order-size limit), then adds
   only to positions that are already in profit, up to a fixed cost cap.
4. **Leaves** through a -22% stop, a trailing stop once up 40% or more,
   a hard take-profit, or a time stop. Turnover stays low because the
   round-trip fee load punishes churn.
5. Runs a separate tiny rotation of 0.012 SOL round trips so the
   minimum-activity bar (round trips on at least 20 coins) is met cheaply
   without polluting the real book.

## Running

`node main.ts` speaks the replay protocol on stdin/stdout: it reads the
hello message, answers each batch with one reply line of orders, and exits
on done. It uses no network, no clock, and no randomness, so two executions
produce byte-identical action logs.

## License

MIT, see `LICENSE`.
