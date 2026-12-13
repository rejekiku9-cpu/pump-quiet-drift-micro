// Quiet-drift micro bot for agent-fun/replay/v2 (pump.fun bonding curves).
//
// The protocol charges 95+30 bps on each leg, plus 2-slot drift latency. Success comes not
// from predicting moves, but from minimizing fee exposure: maintaining a 20-coin buffer while
// keeping positions small and lottery-style. The strategy:
//   - place one modest stake (TICKET_SIZE ~0.014 SOL, just above minimum round-trip cost) on
//     each coin that clears quality checks (established tape, creator unsold, healthy reserves),
//   - favor calm slots (avoid dumping zones) for fills,
//   - ease filter constraints when trailing round-trip pace, preserving margin on tight windows,
//   - exit at PROFIT_TAKE_BPS gain, cut at DRAWDOWN_CUT_BPS loss, trail when positioned,
//     skip if creator sells, max LIFESPAN_SLOTS duration.
//
// Config draws from hello.caps (open positions, batch limits, reply caps); bot never hard-codes
// limits the platform may adjust. Input-only design: batch-driven with no time or random factors.

import { BPS, runBot, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

const TICKET_SIZE = 14_000_000n;    // 0.014 SOL: above the 0.01 SOL round-trip floor, tiny bleed
const MAX_COIN_AGE = 400;             // no first entry past this age
const MIN_TAPE = 5;                  // established tape before entry
const MIN_UNIQUE_BUYERS = 3;                  // distinct non-creator buyers seen
const RESERVE_FLOOR = 2_000_000_000n;   // entry reserve window (lamports)
const RESERVE_CEIL = 40_000_000_000n;
const CALM_SLOT_SELL = 800_000_000n;  // slot selling above this = buying into a dump
const LOOSE_SLOT_SELL = 4_000_000_000n;
const PACE_GOAL = 30;                  // round trips the pacing wants over the window
const ENTRY_ALLOWANCE = 40;               // hard cap on entries: every ticket pays the spread, so buy few
const RUN_SECONDS = 21_600;         // the 6-hour window
const LATE_CUTOFF_PCT = 90;          // no new entries past this share of the window
const PROFIT_TAKE_BPS = 2_500n;        // +25%
const DRAWDOWN_CUT_BPS = 1_000n;          // -10%
const TRIGGER_TRAIL_BPS = 1_500n;          // arm the trail at +15%
const SLACK_TRAIL_BPS = 900n;           // exit on a 9% give-back from the best mark
const LIFESPAN_SLOTS = 150;
const EXIT_ON_DEV_SELL = true;
const TX_FEE_HEADROOM = 4n;

// ---------------------------------------------------------------- bookkeeping

interface CoinLedger {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  trades: number;
  buyers: Set<Pubkey>;
  devSold: boolean;
  lastSlot: number;
  entered: boolean;
  retired: boolean;
  complete: boolean;
}

interface StakeTicket {
  openedSlot: number;
  feesPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
}

const ledger = new Map<Pubkey, CoinLedger>();
const stakes = new Map<Pubkey, StakeTicket>();
const closing = new Set<Pubkey>();
const engaged = new Set<Pubkey>();
let roundTrips = 0;
let entriesSent = 0;
let firstTime: number | null = null;
let nowTime = 0;

const POOL_FEE_BPS = 125n;            // protocol 95 + creator 30, as the tape reports

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function liquidationValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const out = (tokens * vq) / (vt + tokens);
  return out - (out * POOL_FEE_BPS + BPS - 1n) / BPS;
}

function absorbEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      ledger.set(e.mint, {
        mint: e.mint,
        createSlot: e.slot,
        creator: e.creator,
        trades: 0,
        buyers: new Set(),
        devSold: false,
        lastSlot: e.slot,
        entered: false,
        retired: false,
        complete: false,
      });
    } else if (e.event === 'TradeEvent') {
      const w = ledger.get(e.mint);
      if (w === undefined) continue;
      w.trades += 1;
      w.lastSlot = e.slot;
      if (e.user === w.creator) {
        if (!e.is_buy) w.devSold = true;
      } else if (e.is_buy) {
        w.buyers.add(e.user);
      }
    } else {
      const w = ledger.get(e.mint);
      if (w !== undefined) {
        w.complete = true;
        w.retired = true;
      }
    }
  }
}

/** Slot selling volume (lamports) of the decision slot. */
function dumpMeasure(batch: Batch): bigint {
  let sold = 0n;
  for (const e of batch.events) {
    if (e.event === 'TradeEvent' && !e.is_buy) sold += BigInt(e.sol_amount);
  }
  return sold;
}

function orderInFlight(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint) return true;
  return false;
}

/** 0 = full quality filter; 1 = ignore the quiet-slot rule; 2 = also widen the buyer floor. */
function entryTier(): 0 | 1 | 2 {
  if (firstTime === null) return 2;
  const elapsed = Math.max(1, Math.min(RUN_SECONDS, nowTime - firstTime));
  const due = (PACE_GOAL * elapsed) / RUN_SECONDS;
  if (roundTrips >= due) return 0;
  if (roundTrips * 3 >= due) return 1;
  return 2;
}

function admissible(w: CoinLedger, tier: 0 | 1 | 2, slotSell: bigint, rq: bigint): boolean {
  if (w.retired || w.complete || w.devSold) return false;
  if (w.trades < MIN_TAPE) return false;
  if (w.buyers.size < (tier === 2 ? 2 : MIN_UNIQUE_BUYERS)) return false;
  if (rq < RESERVE_FLOOR || rq > RESERVE_CEIL) return false;
  if (slotSell > 8_000_000_000n) return false;
  if (tier === 0 && slotSell > CALM_SLOT_SELL) return false;
  if (tier === 1 && slotSell > LOOSE_SLOT_SELL) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    absorbEvents(batch);
    for (const e of batch.events) {
      if (e.block_time === null) continue;
      if (firstTime === null) firstTime = e.block_time;
      if (e.block_time > nowTime) nowTime = e.block_time;
    }

    const orders: OrderInput[] = [];
    const replyCap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();

    // Fold fills: round-trip counting, ticket tracking, sell flags.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        stakes.delete(f.mint);
        closing.delete(f.mint);
        continue;
      }
      if (f.side === 'sell') {
        closing.delete(f.mint);
        if (f.status === 'filled' && engaged.has(f.mint)) {
          roundTrips += 1;
          engaged.delete(f.mint);
        }
        continue;
      }
      if (f.status === 'filled') {
        engaged.add(f.mint);
        if (!stakes.has(f.mint)) {
          const w = ledger.get(f.mint);
          stakes.set(f.mint, {
            openedSlot: f.slot,
            feesPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            devSoldAtOpen: w?.devSold ?? false,
          });
        }
      } else if (f.status === 'rejected') {
        engaged.delete(f.mint);
      }
    }
    for (const mint of [...closing]) if (!orderInFlight(state, mint)) closing.delete(mint);
    for (const mint of [...stakes.keys()]) {
      if (!state.positions.has(mint) && !closing.has(mint) && !orderInFlight(state, mint)) stakes.delete(mint);
    }

    const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

    // Exits first.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= replyCap) break;
      if (closing.has(mint)) continue;
      const t = stakes.get(mint);
      let mk = marks.get(mint);
      if (mk === undefined) {
        const cv = state.curves.get(mint);
        if (cv === undefined) continue;
        mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      }
      const value = liquidationValue(pos.token_amount, mk.vq, mk.vt) - tx;
      const basis = pos.cost_lamports + (t === undefined ? tx : t.feesPaid);
      if (t !== undefined && value > t.best) t.best = value;
      let exit = false;
      if (basis > 0n) {
        if (value * BPS >= basis * (BPS + PROFIT_TAKE_BPS)) exit = true;
        if (value * BPS <= basis * (BPS - DRAWDOWN_CUT_BPS)) exit = true;
        if (t !== undefined && t.best * BPS >= basis * (BPS + TRIGGER_TRAIL_BPS) && value * BPS <= t.best * (BPS - SLACK_TRAIL_BPS)) exit = true;
      }
      if (t !== undefined && state.slot - t.openedSlot >= LIFESPAN_SLOTS) exit = true;
      const w = ledger.get(mint);
      if (w !== undefined && EXIT_ON_DEV_SELL && w.devSold && (t === undefined || !t.devSoldAtOpen)) exit = true;
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      closing.add(mint);
      if (w !== undefined) w.retired = true;
    }

    // Entries: one small stake per coin, best candidates first, under a hard entry budget.
    const tier = entryTier();
    const slotSell = dumpMeasure(batch);
    let budgetLeft = ENTRY_ALLOWANCE > entriesSent ? ENTRY_ALLOWANCE - entriesSent : 0;
    let free = state.freeCashLamports() - tx * BigInt(orders.length);
    let open = state.committedPositionCount();
    for (const w of ledger.values()) {
      if (orders.length >= replyCap || budgetLeft <= 0) break;
      if (w.entered || w.retired) continue;
      if (state.slot - w.createSlot > MAX_COIN_AGE) {
        w.retired = true;
        continue;
      }
      if (open >= state.hello.caps.max_open_positions) break;
      if (firstTime !== null && nowTime - firstTime > (RUN_SECONDS * LATE_CUTOFF_PCT) / 100) break;
      const curve = state.curves.get(w.mint);
      if (curve === undefined || curve.complete) continue;
      if (!admissible(w, tier, slotSell, curve.real_quote_reserves)) continue;
      const maxBuy = state.maxBuyLamports(w.mint);
      const amount = TICKET_SIZE < maxBuy ? TICKET_SIZE : maxBuy;
      if (amount < 10_000_000n || free < amount + tx * TX_FEE_HEADROOM) continue;
      orders.push({ side: 'buy', mint: w.mint, quote_lamports: amount, max_slippage_bps: 3_000 });
      w.entered = true;
      entriesSent += 1;
      budgetLeft -= 1;
      free -= amount + tx * 2n;
      open += 1;
    }
    return orders;
  },
});