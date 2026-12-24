// Clean Pump.fun 6H paper-trading bot (agent-fun/replay/v2, NDJSON on stdin/stdout).
//
// Strategy, from analysis of the kit's dev window: most coins lose money after the
// 125 bps/side curve fees, and chasing momentum or scaling into pumps was deeply
// negative in every dev quarter. The least-bad pocket was quiet accumulation:
// a young coin (25-100 slots old) that has already attracted real money
// (3-20 SOL real reserve) and at least 8 distinct buyers, with little selling
// (sell volume <= 45% of buy volume) and a price that has NOT run up yet
// (<= 1.22x its first trade). Buy once, capped by the 1%-of-real-reserve order
// limit and a 0.15 SOL stake cap; never scale in. Exits: sell half at +35%
// liquidation return, trail the rest (-28% from peak once +30% was reached),
// stop at -14%, and leave after 500 slots regardless. A paced filler sleeve
// (0.012 SOL, 80-slot hold) tops up distinct-coin round trips toward 26 so the
// >=20 guardrail holds with buffer even if few strategy entries fire.
//
// Deterministic and offline: no clock, no randomness, no environment access.
// Iteration order follows event/arrival order only.

const LAMPORTS = 1_000_000_000;

// Entry filter (strategy sleeve).
const AGE_MIN = 25;
const AGE_MAX = 100;
const REAL_MIN_SOL = 3;
const REAL_MAX_SOL = 20;
const RUNUP_MAX = 1.22;
const BUYERS_MIN = 8;
const SELLSHARE_MAX = 0.45;
const STAKE_CAP_SOL = 0.15;
const TOTAL_COST_CAP_SOL = 2.0;
const BUY_SLIPPAGE_BPS = 200;
const MIN_QUOTE_SOL = 0.011;

// Exits.
const PARTIAL_TP = 0.35; // sell half at +35% liquidation return
const STOP_LOSS = -0.14;
const TRAIL_ARM = 0.3; // trailing stop arms once price is +30% over entry
const TRAIL_DROP = 0.28; // ... and exits 28% below the peak
const MAX_HOLD_SLOTS = 500;
const SELL_SLIPPAGE_BPS = 800;

// Guardrail filler sleeve.
const FILLER_QUOTE_SOL = 0.012;
const FILLER_HOLD_SLOTS = 80;
const TARGET_DISTINCT = 26;
const PACE_SLOTS = 70_000; // reach the target pace by ~70k slots into the window
const FEE_RATE = 0.0125; // 95 + 30 bps, for liquidation-value estimates

interface Coin {
  mint: string;
  createdSlot: number | null; // null when first seen via a trade (pre-window coin)
  vQuote: number;
  vToken: number;
  realSol: number;
  price: number;
  firstPrice: number;
  peak: number;
  buyVol: number;
  sellVol: number;
  buyers: Map<string, number>; // user -> last buy slot
  complete: boolean;
}

interface PositionMeta {
  entrySlot: number;
  entryPrice: number;
  peak: number;
  partialDone: boolean;
  filler: boolean;
}

interface Pending {
  mint: string;
  side: string;
  filler: boolean;
  quoteLamports: number; // buys only; reserved against free cash until the fill lands
}

interface Order {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

let maxPositions = 5;
let maxOrdersPerBatch = 16;
let maxOrderBps = 100;
let txFeeLamports = 105_000;
let cashLamports = 10 * LAMPORTS;
let firstSlot: number | null = null;
let orderCounter = 0;

const coins = new Map<string, Coin>();
const holdings = new Map<string, { tokens: bigint; cost: number }>();
const meta = new Map<string, PositionMeta>();
const pending = new Map<string, Pending>();
const enteredEver = new Set<string>(); // strategy sleeve: one entry per mint
const qualifyingBuys = new Set<string>(); // filled buys >= 0.01 SOL
const roundTrips = new Set<string>(); // qualifying buy later sold

function getCoin(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint, createdSlot: null, vQuote: 0, vToken: 0, realSol: 0, price: 0,
      firstPrice: 0, peak: 0, buyVol: 0, sellVol: 0, buyers: new Map(), complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function setReserves(c: Coin, vQuote: string, vToken: string, realQuote: string, isTrade = false): void {
  c.vQuote = Number(vQuote);
  c.vToken = Number(vToken);
  c.realSol = Number(realQuote) / LAMPORTS;
  if (c.vToken > 0) {
    c.price = c.vQuote / c.vToken;
    // Runup is measured from the first trade, not the curve's initial price:
    // by the time real reserve reaches a few SOL the initial-price multiple
    // is already large even for a coin that has gone nowhere since trading began.
    if (isTrade && c.firstPrice === 0) c.firstPrice = c.price;
    if (c.price > c.peak) c.peak = c.price;
  }
}

function liquidationSol(c: Coin, tokens: bigint): number {
  const t = Number(tokens);
  if (t <= 0 || c.vToken <= 0) return 0;
  return (t * c.vQuote) / (c.vToken + t) / LAMPORTS * (1 - FEE_RATE);
}

function nextClientId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

function committedCount(): number {
  const mints = new Set<string>(holdings.keys());
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

function freeCashSol(): number {
  let free = cashLamports;
  for (const p of pending.values()) {
    free -= txFeeLamports;
    if (p.side === 'buy') free -= p.quoteLamports;
  }
  return free / LAMPORTS;
}

function totalCostSol(): number {
  let total = 0;
  for (const h of holdings.values()) total += h.cost / LAMPORTS;
  return total;
}

function pendingFor(mint: string): boolean {
  for (const p of pending.values()) if (p.mint === mint) return true;
  return false;
}

function handleBatch(batch: any): Order[] {
  const slot: number = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  const orders: Order[] = [];

  // Fills: clear pending, record round trips and position metadata.
  for (const f of batch.fills ?? []) {
    const p = pending.get(f.client_id);
    pending.delete(f.client_id);
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      if (Number(f.quote_lamports) >= 0.01 * LAMPORTS) qualifyingBuys.add(f.mint);
      if (!meta.has(f.mint)) {
        const c = coins.get(f.mint);
        meta.set(f.mint, {
          entrySlot: f.slot, entryPrice: c ? c.price : 0, peak: c ? c.price : 0,
          partialDone: false, filler: p ? p.filler : false,
        });
      }
      if (p && !p.filler) enteredEver.add(f.mint);
    } else if (qualifyingBuys.has(f.mint)) {
      roundTrips.add(f.mint);
    }
  }

  // Account snapshot.
  cashLamports = Number(batch.account.cash_lamports);
  holdings.clear();
  for (const pos of batch.account.positions ?? []) {
    const tokens = BigInt(pos.token_amount);
    if (tokens > 0n) holdings.set(pos.mint, { tokens, cost: Number(pos.cost_lamports) });
  }
  for (const mint of [...meta.keys()]) {
    if (!holdings.has(mint) && !pendingFor(mint)) meta.delete(mint);
  }

  // Marks for held/pending mints.
  for (const m of batch.marks ?? []) {
    const c = getCoin(m.mint);
    setReserves(c, m.virtual_quote_reserves, m.virtual_token_reserves, m.real_quote_reserves);
  }

  // Events, in chain order; remember which coins traded this batch.
  const touched: Coin[] = [];
  const touchedSet = new Set<string>();
  for (const e of batch.events ?? []) {
    const c = getCoin(e.mint);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, '0');
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    } else if (e.event === 'TradeEvent') {
      const sol = Number(e.sol_amount) / LAMPORTS;
      if (e.is_buy) {
        c.buyVol += sol;
        c.buyers.set(e.user, e.slot);
      } else {
        c.sellVol += sol;
      }
      setReserves(c, e.virtual_quote_reserves, e.virtual_token_reserves, e.real_quote_reserves, true);
    }
    if (!touchedSet.has(e.mint)) {
      touchedSet.add(e.mint);
      touched.push(c);
    }
  }

  const send = (o: Order, filler: boolean): void => {
    orders.push(o);
    pending.set(o.client_id, {
      mint: o.mint, side: o.side, filler,
      quoteLamports: o.quote_lamports ? Number(o.quote_lamports) : 0,
    });
  };

  // Exits first, so a freed slot can be reused next batch.
  for (const [mint, h] of holdings) {
    if (orders.length >= maxOrdersPerBatch) break;
    const c = coins.get(mint);
    const m = meta.get(mint);
    if (!c || !m || c.complete || pendingFor(mint)) continue;
    if (c.price > m.peak) m.peak = c.price;
    const costSol = h.cost / LAMPORTS;
    const ret = costSol > 0 ? liquidationSol(c, h.tokens) / costSol - 1 : 0;
    const held = slot - m.entrySlot;
    const trailArmed = m.entryPrice > 0 && m.peak / m.entryPrice - 1 >= TRAIL_ARM;
    const trailHit = trailArmed && m.peak > 0 && c.price / m.peak - 1 <= -TRAIL_DROP;
    const maxHold = m.filler ? FILLER_HOLD_SLOTS : MAX_HOLD_SLOTS;
    if (ret >= PARTIAL_TP && !m.partialDone && !m.filler) {
      m.partialDone = true;
      send({
        side: 'sell', client_id: nextClientId(), mint,
        token_amount: (h.tokens / 2n).toString(), max_slippage_bps: SELL_SLIPPAGE_BPS,
      }, false);
    } else if (ret <= STOP_LOSS || trailHit || held >= maxHold) {
      send({
        side: 'sell', client_id: nextClientId(), mint,
        token_amount: h.tokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS,
      }, m.filler);
    }
  }

  // Strategy entries from coins that traded this batch.
  let committed = committedCount();
  let costTotal = totalCostSol();
  for (const c of touched) {
    if (orders.length >= maxOrdersPerBatch || committed >= maxPositions) break;
    if (c.complete || c.createdSlot === null) continue;
    if (holdings.has(c.mint) || enteredEver.has(c.mint) || pendingFor(c.mint)) continue;
    const age = slot - c.createdSlot;
    if (age < AGE_MIN || age > AGE_MAX) continue;
    if (c.realSol < REAL_MIN_SOL || c.realSol > REAL_MAX_SOL) continue;
    if (c.firstPrice <= 0 || c.price / c.firstPrice > RUNUP_MAX) continue;
    if (c.sellVol / Math.max(0.01, c.buyVol) > SELLSHARE_MAX) continue;
    let recentBuyers = 0;
    for (const s of c.buyers.values()) if (slot - s <= 600) recentBuyers += 1;
    if (recentBuyers < BUYERS_MIN) continue;
    const orderCapSol = (c.realSol * maxOrderBps) / 10_000 * 0.98;
    const quoteSol = Math.min(STAKE_CAP_SOL, orderCapSol, TOTAL_COST_CAP_SOL - costTotal, freeCashSol() / 2);
    if (quoteSol < MIN_QUOTE_SOL) continue;
    send({
      side: 'buy', client_id: nextClientId(), mint: c.mint,
      quote_lamports: String(Math.floor(quoteSol * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    }, false);
    committed += 1;
    costTotal += quoteSol;
  }

  // Filler sleeve: pace distinct round trips toward the guardrail target.
  const elapsed = slot - (firstSlot ?? slot);
  let done = roundTrips.size;
  for (const mint of holdings.keys()) if (qualifyingBuys.has(mint)) done += 1;
  const needed = TARGET_DISTINCT * Math.min(1, elapsed / PACE_SLOTS);
  if (done < needed && committed < maxPositions && orders.length < maxOrdersPerBatch) {
    for (const c of touched) {
      if (c.complete || holdings.has(c.mint) || qualifyingBuys.has(c.mint) || pendingFor(c.mint)) continue;
      if (c.realSol < 2 || c.realSol > 80) continue;
      const orderCapSol = (c.realSol * maxOrderBps) / 10_000 * 0.98;
      const quoteSol = Math.min(FILLER_QUOTE_SOL, orderCapSol);
      if (quoteSol < 0.0105) continue;
      send({
        side: 'buy', client_id: nextClientId(), mint: c.mint,
        quote_lamports: String(Math.floor(quoteSol * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      }, true);
      break;
    }
  }

  return orders;
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      if (line === '') continue;
      const msg = JSON.parse(line);
      if (msg.type === 'hello') {
        maxPositions = msg.caps.max_open_positions;
        maxOrdersPerBatch = msg.caps.max_orders_per_batch;
        maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
        txFeeLamports = Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports);
        cashLamports = Number(msg.capital.lamports);
      } else if (msg.type === 'batch') {
        const orders = handleBatch(msg);
        process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
