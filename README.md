# option-pulse-history

Daily **00:00 UTC** history for the Option Pulse **Expiry** chart, computed by a GitHub Action so it keeps going when your computer is off.

- `scripts/build-history.mjs` downloads Deribit **public** option trades (no API key) and rebuilds, for each UTC midnight, the nearest-expiry point the Expiry chart draws left of Now: Buy/Sell intersection bands, break-even boxes and Gamma Long / Short. The maths is copied from `Option_Pulse_V7.6.html` and was checked against the app (max difference about $0.00002).
- It covers the app's default selection: fill windows 1H, 2H, 4H, 1D, 2D, 1W, All expiries, no other filters, no edited legs, "Spreads out".
- `data/BTC.json` and `data/ETH.json` hold one record per day (about 4–5 KB/day, older than 400 days trimmed).
- Each window also stores `premium` for BC, SC, BP and SP (total USD, time value and fills, over all expiries), and each point stores `effective`: how many equal-sized fills would carry the same premium. Days saved before these fields existed get them on the next run that covers them, and their saved levels are left unchanged.
- Each point also stores `total` (Pulse V7.20): the price where the gamma of all fills together, bought and sold, calls and puts, is largest. Days saved before 30 December 2026 got it afterwards from the same public trades, using trade IV. Their other levels did not change.
- Days computed live use Deribit mark IV for Gamma. Backfilled days use each instrument's last trade IV before midnight (`"ivSource": "trade"`). Bands and boxes don't use IV.
- `.github/workflows/daily-history.yml` runs at 00:00 UTC, with a 03:17 UTC safety run that does nothing if the day is already saved. Run it by hand under **Actions → Daily Expiry history → Run workflow** (optional backfill of up to 60 days).

Pulse (V7.7 and later) reads `https://raw.githubusercontent.com/daniz001/option-pulse-history/main/data/<CCY>.json`, so this repository must stay **public**. If GitHub can't be reached, the app works exactly like V7.6.

Local run: `node scripts/build-history.mjs --backfill=30` (Node 20+).

## 1-hour candles for "similar past cases" (Pulse V7.23 and later)

- `data/candles/` holds every closed 1-hour candle of Deribit's BTC and ETH perpetuals (BTC from August 2018, ETH from March 2019), one file per coin and year. Prices are stored as differences in 1/100 dollars to keep the files small. `manifest.json` lists the files with their SHA-256 checksums, and Pulse only uses a file that matches its checksum.
- `scripts/update-candles.mjs` adds the new closed hours. It stops without saving when an hour is missing, a price is impossible, a saved file is damaged, or saved hours no longer agree with Deribit. Finished years are never rewritten.
- `scripts/pattern-core.mjs` is copied from Pulse and holds the rule that Pulse uses. The job replays it for every hour since 1 January 2027 (rule `similar-cases-2`: BTC and ETH share the same 25 past moments) and stores in `manifest.json` how often the majority of the 25 similar cases was right after 12 hours, how often "always up" was right, and how many closes landed in the 80% range.
- In a replay of this rule over 2025 and 2026 the majority side was right 51.4% of the time and "always up" 50.8%, which is within chance. The candles that Pulse draws are an example, not a prediction.
- `.github/workflows/weekly-candles.yml` runs every Monday at 04:23 UTC, with a second run on Tuesday. Run it by hand under **Actions → Weekly 1-hour candles → Run workflow**.

Local run: `node scripts/update-candles.mjs` (Node 20+).

## Flow reading and week totals (Pulse V7.19 and later)

- `scripts/build-flow.mjs` runs after the Expiry history in the same nightly job, in its own step.
- `data/flow-<CCY>.json` keeps one flow pressure reading per 00:00 UTC (tilt, lean and the price at that moment). Pulse uses it to score the reading after 24 and 72 hours. Saved days are never changed, and a missed night is filled in for up to 3 days.
- `data/week-<CCY>.json` holds the last 7 days of fills added up per option and side. It is replaced every night. Pulse adds today's fills to compare a week of trades with the last 24 hours on the Expiry chart.
- `scripts/flow-core.mjs` is copied from Pulse and holds the rule. If the rule changes, give it a new name and start a new flow file, so two rules are never scored together.

Local run: `node scripts/build-flow.mjs` (Node 20+).

## Hourly option chain (for research, not read by Pulse yet)

- `scripts/record-chain.mjs` saves, for BTC and ETH: every listed option with its open interest and mark IV, the forward per expiry, ATM IV, 25-delta risk reversal and butterfly at 1, 3, 7, 14 and 30 days (Pulse V7.24's own formulas), futures open interest, perpetual funding and DVOL. Nothing is saved when a part is missing or stale.
- The files go to the separate **`snapshots`** branch as `chain/YYYY/MM/DD/HH.json.gz` (UTC), about 19 KB each and at most 170 MB a year. The separate branch keeps `main` small and means the recorder can never collide with the nightly job. Saved hours are never changed.
- `.github/workflows/hourly-chain.yml` asks for three starts an hour, but GitHub skips most of them, so each run stays for about five and a half hours and saves every hour (`scripts/record-hours.sh`). Expect some gaps: use the `at` time inside each file, not the file name.

Local run: `node scripts/record-chain.mjs snapshot.json.gz` (Node 20+).
