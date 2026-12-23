"""The search: 11 measures x 3 targets on Jan 2023 - Jun 2025 (PLAN.md). Never prints anything after the split."""
import sys; import numpy as np, pandas as pd
P = pd.read_pickle(sys.argv[1]); P = P[P.t < "2025-06-29"].copy()  # 2 days of embargo so no target reaches the holdout
P["wk"] = (P.t - pd.Timestamp("2023-01-02")).dt.days // 7; rng = np.random.default_rng(7)
BD = ["b_r1", "b_r4", "b_r24", "b_r72", "b_rv24", "b_rv168", "b_volz"]
BV = ["b_rv1", "b_rv4", "b_rv24", "b_rv168", "b_ar1", "b_ar4", "b_volz", "b_vol1"]
MS = ["absorb", "impact", "depth", "depthimb", "refill", "spotperp", "cbprem", "opening", "underwater", "forced", "quarter"]
def boot(num, den, wk, n=2000):  # weekly blocks over all coins together
    g = pd.DataFrame({"n": num, "d": den, "w": wk}).groupby("w").sum().to_numpy(); i = rng.integers(0, len(g), (n, len(g)))
    s = g[i].sum(1); v = s[:, 0] / s[:, 1]; e = g[:, 0].sum() / g[:, 1].sum(); return e, e / v.std()
def resid(y, X): X = np.c_[np.ones(len(X)), X]; return y - X @ np.linalg.lstsq(X, y, rcond=None)[0]
def rk(x): r = pd.Series(x).rank().to_numpy(); return (r - r.mean()) / r.std()
out = []
for m in MS:
    for h in (4, 24):
        col = {"refill": "refill_dir"}.get(m, "m_" + m); d = P[["t", "wk", "coin", col, f"yz{h}"] + BD].dropna()
        if m == "forced": d = d[d[col] != 0]
        x, y = resid(d[col].to_numpy(), d[BD].to_numpy()), resid(d[f"yz{h}"].clip(-6, 6).to_numpy(), d[BD].to_numpy())
        a, b = rk(x), rk(y); ic, t = boot(a * b, np.ones(len(a)), d.wk.to_numpy()); q = pd.Series(a * b, index=d.index)
        by = q.groupby(d.coin).mean(); half = q.groupby((d.t > "2024-04-08").to_numpy()).mean()
        out.append([m, f"ret{h}h", len(d), ic, t, f"{int((np.sign(by)==np.sign(ic)).sum())}/{len(by)}", bool((np.sign(half) == np.sign(ic)).all())])
def wf(d, cols):  # expanding fit, refit every quarter, coin effects by demeaning on the past
    X = np.c_[d[cols].to_numpy(), pd.get_dummies(d.coin).to_numpy(float), pd.get_dummies(d.t.dt.hour).to_numpy(float)[:, 1:], (d.t.dt.dayofweek >= 5)]
    y = d.yrv.to_numpy(); p = np.full(len(d), np.nan)
    for q in pd.date_range("2023-07-01", "2025-07-01", freq="QS"):
        tr = (d.t < q - pd.Timedelta("25h")).to_numpy(); te = ((d.t >= q) & (d.t < q + pd.DateOffset(months=3))).to_numpy()
        if te.any() and tr.sum() > 2000: p[te] = X[te] @ np.linalg.lstsq(X[tr], y[tr], rcond=None)[0]
    return p
def vol(name, col, D):
    d = D[["t", "wk", "coin", "yrv", *col] + BV].dropna().sort_values("t"); c2 = BV + col
    if name == "forced": d[col[0]] = d[col[0]].abs()
    p0, p1 = wf(d, BV), wf(d, c2); k = ~np.isnan(p0); y = d.yrv.to_numpy()[k]; mu = d.groupby("coin").yrv.transform("mean").to_numpy()[k]
    e0, e1, v = (y - p0[k])**2, (y - p1[k])**2, (y - mu)**2; g, t = boot(e0 - e1, v, d.wk.to_numpy()[k]); G = pd.DataFrame({"g": e0 - e1, "c": d.coin.to_numpy()[k], "h": d.t.to_numpy()[k] > np.datetime64("2024-07-01")})
    by = G.groupby("c").g.mean(); hf = G.groupby("h").g.mean()
    return [name, "vol24h", len(y), g, t, f"{int((by*np.sign(g)>0).sum())}/{len(by)}", bool((hf*np.sign(g) > 0).all())], 1 - e0.sum() / v.sum()
base = {}
for m in MS: r, base[m] = vol(m, ["m_" + m], P); out.append(r)
T = pd.DataFrame(out, columns=["measure", "target", "n", "score", "t", "coins", "halves"])
T["pass"] = (T.t.abs() >= 3) & T.halves & T.coins.map(lambda s: int(s.split("/")[0]) >= 8)
print(T.sort_values(["target", "t"]).to_string(index=False, float_format=lambda x: f"{x:.4f}")); print("baseline vol R2", {k: round(v, 3) for k, v in base.items()})
r, b = vol("DVOL ref", ["dvol"], P[P.coin.isin(["BTC", "ETH"])]); print("reference:", r, "base R2", round(b, 3)); T.to_csv(sys.argv[2], index=False)
