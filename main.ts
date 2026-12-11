// Entrypoint for the pump.fun replay grader (`node /bot/main.ts`).
// The completer-door strategy in strategy.ts is tuned on the kit dev
// window with the local sim tools; this file only wires it to the shim.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
