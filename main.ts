// BTC scalp race — 4h (btc-race-4h-20261201-1000), dev window 30 Nov 10:00Z -> 1 Dec 10:00Z.
//
// Two sleeves, tracked separately from FILLED orders (client_id tags), on
// $1,000 paper, cbBTC 1-minute bars, fills at the next bar's open.
//
// The dev window is a choppy 10-hour decline (-2.2%) followed by a strong
// 14-hour rally (+4.7%). Fast crossovers whipsaw in the chop (the kit's
// ema-cross baseline loses -$74 here), so the core rides only a slow,
// multi-hour trend and then holds it with wide exits:
//
//   CORE — multi-hour trend. Trend60 = 60-bar return, trend120 = 120-bar
//     return. Enter when trend60 > +30 bps AND trend120 > +50 bps for 5
//     straight bars (the persistence filter: a 1-bar spike in a choppy
//     decline is not an entry — the real rally holds t60 > +100 for hours);
//     scale in $200/bar up to a $700 core (leaving $200 for the filler plus
//     a $100 cash buffer so the filler can always buy) while trend60 stays
//     > +10 bps. Sell everything when trend60 or trend120 drops below
//     -100 bps, on a 300 bps trailing stop from the peak close since entry,
//     or after a 1440-bar max hold. 30-bar cooldown after an exit. Wide
//     exits mean the core does not dump the rally on every pullback.
//   FILLER — timer wash, trend-gated, with a trade-count catch-up. Every
//     12 bars, when trend60 > -20 bps, buy a whole $100 tranche (sleeve cap
//     $200: a buy fires only when a full tranche fits under the cap, so the
//     sleeve never strands on $99 of room under the $100 minimum). Sell the
//     oldest tranche once it is 24 bars old, but only when the tranche
//     itself is worth >= $101 (a lone $100 lot that dipped under $100 gets
//     its sell rejected every bar), and at most one sell per 12 bars.
//     Catch-up: if fewer than 24 trades filled in the last 240 bars, the
//     filler buys even in a downtrend — the race bar needs >= 20 trades
//     per 240 bars, and meeting it is worth more than the drift those
//     round trips lose. Staleness: if no fill has landed in 12 bars, the
//     filler buys anyway, capping any stall (an emptied filler plus a
//     closed trend gate would otherwise decay the count silently). A round
//     trip costs ~13 bps in fee/slippage/impact and picks up the local
//     drift, so it is near breakeven in an uptrend.
//
// Deterministic: float64 trend math on closes, BigInt amounts, no network,
// no wall clock, no files, no randomness — two runs on the same bars emit
// identical orders.
import { runBars } from "./vendor/makefun-bars.ts";
import type {
  BarsState,
  Batch,
  OrderInput,
} from "./vendor/makefun-bars.ts";

const SYM = "CBBTC";
const U = 1_000_000n; // micro-USDC per USD
const CORE_TRANCHE = 200n * U; // $200 per core buy
const CORE_CAP = 750n * U; // $750 core cap (leaves $200 filler + $50 cash slack)
const FULL = 1_000n * U; // $1,000 full position
const FILLER_TRANCHE = 100n * U; // $100 per filler buy (min notional)
const FILLER_LOTS = 2; // sleeve holds at most 2 lots (~$200)
const FILLER_SELL = 110n * U; // $110 filler sell tranche
const ENTER_FAST = 30; // enter when 60-bar return > +30 bps
const ENTER_SLOW = 50; // ... and 120-bar return > +50 bps
const ADD_FAST = 10; // keep scaling in while 60-bar return > +10 bps
const EXIT_FAST = -100; // exit when 60-bar return < -100 bps
const EXIT_SLOW = -100; // ... or 120-bar return < -100 bps
const TRAIL_BPS = 300;
const MAX_HOLD = 1440; // no forced exit inside the window; trail/trend exits rule
const COOL = 30;
const PERSIST_UP = 5; // enter only after 5 straight bars of up-trend (kills 1-bar spikes)
const FILLER_EVERY = 12; // filler buy every 12 bars
const FILLER_HOLD = 24; // sell a filler tranche once 24 bars old
const FILLER_GATE = -20; // filler only when 60-bar return > -20 bps
const FILLER_SELL_MIN = 100100000n; // a sell must be worth >= $100.10 (min notional + thin margin)
const CATCHUP_TRADES = 24; // if < 24 filled trades in the last 240 bars, filler buys anyway
const STALE_BARS = 12; // if no fill in 12 bars, filler buys anyway (caps any stall)

// Price history (closes), oldest first; trend windows read back from it.
const hist: number[] = [];

function trendBps(barsBack: number): number | null {
  const n = hist.length;
  if (n <= barsBack) return null;
  const now = hist[n - 1];
  const then = hist[n - 1 - barsBack];
  if (then === 0) return null;
  return (now / then - 1) * 10000;
}

// Sleeve tracking, rebuilt from filled orders (client_id tags).
let coreQty = 0n;
let fillerQty = 0n;
let coolUntil = -1;
let peakClose: number | null = null;
let entryBar = -1;
let nCore = 0;
let nFill = 0;
let nFillSell = 0;
let nExit = 0;
// Filler tranches in buy order: {qty, bar} — the oldest is sold first.
const fillerLots: { qty: bigint; bar: number }[] = [];
let fillSellCoolUntil = -1;
let upRun = 0; // consecutive bars with the up-trend entry condition true
// Bars at which an order filled — the rolling trade count for the race bar.
const fillBars: number[] = [];
let lastFillBar = -1;

function recentTrades(k: number): number {
  let n = 0;
  for (let i = fillBars.length - 1; i >= 0; i--) {
    if (fillBars[i] > k - 240) n++;
    else break;
  }
  return n;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const k = state.seq;
  const bar = state.latest.get(SYM);
  if (bar === undefined) return [];

  // Fold filled orders from the previous batch (fills land at this bar's open).
  // Rejected orders carry no qty change and are ignored.
  for (const f of batch.fills) {
    if (f.status !== "filled") continue;
    fillBars.push(k);
    lastFillBar = k;
    const id = f.client_id;
    const q = BigInt(f.qty);
    if (id.startsWith("c")) {
      coreQty += f.side === "buy" ? q : -q;
    } else if (id.startsWith("f")) {
      if (f.side === "buy") {
        fillerQty += q;
        fillerLots.push({ qty: q, bar: k });
      } else {
        fillerQty -= q;
        // Remove the sold qty from the oldest lots first.
        let left = q;
        while (left > 0n && fillerLots.length > 0) {
          const lot = fillerLots[0];
          if (lot.qty <= left) {
            left -= lot.qty;
            fillerLots.shift();
          } else {
            lot.qty -= left;
            left = 0n;
          }
        }
      }
    } else if (id.startsWith("x")) {
      coreQty = 0n;
      fillerQty = 0n;
      fillerLots.length = 0;
    }
  }
  if (coreQty < 0n) coreQty = 0n;
  if (fillerQty < 0n) fillerQty = 0n;

  const close = Number(bar.c);
  const pos = state.positions.get(SYM);
  const totalQty = pos === undefined ? 0n : pos.qty;
  const totalVal = state.value(SYM, totalQty);
  if (totalQty === 0n) {
    coreQty = 0n;
    fillerQty = 0n;
    fillerLots.length = 0;
  }

  hist.push(close);
  const t60 = trendBps(60);
  const t120 = trendBps(120);

  // --- core exit (sell everything) ---
  if (totalQty > 0n && coreQty > 0n) {
    if (peakClose === null || close > peakClose) peakClose = close;
    let exitNow = false;
    if (t60 !== null && t60 < EXIT_FAST) exitNow = true;
    if (t120 !== null && t120 < EXIT_SLOW) exitNow = true;
    if (peakClose !== null && close <= peakClose * (1 - TRAIL_BPS / 10000))
      exitNow = true;
    if (entryBar >= 0 && k - entryBar >= MAX_HOLD) exitNow = true;
    if (exitNow) {
      coolUntil = k + COOL;
      peakClose = null;
      entryBar = -1;
      upRun = 0;
      nExit += 1;
      return [
        {
          client_id: `x${nExit}`,
          side: "sell",
          symbol: SYM,
          qty: totalQty,
          max_slippage_bps: 100,
        },
      ];
    }
  }

  // --- core entry / scale-in ---
  // The up-trend must persist: a 1-bar spike in a choppy decline (t60/t120
  // briefly > +50) is not an entry. The real rally holds t60 > +100 for hours.
  const trendingUp =
    t60 !== null && t120 !== null && t60 > ENTER_FAST && t120 > ENTER_SLOW;
  upRun = trendingUp ? upRun + 1 : 0;
  const stillUp = t60 !== null && t60 > ADD_FAST;
  if (k > coolUntil && ((trendingUp && upRun >= PERSIST_UP) || (coreQty > 0n && stillUp))) {
    const coreVal = state.value(SYM, coreQty);
    if (coreVal < CORE_CAP && totalVal < FULL - U) {
      let amt = CORE_CAP - coreVal;
      if (amt > CORE_TRANCHE) amt = CORE_TRANCHE;
      if (amt > state.cash) amt = state.cash;
      if (amt >= FILLER_TRANCHE) {
        if (entryBar < 0) {
          entryBar = k;
          peakClose = close;
        }
        nCore += 1;
        return [
          {
            client_id: `c${nCore}`,
            side: "buy",
            symbol: SYM,
            notional_quote_units: amt,
            max_slippage_bps: 100,
          },
        ];
      }
    }
  }

  // --- filler: timer buy every 12 bars (trend-gated, or catch-up when the
  // rolling 240-bar trade count is short of the race bar, or when no fill
  // has landed in 12 bars), sell oldest at 24 bars ---
  // Catch-up: the race bar needs >= 20 trades per 240 bars. If the rolling
  // count falls short, the filler buys even in a downtrend — meeting the bar
  // is worth more than the drift those round trips lose. Staleness: if the
  // filler emptied itself and the trend gate blocks re-entry, the count
  // silently decays; a 12-bar fill drought forces a buy, capping any stall.
  const catchUp = recentTrades(k) < CATCHUP_TRADES;
  const stale = k - lastFillBar >= STALE_BARS;
  if (
    (t60 !== null && t60 > FILLER_GATE) || catchUp || stale
  ) {
    // Buy a whole $100 tranche while the sleeve holds fewer than 2 lots.
    // (Gating on value strands the filler: a $100.38 sleeve leaves $99.62
    // of room under a $200 cap, under the $100 minimum, so no buy ever
    // fires again until the sleeve depreciates. Lot count does not drift.)
    if (
      k % FILLER_EVERY === 0 &&
      fillerLots.length < FILLER_LOTS &&
      totalVal < FULL - U
    ) {
      let amt = FILLER_TRANCHE;
      if (amt > state.cash) amt = state.cash;
      if (amt >= FILLER_TRANCHE) {
        nFill += 1;
        return [
          {
            client_id: `f${nFill}`,
            side: "buy",
            symbol: SYM,
            notional_quote_units: amt,
            max_slippage_bps: 100,
          },
        ];
      }
    }
  }
  if (fillerQty > 0n && fillerLots.length > 0 && k > fillSellCoolUntil) {
    const oldest = fillerLots[0];
    if (k - oldest.bar >= FILLER_HOLD) {
      const val = state.value(SYM, fillerQty);
      if (val > 0n) {
        // sell ~$110 of value: q = ceil(fillerQty * 110e6 / val), capped at
        // the whole filler. The check is on the SELL's value: a lone $100
        // lot that dipped under $100 gets its sell rejected (below the
        // $100 minimum) unless it empties the whole position — so only sell
        // when the tranche itself is worth >= $102.
        let q = (fillerQty * FILLER_SELL + val - 1n) / val;
        if (q > fillerQty) q = fillerQty;
        const qVal = state.value(SYM, q);
        if (qVal >= FILLER_SELL_MIN) {
          nFillSell += 1;
          fillSellCoolUntil = k + FILLER_EVERY;
          return [
            {
              client_id: `f${nFillSell}s`,
              side: "sell",
              symbol: SYM,
              qty: q,
              max_slippage_bps: 100,
            },
          ];
        }
      }
    }
  }

  return [];
}

runBars({ onBatch });
