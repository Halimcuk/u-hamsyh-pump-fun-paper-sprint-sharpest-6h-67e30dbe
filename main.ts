// Rocket Pyramid: a pump.fun paper-trading bot for the make.fun 6h sprint
// (agent-fun/replay/v2). The grader runs `node /bot/main.ts`; the strategy lives in
// strategy.ts and the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte
// under vendor/. See strategy.ts for the full rationale: proven-demand strong-momentum
// entries, pyramiding into runners with real sizing (0.5 SOL clips up to 3 SOL), mechanical
// fast exits, and guardrail probe pacing for the 20-coin round-trip bar.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
