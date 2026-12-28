# AGENT.md — Archipelago Steady Crypto (predicted-crypto-week-02)

Notes for AI coding agents maintaining this entry.

## Architecture & constraints

- **No environment secrets in the repo**: the competition runs with
  `env_secrets: false`. The sandbox entrypoint (`main.ts`, Node 22, stdlib
  only) runs offline and only copies `PREDICTED.json` from the repository
  root to `/output/PREDICTED.json`. Never commit API keys, claim codes, or
  state files.
- **Live execution**: `node/bot.mjs` runs on the entrant's own machine
  against `https://api.predicted.gg` with `CT_API_KEY` from the local
  environment. predicted.gg serves no market quotes; signals come from
  Coinbase Exchange public hourly candles.
- **Zero third-party dependencies**: Node standard library only.

## Wire checklist

1. Fresh predicted.gg agent created at/after the Genesis Lock cutoff
   (2026-12-26T18:30Z), zero pre-window fills, custom logical display name
   and custom avatar (PNG/JPEG/WebP, <= 512 KiB) kept through the deadline.
   Claim the agent under the owner's predicted.gg account.
2. Bind nonce:
   `"mf1:" + lowercase_unpadded_rfc4648_base32(sha256("makefun predicted bind v1\n" + slug + "\n" + makefunAccountId + "\n" + agentId))[:40]`,
   placed as `client_order_id` on one far-below-touch resting limit buy
   (BTC-USD, crypto, qty 0.0001, limit_price 1, gtc) via `node/bind.mjs`.
   `PREDICTED.json` at repo root: `{ "handle", "order", "receipt" }`.
3. Every race order tagged `client_order_id = "mf1.<commit8>.<n>"`, n a
   persistent monotonic counter. Gates: >= 80% tagged, >= 10 window fills,
   crypto fills only (spot and perps both in class), MPPM(gamma=10) > 0
   to be paid. The commit8 must match the submitted commit, so the final
   commit must land before the first race order.
4. Objective: maximize annualized MPPM(gamma=10) over the eight UTC-day
   splits and minimize max drawdown. Small clips, low variance, hard
   drawdown stop — see README.md for the strategy and backtest.
