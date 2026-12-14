// Pump.fun 6H Paper Sprint (Dec 14) — entry point.
//
// The grader runs `node /bot/main.ts` and speaks agent-fun/replay/v2 over
// stdin/stdout. All wire handling lives in the vendored SDK shim
// (vendor/makefun-bot.ts, byte-for-byte from the competition kit); all
// trading judgement lives in strategy.ts. This file only does one thing
// before handing over: refuse to start on parameters that would break the
// guardrails, so a bad edit fails loudly here instead of quietly in grading.
//
// Strategy in one line: ride strong buy-dominated momentum with small
// stakes, add only to winners, cut losers fast, trail profits, and use
// tiny probes to keep the >=20-coin round-trip bar safely covered.

import { runBot } from "./vendor/makefun-bot.ts";
import { DEFAULT_PARAMS, createStrategy, validateParams } from "./strategy.ts";

// Guard: parameters must exist before they can be validated at all.
if (!DEFAULT_PARAMS || typeof DEFAULT_PARAMS !== "object") {
  console.error("pumpfun-dec14-rider: DEFAULT_PARAMS missing");
  process.exit(1);
}
const problems = validateParams(DEFAULT_PARAMS);
if (problems.length > 0) {
  for (const problem of problems) {
    console.error(`pumpfun-dec14-rider: invalid parameter: ${problem}`);
  }
  process.exit(1);
}

await runBot(createStrategy(DEFAULT_PARAMS));
