// Entrypoint: wires the vendored replay shim to my strategy (see strategy.ts / STRATEGY.md).
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot({
  onBatch: createStrategy(),
});
