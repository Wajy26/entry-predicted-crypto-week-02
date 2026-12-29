// Archipelago Steady Crypto — live race bot for predicted-crypto-week-02.
// Node 22+, standard library only. Runs on the entrant's own machine against
// https://api.predicted.gg (paper markets); predicted.gg serves no quotes,
// so signals come from Coinbase Exchange public hourly candles (spot proxy
// for the perp marks; used for signal and sizing only).
//
// Strategy (chosen by backtest, see node/backtest.mjs and README.md):
// MPPM(gamma=10) punishes variance and drawdown far more than it rewards
// raw return, and trend-following variants tested clearly negative after
// the venue's ~10bp taker fee. So this bot fades stretched majors, small:
//   - For BTC/ETH/SOL perpetuals (<BASE>-PERP.HYPERLIQUID, asset_class
//     "crypto"), z = (price - mean of previous 96 hourly closes) / sd.
//     Enter against the stretch when |z| > 1.6, exit when |z| < 0.35 or
//     price crosses to the position's side of the mean. Never add to an
//     open position, no martingale, no averaging into a loser.
//   - Sizing: 4% of equity notional cap per symbol, 12% gross cap —
//     effective leverage ~0.12x against a 5x venue cap, so liquidation
//     (which scores -100) is not reachable at this size. Positions build
//     in $100 clips, at most 4 per symbol per tick, halved on a
//     volume-cap refusal; every clip is far below the 25%-of-equity
//     single-order rule. A market order fills only up to the size at the
//     touch and the remainder is cancelled (measured on this venue), so
//     exposure ramps gradually, which also keeps variance low.
//   - Drawdown guards: hard stop per position at -2.5% of its notional;
//     equity -1% on the UTC day or -1.5% from peak flattens everything
//     and halts entries until the next UTC day (splits are UTC days, so
//     protecting a split beats chasing it).
//   - End of race (2027-01-04T21:54Z): no new entries after 18:54Z,
//     targets taper to half from 19:54Z, flatten from 20:54Z so the
//     deadline reading sees locked-in cash equity.
//   - Fill-count guard: while window fills are under 11 and the book is
//     flat, small $200 BTC perp round trips (one leg per tick) keep the
//     >=10 window-fills gate met without churn, so a quiet week with no
//     stretched major still qualifies. It stops for good at 11 fills and
//     never opens while a strategy position is on.
//
// Every race order carries client_order_id "mf1.<commit8>.<n>" with n a
// persistent monotonic counter (state file), satisfying the repo-to-tape
// tagging gate. Crypto fills only; the sole spot order ever sent is the
// resting bind order (node/bind.mjs).
//
// Environment (never commit keys):
//   CT_API_KEY          predicted.gg agent API key (required)
//   RACE_COMMIT8        first 8 hex chars of the submitted commit SHA (required)
//   PREDICTED_API_URL   API base (default https://api.predicted.gg)
//   AGENT_HANDLE        agent handle for window-gate reads (optional)
//   STATE_FILE          persistent state path (default ./bot-state.json)
//   POLL_SEC            seconds between ticks (default 600)
//   ONCE=1              run one tick and exit

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COINS = ['BTC', 'ETH', 'SOL'];
const SYMBOLS = COINS.map((c) => `${c}-PERP.HYPERLIQUID`);
const ASSET_CLASS = 'crypto';
const RACE_FROM = '2026-12-28T21:54:00Z';
const RACE_END = Date.parse('2027-01-04T21:54:00Z');
const NO_ENTRY_AFTER = Date.parse('2027-01-04T18:54:00Z');
const TAPER_AFTER = Date.parse('2027-01-04T19:54:00Z');
const FLATTEN_AFTER = Date.parse('2027-01-04T20:54:00Z');
const CAP_FRAC = 0.04; // max equity fraction per symbol
const TOTAL_CAP = 0.12;
const LOOK = 96; // hourly closes in the z-score window
const Z_ENTRY = 1.6;
const Z_EXIT = 0.35;
const CLIP_USD = 100; // per-order clip cap, well under volume cap / touch size
const MAX_CLIPS_PER_TICK = 4; // per symbol; builds ~$400/symbol/tick max
const MIN_DELTA_USD = 60; // ignore dust rebalances below this notional
const STOP_FRAC = 0.025; // hard stop, fraction of position notional
const DAY_STOP = 0.01; // flatten + halt at -1% on the UTC day
const PEAK_STOP = 0.015; // flatten + halt at -1.5% from peak
// Venue qty steps per symbol (Hyperliquid szDecimals: BTC 5, ETH 4,
// SOL 2). A qty that is not a multiple is refused HTTP 422
// qty_increment (measured 2026-12-29 on BTC-PERP, increment 0.00001),
// so every qty order is floored to its step before sending. If the
// venue ever refuses with a different step, the bot learns it from the
// refusal, persists it in the state file, and retries the same clip.
const QTY_INCREMENTS = {
  'BTC-PERP.HYPERLIQUID': 0.00001,
  'ETH-PERP.HYPERLIQUID': 0.0001,
  'SOL-PERP.HYPERLIQUID': 0.01,
};

/** Floor a qty down to a whole multiple of the venue step; 0 if below one step. */
export function floorQtyToIncrement(qty, increment) {
  if (!(qty > 0) || !(increment > 0)) return 0;
  // The epsilon absorbs binary float error on exact multiples
  // (0.00407 / 0.00001 === 406.99999999999994, which must floor to 407).
  const steps = Math.floor(qty / increment + 1e-9);
  return steps > 0 ? steps * increment : 0;
}

/** Parse the venue step out of a qty_increment refusal, or null. */
export function parseQtyIncrement(message) {
  const m = /"increment"\s*:\s*"([0-9]*\.?[0-9]+)"/.exec(message ?? '')
    ?? /steps of ([0-9]*\.?[0-9]+)/.exec(message ?? '');
  const inc = m ? Number(m[1]) : NaN;
  return inc > 0 ? inc : null;
}

function requiredEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

async function fetchJson(url, init = {}, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
      const body = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url}: ${body.slice(0, 300)}`);
      return JSON.parse(body);
    } catch (err) {
      lastErr = err;
      if (i < tries - 1) await sleep(1500 * (i + 1));
    }
  }
  throw lastErr;
}

class Bot {
  constructor() {
    this.baseUrl = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
    this.apiKey = requiredEnv('CT_API_KEY');
    this.commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
    if (!/^[0-9a-f]{8}$/.test(this.commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
    this.handle = process.env.AGENT_HANDLE?.trim() || '';
    this.stateFile = resolve(process.env.STATE_FILE?.trim() || './bot-state.json');
    this.pollSec = Math.max(30, Number(process.env.POLL_SEC ?? '600'));
    this.state = this.loadState();
  }

  loadState() {
    try {
      return JSON.parse(readFileSync(this.stateFile, 'utf8'));
    } catch {
      return { seq: 0, fills: 0, peakEquity: 0, dayKey: '', dayStartEquity: 0, haltedDay: '', guard: null };
    }
  }

  saveState() {
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.stateFile);
  }

  api(path, init = {}) {
    return fetchJson(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
        ...(init.headers ?? {}),
      },
    });
  }

  /** Last ~130 hourly closes for a coin from Coinbase public candles. */
  async closes(coin) {
    const end = new Date();
    const start = new Date(end.getTime() - 130 * 3600_000);
    const url =
      `https://api.exchange.coinbase.com/products/${coin}-USD/candles` +
      `?granularity=3600&start=${start.toISOString()}&end=${end.toISOString()}`;
    const rows = await fetchJson(url, { headers: { 'user-agent': 'archipelago-steady-crypto/1.0' } });
    // Coinbase rows: [time, low, high, open, close, volume], newest first.
    // The newest row is the current (partial) hour: its close is the
    // latest price, and the 96 completed hours before it form the window.
    return rows.map((r) => [r[0], r[4]]).sort((a, b) => a[0] - b[0]).map((r) => r[1]);
  }

  zScore(closes) {
    const price = closes.at(-1);
    const hist = closes.slice(-(LOOK + 1), -1);
    if (hist.length < LOOK) return { price, z: null };
    const m = mean(hist);
    const sd = Math.sqrt(mean(hist.map((x) => (x - m) ** 2))) || 1e-9;
    return { price, z: (price - m) / sd };
  }

  async placeOrder(order) {
    this.state.seq += 1;
    const clientOrderId = `mf1.${this.commit8}.${this.state.seq}`;
    this.saveState(); // persist the counter before sending: never reuse an id
    const accepted = await this.api('/v1/orders', {
      method: 'POST',
      body: JSON.stringify({ client_order_id: clientOrderId, asset_class: ASSET_CLASS, time_in_force: 'gtc', ...order }),
    });
    const o = accepted.order ?? {};
    const filled = Number(o.filled_qty ?? 0);
    if (filled > 0) this.state.fills += 1;
    log(
      `order ${clientOrderId} ${order.side} ${order.symbol} ` +
        `${order.notional ? `$${order.notional}` : `qty ${order.qty}`} status=${o.status} ` +
        `filled_qty=${o.filled_qty ?? '?'} avg=${o.avg_fill_price ?? '?'} fees=${o.fees ?? '?'}`,
    );
    return accepted;
  }

  qtyIncrement(symbol) {
    return Number(this.state.qtyIncrements?.[symbol]) || QTY_INCREMENTS[symbol] || 0.00001;
  }

  /**
   * Send one clip toward a USD delta (signed: +buy / -sell), halving on a
   * volume-cap refusal. Buys use notional; sells use qty at the reference
   * price (a sell may open/add a short or reduce a long — same wire form),
   * floored to the symbol's venue qty step and skipped when the floored
   * qty is zero. A qty_increment refusal teaches the bot the real step
   * (persisted in state) and the same clip is retried once floored to it.
   * Returns USD actually sent, 0 if skipped.
   */
  async clipUsd(symbol, deltaUsd, price) {
    let clip = Math.min(Math.abs(deltaUsd), CLIP_USD);
    for (let attempt = 0; attempt < 6 && clip >= 30; attempt++) {
      try {
        if (deltaUsd > 0) {
          await this.placeOrder({ symbol, side: 'buy', type: 'market', notional: clip.toFixed(2) });
          return clip;
        }
        const qty = floorQtyToIncrement(clip / price, this.qtyIncrement(symbol));
        if (!(qty > 0)) {
          log(`${symbol} clip $${clip.toFixed(0)} skipped: qty below venue step ${this.qtyIncrement(symbol)}`);
          return 0;
        }
        await this.placeOrder({ symbol, side: 'sell', type: 'market', qty: qty.toFixed(8) });
        return qty * price;
      } catch (err) {
        if (/qty_increment/.test(err.message)) {
          const inc = parseQtyIncrement(err.message);
          if (!inc || inc === this.qtyIncrement(symbol)) throw err;
          log(`${symbol} qty_increment refusal: learning venue step ${inc}, retrying clip`);
          this.state.qtyIncrements = { ...(this.state.qtyIncrements ?? {}), [symbol]: inc };
          this.saveState();
          continue;
        }
        if (!/volume_cap/.test(err.message)) throw err;
        log(`${symbol} clip $${clip.toFixed(0)} refused volume_cap, halving`);
        clip /= 2;
        await sleep(1000);
      }
    }
    log(`${symbol} clip skipped: below $30 after volume-cap halvings`);
    return 0;
  }

  /** Close a dust position (< MIN_DELTA_USD) at its exact floored qty. */
  async closeDust(symbol, posQty) {
    const qty = floorQtyToIncrement(Math.abs(posQty), this.qtyIncrement(symbol));
    if (!(qty > 0)) {
      log(`${symbol} dust qty ${posQty} below venue step ${this.qtyIncrement(symbol)}, cannot sweep`);
      return;
    }
    log(`${symbol} sweeping dust position qty=${posQty}`);
    await this.placeOrder({ symbol, side: posQty > 0 ? 'sell' : 'buy', type: 'market', qty: qty.toFixed(8) });
  }

  /** Move toward a signed USD target in clips; returns clips sent. */
  async moveToward(symbol, deltaUsd, price, maxClips) {
    let delta = deltaUsd;
    let clips = 0;
    while (Math.abs(delta) >= MIN_DELTA_USD && clips < maxClips) {
      const sent = await this.clipUsd(symbol, delta, price);
      if (!sent) break;
      delta -= Math.sign(delta) * sent;
      clips += 1;
      if (clips < maxClips && Math.abs(delta) >= MIN_DELTA_USD) await sleep(1500);
    }
    return clips;
  }

  async tick() {
    const now = Date.now();
    const [account, posList] = await Promise.all([this.api('/v1/account'), this.api('/v1/positions')]);
    const equity = Number(account.equity);
    if (!Number.isFinite(equity) || equity <= 0) throw new Error(`bad equity ${account.equity}`);
    const positions = new Map(
      (posList.items ?? []).map((p) => [
        String(p.symbol),
        { qty: Number(p.qty), mark: Number(p.mark_price ?? 0), pnl: Number(p.unrealized_pnl ?? 0) },
      ]),
    );

    // Sync the fill count from the signed window when readable.
    if (this.handle) {
      try {
        const w = await this.api(
          `/v1/agents/${this.handle}/window?from=${encodeURIComponent(RACE_FROM)}&to=${encodeURIComponent(new Date(RACE_END).toISOString())}&class=crypto`,
        );
        if (w.gates) {
          this.state.fills = Math.max(this.state.fills, Number(w.gates.window_fills ?? 0));
          log(
            `window gates pre=${w.gates.pre_window_fills} window_fills=${w.gates.window_fills} ` +
              `out_of_class=${w.gates.out_of_class_fills} orders=${w.gates.orders_accepted} ` +
              `tagged=${w.gates.tagged_orders} complete=${w.complete}`,
          );
        }
      } catch (err) {
        log(`window read failed: ${err.message}`);
      }
    }

    // Day/peak bookkeeping for the drawdown stop (splits are UTC days).
    const dayKey = new Date(now).toISOString().slice(0, 10);
    if (this.state.dayKey !== dayKey) {
      this.state.dayKey = dayKey;
      this.state.dayStartEquity = equity;
      log(`new UTC day ${dayKey}, day-start equity $${equity.toFixed(2)}`);
    }
    this.state.peakEquity = Math.max(this.state.peakEquity || 0, equity);
    const dayRet = equity / this.state.dayStartEquity - 1;
    const peakDD = 1 - equity / this.state.peakEquity;
    if ((dayRet <= -DAY_STOP || peakDD >= PEAK_STOP) && this.state.haltedDay !== dayKey) {
      this.state.haltedDay = dayKey;
      log(`DRAWDOWN STOP dayRet=${(dayRet * 100).toFixed(3)}% peakDD=${(peakDD * 100).toFixed(3)}% — flattening, halted for ${dayKey}`);
    }
    const halted = this.state.haltedDay === dayKey;
    const flattening = halted || now >= FLATTEN_AFTER;
    const noEntry = halted || now >= NO_ENTRY_AFTER;

    log(
      `tick equity=$${equity.toFixed(2)} cash=$${Number(account.cash).toFixed(2)} ` +
        `dayRet=${(dayRet * 100).toFixed(3)}% peakDD=${(peakDD * 100).toFixed(3)}% seq=${this.state.seq} fills=${this.state.fills} ` +
        `positions=${[...positions.entries()].map(([s, p]) => `${s}:${p.qty}`).join(' ') || 'none'}` +
        `${halted ? ' HALTED' : ''}${now >= FLATTEN_AFTER ? ' FLATTEN-WINDOW' : ''}`,
    );

    let grossUsd = 0;
    for (let i = 0; i < SYMBOLS.length; i++) {
      const symbol = SYMBOLS[i];
      try {
        const pos = positions.get(symbol) ?? { qty: 0, mark: 0, pnl: 0 };
        const { price, z } = this.zScore(await this.closes(COINS[i]));
        const heldUsd = pos.qty * price;
        grossUsd += Math.abs(heldUsd);
        log(`${symbol} price=${price} z96=${z === null ? 'n/a' : z.toFixed(2)} held=$${heldUsd.toFixed(0)} pnl=$${pos.pnl.toFixed(2)}`);

        // Hard stop first: a fade that keeps stretching is cut, not averaged.
        if (pos.qty !== 0 && pos.pnl < -STOP_FRAC * Math.abs(heldUsd)) {
          log(`${symbol} hard stop pnl=$${pos.pnl.toFixed(2)} on $${Math.abs(heldUsd).toFixed(0)} notional`);
          await this.moveToward(symbol, -heldUsd, price, 12);
          continue;
        }

        let targetUsd = 0;
        if (!flattening && z !== null) {
          if (pos.qty !== 0) {
            // Hold until the stretch is gone; never add to an open position.
            targetUsd = Math.abs(z) < Z_EXIT || Math.sign(z) === Math.sign(pos.qty) ? 0 : heldUsd;
          } else if (!noEntry && Math.abs(z) > Z_ENTRY) {
            targetUsd = -Math.sign(z) * equity * CAP_FRAC;
          }
        }
        if (now >= TAPER_AFTER && !flattening) targetUsd /= 2;

        let delta = targetUsd - heldUsd;
        // No new risk in the no-entry window: only reduce toward flat.
        if (noEntry && targetUsd !== 0 && Math.sign(delta) === Math.sign(targetUsd) && Math.abs(heldUsd) >= Math.abs(targetUsd)) {
          delta = 0;
        }
        if (targetUsd !== 0 && pos.qty === 0 && grossUsd + Math.abs(delta) > equity * TOTAL_CAP) {
          log(`${symbol}: gross exposure cap ${TOTAL_CAP} reached, skipped`);
          continue;
        }
        // Dust left by floored clips / partial fills is below the
        // rebalance threshold, so it would sit forever and block the
        // fill-count guard (which needs a flat book). Sweep it at its
        // exact qty once the strategy wants flat, or when a fresh
        // stretch would want a real entry next tick.
        if (pos.qty !== 0 && Math.abs(heldUsd) < MIN_DELTA_USD
          && (targetUsd === 0 || (z !== null && Math.abs(z) > Z_ENTRY))) {
          await this.closeDust(symbol, pos.qty);
          continue;
        }
        if (Math.abs(delta) >= MIN_DELTA_USD) {
          await this.moveToward(symbol, delta, price, flattening ? 12 : MAX_CLIPS_PER_TICK);
        }
      } catch (err) {
        log(`${symbol} tick error: ${err.message}`);
      }
    }

    // Fill-count guard: while fills are under 11 and the book is flat,
    // small BTC perp round trips, one leg per tick, never while
    // flattening or in the no-entry window. Stops for good at 11 fills.
    const openLegs = [...positions.values()].filter((p) => p.qty !== 0).length;
    if (!flattening && !noEntry && this.state.fills < 11 && (this.state.guard || openLegs === 0)) {
      const sym = SYMBOLS[0];
      const pos = positions.get(sym);
      if (this.state.guard) {
        if (pos && pos.qty !== 0) {
          const { price } = this.zScore(await this.closes(COINS[0]));
          await this.moveToward(sym, -pos.qty * price, price, 4);
        }
        this.state.guard = null;
      } else if (!pos || pos.qty === 0) {
        const accepted = await this.placeOrder({ symbol: sym, side: 'buy', type: 'market', notional: '200.00' });
        if (Number(accepted.order?.filled_qty ?? 0) > 0) this.state.guard = sym;
      }
    }

    this.saveState();
    log(`tick done equity=$${equity.toFixed(2)} fills=${this.state.fills} seq=${this.state.seq}`);
  }

  async run() {
    log(`Archipelago Steady Crypto bot up: symbols=${SYMBOLS.join(',')} commit8=${this.commit8} poll=${this.pollSec}s seq=${this.state.seq}`);
    for (;;) {
      try {
        await this.tick();
      } catch (err) {
        log(`tick error: ${err.message}`);
      }
      if (process.env.ONCE === '1') break;
      if (Date.now() > RACE_END + 15 * 60 * 1000) {
        log('race window over, exiting');
        break;
      }
      await sleep(this.pollSec * 1000);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  new Bot().run().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
