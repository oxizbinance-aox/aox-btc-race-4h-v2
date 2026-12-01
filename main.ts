// BTC 4h scalp-race bot v2: "trend core + RSI dip scalps + pace guardrail".
//
// v2 of the v1 bot (same skeleton, same fill handling, pace guardrail and
// hard stop — only the parameters below changed). Hypotheses, from a
// Python backtest calibrated to reproduce v1's grade exactly
// (+$5.06 / 162 trades / 1 rejected / 2.79% max DD):
// (1) A faster EMA(30) gets the core in earlier and catches more of the
// window's drift — crucial because the race window is only 240 bars.
// (2) Wider scalp exits (TP +25 bps, SL -20 bps, max hold 25 bars):
// a full round trip costs ~15 bps, so v1's +18 bp TP was nearly
// breakeven — v1 scalps lost -$5.76; wider targets shrink that loss
// to ~-$1. (3) Scalp cooldown 0 (scalp buys allowed on consecutive
// bars) adds profitable fills in this regime.
//
// Idea, from measuring the 1,440-bar dev window: 1-minute momentum is
// mean-reverting and a full round trip costs ~26 bps, so pure scalping
// loses money. The money comes from holding the window's drift: one $700
// core position, bought on the first up-trend RSI upturn under 50 and
// held to the end. Around it, $110 dip scalps (RSI < 50 in an uptrend,
// TP +25 bps, SL -20 bps, max 25 bars, at most 2 open, no cooldown)
// add fills and a little PnL. Scalps are $110, not $100: a $100 lot's
// loss exit is worth under $100 at the close, and the harness rejects a
// sell under the $100 minimum notional unless it empties the position,
// so $100 lots get stuck and clog the concurrency slots. A $110 lot
// stays sellable even at its stop, so every exit goes through.
// A pace guardrail keeps the fill count
// above the race's 20-trade bar: when fills lag 1 per 12 bars it loosens
// the scalp signal to RSI < 60 in an uptrend, or RSI < 45 anywhere.
// A hard 8% equity-drawdown stop liquidates everything.
//
// Deterministic: no clock, no randomness, no environment. Every decision
// is a pure function of the bars and fills seen so far.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Money is USDC raw units (1 USDC = 1,000,000).
const CORE_NOTIONAL = 700_000_000n;
const TAC_NOTIONAL = 110_000_000n;
const TAC_TP_BPS = 25;
const TAC_SL_BPS = 20;
const TAC_HOLD = 25;
const MAX_CONC = 2;
const SCALP_COOLDOWN = 0;
const PACE_FACTOR = 1.2;
const STOP_DD = 0.08;
const MAX_SLIPPAGE_BPS = 100;

interface ScalpLot {
  id: string;
  qty: bigint;
  entry: bigint;
  hold: number;
}

// ---- run state (reset in onHello; one process runs one window) ----
let nCloses = 0;
let barsSeen = 0;
let prevClose: number | null = null;
let ema: number | null = null;
let gains: number[] = [];
let losses: number[] = [];
let prevRsi = 50;
let coreBought = false;
let corePending = false;
let stopped = false;
let cooldown = 0;
let fills = 0;
let equityPeak = 1_000_000_000n;
let scalpSeq = 0;
let exitSeq = 0;
const openScalps: ScalpLot[] = [];
const pendingSells = new Map<string, ScalpLot>();

function reset(): void {
  nCloses = 0;
  barsSeen = 0;
  prevClose = null;
  ema = null;
  gains = [];
  losses = [];
  prevRsi = 50;
  coreBought = false;
  corePending = false;
  stopped = false;
  cooldown = 0;
  fills = 0;
  equityPeak = 1_000_000_000n;
  scalpSeq = 0;
  exitSeq = 0;
  openScalps.length = 0;
  pendingSells.clear();
}

function onHello(state: BarsState): void {
  reset();
  const sym = state.symbols.get(SYMBOL);
  console.error(
    'hello: symbol=' + SYMBOL +
    ' price_scale=' + (sym === undefined ? '?' : sym.price_scale) +
    ' qty_scale=' + (sym === undefined ? '?' : sym.qty_scale) +
    ' fee_bps=' + state.hello.fees.fee_bps +
    ' slippage_bps=' + state.hello.fees.slippage_bps +
    ' min_notional=' + state.hello.fees.min_notional_quote_units +
    ' warmup=' + state.warmupBars,
  );
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // 1. Fold in the fills that arrived with this batch. A fill is only
  // counted once it lands; a rejected order changes nothing except the
  // bookkeeping it already caused (a rejected scalp sell returns its lot
  // to the open list, a rejected core buy clears the pending flag so the
  // buy can be retried when the signal holds).
  for (const f of batch.fills) {
    if (f.client_id.charAt(0) === '_') continue;
    if (f.status === 'filled') {
      fills += 1;
      if (f.side === 'buy') {
        if (f.client_id === 'core') {
          coreBought = true;
          corePending = false;
        } else if (f.client_id.charAt(0) === 's') {
          openScalps.push({ id: f.client_id, qty: BigInt(f.qty), entry: BigInt(f.price), hold: 0 });
        }
      } else {
        pendingSells.delete(f.client_id);
      }
    } else if (f.side === 'sell') {
      const lot = pendingSells.get(f.client_id);
      if (lot !== undefined) {
        pendingSells.delete(f.client_id);
        openScalps.push(lot);
      }
    } else if (f.client_id === 'core') {
      corePending = false;
    } else if (f.client_id.charAt(0) === 's') {
      cooldown = 0;
    }
  }

  const bar = state.latest.get(SYMBOL);
  if (bar === undefined) return [];
  const close = Number(bar.c);
  barsSeen += 1;
  nCloses += 1;

  // 2. Indicators: EMA(30) and 14-bar RSI on simple averages.
  // The first bar only seeds the EMA, exactly as the design's backtest.
  if (prevClose === null) {
    ema = close;
    prevClose = close;
    return [];
  }
  const ch = close - prevClose;
  prevClose = close;
  gains.push(ch > 0 ? ch : 0);
  losses.push(ch < 0 ? -ch : 0);
  if (gains.length > 14) gains.shift();
  if (losses.length > 14) losses.shift();
  if (ema === null) ema = close;
  ema = close * (2 / 31) + ema * (1 - 2 / 31);
  let rsi = 50;
  if (gains.length === 14) {
    let ag = 0;
    let al = 0;
    for (let i = 0; i < 14; i++) {
      ag += gains[i];
      al += losses[i];
    }
    ag /= 14;
    al /= 14;
    rsi = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  const uptrend = close > ema;
  const turning = rsi > prevRsi;
  prevRsi = rsi;

  // 3. Hard stop: equity drawdown over 8% liquidates the whole position.
  if (state.equity > equityPeak) equityPeak = state.equity;
  const dd = Number(equityPeak - state.equity) / Number(equityPeak);
  const pos = state.positions.get(SYMBOL);
  const posQty = pos === undefined ? 0n : pos.qty;
  if (dd > STOP_DD && posQty > 0n && !stopped) {
    stopped = true;
    openScalps.length = 0;
    pendingSells.clear();
    return [{ side: 'sell', symbol: SYMBOL, qty: posQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: 'stop' }];
  }
  if (stopped) return [];

  // 4. Scalp exits: TP +25 bps, SL -20 bps, or 25-bar time stop.
  // A lot is taken out of the open list when its sell is sent and only
  // comes back if the harness rejects that sell.
  const exitOrders: OrderInput[] = [];
  const stillOpen: ScalpLot[] = [];
  for (const lot of openScalps) {
    lot.hold += 1;
    const gainBps = (close / Number(lot.entry) - 1) * 10000;
    const act = gainBps >= TAC_TP_BPS || gainBps <= -TAC_SL_BPS || lot.hold >= TAC_HOLD;
    if (act) {
      exitSeq += 1;
      const cid = 'x' + String(exitSeq);
      pendingSells.set(cid, lot);
      exitOrders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
    } else {
      stillOpen.push(lot);
    }
  }
  openScalps.length = 0;
  for (const lot of stillOpen) openScalps.push(lot);

  // 5. Core: one $700 buy on the first up-trend RSI upturn under 50.
  // Whether the buy goes out or the cash is short, no scalp is bought
  // on a bar the core signal fires.
  if (!coreBought && !corePending && nCloses >= 31 && uptrend && turning && rsi < 50) {
    if (state.cash >= CORE_NOTIONAL) {
      corePending = true;
      return [
        ...exitOrders,
        { side: 'buy', symbol: SYMBOL, notional_quote_units: CORE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: 'core' },
      ];
    }
    return exitOrders;
  }

  // 6. Cooldown after a scalp buy.
  if (cooldown > 0) {
    cooldown -= 1;
    return exitOrders;
  }

  // 7. Dip scalp: strict RSI < 50 in an uptrend; loosened to RSI < 60 in
  // an uptrend, or RSI < 45 anywhere, while behind the pace of 1 fill
  // per 12 bars that the 20-trade guardrail needs.
  const behind = fills < (barsSeen / 12) * PACE_FACTOR;
  const sigStrict = uptrend && rsi < 50;
  const sigLoose = (uptrend && rsi < 60) || rsi < 45;
  const sig = behind ? sigLoose : sigStrict;
  if (sig && openScalps.length < MAX_CONC && state.cash >= TAC_NOTIONAL) {
    scalpSeq += 1;
    cooldown = SCALP_COOLDOWN;
    return [
      ...exitOrders,
      { side: 'buy', symbol: SYMBOL, notional_quote_units: TAC_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: 's' + String(scalpSeq) },
    ];
  }
  return exitOrders;
}

function onDone(state: BarsState): void {
  console.error('done: equity=' + state.equity.toString() + ' fills=' + fills + ' bars=' + barsSeen);
}

await runBars({ onHello, onBatch, onDone });
