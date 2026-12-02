// xStocks race bot: patient 4-hour breakout rider with a small snap-back sleeve.
//
// The replay charges about 42 bps for a full-size round trip, while a typical
// one-minute move is only a few bps, so this bot trades rarely and only for
// moves big enough to pay for themselves. It runs two independent sleeves,
// never more than one of them in the same symbol at the same time:
//
//   Core sleeve (the money-maker): each asset is bought with a quarter of
//   equity when its close breaks above the highest close of the previous 240
//   minutes (a 4-hour high), at most twice per asset per window. The position
//   is then worked off a ladder: a third is sold at +1.25% over the entry
//   close, half of what is left at +2.50%, and the rest rides a trailing stop
//   1.50% below the highest close since entry. A hard stop sells everything
//   at -1.50% below the entry close. No new core entry is opened in the last
//   60 bars of the window, where a fresh position would have no time to earn
//   its round-trip cost before the final flattening.
//
//   Snap-back sleeve (the trade-count sleeve): when the bot holds nothing in
//   an asset and that asset has fallen more than 1.00% over the last 30
//   minutes, it buys a small 5% slice, then sells it whole at a +0.80%
//   recovery or a -0.60% stop. The slices are small on purpose: they exist
//   to keep the bot trading through choppy stretches, and a bad snap costs
//   only a few cents.
//
// Everything is compared with exact bigint arithmetic (cross-multiplied, so
// no division ever rounds a signal), the order of symbols follows hello, and
// nothing reads the clock, the environment, or any randomness: two runs on
// the same bars produce the same orders.
//
//   node /bot/main.ts  (grader runs this with the repo mounted at /bot)

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

/** A window is 1,440 one-minute bars; no new entry in the last 60 of them. */
const WINDOW_BARS = 1440;
const NO_ENTRY_LAST_BARS = 60;
/** Core entry: close above the highest close of the previous N minutes. */
const BREAKOUT_LOOKBACK = 240;
/** Core size: a quarter of equity per asset (the cap is half). */
const CORE_SIZE_BPS = 2500;
/** Core exit ladder, in bps over the entry close. */
const TAKE_1_BPS = 125;
const TAKE_2_BPS = 250;
/** Core trailing stop below the peak since entry, and hard stop below entry. */
const TRAIL_BPS = 150;
const HARD_STOP_BPS = 150;
/** At most this many core entries per asset per window. */
const MAX_CORE_ENTRIES = 2;
/** Snap-back sleeve: dip over this many minutes, size, take and stop. */
const SNAP_LOOKBACK = 30;
const SNAP_DIP_BPS = 100;
const SNAP_SIZE_BPS = 500;
const SNAP_TAKE_BPS = 80;
const SNAP_STOP_BPS = 60;
/** Orders may fill up to this far from the latest close (wide open). */
const MAX_SLIPPAGE_BPS = 10_000;

const BPS = 10_000n;

/** True when a * 10_000 >= b * (10_000 + bps): a is at least bps above b. */
function upBy(a: bigint, b: bigint, bps: number): boolean {
  return a * BPS >= b * (BPS + BigInt(bps));
}

/** True when a * 10_000 <= b * (10_000 - bps): a is at least bps below b. */
function downBy(a: bigint, b: bigint, bps: number): boolean {
  return a * BPS <= b * (BPS - BigInt(bps));
}

/** One symbol's per-window state. Only one sleeve holds a symbol at a time. */
interface SymState {
  /** Closes by seq (null where the asset had no bar that minute). */
  closes: (bigint | null)[];
  /** Core sleeve: entry close, peak close since entry, ladder stage, entries used. */
  coreEntry: bigint | null;
  corePeak: bigint | null;
  coreStage: number;
  coreEntries: number;
  /** Snap-back sleeve: entry close while a snap position is held. */
  snapEntry: bigint | null;
}

const syms = new Map<string, SymState>();

function symState(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = { closes: [], coreEntry: null, corePeak: null, coreStage: 0, coreEntries: 0, snapEntry: null };
    syms.set(symbol, s);
  }
  return s;
}

/** The highest of the last `n` defined closes before the current bar. */
function highestBefore(s: SymState, n: number): bigint | null {
  let best: bigint | null = null;
  let seen = 0;
  for (let i = s.closes.length - 2; i >= 0 && seen < n; i--) {
    const c = s.closes[i];
    if (c === null || c === undefined) continue;
    seen++;
    if (best === null || c > best) best = c;
  }
  return seen >= n ? best : null;
}

/** The defined close `n` bars before the current bar, or null. */
function closeNBack(s: SymState, n: number): bigint | null {
  let seen = 0;
  for (let i = s.closes.length - 2; i >= 0; i--) {
    const c = s.closes[i];
    if (c === null || c === undefined) continue;
    seen++;
    if (seen === n) return c;
  }
  return null;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    // The buys of one reply may together spend at most the cash held when
    // deciding, so track what is left as orders are added.
    let cashLeft = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    // Scored bars so far (warm-up batches, if any, do not count and cannot trade).
    const scored = state.seq - state.warmupBars;
    const canEnter = !state.warmingUp && scored < WINDOW_BARS - NO_ENTRY_LAST_BARS;

    for (const { symbol } of state.hello.symbols) {
      const s = symState(symbol);
      const bar = batch.bars.find((b) => b.symbol === symbol);
      s.closes.push(bar === undefined ? null : BigInt(bar.c));
      if (bar === undefined) continue;
      const close = BigInt(bar.c);
      const held = state.positions.get(symbol);
      const qty = held === undefined ? 0n : held.qty;
      const hasPosition = qty > 0n;

      // --- snap-back sleeve: exit first, then it owns the symbol ---
      if (s.snapEntry !== null) {
        const entry = s.snapEntry;
        if (upBy(close, entry, SNAP_TAKE_BPS) || downBy(close, entry, SNAP_STOP_BPS)) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.snapEntry = null;
        }
        continue;
      }

      // --- core sleeve: work a held position ---
      if (hasPosition && s.coreEntry !== null) {
        const entry = s.coreEntry;
        if (close > s.corePeak!) s.corePeak = close;
        const peak = s.corePeak!;
        if (downBy(close, entry, HARD_STOP_BPS)) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.coreEntry = null;
          s.corePeak = null;
          s.coreStage = 0;
        } else if (s.coreStage === 2 && upBy(close, entry, TAKE_1_BPS)) {
          const sellQty = qty / 3n;
          if (sellQty > 0n && state.value(symbol, sellQty, close) >= minNotional) {
            orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
          s.coreStage = 3;
        } else if (s.coreStage === 3 && upBy(close, entry, TAKE_2_BPS)) {
          const sellQty = qty / 2n;
          if (sellQty > 0n && state.value(symbol, sellQty, close) >= minNotional) {
            orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
          s.coreStage = 4;
        } else if (downBy(close, peak, TRAIL_BPS)) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.coreEntry = null;
          s.corePeak = null;
          s.coreStage = 0;
        }
        continue;
      }

      // --- no position: look for an entry ---
      if (!canEnter || hasPosition) continue;

      // Snap-back first: a sharp 30-minute dip is the cheaper, quicker trade.
      const then = closeNBack(s, SNAP_LOOKBACK);
      if (then !== null && downBy(close, then, SNAP_DIP_BPS)) {
        const notional = (state.equity * BigInt(SNAP_SIZE_BPS)) / BPS;
        const capped = notional < state.weightRoom(symbol) ? notional : state.weightRoom(symbol);
        const spend = capped < cashLeft ? capped : cashLeft;
        if (spend >= minNotional) {
          orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashLeft -= spend;
          s.snapEntry = close;
        }
        continue;
      }

      // Core breakout: close above the 240-minute high.
      const high = highestBefore(s, BREAKOUT_LOOKBACK);
      if (high !== null && close > high && s.coreEntries < MAX_CORE_ENTRIES) {
        const notional = (state.equity * BigInt(CORE_SIZE_BPS)) / BPS;
        const capped = notional < state.weightRoom(symbol) ? notional : state.weightRoom(symbol);
        const spend = capped < cashLeft ? capped : cashLeft;
        if (spend >= minNotional) {
          orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashLeft -= spend;
          s.coreEntry = close;
          s.corePeak = close;
          s.coreStage = 2;
          s.coreEntries++;
        }
      }
    }
    return orders;
  },
});
