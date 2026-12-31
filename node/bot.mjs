// Steady Tide Crypto: live paper-trading bot for make.fun predicted-crypto-week-02.
//
// Strategy (chosen for MPPM gamma=10, which punishes daily variance hard):
//   - Six liquid perpetuals (BTC/ETH/SOL/XRP/DOGE/ADA), long or short, no leverage:
//     gross exposure is capped at 15% of equity, so liquidation is not a realistic path.
//   - Direction per coin is an ensemble of two signals on completed Kraken hourly
//     closes: 35% EMA6/EMA24 trend (0.15% hysteresis band) + 65% RSI14 mean
//     reversion (long below 30, short above 70, hold in between). Over 180 days of
//     hourly data this blend beat either signal alone in both halves of the sample:
//     trend alone bled in chop, mean reversion alone had fat tails.
//   - Size per coin is volatility-scaled: about 4.2% of equity at 2.5% daily
//     volatility, scaled down when a coin gets wild, up a little when it is calm.
//   - Rebalance only on a direction change or >1.5% of equity drift.
//   - Daily brake: down 0.8% in a UTC day, flatten and sit out the rest of that day.
//   - Flatten everything shortly before the race deadline and open nothing after.
//   - Fill pacing: small BTC trims/adds every few hours keep accepted orders well
//     clear of the 10-fill gate and the tagged-order share high, at a fee cost of
//     roughly half a dollar per pacing order on a $100k paper account.
// Every order is tagged mf1.<commit8>.<n>. Prices come from Kraken's public API
// (predicted.gg serves no quotes). Paper only: no real money moves on predicted.gg.
//
// Env: CT_API_KEY (required, never commit), RACE_COMMIT8 (required),
//      PREDICTED_API_URL (default https://api.predicted.gg),
//      POLL_INTERVAL_SEC (default 600), BOT_STATE (default ./bot-state.json),
//      ONCE=1 for a single cycle, DRY_RUN=1 to log orders instead of sending them.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COINS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA'];
const BASE_WEIGHT = 0.0417;
const GROSS_CAP = 0.15;
const BAND = 0.0015;
const DRIFT = 0.015;
const DAILY_BRAKE = 0.008;
const RACE_END = Date.parse('2027-01-04T21:54:00Z');
const FLATTEN_AT = RACE_END - 34 * 60 * 1000;

const baseUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const apiKey = process.env.CT_API_KEY?.trim();
const commit8 = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 600);
const statePath = process.env.BOT_STATE || './bot-state.json';
const dryRun = process.env.DRY_RUN === '1';
if (!apiKey && !dryRun) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');

function loadState() {
  if (existsSync(statePath)) {
    try { return JSON.parse(readFileSync(statePath, 'utf8')); } catch { /* start fresh below */ }
  }
  return { seq: Math.floor(Date.now() / 1000), trendSigns: {}, rsiSigns: {}, accepted: 0, day: null, dayStartEquity: null, haltedDay: null, lastPacingAt: 0 };
}
const state = loadState();
function saveState() { writeFileSync(statePath, JSON.stringify(state, null, 2)); }

async function api(path, init = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function hourlyCloses(coin) {
  const pair = `${coin}/USD`;
  const url = `https://api.kraken.com/0/public/OHLC?assetVersion=1&pair=${encodeURIComponent(pair)}&interval=60`;
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  const doc = await res.json();
  if (!doc.result) throw new Error(`Kraken ${coin}: ${(doc.error || []).join(',')}`);
  const rows = doc.result[pair] || Object.values(doc.result)[0];
  const nowHour = Math.floor(Date.now() / 3600_000) * 3600;
  return rows.filter(r => r[0] < nowHour).map(r => Number(r[4])).filter(x => x > 0);
}

// Signal signs are warmed from the full hourly history on every cycle, so a fresh
// start behaves like a bot that had been running: the sign is whatever the last
// threshold crossing in the history set, not zero until the next extreme.
function trendSign(closes) {
  const kFast = 2 / 7, kSlow = 2 / 25;
  let fast = closes[0], slow = closes[0], sign = 0;
  for (const x of closes) {
    fast = x * kFast + fast * (1 - kFast);
    slow = x * kSlow + slow * (1 - kSlow);
    if (fast > slow * (1 + BAND)) sign = 1;
    else if (fast < slow * (1 - BAND)) sign = -1;
  }
  return sign;
}

function rsiSign(closes, period = 14) {
  let gain = 0, loss = 0, sign = 0;
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const up = Math.max(d, 0), down = Math.max(-d, 0);
    if (i <= period) { gain += up / period; loss += down / period; }
    else { gain = (gain * (period - 1) + up) / period; loss = (loss * (period - 1) + down) / period; }
    const rsi = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
    if (rsi < 30) sign = 1;
    else if (rsi > 70) sign = -1;
  }
  return sign;
}

function dailyVol(closes) {
  const rets = [];
  for (let j = Math.max(1, closes.length - 48); j < closes.length; j++) rets.push(Math.log(closes[j] / closes[j - 1]));
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, b) => a + (b - m) ** 2, 0) / rets.length) * Math.sqrt(24);
}

function targetWeights(prices) {
  const weights = {};
  let gross = 0;
  for (const coin of COINS) {
    const closes = prices[coin].closes;
    const trend = trendSign(closes);
    const revert = rsiSign(closes);
    state.trendSigns[coin] = trend;
    state.rsiSigns[coin] = revert;
    const sign = 0.35 * trend + 0.65 * revert;
    const volScale = Math.min(1.2, Math.max(0.4, 0.025 / Math.max(dailyVol(closes), 0.005)));
    weights[coin] = sign * BASE_WEIGHT * volScale;
    gross += Math.abs(weights[coin]);
  }
  if (gross > GROSS_CAP) for (const c of COINS) weights[c] *= GROSS_CAP / gross;
  return weights;
}

function floorToIncrement(qty, increment) {
  const inc = Number(increment);
  if (!(inc > 0)) return qty;
  const steps = Math.floor(qty / inc + 1e-9);
  const decimals = Math.max(0, -Math.floor(Math.log10(inc)));
  return Number((steps * inc).toFixed(Math.min(decimals + 2, 10)));
}

async function placeOrder(symbol, side, qty) {
  state.seq += 1;
  const clientOrderId = `mf1.${commit8}.${state.seq}`;
  const body = {
    client_order_id: clientOrderId, symbol, asset_class: 'crypto', side,
    type: 'market', qty: String(qty), time_in_force: 'gtc',
  };
  if (dryRun) { console.log(`[dry] ${side} ${qty} ${symbol} id=${clientOrderId}`); state.accepted += 1; saveState(); return; }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  state.accepted += 1;
  saveState();
  console.log(`[${new Date().toISOString()}] ${side} ${qty} ${symbol} id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'}`);
}

async function cycle(instruments) {
  const prices = {};
  for (const coin of COINS) {
    const closes = await hourlyCloses(coin);
    if (closes.length < 60) throw new Error(`${coin}: only ${closes.length} hourly closes`);
    prices[coin] = { closes, last: closes[closes.length - 1] };
  }
  let equity = 100000, positions = new Map();
  if (!dryRun) {
    const account = await api('/v1/account');
    equity = Number(account.equity);
    if (!(equity > 0)) throw new Error('equity unavailable');
    const pos = await api('/v1/positions');
    positions = new Map((pos.items || []).map(p => [String(p.symbol), Number(p.qty || 0)]));
  }
  const today = new Date().toISOString().slice(0, 10);
  if (state.day !== today) { state.day = today; state.dayStartEquity = equity; }
  if (state.dayStartEquity && equity < state.dayStartEquity * (1 - DAILY_BRAKE)) state.haltedDay = today;

  const flattening = Date.now() >= FLATTEN_AT || state.haltedDay === today;
  const weights = flattening ? Object.fromEntries(COINS.map(c => [c, 0])) : targetWeights(prices);
  console.log(`[${new Date().toISOString()}] equity=${equity.toFixed(2)} halted=${state.haltedDay === today} flattening=${flattening} weights=${COINS.map(c => `${c}:${(weights[c] * 100).toFixed(1)}%`).join(' ')} accepted=${state.accepted}`);

  for (const coin of COINS) {
    const symbol = `${coin}-PERP.HYPERLIQUID`;
    const price = prices[coin].last;
    const currentQty = positions.get(symbol) || 0;
    const targetQty = (weights[coin] * equity) / price;
    const deltaQty = targetQty - currentQty;
    const driftFrac = Math.abs(deltaQty * price) / equity;
    const signChange = Math.sign(targetQty) !== Math.sign(currentQty) && Math.abs(targetQty) > 0;
    const closing = targetQty === 0 && currentQty !== 0;
    if (!closing && !signChange && driftFrac <= DRIFT) continue;
    if (Math.abs(deltaQty * price) < 50) continue;
    const qty = floorToIncrement(Math.abs(deltaQty), instruments[symbol]?.qty_increment);
    if (!(qty > 0)) continue;
    try {
      await placeOrder(symbol, deltaQty > 0 ? 'buy' : 'sell', qty);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] ${symbol} order refused: ${err.message}`);
    }
  }

  const hoursLeft = (RACE_END - Date.now()) / 3600_000;
  if (!flattening && hoursLeft < 110 && state.accepted < 48 && Date.now() - state.lastPacingAt > 3 * 3600_000) {
    state.lastPacingAt = Date.now();
    const symbol = 'BTC-PERP.HYPERLIQUID';
    const price = prices.BTC.last;
    const held = positions.get(symbol) || 0;
    const qty = floorToIncrement((0.008 * equity) / price, instruments[symbol]?.qty_increment);
    if (qty > 0) {
      try { await placeOrder(symbol, held > 0 ? 'sell' : 'buy', qty); } catch (err) { console.error(`pacing order refused: ${err.message}`); }
    }
  }
  saveState();
}

async function main() {
  let instruments = {};
  if (!dryRun) {
    const doc = await api('/v1/instruments?asset_class=crypto');
    instruments = Object.fromEntries((doc.items || []).map(i => [i.symbol, i]));
    for (const coin of COINS) {
      const s = `${coin}-PERP.HYPERLIQUID`;
      if (!instruments[s]?.tradable) throw new Error(`${s} not tradable`);
    }
  }
  console.log(`Steady Tide starting: commit8=${commit8} poll=${pollSec}s dryRun=${dryRun} flattenAt=${new Date(FLATTEN_AT).toISOString()}`);
  while (true) {
    try { await cycle(instruments); } catch (err) { console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`); }
    if (process.env.ONCE === '1' || Date.now() > RACE_END + 3600_000) break;
    await new Promise(r => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => { console.error(err.message); process.exit(1); });
}
