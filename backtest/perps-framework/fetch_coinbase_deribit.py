"""Coinbase 1h bars and Deribit DVOL -> RAW/cb. python fetch_coinbase_deribit.py RAW"""
import sys,os,json,urllib.request,concurrent.futures as cf,datetime as dt,time
R=sys.argv[1]
H={"User-Agent":"research-client"}
def J(u):
  for k in range(6):
    try: return json.load(urllib.request.urlopen(urllib.request.Request(u,headers=H),timeout=40))
    except urllib.error.HTTPError as e:
      if e.code==404: return None
      time.sleep(1+k)
    except Exception: time.sleep(1+k)
  raise SystemExit("fail "+u)
os.makedirs(R+"/cb",exist_ok=True)
t0=1669852800; t1=1798000000
def cb(p):
  f=f"{R}/cb/{p}.json"
  if os.path.exists(f): return
  out=[]
  for s in range(t0,1797984000,300*3600):
    iso=lambda x:dt.datetime.fromtimestamp(x,dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    r=J(f"https://api.exchange.coinbase.com/products/{p}/candles?granularity=3600&start={iso(s)}&end={iso(s+299*3600)}")
    if r is None: print("none",p); return
    out+=r; time.sleep(.25)
  json.dump(out,open(f,"w")); print(p,len(out),flush=True)
def dv(c):
  out=[];e=1797984000000
  while e and e>t0*1000:
    r=J(f"https://www.deribit.com/api/v2/public/get_volatility_index_data?currency={c}&start_timestamp={t0*1000}&end_timestamp={e}&resolution=3600")["result"]
    out+=r["data"]; e=r.get("continuation")
  json.dump(out,open(f"{R}/cb/dvol-{c}.json","w")); print("dvol",c,len(out),flush=True)
with cf.ThreadPoolExecutor(3) as ex:
  a=[ex.submit(dv,c) for c in("BTC","ETH")]
  b=[ex.submit(cb,c+"-USD") for c in "BTC ETH SOL XRP DOGE BNB AVAX LINK ADA LTC HYPE ZEC USDT".split()]
  for x in a+b: x.result()
