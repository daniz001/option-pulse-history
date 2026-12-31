/* Copied from Pulse V7.23 by its build, so that the weekly score replays exactly what the app shows. Do not edit here. */
const CANDLE_HOUR = 3600000;
function normCdf(x) {
  // Abramowitz & Stegun 7.1.26 applied to the error function (max error ~7.5e-8)
  const s = x < 0 ? -1 : 1, z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return 0.5 * (1 + s * y);
}
/* ============================ V7.12: 12-candle forecast ============================
   Forecasts how far price is likely to travel in each of the next 12 hours, centred on the live
   price. V7.16 draws a similar past case inside it as an example.
   ln(candle range) = seasonal[hour] + b0 + b1*ln(vol 6h) + b2*ln(vol 24h) + b3*ln(vol 7d), with one
   row of b per hour ahead (row 0 is the candle in progress). seasonal: 24 weekday then 24 weekend
   UTC hours. z50/z80: half-width of the 50% / 80% price range, in units of accumulated range.
   range/body: median actual range and |close-open| relative to the fitted range. */
const FORECAST_HOURS = 12;
const FORECAST_MODEL = {
  BTC: { sea: [0.2,0.257,0.152,-0.013,-0.088,-0.093,-0.073,0.008,0.045,-0.034,-0.08,-0.06,0.175,0.516,0.786,0.657,0.456,0.403,0.301,0.251,0.168,0.069,0.034,-0.108,-0.389,-0.365,-0.419,-0.557,-0.57,-0.637,-0.618,-0.595,-0.473,-0.496,-0.581,-0.589,-0.443,-0.3,-0.196,-0.269,-0.24,-0.316,-0.417,-0.478,-0.391,-0.247,-0.088,-0.15], b: [[-0.618,0.485,0.23,0.202],[-0.732,0.368,0.286,0.243],[-0.803,0.311,0.305,0.267],[-0.863,0.27,0.316,0.286],[-0.909,0.243,0.32,0.301],[-0.953,0.222,0.319,0.314],[-0.994,0.2,0.324,0.325],[-1.034,0.187,0.318,0.337],[-1.071,0.174,0.312,0.348],[-1.104,0.163,0.307,0.358],[-1.135,0.157,0.298,0.367],[-1.164,0.153,0.289,0.374],[-1.189,0.154,0.28,0.378]], z50: [0.412,0.41,0.409,0.41,0.412,0.412,0.411,0.415,0.423,0.425,0.425,0.426,0.429], z80: [0.834,0.842,0.848,0.857,0.861,0.868,0.873,0.876,0.877,0.878,0.888,0.892,0.894], range: 0.941, body: 0.401 },
  ETH: { sea: [0.163,0.245,0.139,-0.027,-0.108,-0.088,-0.074,-0.031,0.032,-0.052,-0.061,-0.076,0.151,0.43,0.663,0.55,0.382,0.33,0.222,0.157,0.11,0.048,0.017,-0.123,-0.304,-0.257,-0.359,-0.471,-0.484,-0.51,-0.539,-0.471,-0.355,-0.386,-0.483,-0.472,-0.354,-0.189,-0.097,-0.176,-0.118,-0.164,-0.285,-0.379,-0.303,-0.156,-0.028,-0.149], b: [[-0.641,0.415,0.281,0.213],[-0.759,0.311,0.33,0.245],[-0.832,0.265,0.344,0.262],[-0.888,0.233,0.354,0.272],[-0.935,0.214,0.355,0.282],[-0.983,0.197,0.355,0.289],[-1.025,0.185,0.352,0.294],[-1.07,0.169,0.351,0.302],[-1.109,0.16,0.343,0.31],[-1.145,0.151,0.341,0.315],[-1.177,0.146,0.335,0.32],[-1.201,0.157,0.316,0.321],[-1.23,0.161,0.303,0.324]], z50: [0.383,0.386,0.386,0.388,0.394,0.4,0.402,0.404,0.409,0.41,0.415,0.415,0.415], z80: [0.793,0.809,0.822,0.832,0.848,0.856,0.864,0.871,0.88,0.888,0.89,0.904,0.907], range: 0.939, body: 0.377 }
};
const forecastSlot = t => { const d = new Date(t), day = d.getUTCDay(); return d.getUTCHours() + (day === 0 || day === 6 ? 24 : 0); };
function forecastCandles(ccy, candles, price, now) {
  const model = FORECAST_MODEL[ccy], hour = Math.floor(now / CANDLE_HOUR) * CANDLE_HOUR;
  if (!model || !(price > 0)) return null;
  // Closed candles only, newest first. Every candle in the last 6 hours is needed; a few older gaps are fine.
  const sums = [0, 0, 0], counts = [0, 0, 0], spans = [6, 24, 168];
  for (let i = candles.length - 1; i >= 0; i--) {
    const c = candles[i], age = Math.round((hour - c.t) / CANDLE_HOUR);
    if (age < 1) continue;
    if (age > 168) break;
    const v = (Math.max(Math.log(c.h / c.l), 2e-4) / Math.exp(model.sea[forecastSlot(c.t)])) ** 2;
    spans.forEach((span, k) => { if (age <= span) { sums[k] += v; counts[k]++; } });
  }
  if (counts[0] < 6 || counts[1] < 22 || counts[2] < 150) return null;
  const vols = sums.map((v, k) => .5 * Math.log(v / counts[k]));
  const size = h => Math.exp(model.sea[forecastSlot(hour + h * CANDLE_HOUR)] +
    model.b[h].reduce((sum, b, k) => sum + b * (k ? vols[k - 1] : 1), 0));
  const left = 1 - (now - hour) / CANDLE_HOUR;       // share of the current hour still to come
  const at = (table, x) => { const i = Math.floor(x); return table[i] + (x - i) * ((table[i + 1] ?? table[i]) - table[i]); };
  let variance = size(0) ** 2 * left;
  const out = [];
  for (let h = 1; h <= FORECAST_HOURS; h++) {
    const s = size(h); variance += s * s;
    const travel = Math.sqrt(variance), x = h - 1 + left;
    const band = z => [price * Math.exp(-z * travel), price * Math.exp(z * travel)];
    out.push({ t: hour + h * CANDLE_HOUR, mid: price, range: price * s * model.range, body: price * s * model.body,
      p50: band(at(model.z50, x)), p80: band(at(model.z80, x)), variance });
  }
  return out;
}
/* ============================ V7.16: similar past cases ============================
   V7.23: BTC and ETH share one past moment. The shapes of the last 24 hourly closes of BOTH coins are compared with every
   earlier moment since March 2019, when both had candles (Deribit perpetuals, saved in the GitHub history repository). The
   25 closest moments, at least 12 hours apart, are the similar cases. "N of 25 were higher" counts that coin's own closes 12
   hours later. The drawn candles are what each coin did after ONE of those moments, resized to the movement expected now:
   an example, not a prediction. One moment for both keeps the two charts as consistent as real prices are. */
const PATTERN_SPAN = 24, PATTERN_CASES = 25, PATTERN_APART = 12, PATTERN_FORMAT = 'pulse-candles-1h-v1';
/* File: four whole-number columns in 1/perUnit dollars: open minus previous close, close minus open, upper wick, lower wick. */
function decodePatternFile(text, ccy) {
  const x = JSON.parse(text), columns = ['gap', 'body', 'upper', 'lower'];
  if (x?.format !== PATTERN_FORMAT || x.ccy !== ccy || !Number.isSafeInteger(x.t0) || x.t0 % CANDLE_HOUR || !(x.n > 0 && x.n <= 8784) || x.perUnit !== 100 ||
      !columns.every(k => Array.isArray(x[k]) && x[k].length === x.n)) throw Error('Unexpected candle file');
  const out = { t0: x.t0, n: x.n, o: new Float64Array(x.n), h: new Float64Array(x.n), l: new Float64Array(x.n), c: new Float64Array(x.n) };
  for (let i = 0, close = 0; i < x.n; i++) {
    const open = close + x.gap[i], upper = x.upper[i], lower = x.lower[i];
    close = open + x.body[i];
    const low = Math.min(open, close) - lower;
    if (![open, close, upper, lower].every(Number.isSafeInteger) || upper < 0 || lower < 0 || low <= 0) throw Error('Bad candle in file');
    out.o[i] = open / 100; out.c[i] = close / 100; out.h[i] = (Math.max(open, close) + upper) / 100; out.l[i] = low / 100;
  }
  return out;
}
/* Joins one coin's yearly files. They must follow each other without a hole; later files are dropped after a hole. */
function patternCoin(ccy, files) {
  const parts = [];
  for (const f of [...files].sort((a, b) => a.t0 - b.t0)) {
    const last = parts.at(-1);
    if (last && f.t0 !== last.t0 + last.n * CANDLE_HOUR) break;
    parts.push(f);
  }
  const n = parts.reduce((s, f) => s + f.n, 0), coin = { ccy, t0: parts[0].t0, n, logClose: new Float64Array(n), ranges: new Float64Array(n + 1) };
  for (const k of ['o', 'h', 'l', 'c']) { coin[k] = new Float64Array(n); let at = 0; for (const f of parts) { coin[k].set(f[k], at); at += f.n; } }
  for (let i = 0; i < n; i++) { coin.logClose[i] = Math.log(coin.c[i]); coin.ranges[i + 1] = coin.ranges[i] + Math.max(Math.log(coin.h[i] / coin.l[i]), 2e-4); }
  return coin;
}
/* One entry per hour in which both coins have history. Row i of a coin = the moment candle i opens: the shape uses candles
   before i, the outcome candle i and later. An entry holds the BTC shape followed by the ETH shape. */
function patternLibrary(coins) {
  coins = ['BTC', 'ETH'].map(ccy => coins.find(c => c.ccy === ccy));
  const first = coins.map(c => c.t0 / CANDLE_HOUR);
  const from = Math.max(...first) + 168, to = Math.min(...coins.map((c, j) => first[j] + c.n - FORECAST_HOURS - 1)), n = Math.max(0, to - from + 1);   // 168 earlier hours are needed to resize the case
  const lib = { coins, first, from, n, shape: new Float32Array(n * PATTERN_SPAN * 2), plans: new Map() };
  for (let r = 0, p = 0; r < n; r++) for (let j = 0; j < 2; j++) {
    const c = coins[j], i = from + r - first[j], now = c.logClose[i - 1], scale = PATTERN_SPAN / (c.ranges[i] - c.ranges[i - PATTERN_SPAN]);
    for (let m = 0; m < PATTERN_SPAN; m++) lib.shape[p++] = (c.logClose[i - m - 2] - now) * scale;
  }
  return lib;
}
/* Shape of the last 24 closed hours before `hour`, or null if one of them is missing. */
function patternShape(candles, hour) {
  const closed = candles.filter(c => c.t < hour).slice(-PATTERN_SPAN - 1), last = closed.length - 1;
  if (last < PATTERN_SPAN || closed[last].t !== hour - CANDLE_HOUR || closed[0].t !== hour - (PATTERN_SPAN + 1) * CANDLE_HOUR) return null;
  let range = 0; for (let i = 1; i <= last; i++) range += Math.max(Math.log(closed[i].h / closed[i].l), 2e-4);
  return Float32Array.from({ length: PATTERN_SPAN }, (_, m) => Math.log(closed[last - m - 1].c / closed[last].c) * PATTERN_SPAN / range);
}
/* The 25 closest past moments (as hours since 1970), closest first. The gaps of both coins count equally. */
function similarCases(lib, shapes, hour) {
  // Only moments a full day earlier, so their outcome was known and they do not overlap the last 24 hours.
  const n = Math.max(0, Math.min(lib.n, hour / CANDLE_HOUR - PATTERN_SPAN - lib.from + 1)), size = PATTERN_SPAN * 2, gaps = new Float32Array(n), shape = new Float32Array(size);
  shape.set(shapes[0]); shape.set(shapes[1], PATTERN_SPAN);
  for (let r = 0, p = 0; r < n; r++) { let sum = 0; for (let m = 0; m < size; m++) { const d = shape[m] - lib.shape[p++]; sum += d * d; } gaps[r] = sum; }
  const sorted = gaps.slice().sort();
  for (let take = PATTERN_CASES * 10; ; take *= 8) {               // neighbouring hours look alike, so start with a longer list
    const cut = sorted[Math.min(take, n) - 1], near = [], out = [];
    for (let r = 0; r < n; r++) if (gaps[r] <= cut) near.push(r);
    near.sort((a, b) => gaps[a] - gaps[b] || a - b);
    for (const r of near) if (out.every(q => Math.abs(q - r) >= PATTERN_APART) && out.push(r) === PATTERN_CASES) return out.map(q => q + lib.from);
    if (!(take < n)) return null;
  }
}
/* The 12 candles after the case's own current hour, as logs relative to the live price. Each keeps its colour, body and
   wicks; its size becomes (range expected now) x (how large it was against what was expected then). */
function casePath(coin, row, sized) {
  if (!sized || row < 168 || row + FORECAST_HOURS + 1 > coin.n) return null;
  const at = coin.t0 + row * CANDLE_HOUR, before = Array.from({ length: 168 }, (_, k) => { const i = row - 168 + k; return { t: coin.t0 + i * CANDLE_HOUR, h: coin.h[i], l: coin.l[i] }; });
  const then = forecastCandles(coin.ccy, before, 1, at);
  if (!then) return null;
  let open = 0;
  return sized.map((f, k) => {
    const i = row + k + 1, scale = f.range / f.mid / then[k].range, o = Math.log(coin.o[i]), c = coin.logClose[i];
    const close = open + (c - o) * scale, candle = { o: open, c: close, h: Math.max(open, close) + (Math.log(coin.h[i]) - Math.max(o, c)) * scale, l: Math.min(open, close) - (Math.min(o, c) - Math.log(coin.l[i])) * scale };
    open = close; return candle;
  });
}
/* One plan per clock hour for both coins together; candles = { BTC: [...], ETH: [...] }. The drawn side is the majority of the
   50 outcomes (25 per coin). To keep the picture steady the same moment continues hour by hour. A new one is taken at 00:00
   and 12:00 UTC, when most outcomes clearly switch side (30 of 50 either way), or when the old one would end on the other
   side. settled = false: the last hour is not final yet, so the plan is not kept. */
function patternPlan(lib, candles, hour, settled = true) {
  if (lib.plans.has(hour)) return lib.plans.get(hour);
  const shapes = lib.coins.map(c => patternShape(candles[c.ccy], hour)), sized = lib.coins.map(c => forecastCandles(c.ccy, candles[c.ccy], 1, hour));
  const cases = shapes.every(Boolean) && sized.every(Boolean) && similarCases(lib, shapes, hour);
  if (!cases) return null;
  const higher = lib.coins.map((c, j) => cases.filter(at => c.logClose[at - lib.first[j] + 11] > c.logClose[at - lib.first[j] - 1]).length), all = higher[0] + higher[1];
  const before = hour % (12 * CANDLE_HOUR) ? patternPlan(lib, candles, hour - CANDLE_HOUR) : null;
  const up = all >= 30 || (all > 20 && (before ? before.up : all > 25));
  const draw = at => {
    const paths = lib.coins.map((c, j) => casePath(c, at - lib.first[j], sized[j]));
    // Both coins count equally: each 12-hour move is measured against the travel expected for that coin.
    return paths.every(Boolean) && { at, paths, fits: paths.reduce((sum, path, j) => sum + path.at(-1).c / Math.sqrt(sized[j].at(-1).variance), 0) > 0 === up };
  };
  let pick = before && before.up === up ? draw(before.at + 1) : null;
  if (!pick?.fits) { pick = null; let nearest = null; for (const at of cases) { const d = draw(at); if (!d) continue; nearest ??= d; if (d.fits) { pick = d; break; } } pick ??= nearest; }
  if (!pick) return null;
  const plan = { up, at: pick.at, caseTime: pick.at * CANDLE_HOUR, coins: Object.fromEntries(lib.coins.map((c, j) => [c.ccy, { higher: higher[j], majority: higher[j] * 2 > PATTERN_CASES, path: pick.paths[j] }])) };
  if (settled) lib.plans.set(hour, plan);
  return plan;
}
/* Chance that price touches a level within 12 hours. It depends only on the distance measured in expected 12-hour travel;
   fitted on 2019-2024 and checked on 2025-2026. The kind of line made no difference. */
function touchChance(level, price, travel) {
  return 2 * (1 - normCdf((Math.abs(Math.log(level / price)) / travel / .782) ** .839));
}
export { PATTERN_FORMAT, decodePatternFile, patternCoin, patternLibrary, patternPlan, forecastCandles, touchChance };
