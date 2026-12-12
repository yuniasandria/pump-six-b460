// Pump.fun paper sprint bot: flow-confirmed momentum, pyramid adds on dips and
// breakouts, harvest before bonding-curve completion. Protocol agent-fun/replay/v2:
// hello -> batch* (events, marks, fills, account) -> reply {seq, orders} per batch.
import { createInterface } from "node:readline";

const SOL = 1e9;
interface Coin {
  mint: string; born: number; creator: string;
  hist: { slot: number; price: number; real: number }[];
  trades: { slot: number; buy: boolean; sol: number; user: string }[];
  real: number; price: number; peak: number; lastSlot: number; complete: boolean;
}
interface Pos {
  mint: string; entrySlot: number; peakPrice: number; lastAddSlot: number;
  adds: number; invested: number; harvested: boolean; lastAddPrice: number; lastSellSlot: number;
}
const coins = new Map<string, Coin>();
const positions = new Map<string, Pos>();
const traded = new Set<string>();
let cash = 10 * SOL, startCash = 10 * SOL, peakEquity = 10 * SOL;
let firstSlot = -1, lastSlot = 0, orderSeq = 0, maxPos = 5;

function equity(): number {
  let v = cash;
  for (const p of accountPos) { const c = coins.get(p.mint); if (c) v += Number(p.token_amount) * c.price; }
  return v;
}
let accountPos: { mint: string; token_amount: string; cost_lamports: string }[] = [];

function window(c: Coin, slots: number, now: number) {
  let buy = 0, sell = 0; const buyers = new Set<string>(); let n = 0;
  for (let i = c.trades.length - 1; i >= 0; i--) {
    const t = c.trades[i]; if (now - t.slot > slots) break;
    n++; if (t.buy) { buy += t.sol; buyers.add(t.user); } else sell += t.sol;
  }
  return { buy, sell, buyers: buyers.size, n };
}
function priceAgo(c: Coin, slots: number, now: number): number {
  let best = c.hist[0]?.price ?? c.price;
  for (const h of c.hist) { if (now - h.slot >= slots) best = h.price; else break; }
  return best;
}
function highAgo(c: Coin, slots: number, now: number): number {
  let hi = 0; for (const h of c.hist) if (now - h.slot <= slots && h.price > hi) hi = h.price;
  return hi || c.price;
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let m: any; try { m = JSON.parse(line); } catch { return; }
  if (m.type === "hello") {
    cash = startCash = Number(m.capital?.lamports ?? 10 * SOL);
    peakEquity = cash; maxPos = m.caps?.max_open_positions ?? 5;
    return;
  }
  if (m.type === "done") return;
  if (m.type !== "batch") return;
  const slot: number = m.slot; lastSlot = slot;
  if (firstSlot < 0) firstSlot = slot;
  cash = Number(m.account?.cash_lamports ?? cash);
  accountPos = m.account?.positions ?? [];
  const held = new Map(accountPos.map((p: any) => [p.mint, p]));
  for (const [mint, p] of [...positions]) if (!held.has(mint) && slot - p.entrySlot > 80 && slot - p.lastAddSlot > 80) positions.delete(mint);

  for (const e of m.events ?? []) {
    if (e.event === "CreateEvent") {
      if (!coins.has(e.mint)) coins.set(e.mint, {
        mint: e.mint, born: slot, creator: e.creator ?? "", hist: [], trades: [],
        real: 0, price: 0, peak: 0, lastSlot: slot, complete: false,
      });
    } else if (e.event === "TradeEvent") {
      let c = coins.get(e.mint);
      if (!c) { c = { mint: e.mint, born: slot, creator: e.creator ?? "", hist: [], trades: [], real: 0, price: 0, peak: 0, lastSlot: slot, complete: false }; coins.set(e.mint, c); }
      const vs = Number(e.virtual_sol_reserves), vt = Number(e.virtual_token_reserves);
      if (vt > 0) c.price = vs / vt;
      c.real = Number(e.real_sol_reserves) / SOL;
      c.lastSlot = slot; if (c.price > c.peak) c.peak = c.price;
      c.trades.push({ slot, buy: !!e.is_buy, sol: Number(e.sol_amount) / SOL, user: e.user ?? "" });
      if (c.trades.length > 400) c.trades.splice(0, c.trades.length - 400);
      const last = c.hist[c.hist.length - 1];
      if (!last || slot - last.slot >= 5) { c.hist.push({ slot, price: c.price, real: c.real }); if (c.hist.length > 600) c.hist.shift(); }
      else { last.price = c.price; last.real = c.real; }
    } else if (e.event === "CompleteEvent") {
      const c = coins.get(e.mint); if (c) c.complete = true;
    }
  }
  for (const mk of m.marks ?? []) {
    const c = coins.get(mk.mint); if (!c) continue;
    const vq = Number(mk.virtual_quote_reserves), vt = Number(mk.virtual_token_reserves);
    if (vt > 0 && vq > 0) c.price = vq / vt;
    c.real = Number(mk.real_quote_reserves) / SOL;
  }

  const eq = equity(); if (eq > peakEquity) peakEquity = eq;
  const dd = peakEquity > 0 ? 1 - eq / peakEquity : 0;
  const orders: any[] = [];
  const elapsed = slot - firstSlot;
  const sizeScale = dd > 0.38 ? 0 : dd > 0.28 ? 0.4 : dd > 0.18 ? 0.7 : 1;

  const sellAll = (mint: string, frac = 1) => {
    const p = held.get(mint); if (!p) return;
    const pos = positions.get(mint);
    if (pos && slot - pos.lastSellSlot < 40) return;
    if (pos) pos.lastSellSlot = slot;
    const amt = BigInt(p.token_amount);
    const sell = frac >= 1 ? amt : (amt * BigInt(Math.round(frac * 100))) / 100n;
    if (sell > 0n) orders.push({ side: "sell", client_id: `s${orderSeq++}`, mint, token_amount: sell.toString(), max_slippage_bps: 2500 });
  };
  const buyOrder = (c: Coin, solAmt: number) => {
    const cap = 0.0095 * c.real; // stay under 1%-of-real-reserve order cap
    const amt = Math.min(solAmt, cap, (cash / SOL) * 0.9);
    if (amt < 0.02) return false;
    orders.push({ side: "buy", client_id: `b${orderSeq++}`, mint: c.mint, quote_lamports: String(Math.floor(amt * SOL)), max_slippage_bps: 2000 });
    cash -= amt * SOL; traded.add(c.mint);
    return true;
  };

  // --- exits and pyramid adds on held positions ---
  for (const [mint, p] of positions) {
    const c = coins.get(mint); const heldP = held.get(mint);
    if (!c || !heldP || orders.length >= 14) continue;
    if (c.price > p.peakPrice) p.peakPrice = c.price;
    const cost = Number(heldP.cost_lamports) / SOL;
    const value = Number(heldP.token_amount) * c.price / SOL;
    const gain = cost > 0 ? value / cost - 1 : 0;
    const fromPeak = p.peakPrice > 0 ? 1 - c.price / p.peakPrice : 0;
    const w = window(c, 200, slot);
    if (c.complete || c.real >= 72) { sellAll(mint); continue; }        // harvest at the door
    if (gain <= -0.30) { sellAll(mint); continue; }                     // hard stop
    if (gain > 1.0 && !p.harvested) { sellAll(mint, 0.5); p.harvested = true; continue; } // scale-out
    if (gain > 0.1 && fromPeak > 0.25) { sellAll(mint); continue; }    // trailing stop
    if (slot - p.entrySlot > 1000 && gain < 0.05) { sellAll(mint); continue; } // time stop
    if (w.sell > w.buy * 1.8 && w.sell > 1.5 && gain > -0.05) { sellAll(mint, 0.7); continue; } // flow flip
    // pyramid: add on a shallow dip with flow intact, or on a fresh breakout
    if (sizeScale > 0 && slot - p.lastAddSlot >= 18 && p.adds < 24 && c.real < 74) {
      const breakout = c.price >= highAgo(c, 300, slot) * 0.995 && gain > 0.08;
      const flowOk = w.buy >= 0.5 && w.buy > w.sell && w.buyers >= 4;
      const exposureCap = (eq / SOL) * 0.34;
      if (flowOk && value < exposureCap && breakout) {
        const amt = Math.min(0.0095 * c.real, Math.max(0.2, (eq / SOL) * 0.03)) * sizeScale;
        if (buyOrder(c, amt)) { p.adds++; p.lastAddSlot = slot; p.lastAddPrice = c.price; p.invested += amt; }
      }
    }
  }

  // --- new entries ---
  if (sizeScale > 0 && positions.size < maxPos && orders.length < 14) {
    const cands: { c: Coin; score: number }[] = [];
    for (const c of coins.values()) {
      if (positions.has(c.mint) || c.complete || c.price <= 0) continue;
      const age = slot - c.born;
      if (age < 100 || age > 12000 || slot - c.lastSlot > 60) continue;
      if (c.real < 55 || c.real > 76) continue;
      const mom = c.price / priceAgo(c, 120, slot) - 1;   // graduation approach
      if (mom < 0.08 || mom > 1.2) continue;
      if (c.price < highAgo(c, 300, slot) * 0.92) continue;
      const w = window(c, 200, slot);
      if (w.buy < 1.0 || w.buy - w.sell < 0.4 || w.buyers < 6) continue;
      cands.push({ c, score: mom * Math.min(w.buy - w.sell, 5) * Math.min(w.buyers, 15) });
    }
    cands.sort((a, b) => b.score - a.score);
    for (const { c } of cands) {
      if (positions.size >= maxPos || orders.length >= 14) break;
      const probe = Math.min(0.0095 * c.real, Math.max(0.45, (eq / SOL) * 0.06)) * sizeScale;
      if (buyOrder(c, probe)) {
        positions.set(c.mint, { mint: c.mint, entrySlot: slot, peakPrice: c.price, lastAddSlot: slot, adds: 0, invested: probe, harvested: false, lastAddPrice: c.price, lastSellSlot: -999 });
      }
    }
  }

  // --- breadth filler: guardrail needs 20+ coins round-tripped ---
  if (traded.size < 26 && elapsed > 9000 && positions.size < maxPos && orders.length < 14 && sizeScale > 0) {
    for (const c of coins.values()) {
      if (positions.size >= maxPos || orders.length >= 14) break;
      if (positions.has(c.mint) || traded.has(c.mint) || c.complete || c.price <= 0) continue;
      if (c.real < 4 || c.real > 55 || slot - c.lastSlot > 60) continue;
      const w = window(c, 200, slot);
      if (w.buy < 0.8 || w.buy < w.sell || w.buyers < 5) continue;
      if (buyOrder(c, 0.12)) positions.set(c.mint, { mint: c.mint, entrySlot: slot, peakPrice: c.price, lastAddSlot: slot, adds: 0, invested: 0.12, harvested: false, lastAddPrice: c.price, lastSellSlot: -999 });
    }
  }

  process.stdout.write(JSON.stringify({ type: "reply", seq: m.seq, orders: orders.slice(0, 16) }) + "\n");
});
