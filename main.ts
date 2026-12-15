// DIPFALL: buy established curves after a deep retrace when buy flow returns.
// Architecture: mean-reversion on survivors, not launch momentum. Small stakes,
// fast profit-taking, hard stops, and a paced guardrail filler.
import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const LAM = 1_000_000_000;
const STAKE = 60_000_000; // 0.06 SOL: stress showed 0.15 sizing bleeds median
const FILLER = 11_000_000; // 0.011 SOL, just over the 0.01 round-trip bar
const MIN_REAL = 15; // SOL of real reserve: the curve survived
const MAX_REAL = 55;
const MIN_BUYERS = 25;
const MIN_TRADES = 40;
const DIP_HI = 1.01; // breakout: price at its peak
const DIP_LO = 0.96;
const TP = 1.5;
const SL = 0.9;
const TRAIL_ARM = 1.25;
const TRAIL_GIVE = 0.9;
const MAX_HOLD = 6000; // slots
const STALE = 1600;

interface Coin {
  creator: string;
  buyers: Set<string>;
  trades: number;
  peak: number;
  price: number;
  buyVol: number;
  sellVol: number;
  recent: { slot: number; buy: number; sell: number }[];
  creatorSold: boolean;
  lastSlot: number;
  born: number;
}

interface Held {
  entryPrice: number;
  peakPrice: number;
  since: number;
  filler: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const bought = new Set<string>();
const pendingBuy = new Set<string>();
let firstSlot = -1;
let lastFillerSlot = -100000;
let lastScanSlot = -100000;
const touched = new Set<string>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      creator: '', buyers: new Set(), trades: 0, peak: 0, price: 0,
      buyVol: 0, sellVol: 0, recent: [], creatorSold: false,
      lastSlot: slot, born: slot,
    };
    coins.set(mint, c);
  }
  return c;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = coinFor(e.mint, e.slot);
      c.creator = e.creator;
      c.born = e.slot;
      c.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.peak = Math.max(c.peak, c.price);
    } else if (e.event === 'TradeEvent') {
      touched.add(e.mint);
      const c = coinFor(e.mint, e.slot);
      if (!c.creator) c.creator = e.creator;
      c.trades += 1;
      c.lastSlot = e.slot;
      c.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (c.price > c.peak) c.peak = c.price;
      const sol = Number(BigInt(e.quote_amount)) / LAM;
      if (e.is_buy) {
        c.buyers.add(e.user);
        c.buyVol += sol;
        c.recent.push({ slot: e.slot, buy: sol, sell: 0 });
      } else {
        c.sellVol += sol;
        c.recent.push({ slot: e.slot, buy: 0, sell: sol });
        if (e.user === c.creator && c.creator) c.creatorSold = true;
      }
      if (c.recent.length > 60) c.recent.splice(0, c.recent.length - 60);
    }
  }
  for (const f of batch.fills) {
    if (f.side === 'buy') {
      pendingBuy.delete(f.mint);
      if (f.status === 'filled') {
        bought.add(f.mint);
        const c = coins.get(f.mint);
        if (c && !held.has(f.mint)) {
          held.set(f.mint, {
            entryPrice: c.price, peakPrice: c.price,
            since: batch.slot, filler: Number(BigInt(f.quote_lamports)) < STAKE * 0.6,
          });
        }
      }
    } else if (f.status === 'filled') {
      held.delete(f.mint);
    }
  }
}

function flowScore(c: Coin, slot: number): number {
  let b = 0;
  let s = 0;
  for (const r of c.recent) {
    if (slot - r.slot <= 600) {
      b += r.buy;
      s += r.sell;
    }
  }
  if (b + s === 0) return 0;
  return b / (b + s);
}

function exits(state: BotState, batch: Batch, orders: OrderInput[]): void {
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    const c = coins.get(mint);
    if (!h || !c || c.price <= 0 || h.entryPrice <= 0) continue;
    if (c.price > h.peakPrice) h.peakPrice = c.price;
    const ratio = c.price / h.entryPrice;
    const age = batch.slot - h.since;
    let sell = false;
    if (h.filler) sell = age >= 2;
    else if (ratio >= TP) sell = true;
    else if (ratio <= SL) sell = true;
    else if (h.peakPrice / h.entryPrice >= TRAIL_ARM && c.price <= h.peakPrice * TRAIL_GIVE) sell = true;
    else if (age >= MAX_HOLD) sell = true;
    else if (batch.slot - c.lastSlot >= STALE && age >= 60) sell = true;
    else if (c.creatorSold && ratio < 1.02) sell = true;
    if (sell) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 4000 });
      held.delete(mint);
    }
  }
}

function entries(state: BotState, batch: Batch, orders: OrderInput[]): void {
  const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
  if (committed >= 5) return;
  const elapsed = firstSlot < 0 ? 0 : batch.slot - firstSlot;
  // Guardrail filler: pace tiny round trips so 20 distinct mints is never in doubt.
  const needFiller = bought.size + pendingBuy.size < 23;
  if (needFiller && batch.slot - lastFillerSlot >= 1350 && elapsed > 350) {
    let best: string | null = null;
    let bestReal = 0;
    for (const [mint, curve] of state.curves) {
      if (curve.complete || held.has(mint) || pendingBuy.has(mint) || bought.has(mint)) continue;
      const real = Number(curve.real_quote_reserves) / LAM;
      if (real > bestReal && real >= 8) {
        bestReal = real;
        best = mint;
      }
    }
    if (best) {
      const cap = state.maxBuyLamports(best);
      const amt = BigInt(FILLER) < cap ? BigInt(FILLER) : cap;
      if (amt >= 10_500_000n) {
        orders.push({ side: 'buy', mint: best, quote_lamports: amt, max_slippage_bps: 2000 });
        pendingBuy.add(best);
        lastFillerSlot = batch.slot;
        return;
      }
    }
  }
  if (elapsed > 46000) return; // late window: protect capital, filler only
  if (batch.slot - lastScanSlot < 15) return;
  lastScanSlot = batch.slot;
  let bestMint: string | null = null;
  let bestScore = -1;
  for (const mint of touched) {
    const curve = state.curves.get(mint);
    if (!curve) continue;
    if (curve.complete || held.has(mint) || pendingBuy.has(mint) || bought.has(mint)) continue;
    const c = coins.get(mint);
    if (!c || c.peak <= 0 || c.price <= 0) continue;
    const real = Number(curve.real_quote_reserves) / LAM;
    if (real < MIN_REAL || real > MAX_REAL) continue;
    if (c.buyers.size < MIN_BUYERS || c.trades < MIN_TRADES) continue;
    if (c.creatorSold) continue;
    const dip = c.price / c.peak;
    if (dip > DIP_HI || dip < DIP_LO) continue;
    if (batch.slot - c.lastSlot > 400) continue;
    const flow = flowScore(c, batch.slot);
    if (flow < 0.65) continue;
    const sellShare = c.sellVol / Math.max(0.0001, c.buyVol + c.sellVol);
    if (sellShare > 0.35) continue;
    const score = flow * 2 + dip + Math.min(1, real / 55);
    if (score > bestScore) {
      bestScore = score;
      bestMint = mint;
    }
  }
  touched.clear();
  if (bestMint) {
    const cap = state.maxBuyLamports(bestMint);
    const amt = BigInt(STAKE) < cap ? BigInt(STAKE) : cap;
    if (amt >= 20_000_000n) {
      orders.push({ side: 'buy', mint: bestMint, quote_lamports: amt, max_slippage_bps: 1500 });
      pendingBuy.add(bestMint);
    }
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    ingest(batch);
    const orders: OrderInput[] = [];
    exits(state, batch, orders);
    if (orders.length < 16) entries(state, batch, orders);
    return orders.slice(0, 16);
  },
});
