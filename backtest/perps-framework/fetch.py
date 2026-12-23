"""Binance public archive -> RAW. python fetch.py RAW"""
import sys,os,urllib.request,concurrent.futures as cf,datetime as dt,time
R=sys.argv[1]; B="https://data.binance.vision/data/"
C="BTC ETH SOL XRP DOGE BNB AVAX LINK ADA LTC HYPE ZEC".split()
start=dt.date(2022,12,1); end=dt.date(2026,12,22)
days=[start+dt.timedelta(i) for i in range((end-start).days+1)]
months=sorted({d.strftime("%Y-%m") for d in days if d.strftime("%Y-%m")<"2026-12"}); dec=[d for d in days if d>=dt.date(2026,12,1)]
J=[]
for c in C:
  s=c+"USDT"
  for m in months:
    J.append(f"futures/um/monthly/klines/{s}/5m/{s}-5m-{m}.zip")
    J.append(f"spot/monthly/klines/{s}/5m/{s}-5m-{m}.zip")
    J.append(f"futures/um/monthly/fundingRate/{s}/{s}-fundingRate-{m}.zip")
    J.append(f"futures/um/monthly/premiumIndexKlines/{s}/5m/{s}-5m-{m}.zip")
  for d in dec:
    J.append(f"futures/um/daily/klines/{s}/5m/{s}-5m-{d}.zip")
    J.append(f"spot/daily/klines/{s}/5m/{s}-5m-{d}.zip")
    J.append(f"futures/um/daily/premiumIndexKlines/{s}/5m/{s}-5m-{d}.zip")
  for m in months: J.append(f"futures/um/monthly/klines/{s}/1m/{s}-1m-{m}.zip")
  for d in dec: J.append(f"futures/um/daily/klines/{s}/1m/{s}-1m-{d}.zip")
  for d in days:
    J.append(f"futures/um/daily/metrics/{s}/{s}-metrics-{d}.zip")
    if d.year>=2023: J.append(f"futures/um/daily/bookDepth/{s}/{s}-bookDepth-{d}.zip")
def get(p):
  f=os.path.join(R,p)
  if os.path.exists(f) or os.path.exists(f+".404"): return "have"
  os.makedirs(os.path.dirname(f),exist_ok=True)
  for k in range(5):
    try:
      b=urllib.request.urlopen(B+p,timeout=60).read(); open(f+".t","wb").write(b); os.rename(f+".t",f); return "ok"
    except urllib.error.HTTPError as e:
      if e.code==404: open(f+".404","w").close(); return "404"
      time.sleep(2*k+1)
    except Exception: time.sleep(2*k+1)
  return "fail "+p
from collections import Counter
n=Counter(); fails=[]
with cf.ThreadPoolExecutor(32) as ex:
  for i,r in enumerate(ex.map(get,J)):
    n[r.split()[0]]+=1
    if r.startswith("fail"): fails.append(r)
    if i%2000==0: print(i,len(J),dict(n),flush=True)
print("done",dict(n),fails[:10])
