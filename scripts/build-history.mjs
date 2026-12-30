#!/usr/bin/env node
/*
 * Option Pulse — daily 00:00 UTC Expiry-chart history.
 *
 * Rebuilds, for each UTC midnight, the same "nearest upcoming expiry" point that
 * Option Pulse's Expiry chart draws left of Now: buy/sell intersection bands,
 * break-even boxes and Gamma Long / Gamma Short. The maths below is copied from
 * Option_Pulse_V7.6.html (computeFutureSeries and helpers) so values match the app.
 *
 * Only Deribit PUBLIC endpoints are used. No API key, no secrets.
 *
 * Usage:
 *   node scripts/build-history.mjs                 # today's 00:00 UTC (and any missing day in the last 3)
 *   node scripts/build-history.mjs --backfill=30   # also fill the last 30 days
 *   node scripts/build-history.mjs --currencies=BTC
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DAY = 86400000, HOUR = 3600000;
const WINDOWS = { '1h': HOUR, '2h': 2 * HOUR, '4h': 4 * HOUR, '1d': DAY, '2d': 2 * DAY, '1w': 7 * DAY };
const MAX_WINDOW = Math.max(...Object.values(WINDOWS));
const HISTORY_API = 'https://history.deribit.com/api/v2';
const LIVE_API = 'https://www.deribit.com/api/v2';
const KEEP_DAYS = 400;                       // trim older records so the file stays small
const LIVE_MARK_IV_HOURS = 6;               // runs this close to midnight use live mark IV
const FORMAT = 'option-pulse-expiry-history-v1';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(process.argv.slice(2).map(a => {
  const [k, v = 'true'] = a.replace(/^--/, '').split('=');
  return [k, v];
}));
const CURRENCIES = (args.currencies || 'BTC,ETH').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
const BACKFILL = Math.max(0, Math.min(60, Number(args.backfill || 0) || 0));
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ------------------------------ Deribit ------------------------------ */
async function getJSON(base, path, params) {
  const url = base + path + '?' + new URLSearchParams(params);
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60000), headers: { 'User-Agent': 'option-pulse-history' } });
      if (res.status === 429 || res.status >= 500) throw new Error('HTTP ' + res.status);
      const j = await res.json();
      if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
      return j.result;
    } catch (e) {
      if (attempt >= 6) throw new Error(path + ' failed: ' + e.message);
      await sleep(1000 * attempt * attempt);
    }
  }
}

const MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
function parseName(name) {
  const m = /^(BTC|ETH)(?:_USDC)?-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:[d.]\d+)?)-(C|P)$/.exec(String(name));
  if (!m) return null;
  const month = MONTHS.indexOf(m[3]);
  if (month < 0) return null;
  return { ccy: m[1], expiryTs: Date.UTC(2000 + Number(m[4]), month, Number(m[2]), 8),
    strike: Number(m[5].replace('d', '.')), type: m[6] === 'C' ? 'call' : 'put' };
}
function quoteCurrency(name) { return String(name).split('-')[0].endsWith('_USDC') ? 'USDC' : 'COIN'; }
// Same as the app: Deribit amount is in underlying units; USDC options are priced in USD.
function premiumUsdValue(name, price, amount, index) {
  if (!Number.isFinite(price) || !Number.isFinite(amount) || price < 0 || amount < 0) return null;
  if (quoteCurrency(name) === 'USDC') return price * amount;
  return Number.isFinite(index) && index > 0 ? price * amount * index : null;
}

/* Every option trade for `ccy` (inverse + USDC-settled) with start <= timestamp <= end. */
async function fetchTrades(ccy, start, end) {
  const out = new Map();
  for (const currency of [ccy, 'USDC']) {
    let from = start, pages = 0;
    for (;;) {
      const r = await getJSON(HISTORY_API, '/public/get_last_trades_by_currency_and_time', {
        currency, kind: 'option', start_timestamp: from, end_timestamp: end, count: 1000, sorting: 'asc' });
      const trades = r.trades || [];
      for (const t of trades) {
        const p = parseName(t.instrument_name);
        if (!p || p.ccy !== ccy) continue;
        const key = t.instrument_name + '|' + t.trade_id;
        if (out.has(key)) continue;
        out.set(key, {
          name: t.instrument_name, ts: t.timestamp, dir: t.direction, amount: t.amount ?? t.contracts ?? 0,
          price: t.price, index: t.index_price || null, iv: t.iv, ...p,
          structureKey: t.block_trade_id ? 'b:' + t.block_trade_id : t.combo_trade_id != null ? 'c:' + t.combo_trade_id : null,
        });
      }
      pages++;
      if (!r.has_more || !trades.length) break;
      const last = trades[trades.length - 1].timestamp;
      from = last > from ? last : from + 1;   // guard against >1000 trades in one millisecond
      if (pages % 20 === 0) process.stdout.write(`  ${currency}: ${out.size} trades, at ${new Date(from).toISOString()}\n`);
      await sleep(120);
    }
  }
  return [...out.values()].sort((a, b) => a.ts - b.ts);
}

async function fetchMarkIv(ccy) {
  const iv = new Map();
  for (const currency of [ccy, 'USDC']) {
    const book = await getJSON(LIVE_API, '/public/get_book_summary_by_currency', { currency, kind: 'option' });
    for (const b of book) {
      const p = parseName(b.instrument_name);
      if (p && p.ccy === ccy && b.mark_iv != null) iv.set(b.instrument_name, b.mark_iv / 100);
    }
  }
  return iv;
}

/* ---------------- maths copied from Option_Pulse_V7.6.html ---------------- */
function normPdf(x) { return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI); }
function expiryPriceRange(spot, strikes) {
  let low = spot, high = spot;
  for (const strike of strikes) { low = Math.min(low, strike); high = Math.max(high, strike); }
  return [low * .75, high * 1.25];
}
function positionPriceGrid(spot, strikes) {
  const [low, high] = expiryPriceRange(spot, strikes);
  const prices = new Set(strikes);
  for (let i = 0; i < 420; i++) prices.add(low + (high - low) * i / 419);
  return [...prices].sort((a, b) => a - b);
}
function expiryPayoffBranches(groups, low, high) {
  const branches = { lower: null, upper: null };
  if (!groups.length || !(high > low)) return branches;
  const strikes = new Map();
  const knot = price => {
    if (!strikes.has(price)) strikes.set(price, { price, call: 0, put: 0, putValue: 0 });
    return strikes.get(price);
  };
  knot(low); knot(high);
  let premium = 0;
  for (const group of groups) { knot(group.strike)[group.type] += group.qty; premium += group.premium; }
  const knots = [...strikes.values()].sort((a, b) => a.price - b.price);
  let puts = 0;
  for (let i = knots.length - 2; i >= 0; i--) {
    const cur = knots[i], next = knots[i + 1];
    puts += next.put;
    cur.putValue = next.putValue + puts * (next.price - cur.price);
  }
  let calls = 0, callValue = 0, previous;
  for (let i = 0; i < knots.length; i++) {
    const cur = knots[i], prev = knots[i - 1];
    if (prev) callValue += calls * (cur.price - prev.price);
    const intrinsic = callValue + cur.putValue;
    const tolerance = 32 * Number.EPSILON * Math.max(1, intrinsic, Math.abs(premium));
    const value = Math.abs(intrinsic - premium) <= tolerance ? 0 : intrinsic - premium;
    if (prev && prev.price >= low && cur.price <= high && value !== previous &&
        Math.min(value, previous) <= 0 && Math.max(value, previous) >= 0) {
      const root = previous === 0 ? prev.price : value === 0 ? cur.price :
        prev.price + (cur.price - prev.price) * (-previous / (value - previous));
      branches[value < previous ? 'lower' : 'upper'] = root;
    }
    previous = value;
    calls += cur.call;
  }
  return branches;
}
function branchPrices(branches) { return [...new Set([branches.lower, branches.upper].filter(Number.isFinite))]; }
function portfolioGamma(groups) {
  const terms = [];
  for (const { strike, T, iv, qty } of groups) {
    if (!(strike > 0 && iv > 0 && T > 0 && qty)) continue;
    const volTime = iv * Math.sqrt(T);
    terms.push({ logStrike: Math.log(strike), volTime, drift: iv * iv * T / 2, weight: qty * .01 / volTime });
  }
  return price => {
    const logPrice = Math.log(price);
    let sum = 0;
    for (const term of terms) sum += term.weight * normPdf((logPrice - term.logStrike + term.drift) / term.volTime);
    return sum * price;
  };
}
function strongestGammaPeak(xs, values, gamma) {
  let best = null;
  for (let i = 1; i < xs.length - 1; i++) {
    const a = Math.abs(values[i - 1]), b = Math.abs(values[i]), c = Math.abs(values[i + 1]);
    if (!Number.isFinite(b) || b <= 1e-12 || b < a || b < c || (a === b && b === c)) continue;
    let left = xs[i - 1], right = xs[i + 1];
    for (let j = 0; j < 40; j++) {
      const x = left + (right - left) / 3, y = right - (right - left) / 3;
      if (Math.abs(gamma(x)) < Math.abs(gamma(y))) left = x; else right = y;
    }
    const price = (left + right) / 2, value = gamma(price);
    if (Number.isFinite(value) && (!best || Math.abs(value) > Math.abs(best.value))) best = { price, value };
  }
  return best;
}
function addPayoffFill(groups, c, side, qty, entry) {
  const key = c.name + '|' + side;
  let group = groups.get(key);
  if (!group) { group = { type: c.type, strike: c.strike, side, qty: 0, premium: 0 }; groups.set(key, group); }
  group.qty += qty; group.premium += qty * entry;
}
function portfolioExpiryLevels(groups, spot) {
  const priced = [...groups.values()], buy = priced.filter(g => g.side === 'long'), sell = priced.filter(g => g.side === 'short');
  const [low, high] = expiryPriceRange(spot, priced.map(g => g.strike));
  const combinedBE = { buy: expiryPayoffBranches(buy, low, high), sell: expiryPayoffBranches(sell, low, high) };
  const bands = expiryPayoffBranches(buy.length && sell.length ? priced : [], low, high);
  return { combinedBE, bands };
}
function expiryBoxBounds(p) {
  const bounds = {};
  for (const branch of ['lower', 'upper']) {
    const values = ['buy', 'sell'].map(side => p?.combinedBE?.[side]?.[branch]).filter(Number.isFinite);
    bounds[branch] = values.length ? [Math.min(...values), Math.max(...values)] : null;
  }
  return bounds;
}
/* computeFutureSeries for the NEAREST expiry with fills only (the point the chart draws
   left of Now). For that first expiry, "Each expiry" and "Through expiry" are identical. */
function nearestExpiryPoint(rows, asOf, spot) {
  let expiry = Infinity;
  for (const c of rows) if (c.expiryTs > asOf && c.created <= asOf && c.expiryTs < expiry) expiry = c.expiryTs;
  if (!Number.isFinite(expiry)) return null;
  const slice = rows.filter(c => c.expiryTs === expiry && c.created <= asOf);
  const all = { pay: new Map(), gamma: { long: new Map(), short: new Map() },
    counts: { fills: 0, priced: 0, qty: 0, pricedQty: 0, withIVQty: 0 }, missingIv: { long: false, short: false } };
  for (const c of slice) {
    const side = c.side, qty = Number(c.qty), entry = c.entry;
    if (!(qty > 0) || !Number.isFinite(qty)) continue;
    all.counts.fills++; all.counts.qty += qty;
    const good = entry != null && Number.isFinite(entry);
    if (good) { all.counts.priced++; all.counts.pricedQty += qty; addPayoffFill(all.pay, c, side, qty, entry); }
    const T = Math.max(0, (c.expiryTs - asOf) / (365 * DAY)), iv = Math.max(.01, Number(c.iv));
    if (Number.isFinite(iv) && Number.isFinite(T) && T > 0) all.counts.withIVQty += qty;
    const signed = qty * (side === 'short' ? -1 : 1);
    if (good && signed) {
      if (!Number.isFinite(iv) || !Number.isFinite(T)) all.missingIv[side] = true;
      else {
        const key = [c.name, Math.sign(signed), T, iv].join('|');
        let g = all.gamma[side].get(key);
        if (!g) { g = { type: c.type, strike: c.strike, T, iv, qty: 0 }; all.gamma[side].set(key, g); }
        g.qty += signed;
      }
    }
  }
  // How many equal-sized fills would carry the same premium: low when one or two trades dominate.
  let premium = 0, squares = 0;
  for (const c of slice) {
    const value = c.entry * c.qty;
    if (value > 0) { premium += value; squares += value * value; }
  }
  const effective = squares ? Math.round(10 * premium * premium / squares) / 10 : 0;
  const peak = side => {
    if (all.missingIv[side]) return null;
    const metadata = [...all.gamma[side].values()].filter(g => g.qty && g.T > 0);
    if (!metadata.length || !(spot > 0)) return null;
    const xs = positionPriceGrid(spot, new Set(metadata.map(g => g.strike)));
    const gamma = portfolioGamma(metadata);
    return strongestGammaPeak(xs, xs.map(gamma), gamma);
  };
  const { combinedBE, bands } = portfolioExpiryLevels(all.pay, spot);
  const long = peak('long'), short = peak('short');
  // Total gamma (Pulse V7.20): bought and sold, calls and puts, all added up as one level.
  // An IV of 0 (floored to 1%) means the exchange had none; its fake spike would win, so it is left out here.
  all.gamma.total = new Map([...all.gamma.long, ...all.gamma.short].filter(([, g]) => g.iv > .01).map(([key, g]) => [key, { ...g, qty: Math.abs(g.qty) }]));
  all.missingIv.total = all.missingIv.long || all.missingIv.short;
  const total = peak('total');
  return { t: expiry, roots: branchPrices(bands), bands, combinedBE, bounds: expiryBoxBounds({ combinedBE }),
    boxBasis: 'portfolio-buy-sell-v3', count: all.counts.fills, effective,
    long: long?.price ?? null, short: short?.price ?? null, longGamma: long?.value ?? null, shortGamma: short?.value ?? null,
    total: total?.price ?? null, totalGamma: total?.value ?? null,
    coverage: { ...all.counts }, missingPremium: all.counts.fills - all.counts.priced,
    missingIV: Number(all.missingIv.long) + Number(all.missingIv.short), partial: false, asOf };
}

/* Premium per group over ALL expiries in the window, as the app's P&L chart shows it (Pulse V7.9+):
   total USD, the time-value part (premium minus in-the-money value at each fill's index), and fills. */
function premiumGroups(rows) {
  const groups = {};
  for (const key of ['bc', 'sc', 'bp', 'sp']) groups[key] = { usd: 0, time: 0, fills: 0 };
  for (const c of rows) {
    const value = premiumUsdValue(c.name, c.price, c.qty, c.index);
    if (value == null) continue;
    const group = groups[(c.side === 'short' ? 's' : 'b') + (c.type === 'call' ? 'c' : 'p')];
    const intrinsic = c.index > 0 ? Math.max(0, c.type === 'call' ? c.index - c.strike : c.strike - c.index) * c.qty : 0;
    group.usd += value; group.time += Math.max(0, value - intrinsic); group.fills++;
  }
  for (const group of Object.values(groups)) { group.usd = Math.round(group.usd); group.time = Math.round(group.time); }
  return groups;
}

/* ------------------------------ one midnight ------------------------------ */
function buildDay(trades, asOf, markIv, debug = null) {
  // Structures (block / combo) whose legs go in opposite directions are left out,
  // matching the app's default "Spreads out" setting.
  const structures = new Map();
  for (const t of trades) {
    if (!t.structureKey || t.ts > asOf || t.ts < asOf - MAX_WINDOW - HOUR) continue;
    if (!structures.has(t.structureKey)) structures.set(t.structureKey, new Set());
    structures.get(t.structureKey).add(t.dir);
  }
  const mixed = key => key && (structures.get(key)?.size || 0) > 1;
  // Spot = index price on the last trade at/before midnight (inverse options carry the USD index).
  let spot = null, latestIv = new Map();
  for (const t of trades) {
    if (t.ts > asOf) break;
    if (t.index > 0 && quoteCurrency(t.name) !== 'USDC') spot = t.index;
    if (t.iv > 0) latestIv.set(t.name, t.iv / 100);
  }
  if (!(spot > 0)) for (const t of trades) if (t.ts <= asOf && t.index > 0) spot = t.index;
  const ivOf = name => (markIv ? markIv.get(name) : latestIv.get(name)) ?? 0;
  const windows = {};
  for (const [key, dur] of Object.entries(WINDOWS)) {
    const rows = [];
    for (const t of trades) {
      if (t.ts < asOf - dur || t.ts > asOf || !(t.expiryTs > asOf) || mixed(t.structureKey)) continue;
      rows.push({ name: t.name, type: t.type, strike: t.strike, expiryTs: t.expiryTs, created: t.ts,
        side: t.dir === 'sell' ? 'short' : 'long', qty: t.amount, price: t.price, index: t.index,
        entry: premiumUsdValue(t.name, t.price, 1, t.index), iv: ivOf(t.name) });
    }
    if (debug) debug[key] = rows;
    windows[key] = { fills: rows.length, point: nearestExpiryPoint(rows, asOf, spot), premium: premiumGroups(rows) };
  }
  return { asOf, date: new Date(asOf).toISOString().slice(0, 10), spot, ivSource: markIv ? 'mark' : 'trade', windows };
}

/* Fields introduced after a day was saved. Values that are already there never change. */
function addNewFields(saved, day) {
  for (const [key, w] of Object.entries(saved.windows)) {
    const next = day.windows[key];
    w.premium ??= next.premium;
    if (!w.point) continue;
    const same = next.point?.t === w.point.t ? next.point : null;
    if (same) w.point.effective ??= same.effective;
    if (!('total' in w.point)) { w.point.total = same?.total ?? null; w.point.totalGamma = same?.totalGamma ?? null; }
  }
}

/* ------------------------------ main ------------------------------ */
async function main() {
  const now = Date.now(), today = Math.floor(now / DAY) * DAY;
  await mkdir(join(ROOT, 'data'), { recursive: true });
  for (const ccy of CURRENCIES) {
    const file = join(ROOT, 'data', ccy + '.json');
    let doc;
    try { doc = JSON.parse(await readFile(file, 'utf8')); } catch { doc = null; }
    if (!doc || doc.format !== FORMAT) doc = { format: FORMAT, currency: ccy, windows: Object.keys(WINDOWS), days: [] };
    const have = new Map(doc.days.map(d => [d.asOf, d]));
    const complete = d => d && Object.values(d.windows).every(w => w.premium && (!w.point || 'total' in w.point));
    const lookback = Math.max(3, BACKFILL);
    const targets = [];
    for (let i = lookback - 1; i >= 0; i--) { const t = today - i * DAY; if (!complete(have.get(t))) targets.push(t); }
    if (!targets.length) { console.log(ccy + ': up to date'); continue; }
    console.log(ccy + ': computing ' + targets.map(t => new Date(t).toISOString().slice(0, 10)).join(', '));
    const markIv = now - today < LIVE_MARK_IV_HOURS * HOUR && !have.has(today) ? await fetchMarkIv(ccy) : null;
    const trades = await fetchTrades(ccy, targets[0] - MAX_WINDOW - HOUR, targets[targets.length - 1]);
    console.log(ccy + ': ' + trades.length + ' trades fetched');
    for (const asOf of targets) {
      const day = buildDay(trades, asOf, asOf === today ? markIv : null);
      if (!Object.values(day.windows).some(w => w.point)) { console.log('  ' + day.date + ': no fills, skipped'); continue; }
      const saved = have.get(asOf);
      if (saved) {   // saved before a field was recorded: add the new fields and leave the saved levels alone
        addNewFields(saved, day);
        console.log('  ' + day.date + ': new fields added');
        continue;
      }
      doc.days.push(day);
      const p = day.windows['1d'].point;
      console.log('  ' + day.date + ' spot ' + day.spot + ' · 1D fills ' + day.windows['1d'].fills +
        (p ? ' · bands ' + JSON.stringify(p.bands) + ' · gamma L/S ' + Math.round(p.long) + '/' + Math.round(p.short) : ''));
    }
    doc.days = [...new Map(doc.days.map(d => [d.asOf, d])).values()]
      .filter(d => d.asOf >= today - KEEP_DAYS * DAY).sort((a, b) => a.asOf - b.asOf);
    doc.updated = new Date().toISOString();
    await writeFile(file, JSON.stringify(doc) + '\n');
  }
}
export { addNewFields, buildDay, premiumGroups, fetchTrades, nearestExpiryPoint, premiumUsdValue, quoteCurrency, WINDOWS };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(e => { console.error(e); process.exit(1); });
