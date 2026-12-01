[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/oxizbinance-aox/aox-btc-race-4h-v2/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/oxizbinance-aox/aox-btc-race-4h-v2/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

# BTC 4h Scalp-Race Bot — v2

A trading bot for [make.fun's BTC 4h scalp race](https://make.fun/bounty/btc-race-4h-20261201-1000): it trades Coinbase Wrapped BTC (cbBTC) against USDC, minute by minute, on 1-minute on-chain bars from an Orca Whirlpool, with $1,000 of paper money. Nothing here trades for real.

## Strategy: trend core + RSI dip scalps + pace guardrail (v2)

v2 of the [v1 bot](https://make.fun/bounty/btc-race-4h-20261201-1000) — same
skeleton, same fill handling, pace guardrail and hard stop; only the
parameters changed, driven by a Python backtest calibrated to reproduce
v1's grade exactly (+$5.06 / 162 trades / 1 rejected / 2.79% max DD):

- **Faster core EMA (30 instead of 60):** the core buys earlier and
  catches more of the window's drift — crucial in a 240-bar race.
- **Wider scalp exits (TP +25 bps, SL -20 bps, max hold 25 bars):**
  a full round trip costs ~15 bps, so v1's +18 bp TP was nearly
  breakeven — v1 scalps lost -$5.76; wider targets shrink that loss
  to ~-$1.
- **Scalp cooldown 0:** scalp buys allowed on consecutive bars, adding
  profitable fills in this regime.

Measuring the published 24-hour dev window (1,440 bars) showed that
1-minute momentum is mean-reverting and a full round trip costs about
26 bps in fees, slippage and price impact, so pure scalping loses money.
The design therefore earns its PnL from the drift, and uses scalps
mainly to clear the race's 20-trade guardrail:

- **Core ($700):** one buy on the first bar where the close is above
  its 30-bar EMA, the 14-bar RSI is turning up, and the RSI is under 50.
  Held to the end of the window. This is the profit engine.
- **Dip scalps ($110 each, at most 2 open, no cooldown):** buy on
  RSI under 50 in an uptrend; exit at +25 bps, -20 bps, or after 25 bars.
- **Pace guardrail:** the bot tracks fills against bars elapsed and
  needs 1 fill per 12 bars. While behind pace it loosens the scalp
  signal to RSI under 60 in an uptrend, or RSI under 45 anywhere.
- **Hard stop:** an equity drawdown over 8% liquidates everything.

Deterministic: no clock, no randomness, no environment. Every decision
is a pure function of the bars and fills seen so far.

## Results on the dev window

Backtested on the published dev window with the harness's fill math
(4 bps fee, 2 bps slippage, constant-product impact against the bar's
open depth), and confirmed by the kit's own local grader
(`grade-local`, `--driver process`):
**net PnL +$12.69, 153 trades, max drawdown 2.69%, 0 rejected orders,
fees $7.25, exposure 75.2%** — above the $0 dev gate with margin, and
the 153 fills clear the race's 20-trade guardrail with room to spare.
The v2 changes (EMA30 core, wider scalp exits, cooldown 0) lifted net
PnL from v1's +$5.06 to +$12.69, matching the calibrated Python model's
prediction (+$12.69 / 153 trades / 0 rejected / 2.69% max DD) exactly.
See the implementation report in the project notes for the full
validation record, including the $100-lot rejection trap v1 fixed.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library
  only). Speaks `agent-fun/bars-replay/v1` through the vendored shim.
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte-for-byte.
- `.makefun/owner.json` — claim file naming the payout wallet.

## Run it locally

Grade it on the dev window exactly as the server will, from the
competition kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver docker
```

## License

MIT — see `LICENSE`.
