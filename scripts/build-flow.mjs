#!/usr/bin/env node
/*
 * Pulse V7.19: two small nightly files per coin, both cut at 00:00 UTC. Deribit PUBLIC data only.
 *
 *   data/flow-<CCY>.json   the flow pressure reading of each midnight and the price at that moment,
 *                          so Pulse can score the reading against what happened next. Saved days are never changed.
 *   data/week-<CCY>.json   the last 7 days of fills added up per option and side (replaced every night).
 *                          Pulse adds today's fills to it to compare a week of trades with the last 24 hours.
 *
 * Usage: node scripts/build-flow.mjs [--currencies=BTC]
 */
import { readFile, writeFile, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fetchTrades, premiumUsdValue, quoteCurrency } from './build-history.mjs';
import { FLOW_RULE, flowReading } from './flow-core.mjs';

const DAY = 86400000, LOOKBACK = 3;          // a missed night is filled in for up to 3 days
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
const round = (v, d) => Number(v.toFixed(d));

/* Legs of blocks and combos that go in opposite directions are one bet, so they are left out (Pulse: "Spreads out"). */
function withoutSpreads(trades) {
  const dirs = new Map();
  for (const t of trades) if (t.structureKey) dirs.set(t.structureKey, (dirs.get(t.structureKey) || new Set()).add(t.dir));
  return trades.filter(t => !((dirs.get(t.structureKey)?.size || 0) > 1));
}
function flowDay(trades, asOf) {
  const seen = trades.filter(t => t.ts > asOf - DAY && t.ts <= asOf), iv = new Map();
  let spot = null;
  for (const t of seen) {                     // oldest first: the last value wins
    if (t.index > 0 && quoteCurrency(t.name) !== 'USDC') spot = t.index;
    if (t.iv > 0) iv.set(t.name, t.iv / 100);
  }
  if (!spot) return null;
  const rows = withoutSpreads(seen).map(t => ({ side: t.dir === 'sell' ? 'short' : 'long', type: t.type, strike: t.strike, expiryTs: t.expiryTs,
    ts: t.ts, qty: t.amount, usd: premiumUsdValue(t.name, t.price, t.amount, t.index), iv: iv.get(t.name) || 0 }));
  const r = flowReading(rows, spot, asOf);
  return { asOf, date: new Date(asOf).toISOString().slice(0, 10), spot: round(spot, 2), tilt: round(r.tilt, 4), lean: r.lean, thin: r.thin, fills: r.fills };
}
function weekFile(ccy, trades, asOf) {
  const legs = new Map();
  for (const t of withoutSpreads(trades.filter(t => t.ts > asOf - 7 * DAY && t.ts <= asOf))) {
    const usd = premiumUsdValue(t.name, t.price, t.amount, t.index);
    if (!(t.expiryTs > asOf) || !(t.amount > 0) || usd == null) continue;
    const key = t.name + '|' + t.dir, leg = legs.get(key) || { fills: 0, qty: 0, usd: 0, ivQty: 0, ivSum: 0 };
    leg.fills++; leg.qty += t.amount; leg.usd += usd;
    if (t.iv > 0) { leg.ivQty += t.amount; leg.ivSum += t.amount * t.iv; }
    legs.set(key, leg);
  }
  // [option, side, fills, contracts, premium USD, average trade IV %]
  const rows = [...legs].sort(([a], [b]) => a < b ? -1 : 1).map(([key, l]) => {
    const [name, dir] = key.split('|');
    return [name, dir, l.fills, round(l.qty, 4), round(l.usd, 2), l.ivQty ? round(l.ivSum / l.ivQty, 2) : null];
  });
  return { format: 'pulse-week-v1', currency: ccy, asOf, days: 7, rows };
}
async function save(name, doc) {
  await writeFile(join(ROOT, name + '.tmp'), JSON.stringify(doc) + '\n');
  await rename(join(ROOT, name + '.tmp'), join(ROOT, name));
}
async function read(name) {
  let text;
  try { text = await readFile(join(ROOT, name), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  return JSON.parse(text);                    // a damaged file stops the job instead of being overwritten
}
async function main() {
  const arg = process.argv.find(a => a.startsWith('--currencies='));
  const today = Math.floor(Date.now() / DAY) * DAY;
  for (const ccy of (arg ? arg.split('=')[1] : 'BTC,ETH').split(',')) {
    const flow = await read('flow-' + ccy + '.json') || { format: 'pulse-flow-v1', rule: FLOW_RULE.name, currency: ccy, days: [] };
    if (flow.rule !== FLOW_RULE.name) throw Error('The rule changed: start a new flow file instead of mixing two rules');
    const week = await read('week-' + ccy + '.json').catch(() => null);
    const have = new Set(flow.days.map(d => d.asOf)), missing = [];
    for (let i = LOOKBACK - 1; i >= 0; i--) if (!have.has(today - i * DAY)) missing.push(today - i * DAY);
    if (!missing.length && week?.asOf === today) { console.log(ccy + ': up to date'); continue; }
    const trades = await fetchTrades(ccy, today - 7 * DAY, today);
    for (const asOf of missing) {
      const day = flowDay(trades, asOf);
      if (!day) { console.log(ccy + ': no trades before ' + new Date(asOf).toISOString()); continue; }
      flow.days.push(day); console.log(ccy, JSON.stringify(day));
    }
    flow.days.sort((a, b) => a.asOf - b.asOf);
    await save('flow-' + ccy + '.json', flow);
    const next = weekFile(ccy, trades, today);
    if (!next.rows.length) throw Error(ccy + ': no fills in the last week');
    await save('week-' + ccy + '.json', next);
    console.log(ccy + ': ' + next.rows.length + ' option totals for the week');
  }
}
export { flowDay, weekFile, withoutSpreads };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(e => { console.error(e); process.exit(1); });
