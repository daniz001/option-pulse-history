#!/usr/bin/env node
/*
 * Hourly snapshot of the Deribit option chain and futures for later research. Deribit PUBLIC data only, no API key.
 * No free source of past open interest per strike was found, so an hour that is not saved is probably lost.
 *
 * Writes one gzip file with, for BTC and ETH: the index price, every listed option with its open interest and mark IV,
 * the forward of each expiry, ATM IV / 25-delta risk reversal / butterfly at 1, 3, 7, 14 and 30 days, every future with its
 * open interest, perpetual funding, and DVOL.
 *
 * Usage: node scripts/record-chain.mjs <output file>
 * Nothing is written when any part is missing or looks wrong; the next scheduled run tries again.
 */
import { writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

const API = 'https://www.deribit.com/api/v2/public/', HOUR = 3600000, DAY = 86400000;
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const round = (v, d) => v == null || !Number.isFinite(v) ? null : Number(v.toFixed(d));

/* ---- copied unchanged from Pulse V7.24, so skew and ATM IV mean the same here ---- */
const quoteCurrency = name => String(name).split('-')[0].endsWith('_USDC') ? 'USDC' : String(name).split('-')[0];
function normCdf(x) {
  // Abramowitz & Stegun 7.1.26 applied to the error function (max error ~7.5e-8)
  const s = x < 0 ? -1 : 1, z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return 0.5 * (1 + s * y);
}
function medianOf(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
/* One row per listed expiry: forward, ATM IV, 25-delta call / put IV, risk reversal and butterfly.
   IVs are decimals. Only out-of-the-money options are used, as on a dealer's surface. */
function volSurface(contracts, now = Date.now()) {
  let pool = contracts.filter(c => quoteCurrency(c.name) !== 'USDC');
  if (!pool.length) pool = contracts;
  const byExp = new Map();
  for (const c of pool) {
    if (!(c.markIv > 0) || !(c.strike > 0) || !(c.underlying > 0)) continue;
    const T = (c.expiryTs - now) / (365 * DAY);
    if (!(T > 6 / (365 * 24))) continue;                 // under 6 hours to expiry: unstable
    if (!byExp.has(c.expiryTs)) byExp.set(c.expiryTs, { T, fwd: [], calls: [], puts: [] });
    const e = byExp.get(c.expiryTs);
    e.fwd.push(c.underlying);
    (c.type === 'call' ? e.calls : e.puts).push(c);
  }
  const rows = [];
  for (const [expiryTs, e] of [...byExp.entries()].sort((a, b) => a[0] - b[0])) {
    const F = medianOf(e.fwd), sT = Math.sqrt(e.T);
    const below = e.puts.filter(c => c.strike <= F).sort((a, b) => b.strike - a.strike)[0];
    const above = e.calls.filter(c => c.strike >= F).sort((a, b) => a.strike - b.strike)[0];
    let atm = null;
    if (below && above) {
      const ivB = below.markIv / 100, ivA = above.markIv / 100;
      atm = above.strike === below.strike ? (ivA + ivB) / 2
        : ivB + (ivA - ivB) * Math.log(F / below.strike) / Math.log(above.strike / below.strike);
    }
    const wing = list => {
      const pts = list.map(c => {
        const iv = c.markIv / 100, d1 = (Math.log(F / c.strike) + iv * iv * e.T / 2) / (iv * sT);
        return { d: Math.abs(c.type === 'call' ? normCdf(d1) : normCdf(d1) - 1), iv };
      }).filter(p => Number.isFinite(p.d)).sort((a, b) => b.d - a.d);
      for (let i = 0; i < pts.length; i++) {
        if (pts[i].d === .25) return pts[i].iv;
        if (i && pts[i - 1].d > .25 && pts[i].d < .25)
          return pts[i - 1].iv + (pts[i].iv - pts[i - 1].iv) * (pts[i - 1].d - .25) / (pts[i - 1].d - pts[i].d);
      }
      return null;
    };
    const c25 = wing(e.calls.filter(c => c.strike >= F)), p25 = wing(e.puts.filter(c => c.strike <= F));
    const rr = c25 != null && p25 != null ? c25 - p25 : null;
    const bf = c25 != null && p25 != null && atm != null ? (c25 + p25) / 2 - atm : null;
    rows.push({ expiryTs, T: e.T, F, atm, c25, p25, rr, bf });
  }
  return rows;
}
/* Constant-maturity value: ATM IV interpolated in total variance, skew and fly linearly in time.
   Returns null when the target is not bracketed by two listed expiries (no extrapolation). */
function constantMaturity(rows, days) {
  const tau = days / 365, ok = rows.filter(r => r.atm != null);
  let lo = null, hi = null;
  for (const r of ok) { if (r.T <= tau) lo = r; else if (!hi) hi = r; }
  if (lo && Math.abs(lo.T - tau) < 1e-9) return { days, atm: lo.atm, rr: lo.rr, bf: lo.bf, lo: lo.expiryTs, hi: lo.expiryTs };
  if (!lo || !hi) return null;
  const w = (tau - lo.T) / (hi.T - lo.T);
  const variance = lo.atm * lo.atm * lo.T + w * (hi.atm * hi.atm * hi.T - lo.atm * lo.atm * lo.T);
  const lin = k => lo[k] != null && hi[k] != null ? lo[k] + w * (hi[k] - lo[k]) : null;
  return { days, atm: variance > 0 ? Math.sqrt(variance / tau) : null, rr: lin('rr'), bf: lin('bf'), lo: lo.expiryTs, hi: hi.expiryTs };
}
/* ---- end of the Pulse copy ---- */

async function get(path) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(API + path, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw Error('HTTP ' + res.status);
      const { result } = await res.json();
      if (result == null) throw Error('empty answer');
      return result;
    } catch (e) { if (i === 4) throw Error(path + ': ' + e.message); await sleep(1500 * (i + 1)); }
  }
}
export function parseOption(name) {
  const m = /^(BTC|ETH)(?:_USDC)?-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:[d.]\d+)?)-(C|P)$/.exec(name), month = m ? MONTHS.indexOf(m[3]) : -1;
  return month < 0 ? null : { ccy: m[1], expiryTs: Date.UTC(2000 + Number(m[4]), month, Number(m[2]), 8), strike: Number(m[5].replace('d', '.')), type: m[6] === 'C' ? 'call' : 'put' };
}
export function buildCoin(ccy, at, { options, futures, index, perp, dvol }) {
  const rows = options.map(o => ({ o, p: parseOption(o.instrument_name) })).filter(({ p }) => p?.ccy === ccy && p.expiryTs > at);
  const contracts = rows.map(({ o, p }) => ({ name: o.instrument_name, type: p.type, strike: p.strike, expiryTs: p.expiryTs, markIv: o.mark_iv, underlying: o.underlying_price, oi: o.open_interest }));
  const stale = rows.filter(({ o }) => Math.abs(at - o.creation_timestamp) > 10 * 60000).length;
  const surface = volSurface(contracts, at), vol = {};
  for (const days of [1, 3, 7, 14, 30]) {
    const v = constantMaturity(surface, days);
    vol[days] = v ? { atm: round(v.atm, 5), rr25: round(v.rr, 5), fly25: round(v.bf, 5) } : null;
  }
  const withOi = contracts.filter(c => c.oi > 0).length, prices = index?.index_price;
  const problem = !(prices > 0) ? 'no index price' : contracts.length < 200 || withOi < 100 ? 'only ' + contracts.length + ' options, ' + withOi + ' with open interest' :
    contracts.some(c => !(c.oi >= 0)) ? 'an option without open interest' : stale > rows.length / 20 ? stale + ' stale quotes' :
    !vol[7]?.atm ? 'no 7-day IV' : !(perp?.open_interest > 0) || !Number.isFinite(perp.funding_8h) ? 'no perpetual data' : !(dvol > 0) ? 'no DVOL' : null;
  if (problem) throw Error(ccy + ': ' + problem);
  const forwards = {};
  for (const c of contracts) if (c.underlying > 0) forwards[c.name.split('-').slice(0, 2).join('-')] = round(c.underlying, 2);
  return { index: prices, dvol, vol, forwards,
    // [name, open interest in coins, mark IV %]
    options: contracts.map(c => [c.name, c.oi, round(c.markIv, 2)]).sort((a, b) => a[0] < b[0] ? -1 : 1),
    // [name, open interest as Deribit gives it (USD for coin-margined, coins for USDC), mark price]
    futures: futures.filter(f => new RegExp('^' + ccy + '(_USDC)?-[^-]+$').test(f.instrument_name)).map(f => [f.instrument_name, f.open_interest, f.mark_price]).sort((a, b) => a[0] < b[0] ? -1 : 1),
    perpetual: { mark: perp.mark_price, oiUsd: perp.open_interest, funding8h: perp.funding_8h, currentFunding: perp.current_funding, volumeUsd24h: perp.stats?.volume_usd ?? null } };
}
export async function snapshot() {
  const at = Date.now(), books = async kind => (await Promise.all(['BTC', 'ETH', 'USDC'].map(c => get('get_book_summary_by_currency?currency=' + c + '&kind=' + kind)))).flat();
  const [options, futures] = [await books('option'), await books('future')], doc = { format: 'pulse-chain-v1', at, coins: {} };
  for (const ccy of ['BTC', 'ETH']) {
    const [index, perp, vix] = await Promise.all([get('get_index_price?index_name=' + ccy.toLowerCase() + '_usd'), get('ticker?instrument_name=' + ccy + '-PERPETUAL'),
      get('get_volatility_index_data?currency=' + ccy + '&resolution=3600&start_timestamp=' + (at - 6 * HOUR) + '&end_timestamp=' + at)]);
    doc.coins[ccy] = buildCoin(ccy, at, { options, futures, index, perp, dvol: vix.data?.at(-1)?.[4] });
  }
  return doc;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = process.argv[2];
  if (!out) throw Error('Usage: node scripts/record-chain.mjs <output file>');
  const doc = await snapshot(), file = gzipSync(JSON.stringify(doc), { level: 9 });
  await writeFile(out, file);
  for (const [ccy, c] of Object.entries(doc.coins)) console.log(ccy, c.index, c.options.length + ' options', '7d IV ' + (100 * c.vol[7].atm).toFixed(1) + '%', 'RR ' + (100 * (c.vol[7].rr25 ?? NaN)).toFixed(1), 'DVOL ' + c.dvol);
  console.log(new Date(doc.at).toISOString(), file.length + ' bytes');
}
