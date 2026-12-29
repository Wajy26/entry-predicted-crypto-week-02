// Offline unit tests for the venue qty-step flooring (node --test).
// Regression: 2026-12-29 BTC-PERP sells were refused HTTP 422
// qty_increment because qty was sent at 8 decimals (e.g. 0.00203346)
// instead of floored to the 0.00001 step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { floorQtyToIncrement, parseQtyIncrement } from './bot.mjs';

const close = (a, b) => Math.abs(a - b) < 1e-12;

test('BTC clip qty floors to the 0.00001 step', () => {
  // $100 clip at the 2026-12-29 04:18Z reference price.
  assert.ok(close(floorQtyToIncrement(100 / 49177.37, 0.00001), 0.00203));
});

test('exact multiples survive float error', () => {
  assert.ok(close(floorQtyToIncrement(0.00407, 0.00001), 0.00407));
  assert.ok(close(floorQtyToIncrement(0.00203, 0.00001), 0.00203));
});

test('ETH and SOL steps floor too', () => {
  assert.ok(close(floorQtyToIncrement(100 / 1580.93, 0.0001), 0.0632));
  assert.ok(close(floorQtyToIncrement(100 / 60.16, 0.01), 1.66));
});

test('qty below one step floors to zero (skip)', () => {
  assert.equal(floorQtyToIncrement(0.000009, 0.00001), 0);
  assert.equal(floorQtyToIncrement(0, 0.00001), 0);
  assert.equal(floorQtyToIncrement(-1, 0.00001), 0);
  assert.equal(floorQtyToIncrement(1, 0), 0);
});

test('increment parses out of the venue refusal', () => {
  const msg = 'HTTP 422 https://api.predicted.gg/v1/orders: {"code":"order_refused",'
    + '"details":{"increment":"0.00001","reason":"qty_increment"},'
    + '"message":"BTC-PERP.HYPERLIQUID trades in steps of 0.00001."}';
  assert.equal(parseQtyIncrement(msg), 0.00001);
  assert.equal(parseQtyIncrement('HTTP 500 boom'), null);
});
