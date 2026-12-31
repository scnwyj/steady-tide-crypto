// Backtest the Steady Tide rules on Kraken hourly closes (public, no key).
// Rolling windows of 5 and 7 days, hourly rebalancing, fees+slippage charged on turnover.
// This is a sanity check on variance and turnover, not a forecast: one month of hourly
// data holds few independent weeks, and funding is ignored (sign unknown in advance).

const COINS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA'];
const COST = 0.00055; // 4.5bp perp fee + ~1bp slippage, per unit of turnover

async function hourlyCloses(coin) {
  const pair = `${coin}/USD`;
  const url = `https://api.kraken.com/0/public/OHLC?assetVersion=1&pair=${encodeURIComponent(pair)}&interval=60`;
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  const doc = await res.json();
  if (!doc.result) throw new Error(`${coin}: ${(doc.error || []).join(',')}`);
  const rows = doc.result[pair] || Object.values(doc.result)[0];
  return rows.map(r => ({ t: r[0], close: Number(r[4]) })).filter(r => r.close > 0);
}

function emaSeries(xs, span) {
  const k = 2 / (span + 1);
  const out = [];
  let v = xs[0];
  for (const x of xs) { v = x * k + v * (1 - k); out.push(v); }
  return out;
}

function dailyVol(closes, i) {
  const rets = [];
  for (let j = Math.max(1, i - 47); j <= i; j++) rets.push(Math.log(closes[j] / closes[j - 1]));
  if (rets.length < 12) return 0.03;
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - m) ** 2, 0) / rets.length);
  return sd * Math.sqrt(24);
}

// Target weight per coin at hour i. Sign from EMA12 vs EMA48 with a hysteresis band
// (inside the band: keep the previous sign, so chop does not flip us hourly).
function targets(data, i, cfg, prevSign) {
  const out = {};
  let gross = 0;
  for (const coin of COINS) {
    const d = data[coin];
    const fast = d.emaFast[i], slow = d.emaSlow[i];
    let sign = prevSign[coin] || 0;
    if (fast > slow * (1 + cfg.band)) sign = 1;
    else if (fast < slow * (1 - cfg.band)) sign = -1;
    else if (cfg.flatInBand) sign = 0;
    prevSign[coin] = sign;
    const volScale = Math.min(1.2, Math.max(0.4, 0.025 / Math.max(dailyVol(d.closes, i), 0.005)));
    out[coin] = sign * cfg.base * volScale;
    gross += Math.abs(out[coin]);
  }
  if (gross > cfg.grossCap) for (const c of COINS) out[c] *= cfg.grossCap / gross;
  return out;
}

function runWindow(data, start, hours, cfg) {
  let equity = 1;
  let weights = Object.fromEntries(COINS.map(c => [c, 0])); // fraction of equity, signed
  const prevSign = {};
  // warm the sign state up to the window start
  for (let i = 60; i < start; i++) targets(data, i, cfg, prevSign);
  let fills = 0, turnover = 0, peak = 1, maxDd = 0;
  const daily = [];
  let dayStartEquity = 1, haltedDay = -1;
  for (let i = start; i < start + hours - 1; i++) {
    const day = Math.floor(data.BTC.times[i] / 86400);
    if (day !== Math.floor(data.BTC.times[i - 1] / 86400)) { daily.push(equity / dayStartEquity - 1); dayStartEquity = equity; }
    const dayPnl = equity / dayStartEquity - 1;
    let tgt = targets(data, i, cfg, prevSign);
    if (dayPnl < -cfg.dailyBrake) { haltedDay = day; }
    if (haltedDay === day) tgt = Object.fromEntries(COINS.map(c => [c, 0]));
    // rebalance only on a sign change or material drift, like the live bot
    for (const c of COINS) {
      const drift = tgt[c] - weights[c];
      const signChange = Math.sign(tgt[c]) !== Math.sign(weights[c]);
      if (signChange || Math.abs(drift) > cfg.drift) {
        turnover += Math.abs(drift);
        equity *= 1 - Math.abs(drift) * COST;
        weights[c] = tgt[c];
        if (Math.abs(drift) > 0.002) fills++;
      }
    }
    let ret = 0;
    for (const c of COINS) ret += weights[c] * (data[c].closes[i + 1] / data[c].closes[i] - 1);
    equity *= 1 + ret;
    // weights drift with prices; renormalise approximately
    for (const c of COINS) weights[c] *= (data[c].closes[i + 1] / data[c].closes[i]) / (1 + ret);
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, 1 - equity / peak);
  }
  daily.push(equity / dayStartEquity - 1);
  return { ret: equity - 1, fills, turnover, maxDd, daily };
}

function mppm(daily, gamma = 10) {
  const g = daily.map(r => Math.pow(Math.max(1 + r, 1e-9), 1 - gamma));
  return (365 / (1 - gamma)) * Math.log(g.reduce((a, b) => a + b, 0) / g.length);
}

const raw = {};
for (const coin of COINS) raw[coin] = await hourlyCloses(coin);
const n = Math.min(...COINS.map(c => raw[c].length));
const data = {};
for (const c of COINS) {
  const rows = raw[c].slice(-n);
  const closes = rows.map(r => r.close);
  data[c] = { closes, times: rows.map(r => r.t), emaFast: emaSeries(closes, 12), emaSlow: emaSeries(closes, 48) };
}
console.log(`hours=${n} from=${new Date(data.BTC.times[0] * 1000).toISOString()} to=${new Date(data.BTC.times[n - 1] * 1000).toISOString()}`);
for (const c of COINS) console.log(c, 'last', data[c].closes[n - 1], 'dailyVol%', (dailyVol(data[c].closes, n - 1) * 100).toFixed(2),
  'ema12/48-1 %', ((data[c].emaFast[n - 1] / data[c].emaSlow[n - 1] - 1) * 100).toFixed(3));

const variants = [
  { name: 'base3% gross12', base: 0.03, grossCap: 0.12, band: 0.0015, drift: 0.015, dailyBrake: 0.005, flatInBand: false },
  { name: 'base5% gross18', base: 0.05, grossCap: 0.18, band: 0.0015, drift: 0.015, dailyBrake: 0.005, flatInBand: false },
  { name: 'base8% gross25', base: 0.08, grossCap: 0.25, band: 0.0015, drift: 0.02, dailyBrake: 0.007, flatInBand: false },
  { name: 'base5% flat-in-band', base: 0.05, grossCap: 0.18, band: 0.0015, drift: 0.015, dailyBrake: 0.005, flatInBand: true },
  { name: 'base5% wide-band', base: 0.05, grossCap: 0.18, band: 0.004, drift: 0.015, dailyBrake: 0.005, flatInBand: false },
  { name: 'base12% gross40', base: 0.12, grossCap: 0.40, band: 0.0015, drift: 0.02, dailyBrake: 0.01, flatInBand: false },
  { name: 'base6% gross20 flat brake35', base: 0.06, grossCap: 0.20, band: 0.0015, drift: 0.015, dailyBrake: 0.0035, flatInBand: true },
  { name: 'base6% gross20 hold brake35', base: 0.06, grossCap: 0.20, band: 0.0015, drift: 0.015, dailyBrake: 0.0035, flatInBand: false },
  { name: 'base4% gross15 flat brake30', base: 0.04, grossCap: 0.15, band: 0.0015, drift: 0.012, dailyBrake: 0.003, flatInBand: true },
];
for (const cfg of variants) {
  for (const days of [5, 7]) {
    const hours = days * 24;
    const results = [];
    for (let start = 72; start + hours < n; start += 24) results.push(runWindow(data, start, hours, cfg));
    const rets = results.map(r => r.ret).sort((a, b) => a - b);
    const pos = results.filter(r => r.ret > 0).length;
    const med = rets[Math.floor(rets.length / 2)];
    const worst = rets[0];
    const medMppm = results.map(r => mppm(r.daily)).sort((a, b) => a - b)[Math.floor(results.length / 2)];
    const avgFills = results.reduce((a, r) => a + r.fills, 0) / results.length;
    const avgDd = results.reduce((a, r) => a + r.maxDd, 0) / results.length;
    console.log(`${cfg.name} ${days}d windows=${results.length} pos=${pos}/${results.length} medRet%=${(med * 100).toFixed(3)} worst%=${(worst * 100).toFixed(3)} medMPPM=${medMppm.toFixed(2)} avgFills=${avgFills.toFixed(1)} avgMaxDd%=${(avgDd * 100).toFixed(3)}`);
  }
}
// last 5 days as a single live-like slice
const cfg = variants[1];
const r = runWindow(data, n - 5 * 24, 5 * 24, cfg);
console.log('last5d base5%', JSON.stringify({ retPct: +(r.ret * 100).toFixed(3), fills: r.fills, maxDdPct: +(r.maxDd * 100).toFixed(3), dailyPct: r.daily.map(x => +(x * 100).toFixed(3)) }));
