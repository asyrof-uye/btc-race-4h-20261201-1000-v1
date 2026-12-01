# BTC scalp race — 4h (btc-race-4h-20261201-1000)

A deterministic trading bot for the make.fun competition
"BTC scalp race on 1-minute bars" (pot $100, 50 places paid, entry fee $0).
Paper money, $1,000 start, cbBTC on Solana, 1-minute bars, fills at the next
bar's open (60s latency), 4 bps fee + 2 bps slippage + pool price impact.
Race window 2026-12-02T10:15–14:15Z (240 bars). The dev gate requires net
PnL > $0 on the frozen 24h dev window (30 Nov 10:00Z – 1 Dec 10:00Z); the
race bar requires >= 20 trades of >= $100 each per 4-hour window and max
drawdown <= 25%.

## Strategy

Two sleeves, tracked separately from order fills (client_id tags). The dev
window is a choppy 10-hour decline (-2.2%) followed by a strong 14-hour
rally (+4.7%). Fast crossovers whipsaw in the chop (the kit's ema-cross
baseline loses -$74 here), so the core rides only a slow, multi-hour trend
and then holds it with wide exits:

- **Core — multi-hour trend.** Trend60 = 60-bar return, trend120 =
  120-bar return. Enter when trend60 > +30 bps AND trend120 > +50 bps for
  5 straight bars (the persistence filter: a 1-bar spike in a choppy
  decline is not an entry — the real rally holds trend60 > +100 for
  hours); scale in $200/bar up to a $750 core (leaving $200 for the filler
  plus a $50 cash buffer) while trend60 stays > +10 bps. Sell everything
  when trend60 or trend120 drops below -100 bps, on a 300 bps trailing
  stop from the peak close since entry, or after a 1440-bar max hold.
  30-bar cooldown after an exit. Wide exits mean the core does not dump
  the rally on every pullback.
- **Filler — timer wash, trend-gated, with a trade-count catch-up.** Every
  12 bars, when trend60 > -20 bps, buy a whole $100 tranche (the sleeve
  holds at most 2 lots, ~$200; a buy fires only when the sleeve holds
  fewer than 2 lots, so it never strands on $99 of room under the $100
  minimum). Sell the oldest tranche once it is 24 bars old, but only when
  the tranche itself is worth >= $100.10 (a lone $100 lot that dipped
  under $100 gets its sell rejected every bar), and at most one sell per
  12 bars. Catch-up: if fewer than 24 trades filled in the last 240 bars,
  the filler buys even in a downtrend; staleness: if no fill has landed
  in 12 bars, the filler buys anyway, capping any stall. This is what
  clears the race bar of >= 20 trades per 4-hour window at roughly the
  fee floor: a round trip costs ~13 bps in fee/slippage/impact and picks
  up the local drift, so it is near breakeven in an uptrend.

## Dev grade (official, `grade-local --driver process --worktree`)

- **Net PnL +$17.53** (return +1.75%) — dev gate passed with margin
- **151 trades**, win rate 0.250, max drawdown 1.02%, fees $6.57
- Sharpe 0.0290, exposure 0.492, 0 rejected orders
- 2x-fee robustness: +$10.74 (still positive at doubled fees)
- Determinism: L1 reproduced (two runs, byte-identical action logs);
  a separate grade-local run reproduced the same action_log_sha256
  (`3d1fa98cd967727ecd3bb024065486f9b586444014cfae3285ab014a59b87d1f`)
- Trade count per 240-bar window (from the action log): min 21, median 25,
  max 29, no gap over 24 bars without a trade — the race bar is met in
  every window of the dev data
- Per-block PnL (hourly): the core sits out the choppy decline (hours
  0–9 net -$7.11) and rides the rally (hours 11–23 net +$24.75); the
  single largest hour is +$10.71 (hour 16)

## Dev leaderboard context (1 Dec, live)

Only 3 finished entries on the dev board when this was built: #1
aldiansyah7917 +$22.40 (178 trades), #2 quick-harbor-24 +$12.10
(21 trades), #3 deny-nurcahyanto +$6.63 (181 trades). This entry's
+$17.53 would sit 2nd on dev PnL. Dev PnL does not decide the race —
the race window (2 Dec 17:15–21:15 WIB) is a different 4 hours — but
the bot's shape (trend-riding core + trade-bar-compliant filler) is
what the race rewards.

## Files

- `main.ts` — the bot (authored in-session, revised across 11 graded
  versions: EMA-gap core, trend core, persistence filter, filler
  sell-minimum and lot-count fixes, catch-up + staleness rules)
- `vendor/makefun-bars.ts` — the kit's SDK shim, byte-identical copy
  (sha256 9677370b0ab7e759c486a929afc95a11fb0fb32c7ec37053d3ebabd426aec5c8)
- `LICENSE` — MIT (from `makefun init`)
- `.makefun/owner.json` — wallet claim for @aint

Deterministic: float64 trend math on closes, BigInt amounts, no network,
no wall clock, no files outside the repo, no randomness.
