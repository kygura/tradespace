"""Reads the holdout for the names given (PLAN.md). python holdout.py PANEL dir:<col>:<+1|-1>:<4|24> ... vol:<col> ..."""
import sys, numpy as np, pandas as pd
P = pd.read_pickle(sys.argv[1]); S0 = pd.Timestamp("2025-07-01"); SEARCH = "--search" in sys.argv  # --search: same trades on the search period, for choosing the side
if SEARCH: P = P[P.t < "2025-06-29"]; S0 = pd.Timestamp("2023-04-01")
rng = np.random.default_rng(11)
COST = 14e-4
P["wk"] = (P.t - pd.Timestamp("2023-01-02")).dt.days // 7
BV = ["b_rv1", "b_rv4", "b_rv24", "b_rv168", "b_ar1", "b_ar4", "b_volz", "b_vol1"]
def picks(d, col, sg, h):  # one coin: past the trailing 90d 95th/5th percentile, no overlap
    r = d[col].rolling(2160, min_periods=1000); hi, lo = r.quantile(.95).shift(1), r.quantile(.05).shift(1)
    if col == "m_forced": side = np.sign(d[col]) * sg
    else: side = np.where(d[col] > hi, sg, np.where(d[col] < lo, -sg, 0))
    out, free = [], pd.Timestamp(0)
    for i, (t, s) in enumerate(zip(d.t, np.nan_to_num(side))):
        if s and t >= free and t >= S0 and not np.isnan(d[f"y{h}"].iat[i]): out.append((d.index[i], s)); free = t + pd.Timedelta(hours=h)
    return out
def direction(col, sg, h):
    P["vt"] = P.groupby("coin").b_rv24.transform(lambda x: pd.qcut(x, 3, labels=False)); P["mo"] = P.t.dt.to_period("M")
    ev = [e for _, d in P.groupby("coin") for e in picks(d, col, sg, h)]; i, s = np.array([e[0] for e in ev]), np.array([e[1] for e in ev])
    net = lambda ix, sd: sd * (np.expm1(P.loc[ix, f"y{h}"].to_numpy()) - P.loc[ix, f"f{h}"].to_numpy()) - COST
    r = net(i, s); H = P[(P.t >= S0) & P[f"y{h}"].notna()]; pool = {k: g.index.to_numpy() for k, g in H.groupby(["coin", "mo", "vt"])}
    keys = list(P.loc[i, ["coin", "mo", "vt"]].itertuples(index=False, name=None)); M = np.array([net(rng.choice(pool[k], 1000), x) for k, x in zip(keys, s)]).mean(0)
    w = pd.DataFrame({"r": r, "w": P.loc[i, "wk"].to_numpy(), "c": P.loc[i, "coin"].to_numpy(), "s": s}); g = w.groupby("w").r.agg(["sum", "count"]).to_numpy(); j = rng.integers(0, len(g), (4000, len(g))); b = g[j].sum(1); b = b[:, 0] / b[:, 1]
    print(f"{col} sign {sg:+d} {h}h: n={len(r)} ({(s>0).sum()} long) weeks={len(g)} net {r.mean()*1e4:+.1f}bp gross {(r.mean()+COST)*1e4:+.1f}bp win {np.mean(r>0):.0%} ci95 [{np.quantile(b,.025)*1e4:+.0f},{np.quantile(b,.975)*1e4:+.0f}] random {M.mean()*1e4:+.1f}bp p95 {np.quantile(M,.95)*1e4:+.1f} beats {np.mean(r.mean()>M):.1%}")
    print("   by coin bp:", {k: int(v * 1e4) for k, v in w.groupby("c").r.mean().items()}, "long/short bp", {k: int(v * 1e4) for k, v in w.groupby("s").r.mean().items()})
def volatility(cols, base=BV, name=None):
    d = P[["t", "wk", "coin", "yrv", *dict.fromkeys(cols + base)]].dropna().sort_values("t").reset_index(drop=True); D = pd.get_dummies(d.coin).to_numpy(float); Hh = pd.get_dummies(d.t.dt.hour).to_numpy(float)[:, 1:]; we = (d.t.dt.dayofweek >= 5).to_numpy(float)[:, None]; y = d.yrv.to_numpy()
    def fit(c):
        X = np.c_[d[c].to_numpy(), D, Hh, we]; p = np.full(len(d), np.nan)
        for q in pd.date_range(S0, "2026-12-31", freq="QS"):
            tr = (d.t < q - pd.Timedelta("25h")).to_numpy(); te = ((d.t >= q) & (d.t < q + pd.DateOffset(months=3))).to_numpy()
            if te.any(): p[te] = X[te] @ np.linalg.lstsq(X[tr], y[tr], rcond=None)[0]
        return p
    p0, p1 = fit(base), fit(base + cols); k = ~np.isnan(p0); mu = d[k].groupby("coin").yrv.transform("mean").to_numpy(); y = y[k]; e0, e1, v = (y - p0[k])**2, (y - p1[k])**2, (y - mu)**2
    g = pd.DataFrame({"n": e0 - e1, "d": v, "w": d.wk[k]}).groupby("w").sum().to_numpy(); j = rng.integers(0, len(g), (4000, len(g))); b = g[j].sum(1); b = b[:, 0] / b[:, 1]; G = (e0 - e1).sum() / v.sum()
    by = pd.Series(e0 - e1).groupby(d.coin[k].to_numpy()).sum() / pd.Series(v).groupby(d.coin[k].to_numpy()).sum()
    print(f"vol {name or cols}: n={k.sum()} base R2 {1-e0.sum()/v.sum():.3f} with {1-e1.sum()/v.sum():.3f} gain {G:+.4f} t {G/b.std():.1f}"); print("   by coin:", by.round(3).to_dict())
if __name__ == "__main__":
    for a in [x for x in sys.argv[2:] if x != "--search"]:
        k, *r = a.split(":")
        direction(r[0], int(r[1]), int(r[2])) if k == "dir" else volatility(r[0].split("+"))
