"""5m tables -> hourly panel of baseline, measures and targets (PLAN.md). python features.py TABLES RAW/cb OUT.pkl"""
import sys, os, json
import numpy as np, pandas as pd
from concurrent.futures import ProcessPoolExecutor
TAB, CB, OUT = sys.argv[1:4]
COINS = "BTC ETH SOL XRP DOGE BNB AVAX LINK ADA LTC HYPE ZEC".split()
M30, MIN = 720, 240

def z(x, n=M30): r = x.rolling(n, min_periods=MIN); return (x - r.mean()) / r.std()
def cb(p):
    f = f"{CB}/{p}-USD.json"
    if not os.path.exists(f): return None
    d = pd.DataFrame(json.load(open(f))).drop_duplicates(0).set_index(0).sort_index()
    return pd.Series(d[4].to_numpy(float), index=pd.to_datetime(d.index, unit="s") + pd.Timedelta("1h"))  # close, stamped at bar end

def clean(x):  # the archive's depth feed freezes for days or drops to a stub (BTC bids Oct 10-15 2025): drop both
    med = x.rolling(8640, min_periods=300).median().shift(1)
    return x.where(~((x < 0.1 * med) | (x.diff().abs() < 1e-9 * x.abs())))

def one(c):
    D = pd.read_pickle(f"{TAB}/{c}.pkl"); D = D[D.index >= "2022-12-01"]
    for a in ("bid1", "ask1"): D[a] = clean(D[a])
    hr = lambda x, how: getattr(x.resample("1h", label="right", closed="left"), how)()  # value at t uses bars that opened before t
    r5 = np.log(D.c).diff(); H = pd.DataFrame({"c": hr(D.c, "last"), "q": hr(D.q, "sum")})
    H["rv"] = hr(r5**2, "sum"); H["net"] = 2 * hr(D.tbq, "sum") - H.q
    has = "sq" in D and D.sq.notna().any()
    H["sq"], H["snet"], H["sc"] = (hr(D.sq, "sum"), 2 * hr(D.stbq, "sum") - hr(D.sq, "sum"), hr(D.sc, "last")) if has else (np.nan,) * 3
    H["oi"] = D.oi.ffill(limit=6).reindex(H.index - pd.Timedelta("5min")).to_numpy()  # stamped at or before t-5m
    for a in ("bid1", "ask1"): H[a] = hr(D[a], "mean").where(hr(D[a], "count") >= 6)
    r1 = np.log(H.c).diff(); s = r1.rolling(M30, min_periods=MIN).std(); F = pd.DataFrame(index=H.index)
    R = {k: np.log(H.c / H.c.shift(k)) for k in (1, 4, 24, 72)}
    # baseline
    for k in R: F[f"b_r{k}"] = R[k] / (s * np.sqrt(k))
    for k in (1, 4, 24, 168): F[f"b_rv{k}"] = np.log(H.rv.rolling(k).mean().clip(lower=1e-10))
    F["b_ar1"], F["b_ar4"] = F.b_r1.abs(), F.b_r4.abs()
    F["b_volz"] = z(np.log(H.q.rolling(24).sum())); F["b_vol1"] = z(np.log(H.q.clip(lower=1)))
    # measures
    f4 = H.net.rolling(4).sum() / H.q.rolling(4).sum()
    beta = (R[4].rolling(M30, min_periods=MIN).cov(f4) / f4.rolling(M30, min_periods=MIN).var()).shift(1)
    F["flow4"] = z(f4); F["m_absorb"] = (R[4] - beta * f4) / (2 * s)
    F["m_impact"] = z(np.log((r1.abs() / H.q.replace(0, np.nan)).rolling(24).mean()))
    dp = H.bid1 + H.ask1; same = pd.concat([dp.shift(24 * k) for k in range(1, 8)], axis=1).median(axis=1)
    F["m_depth"] = np.log(dp / same); F["m_depthimb"] = z((H.bid1 - H.ask1) / dp)
    mv, zz = np.sign(r1).shift(1), (r1 / s.shift(1)).shift(1); side = H.ask1.where(mv > 0, H.bid1)
    pre = H.ask1.shift(2).where(mv > 0, H.bid1.shift(2)); rf = np.log(side / pre).where(zz.abs() >= 2)
    F["m_refill"] = rf; F["refill_dir"] = -mv * rf
    F["m_spotperp"] = z(H.snet.rolling(4).sum() / H.sq.rolling(4).sum()) - F.flow4
    a, u = cb(c), cb("USDT")
    F["m_cbprem"] = z(((a / (H.sc * u)).reindex(H.index) - 1).rolling(4, min_periods=3).mean()) if a is not None and has else np.nan
    doi4 = np.log(H.oi / H.oi.shift(4)); F["m_opening"] = z(f4 * doi4)
    doi1 = np.log(H.oi / H.oi.shift(1)); w = (doi1.clip(lower=0).fillna(0) + 0.1 * (H.q / H.c / H.oi).fillna(0)).clip(0, 1).to_numpy()
    p = H.c.ffill().to_numpy(); ref = np.empty(len(p)); ref[0] = p[0]  # 10% of volume assumed to be positions changing hands
    for i in range(1, len(p)): ref[i] = ref[i - 1] * (1 - w[i]) + p[i] * w[i]
    F["m_underwater"] = np.log(H.c / ref) / (s * np.sqrt(24)); F["ref_age"] = 1 / pd.Series(w, index=H.index).rolling(168).mean()
    ev = ((r1 / s.shift(1)).abs() >= 2) & (z(doi1) <= -2)
    F["m_forced"] = np.where(ev, np.sign(r1), 0.0)
    if "qh_net" in D:
        F["m_quarter"] = z(hr(D.qh_net, "sum").rolling(4).sum() / hr(D.qh_q, "sum").rolling(4).sum())
    F["doi4"], F["doi24"], F["z_doi1"] = doi4, np.log(H.oi / H.oi.shift(24)), z(doi1)
    # targets: entry at the open of the 5m bar starting t+5m
    o = D.o; e = o.reindex(H.index + pd.Timedelta("5min")).to_numpy(); cum = (r5**2).fillna(0).cumsum()
    for h in (4, 24):
        F[f"y{h}"] = np.log(o.reindex(H.index + pd.Timedelta(f"{h}h5min")).to_numpy() / e)
        F[f"yz{h}"] = F[f"y{h}"] / (s * np.sqrt(h))
        fc = D.fund.fillna(0).cumsum()
        F[f"f{h}"] = fc.reindex(H.index + pd.Timedelta(f"{h}h5min")).to_numpy() - fc.reindex(H.index + pd.Timedelta("5min")).to_numpy()
    F["yrv"] = np.log((cum.reindex(H.index + pd.Timedelta("24h")) .to_numpy() - cum.reindex(H.index).to_numpy()) / 24)
    if c in ("BTC", "ETH"):
        d = pd.DataFrame(json.load(open(f"{CB}/dvol-{c}.json"))).drop_duplicates(0).set_index(0).sort_index()
        F["dvol"] = np.log(pd.Series(d[4].to_numpy(float), index=pd.to_datetime(d.index, unit="ms") + pd.Timedelta("1h")).reindex(H.index))
    F["r4raw"], F["f4raw"], F["sig"], F["px"] = R[4], f4, s, H.c; F["coin"] = c; F.index.name = "t"
    return F[F.index >= "2023-01-15"].replace([np.inf, -np.inf], np.nan)

if __name__ == "__main__":
    with ProcessPoolExecutor(4) as ex: P = pd.concat(list(ex.map(one, COINS))).reset_index()
    P.to_pickle(OUT); print(P.shape); print(P.groupby("coin")[[c for c in P if c.startswith("m_")]].agg(lambda x: x.notna().mean()).round(2).to_string())
