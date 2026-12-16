// Dec 16 sprint bot: capped momentum entries on fresh pump.fun curves.
//
// Idea: most new curves die, a few ignite. Fees are ~1.25% a side plus a
// fixed tx fee, and a buy may spend at most 1% of a curve's real SOL
// reserve, so the only trades worth taking are ones where broad, fast,
// still-accelerating buy flow says the curve is mid-ignition, sized as
// large as the cap allows, and exited mechanically: take strength,
// trail a real peak, cut a loser, and never overstay. A pacing rule
// loosens entries into small probes if the round-trip count falls
// behind the pace the guardrails need, so qualification never depends
// on luck. Fully deterministic: decisions use only batch data.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const MIN_BUY = SOL / 50n; // 0.02 SOL floor for a real position
const PROBE_BUY = SOL / 50n; // pacing probes also clear the 0.01 round-trip bar
const MAX_BUY = (SOL * 45n) / 100n; // 0.45 SOL ceiling per entry
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 10000;

interface Flow {
  bornSlot: number;
  firstPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  // Rolling buckets of 25 slots, newest last: [buySol, sellSol, buyers]
  buckets: { slot: number; buy: number; sell: number; buyers: Set<string>; biggest: number }[];
  creator: string;
  decided: boolean;
}

interface Held {
  entrySlot: number;
  peakValue: number; // best mark-to-curve value / cost seen
  sold: boolean;
}

const flows = new Map<string, Flow>();
const held = new Map<string, Held>();
const roundTripped = new Set<string>();
let firstSlot = -1;
let ordersSent = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function bucketFor(f: Flow, slot: number) {
  const key = Math.floor(slot / 25) * 25;
  let b = f.buckets[f.buckets.length - 1];
  if (!b || b.slot !== key) {
    b = { slot: key, buy: 0, sell: 0, buyers: new Set(), biggest: 0 };
    f.buckets.push(b);
    while (f.buckets.length > 24) f.buckets.shift();
  }
  return b;
}

function windowFlow(f: Flow, nowSlot: number, span: number) {
  let buy = 0, sell = 0, biggest = 0;
  const buyers = new Set<string>();
  for (const b of f.buckets) {
    if (b.slot < nowSlot - span) continue;
    buy += b.buy; sell += b.sell;
    if (b.biggest > biggest) biggest = b.biggest;
    for (const u of b.buyers) buyers.add(u);
  }
  return { buy, sell, buyers: buyers.size, biggest };
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();

    // --- fold events into flow trackers
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!flows.has(e.mint)) {
          flows.set(e.mint, {
            bornSlot: e.slot,
            firstPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            lastPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            lastTradeSlot: e.slot,
            buckets: [],
            creator: e.creator,
            decided: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let f = flows.get(e.mint);
        if (!f) {
          f = {
            bornSlot: e.slot, firstPrice: 0, lastPrice: 0, lastTradeSlot: e.slot,
            buckets: [], creator: e.creator, decided: false,
          };
          flows.set(e.mint, f);
        }
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (f.firstPrice === 0) f.firstPrice = p;
        f.lastPrice = p;
        f.lastTradeSlot = e.slot;
        const sol = Number(BigInt(e.sol_amount)) / 1e9;
        const b = bucketFor(f, e.slot);
        if (e.is_buy) {
          b.buy += sol;
          b.buyers.add(e.user);
          if (sol > b.biggest) b.biggest = sol;
        } else {
          b.sell += sol;
        }
      }
    }
    for (const fill of batch.fills) {
      if (fill.side === 'sell' && fill.status === 'filled') roundTripped.add(fill.mint);
    }
    // prune stale trackers to bound memory
    if (flows.size > 4000) {
      for (const [mint, f] of flows) {
        if (batch.slot - f.lastTradeSlot > 3000 && !state.positions.has(mint)) flows.delete(mint);
        if (flows.size <= 3000) break;
      }
    }

    // --- exits first: they free slots and lock in flow
    let free = state.freeCashLamports();
    for (const [mint, pos] of state.positions) {
      let h = held.get(mint);
      if (!h) { h = { entrySlot: batch.slot, peakValue: 1, sold: false }; held.set(mint, h); }
      if (h.sold) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const mark = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const value = Number(pos.token_amount) * mark; // lamports, pre-impact estimate
      const cost = Number(pos.cost_lamports);
      const ratio = cost > 0 ? value / cost : 1;
      if (ratio > h.peakValue) h.peakValue = ratio;
      const age = batch.slot - h.entrySlot;
      const f = flows.get(mint);
      const recent = f ? windowFlow(f, batch.slot, 150) : { buy: 0, sell: 0, buyers: 0, biggest: 0 };
      const flowDead = batch.slot - (f?.lastTradeSlot ?? batch.slot) > 200;
      let exit = false;
      if (ratio >= 1.5) exit = true; // take strength: ignition peaks round-trip fast
      else if (h.peakValue >= 1.28 && ratio <= h.peakValue * 0.82) exit = true; // trail a real peak
      else if (ratio <= 0.78) exit = true; // cut the loser (tighter stops shake out winners)
      else if (age > 700 && ratio < 1.06) exit = true; // time stop on a dud
      else if (age > 1600) exit = true; // hard overstay cap
      else if (flowDead && age > 250) exit = true; // nobody is coming
      else if (recent.sell > recent.buy * 2.2 && recent.sell > 0.8 && ratio < 1.12 && age > 120) exit = true;
      else if (elapsed > 50500) exit = true; // do not ride into the flatten
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        h.sold = true;
        free -= tx;
        ordersSent++;
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && held.get(mint)?.sold) held.delete(mint);
    }

    // --- entries
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slots <= 0 || elapsed > 49000) return orders;
    // Pacing: aim to have ~26 round trips banked well before the end.
    const paceTarget = Math.min(26, (elapsed / 42000) * 26);
    const behindPace = roundTripped.size + state.committedPositionCount() < paceTarget - 2;

    type Cand = { mint: string; score: number; amount: bigint };
    const cands: Cand[] = [];
    for (const [mint, f] of flows) {
      if (f.decided || state.positions.has(mint)) continue;
      const age = batch.slot - f.bornSlot;
      if (age < 40 || age > 1500) continue;
      if (batch.slot - f.lastTradeSlot > 75) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (realSol < 1.2 || realSol > 60) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY) continue;
      const w150 = windowFlow(f, batch.slot, 150);
      const w450 = windowFlow(f, batch.slot, 450);
      const runup = f.firstPrice > 0 ? f.lastPrice / f.firstPrice : 1;
      // Ignition signature: heavy recent buying, broad participation,
      // buys dominating sells, price already moving but not vertical.
      const strong =
        w150.buy >= 3.0 && w150.buyers >= 9 && w150.buy >= w150.sell * 2.4 &&
        w150.biggest <= w150.buy * 0.45 && runup >= 1.18 && runup <= 3.2 &&
        w150.buy >= w450.buy * 0.42;
      const probe =
        behindPace && w150.buy >= 0.9 && w150.buyers >= 4 &&
        w150.buy >= w150.sell * 1.8 && runup >= 1.08 && runup <= 2.6;
      if (!strong && !probe) continue;
      const score = w150.buy * Math.min(w150.buyers, 20) * (strong ? 1 : 0.3);
      let amount = cap < MAX_BUY ? cap : MAX_BUY;
      if (!strong && amount > PROBE_BUY * 2n) amount = PROBE_BUY * 2n;
      if (amount < MIN_BUY) amount = MIN_BUY;
      cands.push({ mint, score, amount });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of cands) {
      if (slots <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (free < c.amount + tx) continue;
      const f = flows.get(c.mint);
      if (f) f.decided = true;
      held.set(c.mint, { entrySlot: batch.slot, peakValue: 1, sold: false });
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= c.amount + tx;
      slots--;
      ordersSent++;
    }
    return orders;
  },
});
