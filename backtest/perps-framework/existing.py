"""How the existing tape reads behave: dollar OI against coin OI in the labels, and the OI >= 80th percentile fade. BTC, ETH."""
import sys, numpy as np, pandas as pd
TF = {"4h": (4, .3, .5), "1D": (24, .5, 1), "1W": (168, 1.5, 3)}
def lab(p, o, a, b):
    d = np.where(p >= a, "up", np.where(p <= -a, "down", "flat")); e = np.where(o >= b, "+OI", np.where(o <= -b, "-OI", "=OI")); return pd.Series(d, p.index) + e
rng = np.random.default_rng(1)
for c in ("BTC", "ETH"):
    D = pd.read_pickle(f"{sys.argv[1]}/{c}.pkl"); H = pd.DataFrame({"c": D.c.resample("1h", label="right", closed="left").last(), "oi": D.oi.ffill(limit=6).resample("1h", label="right", closed="left").last()}).loc["2023":].dropna()
    for n, (h, a, b) in TF.items():
        p = (H.c / H.c.shift(h) - 1) * 100; coin = (H.oi / H.oi.shift(h) - 1) * 100; usd = ((H.oi * H.c) / (H.oi * H.c).shift(h) - 1) * 100; k = p.notna(); x, y = lab(p, usd, a, b)[k], lab(p, coin, a, b)[k]
        m = p[k].abs() >= a; opp = ((x == "down-OI") & (y != "down-OI")) | ((x == "up+OI") & (y != "up+OI"))
        print(c, n, f"label differs {np.mean(x != y):.0%} of hours; on moves: {np.mean((x != y)[m]):.0%}; 'Longs adding'/'Longs unwinding' shown when coin OI says otherwise: {opp[m].sum() / x[m].isin(['down-OI','up+OI']).sum():.0%}")
    for nm, s in (("usd", H.oi * H.c), ("coin", H.oi)):
        pc = s.rolling(720).apply(lambda v: (v[:-1] < v[-1]).mean() * 100, raw=True); r = np.sign(H.c / H.c.shift(24) - 1) * -(H.c.shift(-24) / H.c - 1) * 1e4; d = pd.DataFrame({"f": pc >= 80, "r": r, "w": np.arange(len(H)) // 168})[pc.notna()].dropna()
        g = d.pivot_table(index="w", columns="f", values="r", aggfunc=["sum", "count"]).fillna(0).to_numpy(); j = rng.integers(0, len(g), (2000, len(g))); q = g[j].sum(1); df = q[:, 1] / q[:, 3] - q[:, 0] / q[:, 2]
        print("  ", c, nm, f"OI>=80th pct {d.f.mean():.0%} of hours; fading the last 24h move earns {d[d.f].r.mean():+.0f}bp gross there, {d[~d.f].r.mean():+.0f}bp elsewhere, diff ci {np.quantile(df,[.025,.975]).round(0)}")
