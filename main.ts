// Chase sprint bot: ignition entries, strict breadth gate, trailing exits.
//
// Design notes (each lever measured on the dev replay of this house
// template; add-on ladders and uncapped trailing both measured worse
// for this entry signal, so neither is used):
//   * Enter only fresh curves with broad, buy-dominated, still-accelerating
//     flow: at least a dozen distinct buyers in the last 150 slots, a
//     real reserve already past 3 SOL, and a price that has started
//     moving but is not yet vertical. Breadth is the gate that matters.
//   * Size at the per-reply cap up to a fixed ceiling, one entry per coin.
//   * Exit into strength at a fixed take-profit, trail a real peak, cut
//     losers late rather than early (tight stops shake out the winners
//     this signal finds), and leave on flow death or a time stop.
//   * A pacing rule drops to small probes when the round-trip count falls
//     behind the pace the 20-coin guardrail needs, so qualification does
//     not depend on finding 20 ignitions.
// Fully deterministic: decisions use only batch data.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const P = {
  maxBuySol: 0.45, // ceiling for one entry order
  minBuySol: 0.02,
  probeBuySol: 0.04,
  buySlippageBps: 1500,
  sellSlippageBps: 10000,
  takeProfit: 1.55, // immediate exit at this value/cost; 0 disables
  creatorVeto: 0,
  reenter: 0, // 1 = a mint may be entered again after a round trip // 1 = never enter after the creator has sold
  trailArm: 1.28, // trailing exit arms at this peak value/cost
  trailGiveback: 0.18, // exit this fraction below the peak once armed
  stopRatio: 0.65, // cut a loser at this value/cost
  dudSlots: 700, // time stop for a position that never worked
  dudRatio: 1.06,
  maxHoldSlots: 1600, // hard overstay cap
  flowDeadSlots: 200,
  entryMinAge: 40,
  entryMaxAge: 1500,
  entryStaleSlots: 75,
  minRealSol: 3.0,
  maxRealSol: 60,
  strongBuySol: 3.0, // buy flow in the last 150 slots
  strongBuyers: 12,
  strongBuySell: 2.4,
  strongBiggestShare: 0.45,
  strongRunupLo: 1.18,
  strongRunupHi: 3.2,
  strongAccel: 0.42, // last-150 buy share of last-450 buy flow
  probeBuySolFlow: 0.9,
  probeBuyers: 4,
  probeBuySell: 1.8,
  probeRunupLo: 1.08,
  probeRunupHi: 2.6,
  paceTrips: 26,
  paceSlots: 42000,
  entryCutoff: 49000, // elapsed slots after which no new entries
  exitCutoff: 50500, // elapsed slots after which everything exits
};

interface Bucket { slot: number; buy: number; sell: number; buyers: Set<string>; biggest: number }
interface Flow {
  bornSlot: number;
  firstPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  creator: string;
  creatorSold: boolean;
  buckets: Bucket[];
  decided: boolean;
}
interface Held { entrySlot: number; peakRatio: number; sold: boolean; lastAddSlot: number }

const flows = new Map<string, Flow>();
const held = new Map<string, Held>();
const roundTripped = new Set<string>();
let firstSlot = -1;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function bucketFor(f: Flow, slot: number): Bucket {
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

function solToLamports(sol: number): bigint {
  return BigInt(Math.round(sol * 1e9));
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    const orderCap = state.hello.caps.max_orders_per_batch;

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!flows.has(e.mint)) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          flows.set(e.mint, {
            bornSlot: e.slot, firstPrice: p, lastPrice: p, lastTradeSlot: e.slot,
            creator: e.creator, creatorSold: false, buckets: [], decided: false,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let f = flows.get(e.mint);
        if (!f) {
          f = {
            bornSlot: e.slot, firstPrice: 0, lastPrice: 0, lastTradeSlot: e.slot,
            creator: e.creator, creatorSold: false, buckets: [], decided: false,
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
          if (e.user === f.creator) f.creatorSold = true;
        }
      }
    }
    for (const fill of batch.fills) {
      if (fill.side === 'sell' && fill.status === 'filled') {
        roundTripped.add(fill.mint);
        if (P.reenter) { const ff = flows.get(fill.mint); if (ff) ff.decided = false; }
      }
    }
    if (flows.size > 4000) {
      for (const [mint, f] of flows) {
        if (batch.slot - f.lastTradeSlot > 3000 && !state.positions.has(mint)) flows.delete(mint);
        if (flows.size <= 3000) break;
      }
    }

    let free = state.freeCashLamports();

    // --- exits first, then add-ons on surviving winners
    for (const [mint, pos] of state.positions) {
      let h = held.get(mint);
      if (!h) { h = { entrySlot: batch.slot, peakRatio: 1, sold: false, lastAddSlot: batch.slot }; held.set(mint, h); }
      if (h.sold) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const mark = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const value = Number(pos.token_amount) * mark;
      const cost = Number(pos.cost_lamports);
      const ratio = cost > 0 ? value / cost : 1;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = batch.slot - h.entrySlot;
      const f = flows.get(mint);
      const recent = f ? windowFlow(f, batch.slot, 150) : { buy: 0, sell: 0, buyers: 0, biggest: 0 };
      const flowDead = batch.slot - (f?.lastTradeSlot ?? batch.slot) > P.flowDeadSlots;
      let exit = false;
      if (P.takeProfit > 0 && ratio >= P.takeProfit) exit = true;
      else if (h.peakRatio >= P.trailArm && ratio <= h.peakRatio * (1 - P.trailGiveback)) exit = true;
      else if (ratio <= P.stopRatio) exit = true;
      else if (age > P.dudSlots && ratio < P.dudRatio) exit = true;
      else if (age > P.maxHoldSlots) exit = true;
      else if (flowDead && age > 250) exit = true;
      else if (recent.sell > recent.buy * 2.2 && recent.sell > 0.8 && ratio < 1.12 && age > 120) exit = true;
      else if (elapsed > P.exitCutoff) exit = true;
      if (exit) {
        if (orders.length < orderCap) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlippageBps });
          h.sold = true;
          free -= tx;
        }
        continue;
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && held.get(mint)?.sold) held.delete(mint);
    }

    // --- fresh entries
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slots <= 0 || elapsed > P.entryCutoff) return orders;
    const paceTarget = Math.min(P.paceTrips, (elapsed / P.paceSlots) * P.paceTrips);
    const behindPace = roundTripped.size + state.committedPositionCount() < paceTarget - 2;

    type Cand = { mint: string; score: number; amount: bigint };
    const cands: Cand[] = [];
    for (const [mint, f] of flows) {
      if (f.decided || state.positions.has(mint) || (P.creatorVeto && f.creatorSold)) continue;
      const age = batch.slot - f.bornSlot;
      if (age < P.entryMinAge || age > P.entryMaxAge) continue;
      if (batch.slot - f.lastTradeSlot > P.entryStaleSlots) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (realSol < P.minRealSol || realSol > P.maxRealSol) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < solToLamports(P.minBuySol)) continue;
      const w150 = windowFlow(f, batch.slot, 150);
      const w450 = windowFlow(f, batch.slot, 450);
      const runup = f.firstPrice > 0 ? f.lastPrice / f.firstPrice : 1;
      const strong =
        w150.buy >= P.strongBuySol && w150.buyers >= P.strongBuyers &&
        w150.buy >= w150.sell * P.strongBuySell &&
        w150.biggest <= w150.buy * P.strongBiggestShare &&
        runup >= P.strongRunupLo && runup <= P.strongRunupHi &&
        w150.buy >= w450.buy * P.strongAccel;
      const probe =
        behindPace && w150.buy >= P.probeBuySolFlow && w150.buyers >= P.probeBuyers &&
        w150.buy >= w150.sell * P.probeBuySell &&
        runup >= P.probeRunupLo && runup <= P.probeRunupHi;
      if (!strong && !probe) continue;
      const score = w150.buy * Math.min(w150.buyers, 20) * (strong ? 1 : 0.3);
      let amount = cap < solToLamports(P.maxBuySol) ? cap : solToLamports(P.maxBuySol);
      if (!strong && amount > solToLamports(P.probeBuySol)) amount = solToLamports(P.probeBuySol);
      if (amount < solToLamports(P.minBuySol)) amount = solToLamports(P.minBuySol);
      cands.push({ mint, score, amount });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of cands) {
      if (slots <= 0 || orders.length >= orderCap) break;
      if (free < c.amount + tx) continue;
      const f = flows.get(c.mint);
      if (f) f.decided = true;
      held.set(c.mint, { entrySlot: batch.slot, peakRatio: 1, sold: false, lastAddSlot: batch.slot });
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.amount, max_slippage_bps: P.buySlippageBps });
      free -= c.amount + tx;
      slots--;
    }
    return orders;
  },
});
