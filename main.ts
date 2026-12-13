// Quiet-drift micro round-trip bot for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Studying the kit's dev tape shows every directional entry pays the 95+30 bps curve fee twice
// plus a 2-slot latency of adverse drift, so the edge is not in being right more often — it is in
// paying as little as possible for the guardrail (20 coins with a round trip of >= 0.01 SOL) while
// keeping each ticket small and giving each one a lottery-shaped payoff. The bot therefore:
//   - buys one small fixed stake (STAKE_LAMPORTS, just over the 0.01 SOL round-trip floor) per coin,
//     once, only on coins that pass a quality filter (young but established: several distinct
//     buyers, several trades, creator has not sold, real SOL reserve inside a sane window),
//   - prefers quiet slots (little selling in the decision slot) so the fill does not land on a dump,
//   - relaxes the filter stepwise when the round-trip pace lags its prorated target, so the
//     guardrail is met with margin on shorter windows,
//   - exits at TAKE_PROFIT_BPS over cost, cuts at STOP_LOSS_BPS under cost, trails once armed,
//     leaves when the creator sells, and never holds past MAX_HOLD_SLOTS.
//
// All numbers are read from hello.caps (open positions, orders per batch, per-reply size cap), so
// the bot never assumes a cap the house could change. Pure function of the batches it is fed:
// no clock, no randomness, no I/O.

import { BPS, runBot, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

const STAKE_LAMPORTS = 14_000_000n;    // 0.014 SOL: above the 0.01 SOL round-trip floor, tiny bleed
const MAX_AGE_SLOTS = 400;             // no first entry past this age
const MIN_TRADES = 5;                  // established tape before entry
const MIN_BUYERS = 3;                  // distinct non-creator buyers seen
const MIN_REAL_SOL = 2_000_000_000n;   // entry reserve window (lamports)
const MAX_REAL_SOL = 40_000_000_000n;
const QUIET_SELL_LAMPORTS = 800_000_000n;  // slot selling above this = buying into a dump
const RELAX_SELL_LAMPORTS = 4_000_000_000n;
const RT_TARGET = 30;                  // round trips the pacing wants over the window
const ENTRY_BUDGET = 40;               // hard cap on entries: every ticket pays the spread, so buy few
const WINDOW_SECONDS = 21_600;         // the 6-hour window
const STOP_ENTERING_PCT = 90;          // no new entries past this share of the window
const TAKE_PROFIT_BPS = 2_500n;        // +25%
const STOP_LOSS_BPS = 1_000n;          // -10%
const TRAIL_ARM_BPS = 1_500n;          // arm the trail at +15%
const TRAIL_GIVE_BPS = 900n;           // exit on a 9% give-back from the best mark
const MAX_HOLD_SLOTS = 150;
const EXIT_ON_DEV_SELL = true;
const TX_FEE_HEADROOM = 4n;

// ---------------------------------------------------------------- bookkeeping

interface Watched {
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

interface Ticket {
  openedSlot: number;
  feesPaid: bigint;
  best: bigint;
  devSoldAtOpen: boolean;
}

const watched = new Map<Pubkey, Watched>();
const tickets = new Map<Pubkey, Ticket>();
const selling = new Set<Pubkey>();
const openMints = new Set<Pubkey>();
let roundTrips = 0;
let firstTime: number | null = null;
let nowTime = 0;

const CURVE_FEE_BPS = 125n;            // protocol 95 + creator 30, as the tape reports

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const out = (tokens * vq) / (vt + tokens);
  return out - (out * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

function foldEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      watched.set(e.mint, {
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
      const w = watched.get(e.mint);
      if (w === undefined) continue;
      w.trades += 1;
      w.lastSlot = e.slot;
      if (e.user === w.creator) {
        if (!e.is_buy) w.devSold = true;
      } else if (e.is_buy) {
        w.buyers.add(e.user);
      }
    } else {
      const w = watched.get(e.mint);
      if (w !== undefined) {
        w.complete = true;
        w.retired = true;
      }
    }
  }
}

/** Slot selling volume (lamports) of the decision slot. */
function slotSellLamports(batch: Batch): bigint {
  let sold = 0n;
  for (const e of batch.events) {
    if (e.event === 'TradeEvent' && !e.is_buy) sold += BigInt(e.sol_amount);
  }
  return sold;
}

function hasPendingOrder(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint) return true;
  return false;
}

/** 0 = full quality filter; 1 = ignore the quiet-slot rule; 2 = also widen the buyer floor. */
function qualityTier(): 0 | 1 | 2 {
  if (firstTime === null) return 2;
  const elapsed = Math.max(1, Math.min(WINDOW_SECONDS, nowTime - firstTime));
  const due = (RT_TARGET * elapsed) / WINDOW_SECONDS;
  if (roundTrips >= due) return 0;
  if (roundTrips * 3 >= due) return 1;
  return 2;
}

function passesQuality(w: Watched, tier: 0 | 1 | 2, slotSell: bigint, rq: bigint): boolean {
  if (w.retired || w.complete || w.devSold) return false;
  if (w.trades < MIN_TRADES) return false;
  if (w.buyers.size < (tier === 2 ? 2 : MIN_BUYERS)) return false;
  if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) return false;
  if (slotSell > 8_000_000_000n) return false;
  if (tier === 0 && slotSell > QUIET_SELL_LAMPORTS) return false;
  if (tier === 1 && slotSell > RELAX_SELL_LAMPORTS) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    foldEvents(batch);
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
        tickets.delete(f.mint);
        selling.delete(f.mint);
        continue;
      }
      if (f.side === 'sell') {
        selling.delete(f.mint);
        if (f.status === 'filled' && openMints.has(f.mint)) {
          roundTrips += 1;
          openMints.delete(f.mint);
        }
        continue;
      }
      if (f.status === 'filled') {
        openMints.add(f.mint);
        if (!tickets.has(f.mint)) {
          const w = watched.get(f.mint);
          tickets.set(f.mint, {
            openedSlot: f.slot,
            feesPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            devSoldAtOpen: w?.devSold ?? false,
          });
        }
      } else if (f.status === 'rejected') {
        openMints.delete(f.mint);
      }
    }
    for (const mint of [...selling]) if (!hasPendingOrder(state, mint)) selling.delete(mint);
    for (const mint of [...tickets.keys()]) {
      if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingOrder(state, mint)) tickets.delete(mint);
    }

    const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

    // Exits first.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= replyCap) break;
      if (selling.has(mint)) continue;
      const t = tickets.get(mint);
      let mk = marks.get(mint);
      if (mk === undefined) {
        const cv = state.curves.get(mint);
        if (cv === undefined) continue;
        mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      }
      const value = sellProceeds(pos.token_amount, mk.vq, mk.vt) - tx;
      const basis = pos.cost_lamports + (t === undefined ? tx : t.feesPaid);
      if (t !== undefined && value > t.best) t.best = value;
      let exit = false;
      if (basis > 0n) {
        if (value * BPS >= basis * (BPS + TAKE_PROFIT_BPS)) exit = true;
        if (value * BPS <= basis * (BPS - STOP_LOSS_BPS)) exit = true;
        if (t !== undefined && t.best * BPS >= basis * (BPS + TRAIL_ARM_BPS) && value * BPS <= t.best * (BPS - TRAIL_GIVE_BPS)) exit = true;
      }
      if (t !== undefined && state.slot - t.openedSlot >= MAX_HOLD_SLOTS) exit = true;
      const w = watched.get(mint);
      if (w !== undefined && EXIT_ON_DEV_SELL && w.devSold && (t === undefined || !t.devSoldAtOpen)) exit = true;
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      selling.add(mint);
      if (w !== undefined) w.retired = true;
    }

    // Entries: one small stake per coin, best candidates first, under a hard entry budget.
    const tier = qualityTier();
    const slotSell = slotSellLamports(batch);
    let entries = 0;
    for (const p of state.pending.values()) if (p.order.side === 'buy') entries += 1;
    const used = openMints.size + entries;
    let budgetLeft = ENTRY_BUDGET > used ? ENTRY_BUDGET - used : 0;
    let free = state.freeCashLamports() - tx * BigInt(orders.length);
    let open = state.committedPositionCount();
    for (const w of watched.values()) {
      if (orders.length >= replyCap || budgetLeft <= 0) break;
      if (w.entered || w.retired) continue;
      if (state.slot - w.createSlot > MAX_AGE_SLOTS) {
        w.retired = true;
        continue;
      }
      if (open >= state.hello.caps.max_open_positions) break;
      if (firstTime !== null && nowTime - firstTime > (WINDOW_SECONDS * STOP_ENTERING_PCT) / 100) break;
      const curve = state.curves.get(w.mint);
      if (curve === undefined || curve.complete) continue;
      if (!passesQuality(w, tier, slotSell, curve.real_quote_reserves)) continue;
      const maxBuy = state.maxBuyLamports(w.mint);
      const amount = STAKE_LAMPORTS < maxBuy ? STAKE_LAMPORTS : maxBuy;
      if (amount < 10_000_000n || free < amount + tx * TX_FEE_HEADROOM) continue;
      orders.push({ side: 'buy', mint: w.mint, quote_lamports: amount, max_slippage_bps: 3_000 });
      w.entered = true;
      budgetLeft -= 1;
      free -= amount + tx * 2n;
      open += 1;
    }
    return orders;
  },
});
