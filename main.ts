// CurvePulse v2: a deterministic pump.fun bonding-curve bot for the
// agent-fun/replay/v2 replay (Six-Hour Pump.fun Paper Trading Sprint).
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the
// wire shim is the entry's own vendor/makefun-bot.ts.
//
// Two entry modes, both measured on the kit's dev replay window:
//  A. launch scalp — filtered launches in their first 5 seconds, out in 2s;
//  B. early runner — young coins up 0-15% from creation on buy-dominated flow.
// A guardrail probe backstop keeps distinct-coin round trips on pace for the
// 20-coin minimum. See strategy.ts and README.md for the full reasoning.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
