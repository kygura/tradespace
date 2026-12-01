# 2025 flip: margin capped at 50%

Shorts 2x, longs 3x. `fixed` posts $1.25M of margin per phase (half the starting $2.5M). `pct` posts half the equity at each phase's first entry. `trimmed` posts $1.25M and sells or covers every leg pro rata at the close whenever initial margin at marks goes above $1.25M. Peak IM = initial margin at the day's marks, as a share of the starting $2.5M.

| Variant | Final | P&L | Short legs | Long legs | Max DD close | Max DD intrabar | Worst liq distance | Peak IM ($, % of $2.5M) | Funding paid | Liquidations |
|---|---|---|---|---|---|---|---|---|---|---|
| calendar isolated, No cap (base) | $10.98M | $8.48M (339%) | $0.77M | $7.71M | 33.8% | 39.1% | 8.4% (2025-04-06) | $6.10M, 244% (2025-07-22) | $707,389 | 2025-01-19 SOL short $504,113; 2025-04-07 HYPE long $162,094 |
| calendar isolated, Cap: $1.25M margin per phase | $5.84M | $3.34M (134%) | $0.39M | $2.96M | 18.4% | 23.8% | 8.4% (2025-04-06) | $2.34M, 94% (2025-07-22) | $257,900 | 2025-01-19 SOL short $252,056; 2025-04-07 HYPE long $61,990 |
| calendar isolated, Cap: 50% of equity at each phase start | $6.30M | $3.80M (152%) | $0.39M | $3.41M | 19.9% | 25.8% | 8.4% (2025-04-06) | $2.70M, 108% (2025-07-22) | $306,553 | 2025-01-19 SOL short $252,056; 2025-04-07 HYPE long $71,547 |
| calendar isolated, Cap: $1.25M per phase, trimmed to stay under $1.25M at marks | $5.11M | $2.61M (105%) | $0.34M | $2.27M | 16.6% | 19.1% | 8.4% (2025-04-06) | $1.25M, 50% (2025-01-17) | $139,158 | 2025-01-19 SOL short $230,599; 2025-04-07 HYPE long $61,990 |
| calendar cross, No cap (base) | $15.45M | $12.95M (518%) | $1.66M | $11.29M | 26.4% | 35.0% | 34.2% (2025-04-15) | $8.50M, 340% (2025-07-22) | $1,077,169 | none |
| calendar cross, Cap: $1.25M margin per phase | $6.72M | $4.22M (169%) | $0.83M | $3.40M | 17.2% | 22.8% | 78.8% (2025-01-30) | $2.56M, 102% (2025-07-22) | $300,256 | none |
| calendar cross, Cap: 50% of equity at each phase start | $7.85M | $5.35M (214%) | $0.83M | $4.52M | 20.0% | 26.5% | 67.1% (2025-04-15) | $3.40M, 136% (2025-07-22) | $419,420 | none |
| calendar cross, Cap: $1.25M per phase, trimmed to stay under $1.25M at marks | $5.70M | $3.20M (128%) | $0.74M | $2.46M | 11.2% | 16.6% | 87.1% (2025-01-30) | $1.25M, 50% (2025-01-17) | $147,310 | none |
| ladder isolated, No cap (base) | $11.58M | $9.08M (363%) | $0.77M | $8.31M | 33.8% | 39.1% | 12.3% (2025-01-18) | $6.45M, 258% (2025-07-22) | $784,398 | 2025-01-19 SOL short $504,113 |
| ladder isolated, Cap: $1.25M margin per phase | $6.07M | $3.57M (143%) | $0.39M | $3.18M | 19.1% | 25.3% | 12.3% (2025-01-18) | $2.47M, 99% (2025-07-22) | $287,071 | 2025-01-19 SOL short $252,056 |
| ladder isolated, Cap: 50% of equity at each phase start | $6.56M | $4.06M (162%) | $0.39M | $3.67M | 20.6% | 27.3% | 12.3% (2025-01-18) | $2.85M, 114% (2025-07-22) | $340,221 | 2025-01-19 SOL short $252,056 |
| ladder isolated, Cap: $1.25M per phase, trimmed to stay under $1.25M at marks | $5.22M | $2.72M (109%) | $0.34M | $2.38M | 16.6% | 19.1% | 12.3% (2025-01-18) | $1.25M, 50% (2025-01-17) | $146,250 | 2025-01-19 SOL short $230,599 |
| ladder cross, No cap (base) | $14.74M | $12.24M (490%) | $1.66M | $10.58M | 27.6% | 36.6% | 34.4% (2025-01-30) | $8.22M, 329% (2025-07-22) | $1,027,971 | none |
| ladder cross, Cap: $1.25M margin per phase | $6.51M | $4.01M (160%) | $0.83M | $3.18M | 17.6% | 23.4% | 78.8% (2025-01-30) | $2.47M, 99% (2025-07-22) | $285,463 | none |
| ladder cross, Cap: 50% of equity at each phase start | $7.57M | $5.07M (203%) | $0.83M | $4.24M | 20.6% | 27.3% | 70.3% (2025-05-04) | $3.29M, 132% (2025-07-22) | $399,724 | none |
| ladder cross, Cap: $1.25M per phase, trimmed to stay under $1.25M at marks | $5.62M | $3.12M (125%) | $0.74M | $2.38M | 11.7% | 16.6% | 87.1% (2025-01-30) | $1.25M, 50% (2025-01-17) | $144,967 | none |
