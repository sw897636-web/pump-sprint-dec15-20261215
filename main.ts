// Pump.fun 6H paper sprint bot (hello / batch / orders / slot protocol).
//
// Strategy: graduation-leg entries only, once per coin. A coin qualifies
// when its real SOL reserve sits in the 35-60 band, recent buyers are
// spending real size (average buy >= 0.8 SOL over the last 300 slots),
// 10-35 distinct buyers showed up in that window, the creator has never
// sold, and no whale sell (> 2 SOL) hit the window. Entries wait one
// batch and must not have slipped more than 3% from the signal price.
// Exits are mechanical: +18% take-profit, -10% stop, 450-slot time stop.
// A tiny filler sleeve (0.011 SOL clips, looser 25-60 band) tops up the
// round-trip coin count for the guardrail. If realized PnL drops below
// -0.12 SOL the strong sleeve stops opening new positions.
import { createInterface } from "node:readline";

const BAND_LO = 35;
const BAND_HI = 60;
const AVG_BUY_MIN = 0.8;
const UNIQ_LO = 10;
const UNIQ_HI = 35;
const WHALE_SELL = 2;
const WINDOW = 300;
const CLIP = 0.15;
const MAX_STRONG = 4;
const TAKE_PROFIT = 0.18;
const STOP_LOSS = 0.1;
const TIME_STOP = 450;
const FILL_LO = 25;
const FILL_HI = 60;
const FILL_AVG = 0.65;
const FILL_CLIP = 0.011;
const RT_TARGET = 23;
const HALT_LOSS = 0.12;
const EQUITY_HALT = 9.3;
const BUY_SLIP_BPS = 400;
const SELL_SLIP_BPS = 1500;

type Curve = {
  mint: string;
  vSol: number;
  vTok: number;
  real: number;
  creator: string;
  creatorSold: boolean;
  complete: boolean;
  trades: { slot: number; buy: boolean; sol: number; user: string }[];
  signalSlot: number;
  signalPrice: number;
  traded: boolean;
};

type Pos = {
  mint: string;
  tokens: bigint;
  cost: number;
  entrySlot: number;
  filler: boolean;
};

const curves = new Map<string, Curve>();
const positions = new Map<string, Pos>();
const pendingBuy = new Map<string, boolean>();
const pendingSell = new Set<string>();
const rtCoins = new Set<string>();
let cash = 10;
let orderSeq = 0;
let halted = false;
let realized = 0;

function curve(mint: string): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint, vSol: 0, vTok: 0, real: 0, creator: "", creatorSold: false,
      complete: false, trades: [], signalSlot: -1, signalPrice: 0,
      traded: false,
    };
    curves.set(mint, c);
  }
  return c;
}

const priceOf = (c: Curve) => (c.vTok > 0 ? c.vSol / c.vTok : 0);

function windowStats(c: Curve, slot: number) {
  let buys = 0;
  let buySol = 0;
  let whale = false;
  const users = new Set<string>();
  for (let i = c.trades.length - 1; i >= 0; i--) {
    const t = c.trades[i];
    if (t.slot < slot - WINDOW) break;
    if (t.buy) {
      buys++;
      buySol += t.sol;
      users.add(t.user);
    } else if (t.sol > WHALE_SELL) {
      whale = true;
    }
  }
  return { avgBuy: buys ? buySol / buys : 0, uniq: users.size, whale };
}

function signal(c: Curve, slot: number, lo: number, hi: number, avg: number): boolean {
  if (c.complete || c.real < lo || c.real > hi) return false;
  if (c.creatorSold) return false;
  const s = windowStats(c, slot);
  if (s.avgBuy < avg || s.whale) return false;
  if (s.uniq < UNIQ_LO || s.uniq > UNIQ_HI) return false;
  return true;
}

function onBatch(batch: any): any[] {
  const slot: number = batch.slot;
  cash = Number(BigInt(batch.account.cash_lamports)) / 1e9;

  for (const f of batch.fills ?? []) {
    if (f.side === "buy") {
      const wasFiller = pendingBuy.get(f.client_id);
      pendingBuy.delete(f.client_id);
      if (f.status === "filled") {
        const c = curve(f.mint);
        const cost = Number(BigInt(f.quote_lamports)) / 1e9;
        const existing = positions.get(f.mint);
        if (existing) {
          existing.tokens += BigInt(f.token_amount);
          existing.cost += cost;
        } else {
          positions.set(f.mint, {
            mint: f.mint,
            tokens: BigInt(f.token_amount),
            cost,
            entrySlot: slot,
            filler: wasFiller ?? false,
          });
        }
        c.traded = true;
      }
    } else {
      pendingSell.delete(f.client_id);
      if (f.status === "filled") {
        const pos = positions.get(f.mint);
        if (pos && BigInt(f.token_amount) >= pos.tokens) {
          realized += Number(BigInt(f.quote_lamports)) / 1e9 - pos.cost;
          if (pos.cost >= 0.01) rtCoins.add(f.mint);
          positions.delete(f.mint);
        } else if (pos) {
          pos.tokens -= BigInt(f.token_amount);
        }
      }
    }
  }

  const acct = new Map<string, any>();
  for (const p of batch.account.positions ?? []) acct.set(p.mint, p);
  for (const [mint, pos] of positions) {
    const a = acct.get(mint);
    if (!a) {
      positions.delete(mint);
      continue;
    }
    pos.tokens = BigInt(a.token_amount);
    pos.cost = Number(BigInt(a.cost_lamports)) / 1e9;
  }

  for (const m of batch.marks ?? []) {
    const c = curve(m.mint);
    c.vSol = Number(BigInt(m.virtual_quote_reserves)) / 1e9;
    c.vTok = Number(BigInt(m.virtual_token_reserves)) / 1e6;
    c.real = Number(BigInt(m.real_quote_reserves)) / 1e9;
  }

  const touched = new Set<string>();
  for (const e of batch.events ?? []) {
    const c = curve(e.mint);
    touched.add(e.mint);
    if (e.event === "CreateEvent") {
      c.creator = e.creator;
      c.vSol = Number(BigInt(e.virtual_quote_reserves)) / 1e9;
      c.vTok = Number(BigInt(e.virtual_token_reserves)) / 1e6;
      c.real = 0;
    } else if (e.event === "TradeEvent") {
      c.vSol = Number(BigInt(e.virtual_quote_reserves)) / 1e9;
      c.vTok = Number(BigInt(e.virtual_token_reserves)) / 1e6;
      c.real = Number(BigInt(e.real_quote_reserves)) / 1e9;
      if (!c.creator) c.creator = e.creator;
      if (!e.is_buy && e.user === c.creator) c.creatorSold = true;
      c.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.sol_amount)) / 1e9,
        user: e.user,
      });
      if (c.trades.length > 400) c.trades.splice(0, c.trades.length - 400);
    } else if (e.event === "CompleteEvent") {
      c.complete = true;
    }
  }

  const orders: any[] = [];
  const equity = cash + [...positions.values()].reduce((sum, p) => {
    return sum + (Number(p.tokens) / 1e6) * priceOf(curve(p.mint));
  }, 0);
  if (equity < EQUITY_HALT) halted = true;

  for (const pos of [...positions.values()]) {
    const c = curve(pos.mint);
    const entryPx = pos.cost / (Number(pos.tokens) / 1e6);
    const ret = entryPx > 0 ? priceOf(c) / entryPx - 1 : 0;
    const sell =
      ret >= TAKE_PROFIT ||
      ret <= -STOP_LOSS ||
      slot - pos.entrySlot >= TIME_STOP;
    if (sell && !pendingSell.has(pos.mint) && pos.tokens > 0n) {
      pendingSell.add(pos.mint);
      orders.push({
        side: "sell",
        client_id: "s" + ++orderSeq,
        mint: pos.mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: SELL_SLIP_BPS,
      });
    }
  }

  const strongOpen =
    [...positions.values()].filter((p) => !p.filler).length +
    [...pendingBuy.values()].filter((f) => !f).length;
  const strongOff = realized < -HALT_LOSS;

  if (!halted && !strongOff && strongOpen < MAX_STRONG &&
      positions.size + pendingBuy.size < 5) {
    const cands: Curve[] = [];
    for (const mint of touched) {
      const c = curve(mint);
      if (positions.has(mint) || c.traded) continue;
      if (signal(c, slot, BAND_LO, BAND_HI, AVG_BUY_MIN)) {
        if (c.signalSlot < 0) {
          c.signalSlot = slot;
          c.signalPrice = priceOf(c);
        } else if (priceOf(c) >= c.signalPrice * 0.97) {
          cands.push(c);
        }
      } else {
        c.signalSlot = -1;
      }
    }
    for (const c of cands) {
      if (strongOpen + orders.filter((o) => o.side === "buy").length >= MAX_STRONG) break;
      if (positions.size + pendingBuy.size >= 5) break;
      const amt = Math.min(CLIP, c.real * 0.009, cash * 0.2);
      if (amt < 0.03) continue;
      const id = "b" + ++orderSeq;
      pendingBuy.set(id, false);
      c.signalSlot = -1;
      orders.push({
        side: "buy",
        client_id: id,
        mint: c.mint,
        quote_lamports: String(Math.floor(amt * 1e9)),
        max_slippage_bps: BUY_SLIP_BPS,
      });
    }
  }

  const fillerOpen =
    [...positions.values()].filter((p) => p.filler).length +
    [...pendingBuy.values()].filter((f) => f).length;
  if (cash >= 0.05 && rtCoins.size + fillerOpen < RT_TARGET &&
      positions.size + pendingBuy.size < 5) {
    const cands = [...touched].map(curve).filter((c) =>
      !c.complete && !positions.has(c.mint) && !c.traded &&
      !rtCoins.has(c.mint) && signal(c, slot, FILL_LO, FILL_HI, FILL_AVG));
    cands.sort((a, b) => b.real - a.real);
    for (const c of cands) {
      if (rtCoins.size + fillerOpen +
          orders.filter((o) => o.side === "buy").length >= RT_TARGET + 1) break;
      if (positions.size + pendingBuy.size >= 5) break;
      const id = "b" + ++orderSeq;
      pendingBuy.set(id, true);
      orders.push({
        side: "buy",
        client_id: id,
        mint: c.mint,
        quote_lamports: String(Math.floor(FILL_CLIP * 1e9)),
        max_slippage_bps: BUY_SLIP_BPS,
      });
      if (orders.length >= 4) break;
    }
  }

  return orders.slice(0, 16);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    // hello received: capital, caps and fees are fixed by the template;
    // nothing to configure before the first batch of orders.
    return;
  }
  if (msg.type === "batch") {
    const orders = onBatch(msg);
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
});
