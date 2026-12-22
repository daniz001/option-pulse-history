# option-pulse-history

Daily **00:00 UTC** history for the Option Pulse **Expiry** chart, computed by a GitHub Action so it keeps going when your computer is off.

- `scripts/build-history.mjs` downloads Deribit **public** option trades (no API key) and rebuilds, for each UTC midnight, the nearest-expiry point the Expiry chart draws left of Now: Buy/Sell intersection bands, break-even boxes and Gamma Long / Short. The maths is copied from `Option_Pulse_V7.6.html` and was checked against the app (max difference about $0.00002).
- It covers the app's default selection: fill windows 1H, 2H, 4H, 1D, 2D, 1W, All expiries, no other filters, no edited legs, "Spreads out".
- `data/BTC.json` and `data/ETH.json` hold one record per day (about 4–5 KB/day, older than 400 days trimmed).
- Each window also stores `premium` for BC, SC, BP and SP (total USD, time value and fills, over all expiries), and each point stores `effective`: how many equal-sized fills would carry the same premium. Days saved before these fields existed get them on the next run that covers them, and their saved levels are left unchanged.
- Days computed live use Deribit mark IV for Gamma. Backfilled days use each instrument's last trade IV before midnight (`"ivSource": "trade"`). Bands and boxes don't use IV.
- `.github/workflows/daily-history.yml` runs at 00:00 UTC, with a 03:17 UTC safety run that does nothing if the day is already saved. Run it by hand under **Actions → Daily Expiry history → Run workflow** (optional backfill of up to 60 days).

Pulse (V7.7 and later) reads `https://raw.githubusercontent.com/daniz001/option-pulse-history/main/data/<CCY>.json`, so this repository must stay **public**. If GitHub can't be reached, the app works exactly like V7.6.

Local run: `node scripts/build-history.mjs --backfill=30` (Node 20+).
