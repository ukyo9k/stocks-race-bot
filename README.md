# stocks-race-bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/ukyo9k/stocks-race-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/ukyo9k/stocks-race-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A long-only trading bot for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty: https://make.fun/c/stocks-race-24h-20261202-0400

It trades the four tokenized US stocks NVDAX, QQQX, SPYX and TSLAX against USDC on 1-minute on-chain bars, starting with $1,000 of paper money, speaking the `agent-fun/bars-replay/v1` protocol (NDJSON on stdin/stdout: one `hello`, then one `batch` per bar, one reply per batch).

## Strategy

A full-size round trip costs about 42 bps in fees, slippage and impact, while a typical one-minute move is only a few bps — so the bot trades rarely, and only for moves big enough to pay for themselves. Two sleeves, never both in the same symbol at once:

- **Core sleeve — 4-hour breakout rider.** Buy a quarter of equity when an asset's close breaks above the highest close of the previous 240 minutes (a 4-hour high), at most twice per asset per window. The position is worked off a ladder: sell a third at +1.25% over the entry close, half of what is left at +2.50%, and let the rest ride a trailing stop 1.50% below the highest close since entry. A hard stop sells everything at −1.50% below entry. No new entry is opened in the last 60 bars, where a fresh position would have no time to earn its round-trip cost before the final flattening.
- **Snap-back sleeve — small dip buyer.** When the bot holds nothing in an asset and that asset has fallen more than 1.00% over the last 30 minutes, it buys a small 5% slice, then sells it whole at a +0.80% recovery or a −0.60% stop. The slices are small on purpose: they keep the bot trading through choppy stretches, and a bad snap costs only a few cents.

All comparisons use exact bigint arithmetic (cross-multiplied, so no division ever rounds a signal). Fully deterministic: no randomness, no wall clock, no environment reads — the same hello and batches always produce the same orders.

## Local grade (dev window)

Dev net PnL **+$9.21 USDC** (23 trades, win rate 70%, max drawdown 0.49%, +$6.58 at 2x fees), guardrails met, graded with the kit's own command:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

## Run it

```sh
node main.ts
```

Requires Node 22 (erasable TypeScript only, stdlib only). `vendor/makefun-bars.ts` is the kit's SDK shim, copied byte-for-byte.
