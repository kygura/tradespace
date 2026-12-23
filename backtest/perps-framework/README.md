# Perps framework test

The write-up is in `docs/perps-framework/research.md`. `PLAN.md` was committed before any result.

    python fetch.py RAW                         # Binance archive, about 10 GB, 38k files
    python fetch_coinbase_deribit.py RAW        # Coinbase 1h bars, DVOL
    python prep.py RAW TABLES                   # 5m table per coin
    python features.py TABLES RAW/cb panel.pkl  # hourly measures and targets
    python leaktest.py TABLES RAW/cb x          # features must not change when the future is deleted
    python search.py panel.pkl search-results.csv
    python holdout.py panel.pkl dir:m_forced:-1:24 vol:dvol   # add --search for the search period
    python facts.py panel.pkl TABLES; python existing.py TABLES

Needs numpy and pandas.
