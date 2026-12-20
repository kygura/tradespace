#!/usr/bin/env bash
# Public calendar sources for the forward layer (calendar.ts). Each file is optional: a source that fails is logged in
# cal/missing.txt and the replay leaves that layer out rather than guessing.
#   farside-btc.html, farside-eth.html   US spot ETF daily net flows (Farside Investors)
#   strategy-8k.json                     Strategy (MSTR) SEC filings list; its 8-Ks carry the weekly BTC purchases
#   bls-YYYY.html                        BLS release schedule per year (CPI release dates)
#   fomc.html                            the Fed's FOMC calendar page (to check the decision dates in calendar.ts)
# Usage: fetch-calendar.sh <out-dir>
set -uo pipefail
OUT="${1:?out dir}/cal"
mkdir -p "$OUT"
: > "$OUT/missing.txt"
UA="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
get() { # name url [user-agent]
  if curl -sfL --retry 3 --max-time 60 -A "${3:-$UA}" -H "Accept-Language: en-US,en;q=0.9" -o "$OUT/$1" "$2" && [ -s "$OUT/$1" ]; then
    echo "ok   $1 $(wc -c < "$OUT/$1") bytes"
  else
    rm -f "$OUT/$1"; echo "$1 $2" >> "$OUT/missing.txt"; echo "miss $1"
  fi
}
get farside-btc.html https://farside.co.uk/bitcoin-etf-flow-all-data/
get farside-eth.html https://farside.co.uk/ethereum-etf-flow-all-data/
# SEC asks automated clients to identify themselves; a generic research client name, no personal contact.
get strategy-8k.json https://data.sec.gov/submissions/CIK0001050446.json "tradespace-research/1.0 research-bot@users.noreply.github.com"
for y in 2022 2023 2024 2025 2026; do get "bls-$y.html" "https://www.bls.gov/schedule/${y}_sched_list.htm"; done
get fomc.html https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm
echo "missing: $(grep -c . "$OUT/missing.txt")"
