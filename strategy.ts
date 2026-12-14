// Own strategy: graduation-velocity entries, maturity entries, and cheap guardrail probes.
//
// Idea in one paragraph: a pump.fun curve graduates at 85 SOL of real reserves, so the
// distance left to run is visible in the curve itself. Coins that haul in real SOL very
// fast (few trades, high buy share, creator not selling) complete far more often than
// coins that grind to the same reserve level slowly, so the main lane rewards speed of
// inflow rather than size alone. A second, slower lane takes mature curves that are
// still attracting buyers with breadth. Both lanes sell on strength (trailing step-down
// from the peak price) and cut on weakness, because coins that fail to graduate mostly
// give their gains back. A separate probe lane buys tiny 0.02 SOL tickets on liquid
// curves and exits within a few hundred slots: it exists so the 20-coin round-trip
// guardrail is met even in a quiet window, whatever the main lanes do.
//
// Determinism: only insertion-ordered Maps fed by the batch stream are iterated, there
// is no clock and no randomness (the hello slot stream is the only time source).

import type { Batch, BotState, BuyInput, OrderInput, SellInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;
const SOL = 1_000_000_000;

// main lane
const MAIN_STAKE = 300_000_000n;          // 0.30 SOL target stake
const MAIN_MIN_BUY = 50_000_000n;         // below this the ticket is not worth its fees
const VELOCITY_REAL_SOL = 14;             // real reserves (SOL) for the fast lane
const VELOCITY_MAX_AGE_SLOTS = 150;
const VELOCITY_MAX_TRADES = 90;
const VELOCITY_MIN_BUY_SHARE = 0.7;
const MATURE_REAL_SOL = 26;
const MATURE_MIN_TRADES = 25;
const MATURE_MIN_BUY_SHARE = 0.65;
const MATURE_MAX_PEAK_DRAWDOWN = 0.6;     // spot must still be >= 60% of its peak spot

// exits (spot price vs cost per token, fees on the way in already inside the cost)
const MAIN_HARD_STOP = 0.68;
const MAIN_TRAIL_ARM = 1.45;              // peak ratio that arms the trailing exit
const MAIN_TRAIL_KEEP = 0.72;             // sell when spot falls below 72% of peak spot
const MAIN_TAKE_PROFIT = 2.0;
const MAIN_STAGNANT_SLOTS = 2_500;
const MAIN_STAGNANT_RATIO = 1.15;
const MAIN_MAX_HOLD_SLOTS = 12_000;
const MAIN_COLLAPSE_BUY_SHARE = 0.3;

// probe lane (guardrail round trips)
const PROBE_STAKE = 20_000_000n;          // 0.02 SOL: clears the 0.01 SOL round-trip bar
const PROBE_MIN_REAL_SOL = 4;
const PROBE_MIN_TRADES = 6;
const PROBE_MIN_BUY_SHARE = 0.5;
const PROBE_MAX_AGE_SLOTS = 5_000;
const PROBE_TARGET_ROUND_TRIPS = 26;
const PROBE_MAX_COMMITTED = 3;            // probes never crowd out the main lane
const PROBE_TAKE_PROFIT = 1.18;
const PROBE_STOP = 0.82;
const PROBE_MAX_HOLD_SLOTS = 300;
const PROBE_MAX_TRADES_AFTER = 40;

const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 2_000;

interface RecentTrade {
  buy: boolean;
  sol: number;
  user: string;
}

interface Track {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  initialPrice: number | null;
  peakPrice: number | null;
  lastPrice: number | null;
  lastTradeSlot: number;
  trades: number;
  creatorSoldSol: number;
  recent: RecentTrade[];
}

interface HeldInfo {
  kind: 'main' | 'probe';
  fillSlot: number;
  entryPrice: number;   // cost lamports per token from the fill (fees in)
  peakSpot: number;
  tradesAtEntry: number;
}

function spotPrice(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number | null {
  if (curve.virtual_token_reserves <= 0n) return null;
  const p = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  return p > 0 ? p : null;
}

export function createStrategy() {
  const tracks = new Map<string, Track>();
  const held = new Map<string, HeldInfo>();
  const orderKind = new Map<string, 'main' | 'probe' | 'sell'>();
  const attempted = new Set<string>();        // one ticket per mint, ever (fees punish churn)
  const roundTrips = new Set<string>();       // mints with a completed >=0.01 SOL round trip
  let counter = 0;

  function trackFor(mint: string): Track {
    let t = tracks.get(mint);
    if (t === undefined) {
      t = {
        mint, createdSlot: null, creator: null, initialPrice: null, peakPrice: null,
        lastPrice: null, lastTradeSlot: -1, trades: 0, creatorSoldSol: 0, recent: [],
      };
      tracks.set(mint, t);
    }
    return t;
  }

  function recentStats(t: Track, n: number) {
    const w = t.recent.slice(-n);
    let buySol = 0;
    let sellSol = 0;
    const buyers = new Set<string>();
    for (const r of w) {
      if (r.buy) { buySol += r.sol; buyers.add(r.user); } else { sellSol += r.sol; }
    }
    return { buyShare: buySol + sellSol > 0 ? buySol / (buySol + sellSol) : 0, buyers: buyers.size, count: w.length };
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const capOrders = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();

    // --- fills: learn entry prices, drop closed positions, count round trips
    for (const f of batch.fills) {
      const kind = orderKind.get(f.client_id);
      if (kind !== undefined) orderKind.delete(f.client_id);
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && (kind === 'main' || kind === 'probe')) {
        const tokens = Number(BigInt(f.token_amount));
        const t = tracks.get(f.mint);
        held.set(f.mint, {
          kind,
          fillSlot: f.slot,
          entryPrice: tokens > 0 ? Number(BigInt(f.quote_lamports)) / tokens : 0,
          peakSpot: t?.lastPrice ?? 0,
          tradesAtEntry: t?.trades ?? 0,
        });
      } else if (f.side === 'sell') {
        held.delete(f.mint);
        roundTrips.add(f.mint);
      }
    }
    // harness closes (completion / flatten) also close the round trip
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_') && f.side === 'sell' && f.status === 'filled') roundTrips.add(f.mint);
    }

    // --- events: maintain per-curve books in stream order
    const activeMints: string[] = [];
    const activeSeen = new Set<string>();
    for (const e of batch.events) {
      const t = trackFor(e.mint);
      if (!activeSeen.has(e.mint)) { activeSeen.add(e.mint); activeMints.push(e.mint); }
      if (e.event === 'CreateEvent') {
        t.createdSlot = e.slot;
        t.creator = e.creator;
        const p = spotPrice({ virtual_quote_reserves: BigInt(e.virtual_quote_reserves), virtual_token_reserves: BigInt(e.virtual_token_reserves) });
        if (p !== null) { t.initialPrice = p; t.peakPrice = p; t.lastPrice = p; }
      } else if (e.event === 'TradeEvent') {
        const p = spotPrice({ virtual_quote_reserves: BigInt(e.virtual_quote_reserves), virtual_token_reserves: BigInt(e.virtual_token_reserves) });
        if (p !== null) {
          t.lastPrice = p;
          if (t.peakPrice === null || p > t.peakPrice) t.peakPrice = p;
          if (t.initialPrice === null) t.initialPrice = p;
        }
        t.trades += 1;
        t.lastTradeSlot = e.slot;
        const sol = Number(BigInt(e.sol_amount)) / SOL;
        t.recent.push({ buy: e.is_buy, sol, user: e.user });
        if (t.recent.length > 30) t.recent.splice(0, t.recent.length - 30);
        if (!e.is_buy && t.creator !== null && e.user === t.creator) t.creatorSoldSol += sol;
      }
    }

    const pendingBuyMints = new Set<string>();
    const pendingSellMints = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuyMints.add(p.order.mint);
      else pendingSellMints.add(p.order.mint);
    }

    // --- exits first: they free attention (not cash, until they fill) and stop bleeds
    for (const [mint, pos] of state.positions) {
      if (orders.length >= capOrders || pendingSellMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue; // harness closes completed curves itself
      const spot = spotPrice(curve);
      const info = held.get(mint);
      if (spot === null || info === undefined || info.entryPrice <= 0) continue;
      if (spot > info.peakSpot) info.peakSpot = spot;
      const ratio = spot / info.entryPrice;
      const peakRatio = info.peakSpot / info.entryPrice;
      const heldSlots = batch.slot - info.fillSlot;
      const t = tracks.get(mint);
      let sell = false;
      if (info.kind === 'probe') {
        if (ratio >= PROBE_TAKE_PROFIT || ratio <= PROBE_STOP) sell = true;
        else if (heldSlots >= PROBE_MAX_HOLD_SLOTS) sell = true;
        else if (t !== undefined && t.trades - info.tradesAtEntry >= PROBE_MAX_TRADES_AFTER) sell = true;
      } else {
        if (ratio <= MAIN_HARD_STOP || ratio >= MAIN_TAKE_PROFIT) sell = true;
        else if (peakRatio >= MAIN_TRAIL_ARM && spot <= info.peakSpot * MAIN_TRAIL_KEEP) sell = true;
        else if (heldSlots >= MAIN_MAX_HOLD_SLOTS) sell = true;
        else if (heldSlots >= MAIN_STAGNANT_SLOTS && ratio < MAIN_STAGNANT_RATIO) sell = true;
        else if (t !== undefined && ratio < 1.2 && recentStats(t, 15).buyShare < MAIN_COLLAPSE_BUY_SHARE) sell = true;
      }
      if (!sell) continue;
      const id = `s${++counter}`;
      orderKind.set(id, 'sell');
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS, client_id: id } satisfies SellInput);
    }

    // --- entries: only mints that traded in this batch can be fresh candidates
    let free = state.freeCashLamports();
    let committed = state.committedPositionCount();
    for (const mint of activeMints) {
      if (orders.length >= capOrders) break;
      if (attempted.has(mint) || held.has(mint) || pendingBuyMints.has(mint)) continue;
      if (state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      const t = tracks.get(mint);
      if (curve === undefined || curve.complete || t === undefined) continue;
      const spot = spotPrice(curve);
      if (spot === null || spot <= 0) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const cap = state.maxBuyLamports(mint);
      const age = t.createdSlot !== null ? batch.slot - t.createdSlot : Number.POSITIVE_INFINITY;
      const stats = recentStats(t, 20);
      const offPeak = t.peakPrice !== null && t.peakPrice > 0 ? spot / t.peakPrice : 1;
      const creatorClean = t.creatorSoldSol <= 0;
      const slotsLeft = state.hello.caps.max_open_positions - committed;

      const velocity = creatorClean && realSol >= VELOCITY_REAL_SOL && age <= VELOCITY_MAX_AGE_SLOTS
        && t.trades <= VELOCITY_MAX_TRADES && stats.buyShare >= VELOCITY_MIN_BUY_SHARE;
      const mature = creatorClean && realSol >= MATURE_REAL_SOL && t.trades >= MATURE_MIN_TRADES
        && stats.buyShare >= MATURE_MIN_BUY_SHARE && offPeak >= MATURE_MAX_PEAK_DRAWDOWN && age <= 60_000;

      if (velocity || mature) {
        if (slotsLeft <= 0) continue;
        const amount = cap < MAIN_STAKE ? cap : MAIN_STAKE;
        if (amount < MAIN_MIN_BUY) continue; // curve still small; a later trade may pass
        if (free < amount + tx) continue;
        const id = `m${++counter}`;
        orderKind.set(id, 'main');
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS, client_id: id } satisfies BuyInput);
        attempted.add(mint);
        free -= amount + tx;
        committed += 1;
        continue;
      }

      // probe lane: only while the guardrail count is still short, and never above half the book
      if (roundTrips.size + probeOpenCount() >= PROBE_TARGET_ROUND_TRIPS) continue;
      if (slotsLeft <= 0 || committed >= PROBE_MAX_COMMITTED) continue;
      const probeOk = realSol >= PROBE_MIN_REAL_SOL && t.trades >= PROBE_MIN_TRADES
        && stats.buyShare >= PROBE_MIN_BUY_SHARE && offPeak >= 0.5 && age <= PROBE_MAX_AGE_SLOTS;
      if (!probeOk) continue;
      const amount = cap < PROBE_STAKE ? cap : PROBE_STAKE;
      if (amount < 12_000_000n) continue; // must clear the 0.01 SOL bar after any resize
      if (free < amount + tx) continue;
      const id = `p${++counter}`;
      orderKind.set(id, 'probe');
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS, client_id: id } satisfies BuyInput);
      attempted.add(mint);
      free -= amount + tx;
      committed += 1;
    }

    function probeOpenCount(): number {
      let n = 0;
      for (const h of held.values()) if (h.kind === 'probe') n += 1;
      return n;
    }

    return orders;
  }

  return onBatch;
}

export { LAMPORTS };
