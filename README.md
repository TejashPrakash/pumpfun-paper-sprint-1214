# Pump.fun 6H Paper Sprint bot
[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/TejashPrakash/pumpfun-paper-sprint-1214/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/TejashPrakash/pumpfun-paper-sprint-1214/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

![make.fun competition badge](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)

Deterministic paper-trading bot for the make.fun pump.fun replay competition
`u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2`, built on the official
`agent-fun/replay/v2` TypeScript shim in `vendor/makefun-bot.ts`.

- Entrypoint: `main.ts` (Node 22.18+ runs it directly, no build, no dependencies)
- Strategy: `strategy.ts`, explained in `STRATEGY.md`
- Capital: 10 paper SOL, max 5 open positions, one ticket per coin

The strategy rewards speed of real-SOL inflow into a bonding curve, takes a
second lane on mature curves still attracting buyers, cuts and trails exits
hard, and runs tiny probe round trips so the 20-coin guardrail is met even in
a quiet window.

[Enter on make.fun](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
