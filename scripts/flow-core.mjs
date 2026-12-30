/* Flow pressure, rule "ahead-v1". The same code runs in Pulse and in the nightly job that scores it, so do not edit one copy only.
   For every option fill of the last 24 hours: size = contracts x |delta now|, in coins. "Ahead" counts only strikes the price has not
   reached (calls above it, puts below it). Bought calls and sold puts lean up; sold calls and bought puts lean down. */
const FLOW_RULE = { name: 'ahead-v1', hours: 24, days: 7, lean: .2, minFills: 20, minEffective: 5 };
const FLOW_KEYS = ['long:call', 'long:put', 'short:call', 'short:put'];
function flowCdf(x) {
  const t = 1 / (1 + .2316419 * Math.abs(x)), p = Math.exp(-x * x / 2) * .3989422804014327 * t * (.31938153 + t * (-.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x > 0 ? 1 - p : p;
}
/* rows: { side:'long'|'short', type:'call'|'put', strike, expiryTs, ts, qty, usd, iv (0.5 = 50%) } */
function flowReading(rows, spot, now, until = now + FLOW_RULE.days * 86400000, from = now) {
  const groups = {};
  for (const key of FLOW_KEYS) groups[key] = { fills: 0, contracts: 0, usd: 0, pressure: 0, ahead: 0, aheadFills: 0 };
  let sum = 0, squares = 0, fills = 0;
  for (const r of rows) {
    if (!(r.ts > now - FLOW_RULE.hours * 3600000 && r.ts <= now && r.expiryTs > from && r.expiryTs <= until && r.expiryTs > now && r.qty > 0 && r.iv > 0)) continue;
    const vol = r.iv * Math.sqrt((r.expiryTs - now) / 31536000000), up = flowCdf((Math.log(spot / r.strike) + vol * vol / 2) / vol);
    const size = r.qty * (r.type === 'call' ? up : 1 - up), g = groups[r.side + ':' + r.type];
    g.fills++; g.contracts += r.qty; g.usd += r.usd || 0; g.pressure += size;
    if (r.type === 'call' ? r.strike > spot : r.strike < spot) { g.ahead += size; g.aheadFills++; fills++; sum += size; squares += size * size; }
  }
  const lift = groups['long:call'].ahead + groups['short:put'].ahead, tilt = sum > 0 ? (2 * lift - sum) / sum : 0;
  const thin = fills < FLOW_RULE.minFills || !(sum * sum / squares >= FLOW_RULE.minEffective);
  return { groups, tilt, fills, thin, lean: thin || Math.abs(tilt) < FLOW_RULE.lean ? 0 : Math.sign(tilt) };
}
export { FLOW_RULE, flowReading };
