"""Raw Binance archive zips -> one 5m table per coin (pickle). python -I prep.py RAW OUT"""
import sys, glob, os, zipfile, io, warnings
import numpy as np, pandas as pd
from concurrent.futures import ProcessPoolExecutor
warnings.filterwarnings("ignore")
RAW, OUT = sys.argv[1], sys.argv[2]
COINS = "BTC ETH SOL XRP DOGE BNB AVAX LINK ADA LTC HYPE ZEC".split()
K = ["t","o","h","l","c","v","ct","q","n","tb","tbq","x"]

def rd(f, names=None):
    z = zipfile.ZipFile(f); b = z.read(z.namelist()[0])
    if names is None: return pd.read_csv(io.BytesIO(b))
    skip = 1 if not b[:1].isdigit() else 0
    return pd.read_csv(io.BytesIO(b), header=None, names=names, skiprows=skip)

def ts(x):  # ms or us since epoch -> UTC, by row (spot turned to microseconds in 2025)
    x = x.astype("int64").to_numpy(); return pd.to_datetime(np.where(x > 10**14, x // 1000, x), unit="ms")

def files(market, kind, s, tf=None):
    out = []
    for p in ("monthly", "daily"):
        out += glob.glob(f"{RAW}/{market}/{p}/{kind}/{s}/{tf+'/' if tf else ''}*.zip")
    return sorted(out)

def klines(market, s, kind="klines", tf="5m"):
    fs = files(market, kind, s, tf)
    if not fs: return None
    d = pd.concat([rd(f, K) for f in fs]); d.index = ts(d.t)
    return d[~d.index.duplicated()].sort_index()

def depth(f):
    d = rd(f); d["timestamp"] = pd.to_datetime(d.timestamp).dt.floor("5min")
    d = d[d.percentage.abs().isin([1, 5])]
    p = d.pivot_table(index="timestamp", columns="percentage", values="notional", aggfunc="mean")
    return p.rename(columns={-5.0: "bid5", -1.0: "bid1", 1.0: "ask1", 5.0: "ask5"})

def one(c):
    s = c + "USDT"; f = klines("futures/um", s)
    idx = pd.date_range(f.index[0], f.index[-1], freq="5min"); D = pd.DataFrame(index=idx)
    for a in "ohlc": D[a] = f[a]
    D["q"], D["tbq"] = f.q, f.tbq
    sp = klines("spot", s)
    if sp is not None: D["sc"], D["sq"], D["stbq"] = sp.c, sp.q, sp.tbq
    pr = klines("futures/um", s, "premiumIndexKlines")
    if pr is not None: D["prem"] = pr.c
    m = pd.concat([rd(x) for x in files("futures/um", "metrics", s)])
    m.index = pd.to_datetime(m.create_time).dt.round("5min"); m = m[~m.index.duplicated()].sort_index()
    D["oi"] = m.sum_open_interest.where(m.sum_open_interest > 0)
    b = pd.concat([depth(x) for x in files("futures/um", "bookDepth", s)]); b = b[~b.index.duplicated()].sort_index()
    for a in ("bid1", "ask1", "bid5", "ask5"): D[a] = b[a] if a in b else np.nan
    fr = pd.concat([rd(x) for x in files("futures/um", "fundingRate", s)])
    fr.index = pd.to_datetime(fr.calc_time.astype("int64"), unit="ms").round("5min"); fr = fr[~fr.index.duplicated()]
    D["fund"] = fr.last_funding_rate
    one_m = klines("futures/um", s, tf="1m")
    if one_m is not None:
        x = one_m[one_m.index.minute % 15 == 0]; D["qh_net"], D["qh_q"] = 2 * x.tbq - x.q, x.q
    D.to_pickle(f"{OUT}/{c}.pkl")
    return c, len(D), str(D.index[0]), {k: round(float(D[k].notna().mean()), 3) for k in D}

if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True); todo = sys.argv[3:] or COINS
    with ProcessPoolExecutor(4) as ex:
        for r in ex.map(one, todo): print(*r, flush=True)
