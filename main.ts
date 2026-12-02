// Stocks race bot: core + signal-scaled trend sleeve, agent-fun/bars-replay/v1.
//
// Idea, in one paragraph: the dev window is a slow upward grind with tiny
// one-minute moves, and a full round trip costs about 42 bps in fee,
// slippage and impact, so chasing every wiggle loses money. This bot holds
// a 60% core (15% of equity in each of NVDAX, QQQX, SPYX, TSLAX) from the
// first tradable bar to the end, and only adds exposure when the trend is
// strong enough to pay for the round trip. Extra exposure is sized by
// signal strength: a strong 60-bar trend (return over the last 60 closes
// above 1.2% with price above its 96-bar EMA) buys up to a 48% position
// weight, while a moderate trend (60-bar return above 0.2%, also above the
// EMA) buys a small $10 probe. Extra exposure is sold as soon as the
// 60-bar return turns negative or price falls back below the EMA, so a
// ride never turns into a hold through a reversal. No shorts, no leverage,
// no clock, no network, no randomness: every order is a pure function of
// the bars the harness sent, so two runs on the same data agree exactly.
//
// Amounts: quote amounts are integer micro-USDC strings, prices are
// integers at each symbol's price_scale, quantities are raw token units
// at each symbol's qty_scale. Signals use plain floats; order amounts
// use BigInt so nothing rounds the wrong way. Fills arrive in the batch
// after the decision, carrying their qty, and the client id says which
// bucket (core, ride, probe, exit) the fill belongs to.

import { createInterface } from "node:readline";

const SYMBOLS = ["NVDAX", "QQQX", "SPYX", "TSLAX"];

// --- strategy knobs (fractions, not tuned to any single bar) ---
const CORE_BPS = 1500; // 15% of equity per symbol at the start
const MAX_POS_BPS = 4800; // never let one position pass 48% of equity
const SLEEVE_R60 = 0.012; // strong-trend entry: 60-bar return above 1.2%
const PROBE_R60 = 0.002; // moderate-trend entry: 60-bar return above 0.2%
const PROBE_USDC = 10; // probe size in whole USDC
const PROBE_COOLDOWN = 30; // bars to wait after a probe exit, same symbol
const MAX_SLIP_BPS = 250; // reject a fill that gaps more than 2.5% past close
const EMA_LEN = 96;
const RET_LEN = 60;

type Order =
  | {
      side: "buy";
      client_id: string;
      symbol: string;
      notional_quote_units: string;
      max_slippage_bps: number;
    }
  | {
      side: "sell";
      client_id: string;
      symbol: string;
      qty: string;
      max_slippage_bps: number;
    };

interface SymState {
  priceScale: number;
  qtyScale: number;
  closes: number[]; // close in USDC per token, oldest first
  ema: number | null;
  coreQty: bigint; // raw units bought as core, never sold
  extraQty: bigint; // raw units bought as sleeve/probe, sold on exit
  lastExtraExit: number; // tradable-bar index of the last extra exit
  coreBought: boolean; // a core buy has filled for this symbol
}

const state = new Map<string, SymState>();
let warmupBars = 0;
let cash = 0n;
let equity = 1000000000n; // 1000 USDC in micro units, replaced by hello
let barIndex = -1; // counts tradable batches only
let orderSeq = 0;

function micro(usdcWhole: number): bigint {
  return BigInt(usdcWhole) * 1000000n;
}

function priceOf(sym: string, closeInt: string): number {
  const s = state.get(sym)!;
  return Number(closeInt) / 10 ** s.priceScale;
}

// Position value in micro-USDC, from raw qty and the latest close.
function valueMicro(sym: string, qtyRaw: bigint, closeInt: string): bigint {
  const s = state.get(sym)!;
  const qtyTokens = Number(qtyRaw) / 10 ** s.qtyScale;
  const price = Number(closeInt) / 10 ** s.priceScale;
  return BigInt(Math.floor(qtyTokens * price * 1000000));
}

function ret60(sym: string): number | null {
  const closes = state.get(sym)!.closes;
  if (closes.length <= RET_LEN) return null;
  return closes[closes.length - 1] / closes[closes.length - 1 - RET_LEN] - 1;
}

function decide(sym: string, closeInt: string, heldQty: bigint): Order[] {
  const s = state.get(sym)!;
  const orders: Order[] = [];
  const close = priceOf(sym, closeInt);
  const r60 = ret60(sym);
  const aboveEma = s.ema !== null && close > s.ema;
  const extra = s.extraQty;
  const posValue = valueMicro(sym, heldQty, closeInt);

  // Core: buy once, on the first tradable batch that carries this symbol.
  if (!s.coreBought) {
    const notional = (equity * BigInt(CORE_BPS)) / 10000n;
    if (cash >= notional && notional >= 1000000n) {
      orders.push({
        side: "buy",
        client_id: `core-${sym}-${orderSeq++}`,
        symbol: sym,
        notional_quote_units: notional.toString(),
        max_slippage_bps: MAX_SLIP_BPS,
      });
      cash -= notional;
    }
    return orders;
  }

  // No signal history yet: hold what we have.
  if (r60 === null || s.ema === null) return orders;

  // Exit extra exposure the moment the trend is gone.
  if (extra > 0n && (r60 < 0 || !aboveEma)) {
    orders.push({
      side: "sell",
      client_id: `xout-${sym}-${orderSeq++}`,
      symbol: sym,
      qty: extra.toString(),
      max_slippage_bps: MAX_SLIP_BPS,
    });
    return orders;
  }

  // Enter extra exposure, sized by signal strength.
  if (extra === 0n && aboveEma) {
    const headroom = (equity * BigInt(MAX_POS_BPS)) / 10000n - posValue;
    if (r60 > SLEEVE_R60) {
      // Strong trend: ride it, up to the position cap.
      const spend = headroom > 0n ? (headroom < cash ? headroom : cash) : 0n;
      if (spend >= 1000000n) {
        orders.push({
          side: "buy",
          client_id: `ride-${sym}-${orderSeq++}`,
          symbol: sym,
          notional_quote_units: spend.toString(),
          max_slippage_bps: MAX_SLIP_BPS,
        });
        cash -= spend;
      }
    } else if (
      r60 > PROBE_R60 &&
      barIndex - s.lastExtraExit >= PROBE_COOLDOWN
    ) {
      // Moderate trend: a small probe, cheap if the move fizzles.
      const spend = micro(PROBE_USDC);
      if (cash >= spend && headroom >= spend) {
        orders.push({
          side: "buy",
          client_id: `probe-${sym}-${orderSeq++}`,
          symbol: sym,
          notional_quote_units: spend.toString(),
          max_slippage_bps: MAX_SLIP_BPS,
        });
        cash -= spend;
      }
    }
  }
  return orders;
}

function noteClose(sym: string, closeInt: string): void {
  const s = state.get(sym);
  if (!s) return;
  const close = priceOf(sym, closeInt);
  s.closes.push(close);
  if (s.closes.length > 240) s.closes.shift();
  s.ema =
    s.ema === null
      ? close
      : s.ema + (2 / (EMA_LEN + 1)) * (close - s.ema);
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, terminal: false });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === "hello") {
      const hello = msg as unknown as {
        symbols: {
          symbol: string;
          price_scale: number;
          qty_scale: number;
        }[];
        capital: { quote_units: string };
        warmup_bars?: number;
      };
      warmupBars = hello.warmup_bars ?? 0;
      equity = BigInt(hello.capital.quote_units);
      cash = equity;
      for (const sym of hello.symbols) {
        state.set(sym.symbol, {
          priceScale: sym.price_scale,
          qtyScale: sym.qty_scale,
          closes: [],
          ema: null,
          coreQty: 0n,
          extraQty: 0n,
          lastExtraExit: -1000000,
          coreBought: false,
        });
      }
      continue;
    }
    if (msg.type === "done") {
      process.exit(0);
    }
    if (msg.type !== "batch") continue;
    const batch = msg as unknown as {
      seq: number;
      bars: { symbol: string; c: string; t: number }[];
      fills: {
        client_id: string;
        symbol: string;
        side: string;
        status: string;
        qty: string;
      }[];
      account: {
        cash_quote_units: string;
        equity_quote_units: string;
        positions: { symbol: string; qty: string }[];
      };
    };

    if (batch.seq < warmupBars) {
      // Warm-up bars build history only; trading on them is rejected.
      for (const bar of batch.bars) noteClose(bar.symbol, bar.c);
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: batch.seq, orders: [] }) + "\n",
      );
      continue;
    }
    barIndex += 1;

    // Authoritative account first: cash, equity, each position's raw qty.
    cash = BigInt(batch.account.cash_quote_units);
    equity = BigInt(batch.account.equity_quote_units);
    const held = new Map<string, bigint>();
    for (const p of batch.account.positions) {
      held.set(p.symbol, BigInt(p.qty));
    }

    // Then the fills: each filled order lands in its bucket by client id.
    for (const fill of batch.fills) {
      if (fill.status !== "filled") continue;
      const s = state.get(fill.symbol);
      if (!s) continue;
      const qty = BigInt(fill.qty);
      if (fill.client_id.startsWith("core-")) {
        s.coreQty += qty;
        s.coreBought = true;
      } else if (
        fill.client_id.startsWith("ride-") ||
        fill.client_id.startsWith("probe-")
      ) {
        s.extraQty += qty;
      } else if (fill.client_id.startsWith("xout-")) {
        s.extraQty = 0n;
        s.lastExtraExit = barIndex;
      }
    }

    // Update history from this batch's bars, then decide per symbol.
    const orders: Order[] = [];
    for (const bar of batch.bars) noteClose(bar.symbol, bar.c);
    for (const sym of SYMBOLS) {
      const s = state.get(sym);
      if (!s) continue;
      const bar = batch.bars.find((b) => b.symbol === sym);
      if (!bar) continue; // asset missing this minute: no decision for it
      orders.push(...decide(sym, bar.c, held.get(sym) ?? 0n));
    }
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n",
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
