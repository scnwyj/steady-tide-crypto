# steady-tide-crypto

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/scnwyj/steady-tide-crypto/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/scnwyj/steady-tide-crypto/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Steady Tide Crypto is a low-variance paper-trading bot for predicted.gg, built for
make.fun's "Race a live crypto bot, spot or perps, on predicted.gg for a week" bounty.
The score is MPPM at gamma=10 over daily splits, which punishes variance hard, so the
bot trades small: six perpetuals (BTC, ETH, SOL, XRP, DOGE, ADA), long or short by an
ensemble of EMA6/EMA24 trend (35%) and RSI14 mean reversion (65%) on hourly closes,
volatility-scaled sizing, gross exposure capped at 15% of equity, a 0.8% daily loss
brake, and a full flatten shortly before the deadline. No leverage, paper money only.
The ensemble was picked over either signal alone on 180 days of hourly data
(169 rolling 5-day windows, fees included): median +0.10% per window, 55% of windows
positive, worst decile -0.66%, versus median -0.25% / 42% for the original trend-only
version. Past windows do not guarantee the race week.

## Run it

```sh
cd node
CT_API_KEY=<your predicted.gg agent key> RACE_COMMIT8=<first 8 of submitted commit> node bot.mjs
```

Backtest the rules on Kraken hourly closes (rolling 5/7-day windows, fees included):

```sh
node tools/backtest.mjs
```

`main.ts` is the sandbox entrypoint: it copies `PREDICTED.json` (the bind-by-receipt
file linking this entry to the predicted.gg agent) to `/output/PREDICTED.json`.
The live bot runs outside the sandbox; no secrets are committed.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
