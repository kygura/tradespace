"""Truncation test: features at time T must be identical when every row after T is deleted, and targets must match hand maths."""
import sys, numpy as np, pandas as pd, pathlib
import features as f
tab = pathlib.Path(f.TAB); tmp = tab / "cut"; tmp.mkdir(exist_ok=True); full = f.one("ETH"); T = pd.Timestamp("2025-03-03 14:00")
D = pd.read_pickle(tab / "ETH.pkl"); D[D.index < T].to_pickle(tmp / "ETH.pkl"); f.TAB = str(tmp); cut = f.one("ETH")
cols = [c for c in full if c[:2] in ("b_", "m_") or c in ("flow4", "refill_dir", "doi4", "doi24")]
for t in [T, T - pd.Timedelta("1h"), T - pd.Timedelta("9h")]:
    a, b = full.loc[t, cols].astype(float), cut.loc[t, cols].astype(float); bad = [c for c in cols if not (np.isclose(a[c], b[c], rtol=1e-6) or (np.isnan(a[c]) and np.isnan(b[c])))]
    print(t, "differs:", bad or "none")
o = D.o; print("y4 by hand", np.log(o[T + pd.Timedelta("4h5min")] / o[T + pd.Timedelta("5min")]), "table", full.loc[T, "y4"])
