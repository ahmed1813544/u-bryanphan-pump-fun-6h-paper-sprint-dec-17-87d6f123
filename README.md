# Fresh-Momentum Scalper — Pump.fun 6H Paper Sprint (Dec 17)

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/ahmed1813544/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/ahmed1813544/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). It trades 10 SOL of paper money on a live
6-hour Pump.fun replay. Paper money only; no real funds traded.

## Strategy

Most new pump.fun coins dump within minutes, so the bot only buys a coin once its
opening tape proves real demand, and it gets out fast:

- **Entry** — a coin qualifies while it is still young (4–30 slots after its
  `CreateEvent`) when the creator has not sold, at least 5 distinct wallets (not the
  creator) have bought with ≥ 3 SOL net inflow, the price has run up 5–80% from its
  create price while staying near its high, no single buyer dominates the early tape,
  and the curve holds 1–40 SOL of real reserves.
- **Size** — one 0.05 SOL buy per coin (capped at 1% of the curve's real SOL reserve),
  at most 5 positions open, at most 2 SOL at cost across all positions.
- **Exits** — sell the whole position on the first of: +60% take-profit, −8%
  stop-loss, a 25% trailing stop once up 15%, the creator selling, one single sell of
  ≥ 5 SOL, or a 3,600-slot max hold.
- **Guardrail pacing** — the run must end with ≥ 20 distinct coins each with a
  round trip of ≥ 0.01 SOL. When fills or coins lag the pace, the bot opens tiny
  0.01 SOL probe round trips on liquid curves it has not traded yet.

Deterministic by construction: no clock, no randomness, no I/O — iteration only over
insertion-ordered maps fed by the batch stream, so two executions produce byte-identical
action logs.

## Layout

- `main.ts` — entrypoint the grader runs (`node main.ts`).
- `strategy.ts` — the strategy (parameters in `DEFAULT_PARAMS`).
- `vendor/agentfun-bot.ts` — the kit's replay-protocol shim, vendored byte for byte.

## Local backtest (dev window)

On the kit's 24 h dev window with the local replay sim: **+0.0052 SOL net PnL,
314 fills, 143 coins, 157 round trips (32 wins), 2.1% max drawdown**. First-6h slice
(the final window is 6 hours long): −0.0589 SOL, 122 fills, 47 coins. The edge is
thin and regime-dependent — the full-window result is essentially breakeven, with the
second half (+0.141 SOL) offsetting the first (−0.136 SOL). For comparison on the same
window: the kit's pilot momentum baseline scores −9.39 SOL and its sniper baseline
−0.49 SOL.

## License

MIT — see [LICENSE](LICENSE).
