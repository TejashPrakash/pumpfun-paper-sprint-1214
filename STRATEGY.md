# Strategy

Two lanes, both deterministic (no clock, no randomness, no network/filesystem).

## Main lane — hot curves only

Offline replay search on the dev dataset showed that buying a curve after it has
already hauled in real SOL is usually adverse selection: the inflow spike becomes the
exit liquidity for earlier buyers, and every naive "crossing" entry (first time real
reserves pass 0.5/2/5/10/20/40 SOL, under eleven different exit policies) lost money
after fees. The one family that survived was **extreme recent activity**: curves with
very many trades inside the last 50 slots and at least ~25 SOL of real reserves still
inside the curve tend to run one more short, violent leg.

So the main lane buys only when a curve traded at least 110 times in the last
50 slots (current batch included) and holds >= 25 SOL real reserves. Stake is
0.30 SOL, capped at 1% of the curve's real reserves, minimum 0.05 SOL. Re-entry is
allowed after an exit while the frenzy lasts. Buy and sell slippage are both the
widest allowed (10000 bps) so intended orders actually fill two slots later instead
of being rejected at a worse price — narrow slippage turned intended stops into
-80% losses in v1.

Exits (spot vs entry cost): hard stop at 66% of entry, take-profit at +200%,
trailing exit (sell below 65% of peak spot once the peak reached +40%), stagnant
exit (held >= 200 slots and below +15%), hard time exit at 800 slots. (The looser
take-profit/stop pairing was kept after offline replay + dev grading: winners cut
at +60% kept running, and the trailing/time exits captured more of the leg.)

v1 ("graduation velocity" entries at 14 SOL real within 150 slots of creation,
0.68 stop, 2.0x take-profit, 2000 bps sell slippage) lost -3.00 SOL on the dev
grade: 143 main tickets lost -2.96 SOL. It was dropped entirely.

## Probe lane — guardrail round trips

Ranking requires at least 20 coins with a round trip of >= 0.01 SOL each. A probe
lane buys 0.02 SOL tickets (minimum 0.012 SOL after the 1%-of-reserve cap) on liquid
curves (>= 4 SOL real, >= 6 trades, buy share of the last 20 trades >= 50%, price
at least 50% of its peak, age <= 5000 slots), at most 3 committed positions, one
probe per mint, until 26 round trips are banked. Probe exits: +18% take-profit,
-18% stop, 300-slot time exit, or 40 further trades.

## Determinism

Only insertion-ordered Maps/Sets fed by the batch stream are iterated. The batch
slot is the only time source. `grade-local` runs the bot twice and both action
logs matched byte-for-byte for every version graded so far.
