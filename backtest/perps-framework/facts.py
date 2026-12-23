"""Descriptive numbers for the write-up (not tests of an edge). python facts.py PANEL TABLES"""
import sys, numpy as np, pandas as pd
CLEAN = lambda x: x.where(~((x < 0.1 * x.rolling(8640, min_periods=300).median().shift(1)) | (x.diff().abs() < 1e-9 * x.abs())))  # as features.py
P = pd.read_pickle(sys.argv[1]); P = P[(P.t < "2025-06-29") | (P.t >= "2025-07-01")].copy(); P["hold"] = P.t >= "2025-07-01"; rng = np.random.default_rng(5); P["wk"] = (P.t - pd.Timestamp("2023-01-02")).dt.days // 7
print("1. 4h taker flow against price, R2 by coin (non-overlapping 4h)"); q = P[P.t.dt.hour % 4 == 0]
R = {c: [g[["f4raw", "r4raw"]].corr().iloc[0, 1]**2, g[["f4raw", "y4"]].corr().iloc[0, 1]**2, g[["f4raw", "y24"]].corr().iloc[0, 1]**2] for c, g in q.groupby("coin")}
print(pd.DataFrame(R, index=["same 4h", "next 4h", "next 24h"]).round(4).to_string())
d = q.dropna(subset=["f4raw", "r4raw"]); print("   flow and price disagree in sign:", {c: round(float((np.sign(g.f4raw) != np.sign(g.r4raw)).mean()), 2) for c, g in d.groupby("coin")})
print("2. price against OI over 24h (Tradespace's 1D cuts 0.5%/1%), return over the next 24h in bp, all hours; se by week")
r24 = np.expm1(P.b_r24 * P.sig * np.sqrt(24)) * 100; o = np.expm1(P.doi24) * 100
lab = np.select([(r24 <= -.5) & (o >= 1), (r24 <= -.5) & (o <= -1), (r24 >= .5) & (o >= 1), (r24 >= .5) & (o <= -1)], ["Shorts adding", "Longs unwinding", "Longs adding", "Shorts covering"], "other")
def ms(g):
    w = g.groupby("wk").y24.agg(["sum", "count"]).to_numpy(); j = rng.integers(0, len(w), (1000, len(w))); s = w[j].sum(1); return pd.Series({"n": len(g), "bp": g.y24.mean() * 1e4, "se": (s[:, 0] / s[:, 1]).std() * 1e4})
print(P.assign(lab=lab).dropna(subset=["y24", "doi24"]).groupby(["hold", "lab"])[["wk", "y24"]].apply(ms).round(1).to_string())
print("3. depth within 1% around a 3-sigma hour, median ratio to the 24h before (side hit, other side)")
M = {}
for c in P.coin.unique():
    D = pd.read_pickle(f"{sys.argv[2]}/{c}.pkl"); b, a = (CLEAN(D[k]).resample("1h", label="right", closed="left").mean() for k in ("bid1", "ask1")); g = P[P.coin == c].set_index("t")
    for t in g.index[(g.b_r1.abs() >= 3)]:
        s = g.b_r1[t]; hit, oth = (a, b) if s > 0 else (b, a); w = lambda x: (x.reindex([t + pd.Timedelta(hours=k) for k in range(0, 49)]) / x[t - pd.Timedelta("25h"):t - pd.Timedelta("1h")].mean()).to_numpy()
        M[(c, t)] = np.r_[w(hit)[[0, 1, 2, 4, 8, 24, 48]], w(oth)[[0, 1, 2, 4, 8, 24, 48]]]
X = pd.DataFrame(M).T; print("   n", len(X), "hours after 0,1,2,4,8,24,48\n   hit  ", X.iloc[:, :7].median().round(2).tolist(), "\n   other", X.iloc[:, 7:].median().round(2).tolist())
print("4. how often |next 24h move| exceeds what each yardstick called one sigma (BTC, ETH; 32% if right)")
B = P[P.coin.isin(["BTC", "ETH"])].dropna(subset=["dvol", "y24"]); iv = np.exp(B.dvol) / 100 / np.sqrt(365); rv = np.sqrt(np.exp(B.b_rv168) * 24)
for h in (False, True): k = B.hold == h; print("   holdout" if h else "   search ", "DVOL", round(float((B.y24.abs() > iv)[k].mean()), 3), "7d realized", round(float((B.y24.abs() > rv)[k].mean()), 3))
print("5. R2 of a coin's 4h move with BTC's"); W = q.pivot(index="t", columns="coin", values="r4raw"); print("  ", {c: round(float(W[c].corr(W.BTC)**2), 2) for c in W})
print("6. found after the holdout: long 24h after a 2-sigma hour, gross bp, 95% range by week")
for h, l, k in [(h, l, k) for h in (False, True) for l, k in (("all hours", P.b_r1.notna()), ("2 sigma, no OI flush", (P.b_r1.abs() >= 2) & (P.m_forced == 0)), ("forced", P.m_forced != 0))]:
    g = P[k & (P.hold == h)].dropna(subset=["y24"]); w = g.groupby("wk").y24.agg(["sum", "count"]).to_numpy(); s = w[rng.integers(0, len(w), (3000, len(w)))].sum(1); print("   holdout" if h else "   search ", l, round(g.y24.mean() * 1e4, 1), np.quantile(s[:, 0] / s[:, 1] * 1e4, [.025, .975]).round(0))
