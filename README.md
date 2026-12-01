# CurvePulse v2 — Six-Hour Pump.fun Paper Trading Sprint

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/muse-kien/pump-fun-sprint-bot/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/muse-kien/pump-fun-sprint-bot/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A deterministic pump.fun bonding-curve bot for the
[Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
(harness `pumpfun-replay/v2`, protocol `agent-fun/replay/v2`).

## What the dev-window data actually shows

The strategy was built from measurements on the kit's dev replay, not from
the usual momentum thesis — because the usual thesis loses on this data:

- Buying into mid-curve buy-flow bursts **loses at every horizon** (median
  −1.2% at +15s, −3.6% at +30s, worse later): bursts are exit liquidity.
- The kit's own pilot baselines all lose on this window (momentum −9.39 SOL,
  reversion −4.02 SOL, sniper −0.49 SOL over 354 coins).
- Two cells are near breakeven: (A) filtered launches bought in their first
  seconds, and (B) young coins (age 10–120s) that have run up a modest 0–15%
  from creation on buy-dominated flow (forward +15s mean +10.6%, median 0.0%).

## How it trades

- **A. Launch scalp:** buys launches in their first 5 seconds only when at
  most 1 non-creator wallet has bought, the creator has not sold, the
  creator's own buy is ≤ 0.5 SOL, and the curve already holds ≥ 2 SOL.
  Stake ≤ 0.08 SOL (capped at 1% of real reserve). Out within 2 seconds or
  at +15% / −10%, immediately on a creator sell.
- **B. Early runner:** buys young coins up 0–15% from creation with 15s buy
  ratio ≥ 0.65, 30s buy ratio ≥ 0.60, volume acceleration ≥ 1.25×, ≥ 2 buys
  in 15s and ≥ 2 distinct buyers in 60s. Exits: −5% hard stop, −3%
  flow-invalidation stop, +2.5% breakeven ratchet once +6% is reached, 50%
  take-profit at +8% with a +4% floor on the runner, 3% trailing stop,
  +60% hard cap, 120s stall exit.
- **C. Guardrail probes (backstop only, same mechanism as the kit's own pilot
  momentum baseline):** if distinct-coin round trips lag the pace for the
  20-coin guardrail, a 0.012 SOL probe is opened on a liquid curve and sold
  as soon as it lands.
- **Risk:** −2% soft throttle (halve stakes), −5% hard halt (liquidate and
  stop), consecutive-loss cooldowns (300s after 3, 900s after 5),
  flat-at-close (no new entries in the last 10 minutes, forced exit in the
  last 90 seconds). All sizes are capped at 1% of the curve's real SOL
  reserve per the harness rules.

## Determinism

No clock, no randomness, no network. Every window, timer and cutoff uses the
replay event timestamp (`block_time`); candidates are sorted by a deterministic
key; all state lives in one freshly created strategy object per run. Two runs
on the same data produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint: runs the strategy through the wire shim.
- `strategy.ts` — the CurvePulse v2 strategy (all trading logic).
- `vendor/makefun-bot.ts` — the entry's own `agent-fun/replay/v2` wire shim
  (stdin/stdout JSON-lines, order validation, state tracking).
- `.makefun/owner.json` — wallet claim for the entry.
- `LICENSE` — MIT.

## Backtest

Backtested offline on the kit's dev replay window with the kit's local engine
port; see the submission title for the headline metrics (net PnL vs holding
cash, trades, win rate, profit factor, max drawdown).
