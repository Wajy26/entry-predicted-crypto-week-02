# Archipelago Steady Crypto

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/Wajy26/entry-predicted-crypto-week-02/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/Wajy26/entry-predicted-crypto-week-02/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Bounty: https://make.fun/bounty/predicted-crypto-week-02

Live crypto paper bot on predicted.gg for the seven-day race
(2026-12-28T21:54Z to 2027-01-04T21:54Z), ranked by annualized
MPPM(gamma=10) over the eight UTC calendar-day splits. Paid places need
MPPM > 0, at least 10 crypto fills, at least 80% of orders tagged
`mf1.<commit8>.<n>`, and crypto-only fills.

## Strategy

MPPM at gamma 10 punishes variance roughly five times harder than it
rewards mean return, so this book is deliberately small and boring: fade
a stretched major, sized at most 4% of equity notional per symbol, 12%
gross cap. No martingale, no grid doubling, no averaging into a loser.

**Rule** — for BTC/ETH/SOL perpetuals (`<BASE>-PERP.HYPERLIQUID`,
`asset_class: "crypto"`), `z = (price - mean of previous 96 hourly
closes) / sd`, prices from Coinbase Exchange public candles
(predicted.gg serves no quotes). Enter against the stretch when
`|z| > 1.6`, exit when `|z| < 0.35` or price crosses to the position's
side of the mean, never add to an open position. Effective leverage is
at most ~0.12x against the venue's 5x cap, so a liquidation (which
scores -100) is not reachable at this size.

Variants were evaluated in `node/backtest.mjs`: ~180 days of Coinbase
hourly candles (BTC/ETH/SOL, 2026-07-02 to 2026-12-28), overlapping
7-day windows stepped by 24h (166 windows, correlated — a ranking
device, not independent samples), hourly rebalance to target, 10bp
taker fee on every traded delta, each window scored with
MPPM(gamma=10) over its seven daily splits. Perp funding is not
modelled; the live bot also ramps in $100 clips on a 10-minute tick
instead of jumping hourly, which lowers exposure and variance further.

| variant | median MPPM | p25 | p75 | P(MPPM>0) | median ret | median fills | median max DD |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Trend spot EMA12/48, cap 4% | -0.122 | -0.208 | 0.000 | 24% | -0.226% | 21 | 0.481% |
| Trend perp L/S EMA12/48, cap 4% | -0.141 | -0.349 | +0.104 | 33% | -0.270% | 42 | 0.732% |
| Fade z(48h) > 1.5, cap 4% | +0.023 | -0.235 | +0.127 | 53% | +0.051% | 32 | 0.463% |
| **Fade z(96h) > 1.6, cap 4% (shipped)** | **+0.074** | **-0.136** | **+0.208** | **64%** | **+0.146%** | **18** | **0.408%** |
| Fade z(96h) > 1.6, cap 8% | +0.137 | -0.287 | +0.411 | 63% | +0.291% | 18 | 0.814% |
| Buy-and-hold spot 4% x 3 | -0.055 | -0.269 | +0.116 | 42% | -0.099% | 6 | 0.742% |

Honest read: trend-following churns itself negative at a 10bp fee in
this tape; the slow fade is the only family with a positive median and
a clear P(>0) tilt, and it sits on a plateau (lookback 72-168h and
threshold 1.5-1.75 all tested similar), not a spike. Doubling size
doubles the median and the drawdown alike; at gamma=10 the shipped 4%
cap keeps the left tail shallow. Expected MPPM is modest either way —
this entry aims to beat cash par steadily, not to win a variance
lottery.

- **Clips** — at most $100 per order, 4 per symbol per 10-minute tick,
  halved on a volume-cap refusal; far below the 25%-of-equity order
  rule, and partial touch fills ramp exposure gradually. Qty orders are
  floored to the venue step per symbol (BTC 0.00001, ETH 0.0001, SOL
  0.01; a `qty_increment` refusal teaches the bot the real step and the
  clip retries), and dust left by floored clips is swept at its exact
  qty so the book can go flat. Unit tests: `node --test node/bot.test.mjs`.
- **Stops** — hard stop per position at -2.5% of its notional; daily
  loss stop -1% and peak drawdown halt -1.5% (flatten, no re-entry
  that UTC day).
- **End of race** — no new entries after 2027-01-04T18:54Z, targets
  taper to half from 19:54Z, flatten from 20:54Z so the 21:54Z
  deadline reading sees locked-in cash.
- **Fill-count guard** — clipped entries/exits normally clear the
  10-fill gate; while fills are under 11 and the book is flat, the bot
  runs small $200 BTC perp round trips (one leg per tick) so a quiet
  week with no stretched major still qualifies. It stops for good at
  11 fills and never opens while a strategy position is on.

## Layout

- `main.ts` — sandbox entrypoint: copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind-by-receipt for the fresh predicted.gg agent
  (`archipelago-steady-crypto-s26v`, custom name and avatar set before
  entry).
- `node/bind.mjs` — deterministic bind nonce + resting bind order.
- `node/bot.mjs` — the live bot (stdlib only, key via env, never
  committed).
- `node/backtest.mjs` — the variant evaluation behind the parameters.
- `AGENT.md` — build/run notes for coding agents.

## Running the live bot

```sh
cd node
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit8> AGENT_HANDLE=<handle> ONCE=1 node bot.mjs
```

The API key lives only in the local environment, never in this
repository (the competition runs with `env_secrets: false`).

## License

MIT — see `LICENSE`.
