#!/usr/bin/env bash
# Binance public data (data.binance.vision) for the flow replay: USD-M perp 15m klines with taker volume, spot 15m klines,
# perp metrics (5m open interest) and funding settlements, BTC ETH SOL, Jan 2024 to the last full month.
# Usage: [SYMS="BTCUSDT ETHUSDT"] [START=2024-01] fetch.sh <out-dir>
set -euo pipefail
OUT="${1:?out dir}"
mkdir -p "$OUT"
BASE=https://data.binance.vision/data
SYMS="${SYMS:-BTCUSDT ETHUSDT SOLUSDT}"
export START="${START:-2024-01}"
months() { python3 - <<'PY'
import datetime as d
import os
t=d.date.today().replace(day=1); y,mo=map(int,os.environ['START'].split('-')); m=d.date(y,mo,1)
while m<t:
    print(m.strftime('%Y-%m')); m=(m.replace(day=28)+d.timedelta(days=4)).replace(day=1)
PY
}
days() { python3 - <<'PY'
import datetime as d
import os
t=d.date.today()-d.timedelta(days=2); y,mo=map(int,os.environ['START'].split('-')); x=d.date(y,mo,1)
while x<=t:
    print(x.isoformat()); x+=d.timedelta(days=1)
PY
}
{
  for s in $SYMS; do
    for m in $(months); do
      echo "$BASE/futures/um/monthly/klines/$s/15m/$s-15m-$m.zip fut15/$s"
      echo "$BASE/spot/monthly/klines/$s/15m/$s-15m-$m.zip spot15/$s"
      echo "$BASE/futures/um/monthly/fundingRate/$s/$s-fundingRate-$m.zip funding/$s"
    done
    for x in $(days); do echo "$BASE/futures/um/daily/metrics/$s/$s-metrics-$x.zip metrics/$s"; done
  done
} > "$OUT/urls.txt"
echo "$(wc -l < "$OUT/urls.txt") files"
xargs -P 24 -L 1 bash -c 'mkdir -p "'"$OUT"'/$1"; f="'"$OUT"'/$1/$(basename "$0")"; curl -sfL --retry 3 -o "$f" "$0" && unzip -oq "$f" -d "'"$OUT"'/$1" && rm -f "$f" || echo "miss $0"' < "$OUT/urls.txt" | tee "$OUT/missing.txt" | tail -5
echo "missing: $(wc -l < "$OUT/missing.txt")"
