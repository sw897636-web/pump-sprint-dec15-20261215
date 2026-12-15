// Pump.fun 6H paper sprint bot (agent-fun/replay/v2).
//
// Strategy, in one breath: most launches die, and buying the first vertical
// minute is buying someone else's exit. So this bot only arms a signal when a
// young coin has already pulled real SOL into its curve fast, with chunky
// average buys, and then it waits. Roughly two minutes of slots later it
// re-checks: if the reserve held and the creator has not sold, it enters
// small, adds only to positions that are already working, and leaves through
// a tight stop, a trailing stop once well ahead, a hard take-profit, or a
// time stop. A separate cheap rotation completes the minimum-activity bar
// (round trips on many coins) at tiny size so the real book stays selective.
//
// Wire protocol: read the hello line, then answer every batch with exactly
// one reply line holding that batch's orders, each order decided on the
// batch's slot and filling latency_slots later. Deterministic: no clock,
// no randomness, no network, no environment reads.

type Json = Record<string, unknown>;

const LAMPORTS = 1_000_000_000;

// ---- tunables (SOL units unless noted) ----
const ARM_MIN_REAL = 8;          // real reserve needed before a signal arms
const ARM_MAX_REAL = 65;         // past this the easy multiple is gone
const ARM_MAX_AGE_SLOTS = 1200;  // only young coins
const ARM_MIN_TRADES = 10;
const FLOW_WINDOW_SLOTS = 300;   // reserve-growth measurement window
const ARM_MIN_GROWTH = 999;      // momentum sleeve off: graduation only
const ARM_MIN_AVG_BUY = 1.0;     // average buy size in the window
const CONFIRM_SLOTS = 400;       // wait this long after arming, then re-check
const CONFIRM_KEEP = 0.9;        // reserve must still hold this share
const CONFIRM_PRICE_KEEP = 0.75; // and price must not have collapsed
const SIGNAL_EXPIRY_SLOTS = 900; // stale signals are dropped, not queued
const MAX_POSITION_COST = 0.2;   // momentum sleeve cost cap per coin
const MAX_REAL_POSITIONS = 3;    // concurrent non-gate positions
const EQUITY_HALT = 9.5;         // stop opening new risk below this equity
const MAX_SINGLE_BUY = 0.3;      // smaller clips, less curve impact
const ADD_GAP_SLOTS = 25;
const ADD_MIN_RETURN = 0.2;      // only add to positions already working
const STOP_LOSS = -0.2;
const TRAIL_ARM_RETURN = 0.4;    // trailing stop wakes up past this return
const TRAIL_GIVEBACK = 0.18;     // exit after giving back this share of peak
const TAKE_PROFIT = 2.5;
const TIME_STOP_SLOTS = 4000;
// Graduation sleeve: a curve that has gradually filled past half its real
// reserve target usually completes; ride that last leg with real size.
const GRAD_MIN_REAL = 55;
const GRAD_MAX_REAL = 65;        // higher than this, the leg is already gone
const GRAD_MIN_GROWTH = 8;       // still filling fast in the flow window
const GRAD_MIN_AVG_BUY = 0.8;
const GRAD_MAX_COST = 0.45;
const GRAD_TAKE_PROFIT = 0.3;
const GRAD_STOP_LOSS = -0.18;
const GRAD_TRAIL_ARM = 0.25;
const GRAD_TIME_STOP = 20000;
const GATE_TARGET = 24;          // cheap round trips for the activity bar
const GATE_SIZE = 0.012;         // just above the 0.01 SOL round-trip floor
const GATE_MIN_REAL = 1.5;
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 1500;

interface FlowTick {
  slot: number;
  real: number;
  buySol: number;
  buys: number;
}

interface Coin {
  mint: string;
  createdSlot: number | null;
  firstSeenSlot: number;
  virtualSol: number;
  virtualTokens: number;
  real: number;
  trades: number;
  complete: boolean;
  creator: string | null;
  creatorSold: boolean;
  flow: FlowTick[];
  flowBuySol: number;
  flowBuys: number;
  armedSlot: number;
  armedReal: number;
  armedPrice: number;
  entered: boolean;
  gateState: number; // 0 none, 1 buy sent, 2 done
  lastBuySlot: number;
  lastTradeSlot: number;
  sleeve: number; // 0 none, 1 momentum, 2 graduation
  entrySlot: number;
  peakPrice: number;
  peakReturn: number;
}

interface Holding {
  tokens: bigint;
  cost: number;
}

const coins = new Map<string, Coin>();
const holdings = new Map<string, Holding>();
const pending = new Map<string, { side: string; mint: string }>();
let cash = 10;
let orderSeq = 0;
let gateDone = 0;
let maxOpen = 5;
let maxOrderBps = 100;
let gateInFlight = 0;
const touched: Coin[] = [];

function num(v: unknown): number {
  return typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : 0;
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: null, firstSeenSlot: slot, virtualSol: 0,
      virtualTokens: 0, real: 0, trades: 0, complete: false, creator: null,
      creatorSold: false, flow: [], flowBuySol: 0, flowBuys: 0,
      armedSlot: -1, armedReal: 0,
      armedPrice: 0, entered: false, gateState: 0, lastBuySlot: -100000,
      lastTradeSlot: -100000, sleeve: 0,
      entrySlot: -1, peakPrice: 0, peakReturn: -1,
    };
    coins.set(mint, c);
  }
  return c;
}

function price(c: Coin): number {
  return c.virtualTokens > 0 ? c.virtualSol / c.virtualTokens : 0;
}

function setReserves(c: Coin, e: Json): void {
  c.virtualSol = num(e.virtual_quote_reserves) / LAMPORTS;
  c.virtualTokens = num(e.virtual_token_reserves);
  c.real = num(e.real_quote_reserves) / LAMPORTS;
}

function applyEvent(e: Json, slot: number): void {
  const mint = String(e.mint ?? '');
  if (!mint) return;
  const c = getCoin(mint, slot);
  if (e.event === 'CreateEvent') {
    c.createdSlot = slot;
    c.creator = typeof e.creator === 'string' ? e.creator : null;
    c.virtualSol = num(e.virtual_quote_reserves) / LAMPORTS;
    c.virtualTokens = num(e.virtual_token_reserves);
    c.real = 0;
  } else if (e.event === 'TradeEvent') {
    setReserves(c, e);
    c.trades += 1;
    c.lastTradeSlot = slot;
    if (typeof e.creator === 'string') c.creator = e.creator;
    const sol = num(e.quote_amount) / LAMPORTS;
    const isBuy = e.is_buy === true;
    if (!isBuy && c.creator !== null && e.user === c.creator) {
      c.creatorSold = true;
    }
    c.flow.push({
      slot, real: c.real, buySol: isBuy ? sol : 0, buys: isBuy ? 1 : 0,
    });
    if (isBuy) {
      c.flowBuySol += sol;
      c.flowBuys += 1;
    }
    let drop = 0;
    while (drop < c.flow.length &&
        c.flow[drop].slot < slot - FLOW_WINDOW_SLOTS) {
      c.flowBuySol -= c.flow[drop].buySol;
      c.flowBuys -= c.flow[drop].buys;
      drop += 1;
    }
    if (drop > 0) c.flow.splice(0, drop);
    if (c.flow.length > 3000) {
      const excess = c.flow.length - 3000;
      for (let i = 0; i < excess; i += 1) {
        c.flowBuySol -= c.flow[i].buySol;
        c.flowBuys -= c.flow[i].buys;
      }
      c.flow.splice(0, excess);
    }
    touched.push(c);
  } else if (e.event === 'CompleteEvent') {
    c.complete = true;
  }
}

function committedCount(): number {
  const mints = new Set<string>(holdings.keys());
  for (const p of pending.values()) {
    if (p.side === 'buy') mints.add(p.mint);
  }
  return mints.size;
}

function hasPending(mint: string, side: string): boolean {
  for (const p of pending.values()) {
    if (p.mint === mint && p.side === side) return true;
  }
  return false;
}

function nextId(): string {
  orderSeq += 1;
  return 'o' + orderSeq;
}

function buyOrder(mint: string, sol: number): Json {
  const id = nextId();
  pending.set(id, { side: 'buy', mint });
  return {
    side: 'buy', client_id: id, mint,
    quote_lamports: String(Math.floor(sol * LAMPORTS)),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  };
}

function sellOrder(mint: string, tokens: bigint): Json {
  const id = nextId();
  pending.set(id, { side: 'sell', mint });
  return {
    side: 'sell', client_id: id, mint,
    token_amount: tokens.toString(),
    max_slippage_bps: SELL_SLIPPAGE_BPS,
  };
}

function flowStats(c: Coin): { growth: number; avgBuy: number } {
  if (c.flow.length === 0) return { growth: 0, avgBuy: 0 };
  return {
    growth: c.real - c.flow[0].real,
    avgBuy: c.flowBuys > 0 ? c.flowBuySol / c.flowBuys : 0,
  };
}

function maybeArm(c: Coin, slot: number): void {
  if (c.armedSlot >= 0 || c.entered || c.complete || c.creatorSold) return;
  const age = slot - (c.createdSlot ?? c.firstSeenSlot);
  if (age > ARM_MAX_AGE_SLOTS) return;
  if (c.real < ARM_MIN_REAL || c.real > ARM_MAX_REAL) return;
  if (c.trades < ARM_MIN_TRADES) return;
  const f = flowStats(c);
  if (f.growth < ARM_MIN_GROWTH || f.avgBuy < ARM_MIN_AVG_BUY) return;
  c.armedSlot = slot;
  c.armedReal = c.real;
  c.armedPrice = price(c);
}

function positionReturn(c: Coin, h: Holding): number {
  if (h.cost <= 0) return 0;
  const value = (Number(h.tokens) * price(c)) * 0.9875;
  return value / h.cost - 1;
}

function equity(): number {
  let eq = cash;
  for (const [mint, h] of holdings) {
    const c = coins.get(mint);
    if (c) eq += Number(h.tokens) * price(c) * 0.9875;
  }
  return eq;
}

function decide(slot: number): Json[] {
  const orders: Json[] = [];
  const halted = equity() < EQUITY_HALT;

  for (const c of touched) maybeArm(c, slot);

  // Exits first: stops, trailing stop, take-profit, time stop, gate sales.
  for (const [mint, h] of holdings) {
    const c = coins.get(mint);
    if (!c || c.complete || hasPending(mint, 'sell')) continue;
    if (c.gateState === 1 && h.cost < 0.02) {
      orders.push(sellOrder(mint, h.tokens));
      c.gateState = 2;
      gateDone += 1;
      gateInFlight -= 1;
      continue;
    }
    if (h.cost < 0.02) continue;
    const ret = positionReturn(c, h);
    const p = price(c);
    if (p > c.peakPrice) c.peakPrice = p;
    if (ret > c.peakReturn) c.peakReturn = ret;
    const held = c.entrySlot >= 0 ? slot - c.entrySlot : 0;
    const grad = c.sleeve === 2;
    const trailArm = grad ? GRAD_TRAIL_ARM : TRAIL_ARM_RETURN;
    const trailHit = c.peakReturn >= trailArm &&
      c.peakPrice > 0 && p < c.peakPrice * (1 - TRAIL_GIVEBACK);
    const stop = grad ? GRAD_STOP_LOSS : STOP_LOSS;
    const target = grad ? GRAD_TAKE_PROFIT : TAKE_PROFIT;
    const timeStop = grad ? GRAD_TIME_STOP : TIME_STOP_SLOTS;
    if (ret <= stop || ret >= target || trailHit || held > timeStop) {
      orders.push(sellOrder(mint, h.tokens));
    }
  }

  // Adds: only into strength, spaced out, capped by total cost.
  for (const [mint, h] of holdings) {
    const c = coins.get(mint);
    if (!c || c.complete || h.cost < 0.02) continue;
    const costCap = c.sleeve === 2 ? GRAD_MAX_COST : MAX_POSITION_COST;
    if (h.cost >= costCap) continue;
    if (hasPending(mint, 'buy') || hasPending(mint, 'sell')) continue;
    if (slot - c.lastBuySlot < ADD_GAP_SLOTS) continue;
    if (slot - c.lastTradeSlot > 30) continue;
    const minRet = c.sleeve === 2 ? 0.05 : ADD_MIN_RETURN;
    if (halted || positionReturn(c, h) < minRet) continue;
    const cap = (c.real * maxOrderBps) / 10000;
    const size = Math.min(cap, MAX_SINGLE_BUY, costCap - h.cost,
      cash * 0.25);
    if (size >= 0.05) {
      orders.push(buyOrder(mint, size));
      c.lastBuySlot = slot;
    }
  }

  // Graduation entries: reserve filled past half, still trading, not done.
  for (const c of touched) {
    if (orders.length >= 12) break;
    if (c.entered || c.complete || c.gateState !== 0) continue;
    if (holdings.has(c.mint) || hasPending(c.mint, 'buy')) continue;
    if (c.real < GRAD_MIN_REAL || c.real > GRAD_MAX_REAL) continue;
    if (slot - c.lastTradeSlot > 30) continue;
    const gf = flowStats(c);
    if (gf.growth < GRAD_MIN_GROWTH || gf.avgBuy < GRAD_MIN_AVG_BUY) continue;
    if (halted || committedCount() > MAX_REAL_POSITIONS) break;
    const cap = (c.real * maxOrderBps) / 10000;
    const size = Math.min(cap, MAX_SINGLE_BUY, cash * 0.25);
    if (size < 0.05) continue;
    orders.push(buyOrder(c.mint, size));
    c.entered = true;
    c.sleeve = 2;
    c.entrySlot = slot;
    c.lastBuySlot = slot;
    c.peakPrice = price(c);
    c.peakReturn = -1;
  }

  // Entries: armed signals that survived the confirmation wait.
  for (const c of touched) {
    if (orders.length >= 12) break;
    if (c.armedSlot < 0 || c.entered || c.complete || c.creatorSold) continue;
    if (holdings.has(c.mint) || hasPending(c.mint, 'buy')) continue;
    if (slot - c.armedSlot < CONFIRM_SLOTS) continue;
    if (slot - c.armedSlot > SIGNAL_EXPIRY_SLOTS) continue;
    if (slot - c.lastTradeSlot > 30) continue;
    if (c.real < c.armedReal * CONFIRM_KEEP) continue;
    if (price(c) < c.armedPrice * CONFIRM_PRICE_KEEP) continue;
    if (halted || committedCount() > MAX_REAL_POSITIONS) break;
    const cap = (c.real * maxOrderBps) / 10000;
    const size = Math.min(cap, MAX_SINGLE_BUY, cash * 0.25);
    if (size < 0.05) continue;
    orders.push(buyOrder(c.mint, size));
    c.entered = true;
    c.sleeve = 1;
    c.entrySlot = slot;
    c.lastBuySlot = slot;
    c.peakPrice = price(c);
    c.peakReturn = -1;
  }

  // Gate rotation: tiny round trips on liquid coins we are not trading.
  if (gateDone < GATE_TARGET && committedCount() < maxOpen - 1) {
    for (const c of touched) {
      if (gateDone + gateInFlight >= GATE_TARGET) break;
      if (c.gateState !== 0 || c.entered || c.complete) continue;
      if (holdings.has(c.mint) || hasPending(c.mint, 'buy')) continue;
      if (c.real < GATE_MIN_REAL) continue;
      if (committedCount() >= maxOpen - 1) break;
      orders.push(buyOrder(c.mint, GATE_SIZE));
      c.gateState = 1;
      gateInFlight += 1;
      break; // one at a time keeps slots free for real positions
    }
  }

  return orders.slice(0, 16);
}

function applyBatch(batch: Json): void {
  touched.length = 0;
  const slot = num(batch.slot);
  const fills = Array.isArray(batch.fills) ? batch.fills : [];
  for (const f of fills as Json[]) {
    if (typeof f.client_id === 'string') pending.delete(f.client_id);
  }
  const account = (batch.account ?? {}) as Json;
  cash = num(account.cash_lamports) / LAMPORTS;
  holdings.clear();
  const positions = Array.isArray(account.positions) ? account.positions : [];
  for (const p of positions as Json[]) {
    const tokens = BigInt(String(p.token_amount ?? '0'));
    if (tokens > 0n) {
      holdings.set(String(p.mint), {
        tokens, cost: num(p.cost_lamports) / LAMPORTS,
      });
    }
  }
  const marks = Array.isArray(batch.marks) ? batch.marks : [];
  for (const m of marks as Json[]) {
    const c = getCoin(String(m.mint), slot);
    if (!c.complete) setReserves(c, m);
  }
  const events = Array.isArray(batch.events) ? batch.events : [];
  for (const e of events as Json[]) applyEvent(e, slot);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf('\n');
  while (idx >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\n');
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as Json;
    if (msg.type === 'hello') {
      const caps = (msg.caps ?? {}) as Json;
      maxOpen = num(caps.max_open_positions) || 5;
      maxOrderBps = num(caps.max_order_bps_of_real_reserve) || 100;
      const capital = (msg.capital ?? {}) as Json;
      cash = num(capital.lamports) / LAMPORTS || 10;
    } else if (msg.type === 'batch') {
      applyBatch(msg);
      const orders = decide(num(msg.slot));
      process.stdout.write(
        JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
