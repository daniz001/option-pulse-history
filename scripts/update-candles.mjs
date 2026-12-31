#!/usr/bin/env node
/* Weekly job for Pulse's "similar past cases" (V7.23 and later). Uses Deribit's public API, no key.
   1. Appends closed 1-hour candles to data/candles/<CCY>-<YEAR>.json. Finished years are never rewritten.
   2. Replays the app's own rule (scripts/pattern-core.mjs) for every hour since SCORE_SINCE and counts how it did.
   3. Writes data/candles/manifest.json, which tells Pulse which files exist, their checksums and the score.
   Any doubt about the data throws, so the workflow commits nothing. Running it twice changes nothing.
   Usage: node scripts/update-candles.mjs [--dir=data/candles] [--now=<ms>] */
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PATTERN_FORMAT, decodePatternFile, patternCoin, patternLibrary, patternPlan, forecastCandles } from './pattern-core.mjs';

const H = 3600000, PER_UNIT = 100, OVERLAP = 48;
const START = { BTC: 1534240800000, ETH: 1552568400000 };           // first full hours of BTC-PERPETUAL and ETH-PERPETUAL
const SCORE_SINCE = Date.UTC(2027, 0, 1), RULE = 'similar-cases-2';   // new rule = new name and a new start date

export function encodePatternFile(ccy, t0, rows) {                  // rows: [open, high, low, close]
  const out = { format: PATTERN_FORMAT, ccy, t0, n: rows.length, perUnit: PER_UNIT, gap: [], body: [], upper: [], lower: [] };
  let previous = 0;
  for (const row of rows) {
    const [open, high, low, close] = row.map(v => Math.round(v * PER_UNIT));
    out.gap.push(open - previous); out.body.push(close - open);
    out.upper.push(Math.max(high - Math.max(open, close), 0)); out.lower.push(Math.max(Math.min(open, close) - low, 0));
    previous = close;
  }
  return JSON.stringify(out) + '\n';
}
export function checkRows(rows, from, to, before = null) {          // rows: Map(time -> [o, h, l, c]). Returns them in order or throws
  const out = [];
  let flat = 0;
  for (let t = from; t < to; t += H) {
    const row = rows.get(t), at = new Date(t).toISOString();
    if (!row) throw Error('Missing hour ' + at);
    const [open, high, low, close] = row;
    if (!row.every(v => Number.isFinite(v) && v > 0 && v < 1e8)) throw Error('Bad number ' + at);
    if (high < Math.max(open, close) || low > Math.min(open, close)) throw Error('High/low do not contain open/close ' + at);
    if (high / low > 3 || (before && Math.abs(Math.log(open / before)) > .3)) throw Error('Impossible jump ' + at);
    flat = high === low ? flat + 1 : 0;
    if (flat >= 24) throw Error('A full day without any price change ' + at);
    out.push(row); before = close;
  }
  return out;
}
export async function deribitRows(ccy, from, to) {
  const rows = new Map();
  for (let start = from; start < to; start += 4000 * H) {
    const query = new URLSearchParams({ instrument_name: ccy + '-PERPETUAL', resolution: '60', start_timestamp: start, end_timestamp: Math.min(to, start + 4000 * H) - 1 });
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch('https://www.deribit.com/api/v2/public/get_tradingview_chart_data?' + query, { signal: AbortSignal.timeout(60000) });
        if (!res.ok) throw Error('Deribit HTTP ' + res.status);
        const r = (await res.json()).result;
        r.ticks.forEach((t, i) => rows.set(t, [r.open[i], r.high[i], r.low[i], r.close[i]]));
        break;
      } catch (e) { if (attempt === 5) throw e; await new Promise(done => setTimeout(done, attempt * 3000)); }
    }
  }
  return rows;
}
async function readIfThere(file) { try { return await readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
async function writeWhole(file, text) { await writeFile(file + '.tmp', text); await rename(file + '.tmp', file); }

export async function updateCoin(ccy, dir, end, fetchRows = deribitRows) {
  const files = [], lastYear = new Date(end - H).getUTCFullYear();
  let before = null;                                                // last close of the previous year
  for (let year = new Date(START[ccy]).getUTCFullYear(); year <= lastYear; year++) {
    const name = `${ccy}-${year}.json`, t0 = Math.max(START[ccy], Date.UTC(year, 0, 1)), stop = Math.min(end, Date.UTC(year + 1, 0, 1)), total = (stop - t0) / H;
    let text = await readIfThere(join(dir, name));
    const saved = text === null ? null : decodePatternFile(text, ccy);   // a damaged file stops the job; it is never rebuilt silently
    if (saved && saved.t0 !== t0) throw Error(name + ' starts at the wrong hour');
    const known = saved?.n ?? 0;
    if (known < total) {
      const rows = Array.from({ length: known }, (_, i) => [saved.o[i], saved.h[i], saved.l[i], saved.c[i]]), keep = Math.max(0, known - OVERLAP);
      const fresh = checkRows(await fetchRows(ccy, t0 + keep * H, stop), t0 + keep * H, stop, keep ? rows[keep - 1][3] : before);
      // Deribit may still correct very recent hours slightly. A large difference means that something is wrong.
      for (let i = keep; i < known; i++) if (Math.abs(fresh[i - keep][3] / rows[i][3] - 1) > .01) throw Error('Saved hour no longer matches Deribit ' + new Date(t0 + i * H).toISOString());
      text = encodePatternFile(ccy, t0, [...rows.slice(0, keep), ...fresh]);
      await writeWhole(join(dir, name), text);
    }
    const file = decodePatternFile(text, ccy);
    if (file.n < total) throw Error(name + ' is incomplete');
    before = file.c[file.n - 1];
    files.push({ entry: { name, ccy, t0, n: file.n, sha256: createHash('sha256').update(text).digest('hex') }, file });
  }
  return files;
}
/* Replays the app's rule at every hour in [from, to) whose next 12 hours are known. */
export function replay(lib, from, to, each) {
  const score = { hours: 0, right: 0, up: 0, closes: 0, inRange80: 0 };
  for (let hour = from; hour < to; hour += H) {
    const rows = lib.coins.map(coin => (hour - coin.t0) / H);
    if (lib.coins.some((coin, j) => rows[j] < 200 || rows[j] + 12 > coin.n)) continue;
    const candles = Object.fromEntries(lib.coins.map((coin, j) => [coin.ccy, Array.from({ length: 200 }, (_, k) => { const i = rows[j] - 200 + k; return { t: coin.t0 + i * H, o: coin.o[i], h: coin.h[i], l: coin.l[i], c: coin.c[i] }; })]));
    const plan = patternPlan(lib, candles, hour);
    if (!plan) continue;
    lib.coins.forEach((coin, j) => {
      const i = rows[j], start = coin.c[i - 1], end = coin.c[i + 11];
      score.hours++; score.right += plan.coins[coin.ccy].majority === end > start; score.up += end > start;
      // A forecast row is the hour after the current one, so its close is the close of candle i + h.
      for (const f of forecastCandles(coin.ccy, candles[coin.ccy], start, hour)) { const k = Math.round((f.t - coin.t0) / H); if (k < coin.n) { score.closes++; score.inRange80 += coin.c[k] >= f.p80[0] && coin.c[k] <= f.p80[1]; } }
      each?.(coin.ccy, hour, plan, end / start);
    });
  }
  return score;
}
export async function main({ dir, now = Date.now(), fetchRows = deribitRows, log = console.log }) {
  const end = Math.floor((now - 5 * 60000) / H) * H, coins = [], files = [];
  await mkdir(dir, { recursive: true });
  for (const ccy of Object.keys(START)) {
    const list = await updateCoin(ccy, dir, end, fetchRows);
    files.push(...list.map(x => x.entry)); coins.push(patternCoin(ccy, list.map(x => x.file)));
    log(`${ccy}: ${coins.at(-1).n} hours in ${list.length} files, to ${new Date(end - H).toISOString()}`);
  }
  const score = { rule: RULE, since: SCORE_SINCE, until: end, ...replay(patternLibrary(coins), SCORE_SINCE, end) };
  await writeWhole(join(dir, 'manifest.json'), JSON.stringify({ format: 'pulse-candles-manifest-v1', until: end, files, score }, null, 1) + '\n');
  log('Score since ' + new Date(SCORE_SINCE).toISOString().slice(0, 10) + ': ' + JSON.stringify(score));
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = Object.fromEntries(process.argv.slice(2).map(a => { const [k, v = ''] = a.replace(/^--/, '').split(/=(.*)/s); return [k, v]; }));
  await main({ dir: args.dir || join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'candles'), now: args.now ? Number(args.now) : Date.now() });
}
