// Variant evaluation for predicted-crypto-week-02 (Node 22+, stdlib only).
//
// Data: Coinbase Exchange public hourly candles (no key) for BTC/ETH/SOL,
// ~180 days. Each variant is run over overlapping 7-day windows stepped by
// 24h (correlated windows, so read medians as a ranking device, not as
// independent samples), rebalanced hourly to its target exposure, charged
// the venue's measured ~10bp taker fee on every traded delta, flattened at
// each window end, and scored with the race metric: annualized
// MPPM(gamma=10) over the seven daily splits (365 periods/year). Signals
// use only bars up to the hour being traded. Perp funding is not modelled
// (sign varies hourly; at <=12% gross exposure it is second-order next to
// the fee). The live bot also ramps into targets in $100 clips on a
// 10-minute tick instead of jumping hourly, which lowers both exposure
// and variance versus this simulation.
//
// Variants:
//   trend-spot   long-only graded EMA12/48 momentum, 4% cap/symbol
//   trend-perp   long/short graded EMA12/48 momentum, 4% cap/symbol
//   fade-48      fade z vs 48h mean, |z|>1.5, exit |z|<0.35, 4% cap
//   fade-96      fade z vs 96h mean, |z|>1.6, exit |z|<0.35, 4% cap (live)
//   fade-96-big  same fade at 8% cap/symbol (scale check)
//   buy-hold     spot 4% x 3 held (reference)
//
// Usage: node backtest.mjs

const SYMS = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
const FEE = 0.001; // 10bp per side on traded delta

async function candles(sym) {
  const out = new Map();
  const end = Date.now();
  const span = 300 * 3600_000;
  for (let t = end - 180 * 86400_000; t < end; t += span) {
    const url =
      `https://api.exchange.coinbase.com/products/${sym}/candles?granularity=3600` +
      `&start=${new Date(t).toISOString()}&end=${new Date(Math.min(t + span, end)).toISOString()}`;
    const res = await fetch(url, { headers: { 'user-agent': 'archipelago-steady-crypto-backtest/1.0' } });
    if (!res.ok) throw new Error(`${sym} HTTP ${res.status}`);
    for (const r of await res.json()) out.set(r[0], r[4]); // [time, low, high, open, close, volume]
    await new Promise((r) => setTimeout(r, 100));
  }
  return [...out.entries()].sort((a, b) => a[0] - b[0]);
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
function emaSeries(xs, n) {
  const k = 2 / (n + 1);
  let e = xs[0];
  return xs.map((x) => (e = x * k + e * (1 - k)));
}
function mppm(daily, gamma = 10, periods = 365) {
  const g = daily.map((r) => Math.pow(1 + r, 1 - gamma));
  return (periods / (1 - gamma)) * Math.log(mean(g));
}

// Per-symbol target exposure (fraction of equity, signed) decided on bar i,
// held from bar i to i+1. Stateful for hysteresis / fade exits.
function targets(variant, closes) {
  const out = new Array(closes.length).fill(0);
  let level = 0;
  const fast = emaSeries(closes, 12);
  const slow = emaSeries(closes, 48);
  for (let i = 0; i < closes.length; i++) {
    if (variant.kind === 'hold') {
      out[i] = variant.cap;
      continue;
    }
    if (variant.kind === 'fade') {
      if (i < variant.look) continue;
      const hist = closes.slice(i - variant.look, i);
      const m = mean(hist);
      const sd = Math.sqrt(mean(hist.map((x) => (x - m) ** 2))) || 1e-9;
      const z = (closes[i] - m) / sd;
      if (level !== 0 && (Math.abs(z) < 0.35 || Math.sign(z) === Math.sign(level))) level = 0;
      if (level === 0 && Math.abs(z) > variant.z) level = -Math.sign(z);
      out[i] = level * variant.cap;
      continue;
    }
    // Graded EMA momentum with wide hysteresis (fee-aware bands).
    const diff = fast[i] / slow[i] - 1;
    const s = Math.sign(diff);
    const a = Math.abs(diff);
    let mag;
    if (a > 0.004) mag = 1;
    else if (Math.abs(level) === 1 && Math.sign(level) === s && a > 0.002) mag = 1;
    else if (a > 0.0015) mag = 0.5;
    else if (level !== 0 && diff * Math.sign(level) > -0.0005) mag = 0.5;
    else mag = 0;
    level = mag === 0 ? 0 : (mag === 0.5 && level !== 0 && a <= 0.0015 ? Math.sign(level) : s) * mag;
    if (variant.kind === 'trend-spot') level = Math.max(0, level);
    out[i] = level * variant.cap;
  }
  return out;
}

function evaluate(variant, data) {
  const tgt = {};
  for (const s of SYMS) tgt[s] = targets(variant, data[s].map((d) => d[1]));
  const n = Math.min(...SYMS.map((s) => data[s].length));
  const wins = [];
  for (let start = 168; start + 168 < n; start += 24) {
    const held = Object.fromEntries(SYMS.map((s) => [s, 0]));
    const daily = [];
    let fills = 0;
    let eq = 1;
    let peak = 1;
    let maxdd = 0;
    for (let d = 0; d < 7; d++) {
      let r = 0;
      for (let h = 0; h < 24; h++) {
        const i = start + d * 24 + h;
        let hr = 0;
        for (const s of SYMS) {
          const want = d === 6 && h === 23 ? 0 : tgt[s][i];
          const delta = want - held[s];
          if (Math.abs(delta) > 1e-9) {
            hr -= Math.abs(delta) * FEE;
            fills += 1;
            held[s] = want;
          }
          hr += held[s] * (data[s][i + 1][1] / data[s][i][1] - 1);
        }
        r += hr;
        eq *= 1 + hr;
        peak = Math.max(peak, eq);
        maxdd = Math.max(maxdd, 1 - eq / peak);
      }
      daily.push(r);
    }
    wins.push({ mppm: mppm(daily), ret: eq - 1, fills, maxdd });
  }
  const sorted = [...wins].sort((a, b) => a.mppm - b.mppm);
  const q = (f) => sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))].mppm;
  const med = (arr) => [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)];
  return {
    windows: wins.length,
    median: q(0.5),
    p25: q(0.25),
    p75: q(0.75),
    pPos: wins.filter((w) => w.mppm > 0).length / wins.length,
    medRet: med(wins.map((w) => w.ret)),
    medFills: med(wins.map((w) => w.fills)),
    medDD: med(wins.map((w) => w.maxdd)),
  };
}

const VARIANTS = [
  { name: 'trend-spot EMA12/48 cap4', kind: 'trend-spot', cap: 0.04 },
  { name: 'trend-perp EMA12/48 cap4', kind: 'trend-perp', cap: 0.04 },
  { name: 'fade-48 z>1.5 cap4', kind: 'fade', look: 48, z: 1.5, cap: 0.04 },
  { name: 'fade-96 z>1.6 cap4 (live)', kind: 'fade', look: 96, z: 1.6, cap: 0.04 },
  { name: 'fade-96 z>1.6 cap8', kind: 'fade', look: 96, z: 1.6, cap: 0.08 },
  { name: 'buy-hold spot cap4x3', kind: 'hold', cap: 0.04 },
];

async function main() {
  const data = {};
  for (const s of SYMS) {
    data[s] = await candles(s);
    console.log(
      `${s}: ${data[s].length} hourly bars ${new Date(data[s][0][0] * 1000).toISOString()}..${new Date(data[s].at(-1)[0] * 1000).toISOString()} last=${data[s].at(-1)[1]}`,
    );
  }
  console.log('\nvariant                      windows medianMPPM    p25     p75   P(>0)  medRet% medFills medMaxDD%');
  for (const v of VARIANTS) {
    const r = evaluate(v, data);
    console.log(
      `${v.name.padEnd(28)} ${String(r.windows).padStart(6)}  ${r.median.toFixed(3).padStart(9)} ${r.p25.toFixed(3).padStart(7)} ${r.p75.toFixed(3).padStart(7)}  ${(r.pPos * 100).toFixed(0).padStart(4)}%  ${(r.medRet * 100).toFixed(3).padStart(7)}  ${String(r.medFills).padStart(6)}  ${(r.medDD * 100).toFixed(3)}`,
    );
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
