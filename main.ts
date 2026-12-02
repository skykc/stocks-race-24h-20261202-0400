// stocks-race-24h-20261202-0400 — "Dip Ride" bot (written fresh from the spec).
//
// Idea: a mildly uptrending 24h tape rewards buying pullbacks and riding them
// with a trailing exit, not chasing breakouts and not sitting in cash. Each
// asset is traded independently:
//   ENTRY  — a dip (>= 30 bps below the 60-bar high) AND momentum turning up
//            again (5-bar return > 0). No trend filter: on this tape the
//            60-bar trend filter lagged and filtered out the winning entries.
//            Strongest 30-bar momentum first; 50% of equity per buy (the cap),
//            max 4 open positions.
//   EXIT   — take-profit at +100 bps; trailing stop 150 bps below the peak
//            since entry; hard stop -200 bps from the entry fill; time-stop:
//            still under water after 360 bars (~6h) -> sell. Exits are target
//            / reversal based, never a tight stop.
//   RE-ENTRY (G-BTC7) — after any exit on a symbol, a 15-bar cooldown before
//            that symbol can be bought again, and only on a fresh setup.
//   TAIL   — no new buys in the last 120 bars of the window.
// Costs: a full-size round trip pays ~42 bps, so entries only trigger on dips
// >= 30 bps and exits bank >= 100 bps of move (or the 150 bps trail).
// Deterministic: no clock, no environment, no randomness; every decision is a
// pure function of the bars seen so far.

import { runBars, type BarsState, type BuyInput, type SellInput, type Batch } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const MAX_SLIPPAGE_BPS = 300;
const MIN_HISTORY = 60; // bars of closes before any entry
const DIP_BPS = 30; // pullback from the 60-bar high that defines a dip
const TRAIL_BPS = 150; // trailing stop from the peak since entry
const TP_BPS = 100; // take-profit: bank the move once the gain reaches this
const HARD_STOP_BPS = 200; // hard stop below the entry fill
const TIME_STOP_BARS = 360; // sell if still underwater after ~6h
const COOLDOWN_BARS = 15; // no re-entry on a symbol this soon after an exit
const NO_NEW_BUY_BARS = 120; // no new buys in the last 2h of the window
const TOTAL_BARS = 1440; // scored window length (1m bars, 24h)
const POSITION_PCT = 50; // % of equity per buy (the 50% cap)

interface Pos {
  entryPrice: number; // fill price, raw units at the symbol price_scale
  peak: number; // highest close since entry, raw units
  entrySeq: number; // fill bar seq
}

const closes = new Map<string, number[]>();
const live = new Map<string, Pos>();
const cooldownUntil = new Map<string, number>();

function bpsMove(from: number, to: number): number {
  return ((to - from) / from) * 10_000;
}

function highOf(hist: number[], n: number): number {
  let h = -Infinity;
  const start = Math.max(0, hist.length - n);
  for (let i = start; i < hist.length; i++) if (hist[i] > h) h = hist[i];
  return h;
}

function retBps(hist: number[], n: number): number {
  if (hist.length <= n) return 0;
  const now = hist[hist.length - 1];
  const then = hist[hist.length - 1 - n];
  return bpsMove(then, now);
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const orders: (BuyInput | SellInput)[] = [];

    // Fold fills first: entries lock in at their fill price, exits clear state.
    // A rejected buy clears its placeholder so the symbol can be tried again.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'rejected') {
        const p = live.get(f.symbol);
        if (p !== undefined && p.entrySeq === state.seq - 1) live.delete(f.symbol);
        continue;
      }
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const p = Number(f.price);
        live.set(f.symbol, { entryPrice: p, peak: p, entrySeq: f.fill_bar });
      } else {
        live.delete(f.symbol);
        cooldownUntil.set(f.symbol, state.seq + COOLDOWN_BARS);
      }
    }
    // Drop stale placeholders (buy decided but never filled and not rejected).
    for (const [symbol, pos] of [...live.entries()]) {
      if (pos.entrySeq < state.seq - 1 && !state.positions.has(symbol)) live.delete(symbol);
    }

    // Fold the new closes (kept to the last 400 bars per symbol).
    for (const b of batch.bars) {
      const c = Number(b.c);
      let hist = closes.get(b.symbol);
      if (hist === undefined) {
        hist = [];
        closes.set(b.symbol, hist);
      }
      hist.push(c);
      if (hist.length > 400) hist.splice(0, hist.length - 400);
    }

    if (state.warmingUp) return [];
    // seq counts warm-up batches too; the scored window is TOTAL_BARS after them.
    const barsLeft = state.warmupBars + TOTAL_BARS - state.seq;
    const canBuy = barsLeft > NO_NEW_BUY_BARS;

    // ---- exits (checked before entries so freed cash is visible next bar) ----
    for (const [symbol, pos] of [...live.entries()]) {
      const close = state.close(symbol);
      if (close === null) continue;
      const c = Number(close);
      if (c > pos.peak) pos.peak = c;
      const gainBps = bpsMove(pos.entryPrice, c);
      const trailHit = bpsMove(pos.peak, c) <= -TRAIL_BPS;
      const tpHit = gainBps >= TP_BPS;
      const stopHit = gainBps <= -HARD_STOP_BPS;
      const timeHit = state.seq - pos.entrySeq >= TIME_STOP_BARS && gainBps < 0;
      if (!trailHit && !tpHit && !stopHit && !timeHit) continue;
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty === 0n) {
        live.delete(symbol);
        continue;
      }
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      // Mark exit now (fill confirms next bar); prevents a same-bar re-buy.
      live.delete(symbol);
      cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
    }

    // ---- entries ----
    if (canBuy) {
      const openCount = state.positions.size;
      const slots = Math.min(4 - openCount, 4);
      if (slots > 0 && state.cash > 0n) {
        // Rank qualifying symbols by 30-bar momentum, strongest first.
        const candidates: { symbol: string; mom: number }[] = [];
        for (const symbol of SYMBOLS) {
          if (live.has(symbol) || state.positions.has(symbol)) continue;
          if ((cooldownUntil.get(symbol) ?? -1) > state.seq) continue;
          const hist = closes.get(symbol);
          const close = state.close(symbol);
          if (hist === undefined || hist.length < MIN_HISTORY || close === null) continue;
          const c = Number(close);
          const dip = bpsMove(highOf(hist, 60), c);
          if (dip > -DIP_BPS) continue; // must be >= 30 bps off the 60-bar high
          if (retBps(hist, 5) <= 0) continue; // momentum turning up again
          candidates.push({ symbol, mom: retBps(hist, 30) });
        }
        candidates.sort((a, b) => b.mom - a.mom);
        let cashLeft = state.cash;
        for (const cand of candidates.slice(0, slots)) {
          if (orders.length >= 16) break;
          const slice = (state.equity * BigInt(POSITION_PCT)) / 100n;
          const room = state.weightRoom(cand.symbol);
          let size = slice < room ? slice : room;
          if (size > cashLeft) size = cashLeft;
          if (size < BigInt(state.hello.fees.min_notional_quote_units)) continue;
          if (size <= 0n) continue;
          orders.push({ side: 'buy', symbol: cand.symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashLeft -= size;
          // Prevent a second buy of the same symbol this bar.
          live.set(cand.symbol, { entryPrice: Number(state.close(cand.symbol)!), peak: Number(state.close(cand.symbol)!), entrySeq: state.seq });
        }
      }
    }

    return orders;
  },
});
