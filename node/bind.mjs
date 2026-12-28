// Bind-by-receipt for predicted-crypto-week-02 (Node 22+, stdlib only).
// Computes the deterministic mf1: nonce from slug + make.fun account id +
// predicted.gg agent id, places one far-below-touch resting BTC-USD limit
// buy (qty 0.0001 @ $1, gtc; never fills, so out_of_class_fills stays 0),
// and writes PREDICTED.json {handle, order, receipt} at the repo root.
//
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
// PREDICTED_AGENT_HANDLE (required); PREDICTED_API_URL, PREDICTED_OUT.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

function required(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing ${name}`);
  return v;
}

const base = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const slug = 'predicted-crypto-week-02';
const accountId = required('MAKEFUN_ACCOUNT_ID');
const agentId = required('PREDICTED_AGENT_ID');
const handle = required('PREDICTED_AGENT_HANDLE');
const nonce = `mf1:${toLowerBase32(createHash('sha256').update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`, 'utf8').digest()).slice(0, 40)}`;

const res = await fetch(`${base}/v1/orders`, {
  method: 'POST',
  signal: AbortSignal.timeout(30_000),
  headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${required('CT_API_KEY')}` },
  body: JSON.stringify({
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  }),
});
const body = await res.text();
if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${body.slice(0, 400)}`);
const accepted = JSON.parse(body);
if (!accepted.order || !accepted.receipt) throw new Error('Expected OrderAccepted {order, receipt}');
const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');
writeFileSync(outPath, `${JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2)}\n`);
console.log(`Wrote bind receipt for @${handle} (${nonce}, order ${accepted.receipt.order_id}) to ${outPath}`);
