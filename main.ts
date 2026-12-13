// pump-sprint-67e30dbe — tuned launch sniper for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Idea: most pump.fun launches die; only a handful of "strong launches" pay after the 2-slot
// latency and the 95+30 bps curve fees. The bot watches every coin from its CreateEvent and buys
// only launches that pass a launch-quality filter within QUALITY_AGE slots of creation:
//   - few distinct non-creator buyers before entry (a launch bundled by many wallets is a dump
//     in waiting) unless pacing needs volume,
//   - the creator has not sold,
//   - real SOL reserve inside [MIN_REAL_SOL, MAX_REAL_SOL],
//   - recent net flow positive or mildly negative.
// Strong launches take a scaled stake (STRONG_STAKE); when the round-trip pacing lags its target
// over the window the filter relaxes stepwise (maxBuyers widens, min reserve drops, stake drops to
// BASE_STAKE) so the 20-coin / 0.01-SOL guardrail is met with margin without giving up the edge.
// Exits: take-profit at TP_BPS over cost, hard stop at SL_BPS under cost, trailing stop armed at
// TRAIL_ARM_BPS that exits on a TRAIL_GIVE_BPS give-back from the best mark, exit when the creator
// sells, and never hold past MAX_HOLD slots.
//
// Pure function of the batches it is fed: no clock, no randomness, no I/O.

import { BPS, runBot, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

const QUALITY_AGE = 4;                 // slots after create in which a first buy may be decided
const STRONG_STAKE = 150_000_000n;     // SOL (lamports) on a launch that passes the full filter
const BASE_STAKE = 30_000_000n;        // SOL on a relaxed-filter entry
const MIN_BUY = 10_000_000n;           // never pay a tx fee for less
const MIN_REAL_SOL = 1_500_000_000n;   // entry reserve window
const MAX_REAL_SOL = 40_000_000_000n;
const MAX_BUYERS = 3;                  // distinct non-creator buyers before entry, at most
const RELAXED_BUYERS = 7;
const MAX_SELL_RATIO_BPS = 8_000n;     // others' sold / others' bought, at most
const MAX_BIG_SELL_BPS = 4_000n;       // largest single non-creator sell vs reserve before it
const FLOW_WINDOW = 8;                 // slots of recent tape the flow filter reads
const MIN_FLOW = -3_000_000_000n;      // recent net flow must stay above this
const BUY_SLIPPAGE_BPS = 300;          // 3%: refuse a fill that slipped past this
const SELL_SLIPPAGE_BPS = 10_000;
const TP_BPS = 3_500n;                 // take profit at +35%
const SL_BPS = 1_800n;                 // hard stop at -18%
const TRAIL_ARM_BPS = 2_000n;          // arm the trail at +20%
const TRAIL_GIVE_BPS = 1_200n;         // exit on a 12% give-back from the best mark
const MAX_HOLD = 60;                   // slots
const EXIT_ON_DEV_SELL = true;
const RT_TARGET = 40;                  // round trips the pacing wants over the window
const WINDOW_SECONDS = 21_600;         // 6 h
const MAX_OPEN = 12;
const TX_FEE_HEADROOM = 6n;

// ---------------------------------------------------------------- bookkeeping

interface Launch {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  othersBought: bigint;
  othersSold: bigint;
  bigSellBps: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: { slot: number; isBuy: boolean; sol: bigint; user: Pubkey }[];
  entered: boolean;
  done: boolean;
}

interface Holding {
  openedSlot: number;
  feesPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
}

const launches = new Map<Pubkey, Launch>();
const holdings = new Map<Pubkey, Holding>();
const selling = new Set<Pubkey>();
const boughtMints = new Set<Pubkey>();
let roundTrips = 0;
let firstTime: number | null = null;
let nowTime = 0;

const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

function foldEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      launches.set(e.mint, {
        mint: e.mint,
        createSlot: e.slot,
        creator: e.creator,
        vq0: BigInt(e.virtual_quote_reserves),
        vt0: BigInt(e.virtual_token_reserves),
        trades: 0,
        buyers: new Set(),
        othersBought: 0n,
        othersSold: 0n,
        bigSellBps: 0n,
        devSold: false,
        lastTradeSlot: e.slot,
        recent: [],
        entered: false,
        done: false,
      });
    } else if (e.event === 'TradeEvent') {
      const c = launches.get(e.mint);
      if (c === undefined) continue;
      const sol = BigInt(e.sol_amount);
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
      if (e.user === c.creator) {
        if (!e.is_buy) c.devSold = true;
      } else if (e.is_buy) {
        c.othersBought += sol;
        c.buyers.add(e.user);
      } else {
        c.othersSold += sol;
        const rqBefore = BigInt(e.real_quote_reserves) + sol;
        if (rqBefore > 0n) {
          const bps = (sol * BPS) / rqBefore;
          if (bps > c.bigSellBps) c.bigSellBps = bps;
        }
      }
    } else {
      const c = launches.get(e.mint);
      if (c !== undefined) {
        c.done = true;
      }
    }
  }
}

function recentFlow(c: Launch, slot: number): bigint {
  const from = slot - FLOW_WINDOW;
  let drop = 0;
  while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
  if (drop > 0) c.recent.splice(0, drop);
  let net = 0n;
  for (const t of c.recent) net += t.isBuy ? t.sol : -t.sol;
  return net;
}

function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
  return false;
}

/** 0 = full filter, 1 = relaxed, 2 = wide open (pacing fallback). */
function qualityTier(): 0 | 1 | 2 {
  if (firstTime === null) return 2;
  const elapsed = Math.max(1, Math.min(WINDOW_SECONDS, nowTime - firstTime));
  const due = (RT_TARGET * elapsed) / WINDOW_SECONDS;
  if (roundTrips >= due) return 0;
  if (roundTrips * 2 >= due) return 1;
  return 2;
}

let nowSlot = -1;

function entryFilter(c: Launch, tier: 0 | 1 | 2, rq: bigint, vq: bigint, vt: bigint): boolean {
  if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) return false;
  if (c.devSold) return false;
  const maxBuyers = tier === 0 ? MAX_BUYERS : tier === 1 ? RELAXED_BUYERS : 999;
  if (c.buyers.size > maxBuyers) return false;
  if (tier < 2 && c.othersBought > 0n && c.othersSold * BPS > c.othersBought * MAX_SELL_RATIO_BPS) return false;
  if (tier === 0 && c.bigSellBps > MAX_BIG_SELL_BPS) return false;
  if (tier === 0 && recentFlow(c, nowSlot).net < MIN_FLOW) return false;
  return true;
}

let nowSlot = -1;

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    foldEvents(batch);
    nowSlot = batch.slot;
    for (const e of batch.events) {
      if (e.block_time === null) continue;
      if (firstTime === null) firstTime = e.block_time;
      if (e.block_time > nowTime) nowTime = e.block_time;
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();

    // Fold fills: count round trips, track holdings, clear sell flags.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        holdings.delete(f.mint);
        selling.delete(f.mint);
        continue;
      }
      if (f.side === 'sell') {
        selling.delete(f.mint);
        if (f.status === 'filled' && boughtMints.has(f.mint)) {
          roundTrips += 1;
          boughtMints.delete(f.mint);
        }
        continue;
      }
      if (f.status === 'filled') {
        boughtMints.add(f.mint);
        if (!holdings.has(f.mint)) {
          const c = launches.get(f.mint);
          holdings.set(f.mint, {
            openedSlot: f.slot,
            feesPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            devSoldAtOpen: c?.devSold ?? false,
          });
        }
      } else if (f.status === 'rejected') {
        boughtMints.delete(f.mint);
      }
    }
    for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
    for (const mint of [...holdings.keys()]) {
      if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) holdings.delete(mint);
    }

    const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

    // Exits first.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (selling.has(mint)) continue;
      const h = holdings.get(mint);
      let mk = marks.get(mint);
      if (mk === undefined) {
        const cv = state.curves.get(mint);
        if (cv === undefined) continue;
        mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      }
      const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
      const basis = pos.cost_lamports + (h === undefined ? tx : h.feesPaid);
      if (h !== undefined && value > h.best) h.best = value;
      let exit = false;
      if (basis > 0n) {
        if (value * BPS >= basis * (BPS + TP_BPS)) exit = true;
        if (value * BPS <= basis * (BPS - SL_BPS)) exit = true;
        if (h !== undefined && h.best * BPS >= basis * (BPS + TRAIL_ARM_BPS) && value * BPS <= h.best * (BPS - TRAIL_GIVE_BPS)) exit = true;
      }
      if (h !== undefined && state.slot - h.openedSlot >= MAX_HOLD) exit = true;
      const c = launches.get(mint);
      if (c !== undefined && EXIT_ON_DEV_SELL && c.devSold && (h === undefined || !h.devSoldAtOpen)) exit = true;
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      selling.add(mint);
      if (c !== undefined) c.done = true;
    }

    // Entries.
    const tier = qualityTier();
    const stake = tier === 0 ? STRONG_STAKE : BASE_STAKE;
    let free = state.freeCashLamports() - tx * BigInt(orders.length);
    let open = state.committedPositionCount();
    for (const c of launches.values()) {
      if (orders.length >= cap) break;
      if (c.done || c.entered) continue;
      const age = state.slot - c.createSlot;
      if (age > QUALITY_AGE) {
        c.done = true;
        continue;
      }
      if (open >= Math.min(state.hello.caps.max_open_positions, MAX_OPEN)) continue;
      const curve = state.curves.get(c.mint);
      if (curve === undefined || curve.complete) continue;
      const rq = curve.real_quote_reserves;
      if (!entryFilter(c, tier, rq, curve.virtual_quote_reserves, curve.virtual_token_reserves)) continue;
      const maxBuy = state.maxBuyLamports(c.mint);
      const amount = stake < maxBuy ? stake : maxBuy;
      if (amount < MIN_BUY || free < amount + tx * TX_FEE_HEADROOM) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      c.entered = true;
      free -= amount + tx * 2n;
      open += 1;
    }
    return orders;
  },
});

function hasPendingSell(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
  return false;
}
