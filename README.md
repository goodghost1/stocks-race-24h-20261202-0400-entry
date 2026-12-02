[![competition](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/goodghost1/stocks-race-24h-20261202-0400-entry/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/goodghost1/stocks-race-24h-20261202-0400-entry/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# Stocks Race Bot — Core + Signal-Scaled Trend Sleeve

A trading bot for the make.fun stocks race (NVDAX, QQQX, SPYX, TSLAX on
1-minute bars, protocol `agent-fun/bars-replay/v1`). It runs as
`node main.ts` with the Node 22 standard library only.

## Idea

The dev window is a slow upward grind with tiny one-minute moves, and a
full round trip costs about 42 bps in fee, slippage and impact, so chasing
every wiggle loses money. The bot therefore holds a 60% core (15% of
equity in each of the four assets) from the first tradable bar to the end,
and only adds exposure when the trend is strong enough to pay for the
round trip:

- **Strong trend** — 60-bar return above 1.2% with price above its
  96-bar EMA: buy up to a 48% position weight and ride it.
- **Moderate trend** — 60-bar return above 0.2%, also above the EMA:
  buy a small $10 probe, cheap if the move fizzles.
- **Exit** — extra exposure is sold as soon as the 60-bar return turns
  negative or price falls back below the EMA, so a ride never turns into
  a hold through a reversal. The core is never sold.

No shorts, no leverage, no clock, no network, no randomness: every order
is a pure function of the bars the harness sent, so two runs on the same
data agree exactly. Orders cap slippage at 250 bps and never let one
position pass 48% of equity.

## Files

- `main.ts` — the whole bot (protocol, signals, sizing, books).
- `LICENSE` — MIT.

## Local grade

From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```
