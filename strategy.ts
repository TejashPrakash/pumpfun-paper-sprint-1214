// Own strategy: extreme-activity ("hot curve") entries, plus cheap guardrail probes.
//
// Idea in one paragraph: on these curves, buying after a coin has already hauled in a lot
// of real SOL is usually adverse selection — the inflow spike is the exit liquidity for
// whoever bought earlier. Offline replay search over the dev dataset found the one family
// that survives fees and the 2-slot latency: coins with extreme recent activity (very many
// trades inside the last 50 slots) and at least ~25 SOL of real reserves still inside the
// curve tend to keep running for a short, violent leg, and a tight take-profit / trailing
// exit captures part of that leg while a fast stop cuts the fades. So the main lane buys
// only when a curve is hot by that measure, re-enters after an exit while the frenzy lasts,
// and always uses wide slippage so intended exits actually fill instead of being rejected
// two slots later at a worse price. A separate probe lane buys tiny 0.02 SOL tickets on
// liquid curves and exits within a few hundred slots: it exists so the 20-coin round-trip
// guardrail is met even in a quiet window, whatever the main lane does.
//
// Determinism: only insertion-ordered Maps fed by the batch stream are iterated, there
// is no clock and no randomness (the batch slot stream is the only time source).

import type { Batch, BotState, BuyInput, OrderInput, SellInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// main (hot) lane
const MAIN_STAKE = 300_000_000n;          // 0.30 SOL target stake
const MAIN_MIN_BUY = 50_000_000n;         // below this the ticket is not worth its fees
const HOT_REAL_SOL = 25;                  // real reserves (SOL) already inside the curve
const HOT_WINDOW_SLOTS = 50;              // activity window, in slots
const HOT_MIN_TRADES = 110;               // trades inside the window that count as frenzy

// main exits (spot price vs cost per token; entry fees already inside the cost)
const MAIN_HARD_STOP = 0.72;
const MAIN_TRAIL_ARM = 1.4;               // peak ratio that arms the trailing exit
const MAIN_TRAIL_KEEP = 0.7;              // sell when spot falls below 70% of peak spot
const MAIN_TAKE_PROFIT = 1.6;
const MAIN_STAGNANT_SLOTS = 200;
const MAIN_STAGNANT_RATIO = 1.15;
const MAIN_MAX_HOLD_SLOTS = 800;

// probe lane (guardrail round trips)
const PROBE_STAKE = 20_000_000n;          // 0.02 SOL: clears the 0.01 SOL round-trip bar
const PROBE_MIN_BUY = 12_000_000n;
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

const SLIPPAGE_BPS = 10_000;              // widest allowed: exits/entries fill at market

interface RecentTrade {
  buy: boolean;
  sol: number;
  user: string;
}

interface Track {
  createdSlot: number | null;
  peakPrice: number | null;
  lastPrice: number | null;
  trades: number;
  recent: RecentTrade[];                  // last 30 trades, for probe buy share
  tradeSlots: number[];                   // slots of recent trades, for the hot window
}

interface HeldInfo {
  kind: 'main' | 'probe';
  fillSlot: number;
  entryPrice: number;                     // cost lamports per token from the fill (fees in)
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
  const probed = new Set<string>();       // one probe ticket per mint (round trips count mints)
  const roundTrips = new Set<string>();   // mints with a completed round trip
  let counter = 0;

  function trackFor(mint: string): Track {
    let t = tracks.get(mint);
    if (t === undefined) {
      t = { createdSlot: null, peakPrice: null, lastPrice: null, trades: 0, recent: [], tradeSlots: [] };
      tracks.set(mint, t);
    }
    return t;
  }

  function buyShare20(t: Track): number {
    const w = t.recent.slice(-20);
    let buySol = 0;
    let sellSol = 0;
    for (const r of w) {
      if (r.buy) buySol += r.sol; else sellSol += r.sol;
    }
    return buySol + sellSol > 0 ? buySol / (buySol + sellSol) : 0;
  }

  function probeOpenCount(): number {
    let n = 0;
    for (const h of held.values()) if (h.kind === 'probe') n += 1;
    return n;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const capOrders = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const slot = batch.slot;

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
        const p = spotPrice({ virtual_quote_reserves: BigInt(e.virtual_quote_reserves), virtual_token_reserves: BigInt(e.virtual_token_reserves) });
        if (p !== null) { t.peakPrice = p; t.lastPrice = p; }
      } else if (e.event === 'TradeEvent') {
        const p = spotPrice({ virtual_quote_reserves: BigInt(e.virtual_quote_reserves), virtual_token_reserves: BigInt(e.virtual_token_reserves) });
        if (p !== null) {
          t.lastPrice = p;
          if (t.peakPrice === null || p > t.peakPrice) t.peakPrice = p;
        }
        t.trades += 1;
        t.tradeSlots.push(e.slot);
        t.recent.push({ buy: e.is_buy, sol: Number(BigInt(e.sol_amount)) / SOL, user: e.user });
        if (t.recent.length > 30) t.recent.splice(0, t.recent.length - 30);
      }
    }

    const pendingBuyMints = new Set<string>();
    const pendingSellMints = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuyMints.add(p.order.mint);
      else pendingSellMints.add(p.order.mint);
    }

    // --- exits first: free the slot and stop bleeds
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
      const heldSlots = slot - info.fillSlot;
      const t = tracks.get(mint);
      let sell = false;
      if (info.kind === 'probe') {
        if (ratio >= PROBE_TAKE_PROFIT || ratio <= PROBE_STOP) sell = true;
        else if (heldSlots >= PROBE_MAX_HOLD_SLOTS) sell = true;
        else if (t !== undefined && t.trades - info.tradesAtEntry >= PROBE_MAX_TRADES_AFTER) sell = true;
      } else {
        if (ratio <= MAIN_HARD_STOP || ratio >= MAIN_TAKE_PROFIT) sell = true;
        else if (peakRatio >= MAIN_TRAIL_ARM && spot <= info.peakSpot * MAIN_TRAIL_KEEP) sell = true;
        else if (heldSlots >= MAIN_STAGNANT_SLOTS && ratio < MAIN_STAGNANT_RATIO) sell = true;
        else if (heldSlots >= MAIN_MAX_HOLD_SLOTS) sell = true;
      }
      if (!sell) continue;
      const id = `s${++counter}`;
      orderKind.set(id, 'sell');
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS, client_id: id } satisfies SellInput);
    }

    // --- entries: only mints that traded in this batch can be fresh candidates
    let free = state.freeCashLamports();
    let committed = state.committedPositionCount();
    for (const mint of activeMints) {
      if (orders.length >= capOrders) break;
      if (held.has(mint) || pendingBuyMints.has(mint) || state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      const t = tracks.get(mint);
      if (curve === undefined || curve.complete || t === undefined) continue;
      const spot = spotPrice(curve);
      if (spot === null || spot <= 0) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const cap = state.maxBuyLamports(mint);
      const slotsLeft = state.hello.caps.max_open_positions - committed;

      // hot lane: extreme recent activity on a curve with real reserves inside.
      // Re-entry is allowed after an exit while the frenzy lasts (no one-ticket rule).
      const cutoff = slot - HOT_WINDOW_SLOTS;
      while (t.tradeSlots.length > 0 && t.tradeSlots[0] < cutoff) t.tradeSlots.shift();
      const hot = realSol >= HOT_REAL_SOL && t.tradeSlots.length >= HOT_MIN_TRADES;
      if (hot) {
        if (slotsLeft <= 0) continue;
        const amount = cap < MAIN_STAKE ? cap : MAIN_STAKE;
        if (amount < MAIN_MIN_BUY) continue;
        if (free < amount + tx) continue;
        const id = `m${++counter}`;
        orderKind.set(id, 'main');
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS, client_id: id } satisfies BuyInput);
        free -= amount + tx;
        committed += 1;
        continue;
      }

      // probe lane: only while the guardrail count is still short, and never above half the book
      if (probed.has(mint)) continue;
      if (roundTrips.size + probeOpenCount() >= PROBE_TARGET_ROUND_TRIPS) continue;
      if (slotsLeft <= 0 || committed >= PROBE_MAX_COMMITTED) continue;
      const age = t.createdSlot !== null ? slot - t.createdSlot : Number.POSITIVE_INFINITY;
      const offPeak = t.peakPrice !== null && t.peakPrice > 0 ? spot / t.peakPrice : 1;
      const probeOk = realSol >= PROBE_MIN_REAL_SOL && t.trades >= PROBE_MIN_TRADES
        && buyShare20(t) >= PROBE_MIN_BUY_SHARE && offPeak >= 0.5 && age <= PROBE_MAX_AGE_SLOTS;
      if (!probeOk) continue;
      const amount = cap < PROBE_STAKE ? cap : PROBE_STAKE;
      if (amount < PROBE_MIN_BUY) continue; // must clear the 0.01 SOL bar after any resize
      if (free < amount + tx) continue;
      const id = `p${++counter}`;
      orderKind.set(id, 'probe');
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS, client_id: id } satisfies BuyInput);
      probed.add(mint);
      free -= amount + tx;
      committed += 1;
    }

    return orders;
  }

  return onBatch;
}
