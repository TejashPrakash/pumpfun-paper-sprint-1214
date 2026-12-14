# Strategy

My own design, built from how the bonding curve itself works and from the
calibration data shipped in the kit (not from any pilot baseline).

## Observations that shaped it

- A curve completes (graduates) at 85 SOL of real reserves, and the size cap
  (1% of real reserves per reply) grows with that same number, so "real SOL
  already in the curve" tells me both how far a coin still has to run and how
  much I am allowed to buy.
- In the calibration window, coins that reached 20 SOL of real reserves within
  a handful of slots completed roughly half the time, while coins that ground
  to the same level over hundreds of slots completed only a few percent of the
  time. Speed of inflow matters more than the level itself.
- A creator sale before the entry point was a strong negative marker.
- Coins that never graduate usually give back most of their gains, so exits
  matter as much as entries: take profit on strength, trail from the peak,
  cut fast on weakness, and leave stagnant positions instead of hoping.

## Lanes

1. **Velocity lane (main).** Creator has not sold; real reserves at least
   14 SOL; curve younger than 150 slots; at most 90 trades so far; buys at
   least 70% of the last 20 trades' SOL volume. Stake 0.30 SOL, capped by the
   1%-of-reserve rule.
2. **Maturity lane (main).** Creator has not sold; real reserves at least
   26 SOL; at least 25 trades; buys at least 65% of recent volume; spot price
   still at least 60% of the curve's peak spot (not already collapsing).
   Same stake rule.
3. **Probe lane (guardrail).** Tiny 0.02 SOL tickets on curves with at least
   4 SOL real reserves, at least 6 trades and at least 50% recent buy share.
   Probes only run while fewer than 26 round trips are done-or-open and never
   take more than 3 of the 5 position slots, so they cannot crowd out the
   main lanes. Their only job is the 20-coin round-trip guardrail; they exit
   at +18%, -18%, after 300 slots, or after 40 further trades on the curve.

One ticket per mint, ever: at roughly 1.25% protocol-plus-creator fees and a
fixed transaction fee per order, re-entering the same coin mostly pays fees
to the curve.

## Exits (main lane)

- Hard stop at 68% of entry cost per token.
- Take profit at 2.0x entry cost per token.
- Trailing exit: once the peak spot reaches 1.45x entry cost, sell if spot
  falls below 72% of the peak spot.
- Stagnation: sell after 2,500 slots if still below 1.15x; sell regardless
  after 12,000 slots.
- Collapse: sell if the last 15 trades are under 30% buys while below 1.2x.
- Completed curves are closed by the harness itself; I never sell into them.

## Guardrails and determinism

Buys use 800 bps slippage tolerance, sells 2,000 bps. All state is kept in
insertion-ordered maps fed by the batch stream; no clock, no randomness, no
network, no file reads. The bot only trades mints that traded in the current
batch for entries, and only held positions for exits, so it stays cheap to run
over a 6-hour window.
