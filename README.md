# TAILHUNTER — Solana Long-Tail Trading Desk

A one-screen trading desk for the Solana long tail: it scans brand-new DEX pools, shows the risk before the hype, sizes positions by risk instead of vibes, and refuses to call a token tradeable until a frozen backtest rule has survived that pool's own history.

**Paper trading only.** No wallet connection, no transactions, no real funds — a research and decision tool.

Built for the **Superteam Earn "Long Tail" hackathon (CoinGecko)** — *Trading & Financial Markets* track. Everything in this repo was built from 1 Dec 2026 onwards for this hackathon.

![TAILHUNTER desk](docs/screenshot-desk.png)
![Backtest gate: PASS](docs/screenshot-backtest-pass.png)

## The three panels

1. **New-pool screener (Solana)** — the live flow of new GeckoTerminal pools on Solana (plus young trending pools), each scored by a transparent risk heuristic and checked against a hard gate: **liquidity ≥ $25k · pool age < 24h · FDV/MCap < 3× · risk ≤ MED**. Pools that fail stay inspectable ("show all") — the desk hides nothing.
2. **Token detail** — 5-minute OHLCV candlestick chart, liquidity / 24h volume / FDV-MCap / GeckoTerminal trust score, and a plain-language **risk checklist** (liquidity, rug-window age, supply ratio, volatility, sell pressure, trust score, plus an honest "not in keyless data — verify on an explorer" line for mint/freeze authority).
3. **Position sizer + backtest gate** — risk-based sizing (account × risk % ÷ stop distance, capped at 2% of pool liquidity so thin pools can't be over-sized), and a **frozen-window backtest**: one fixed rule (breakout above the 20-candle high with ≥ 3% momentum, −8% stop, +25% target, 24h time-stop, max 3 concurrent) run over the pool's real OHLCV history — hourly candles over 7 days, 15-minute candles for younger pools, with the actual window always displayed. Fees (0.25%/side) and slippage (0.5%/side) are deducted, not hidden. **Gate: net PnL > 0 AND max drawdown ≤ 25% AND ≥ 5 trades → PASS.** Too little history or too few trades → the gate stays silent instead of fabricating a verdict. Same dev-gate discipline as our btc-race / stocks-race trading bots.

### Risk score (0–100, lower = safer)
Liquidity depth (0–35) · pool age (0–20) · FDV/MCap ratio (0–18) · 24h volatility (0–18) · sell pressure (0–12) · volume/liquidity sanity (0–8). Bands: ≤ 25 LOW, ≤ 50 MED, > 50 HIGH. The full formula is in `server.mjs` (`riskScore`) — no black box.

## How CoinGecko API is used
CoinGecko data is the product's core, via the **keyless public APIs** (no key required):
- **GeckoTerminal** (CoinGecko's onchain API): `/networks/solana/new_pools`, `/networks/solana/trending_pools`, `/networks/solana/pools/{address}/ohlcv/{timeframe}`, `/networks/solana/tokens/{address}` — new-pool discovery, charts, backtest history, token trust data.
- **CoinGecko keyless API**: market context endpoints under `api.coingecko.com/api/v3`.

Because keyless tiers are rate-limited (~5 calls/min), the server fetches through a serial queue and caches responses in memory + on disk; when upstream rate-limits, the UI serves the last good snapshot and labels it **SNAPSHOT** instead of going blank. If `COINGECKO_API_KEY` is set (e.g. the hackathon's complimentary Analyst key), limits rise — see `.env.example`. No key is ever committed.

## How Solana is used
The desk is built entirely on **Solana onchain DEX data**: pools from Raydium, Orca, Meteora and pump.fun (via GeckoTerminal's Solana network feed), pool/token addresses linked out to Solscan and GeckoTerminal, and backtests run on real Solana pool OHLCV history — including pools that later died, so results carry no survivorship bias. Paper trading only, per the track FAQ ("Paper trading is fine").

## Run it
Requires Node.js ≥ 18. No dependencies, no build step, no API key.

```bash
npm start            # → http://localhost:8741
# or: PORT=9000 node server.mjs
```

Open the page, click any screener row to load its chart, checklist, sizing and backtest gate. Deep-link a pool with `/?pool=<poolAddress>`.

## Layout
- `server.mjs` — zero-dependency Node server: cache/queue data layer, risk model, backtest engine, JSON API (`/api/screener`, `/api/token/:pool`, `/api/backtest/:pool`, `/api/health`).
- `public/index.html` — the whole frontend (one file): screener table, canvas candlestick chart, checklist, sizer, gate.
- `docs/` — screenshots.
- `cache/` — runtime response cache (git-ignored).

## Disclaimer
Research tool. Long-tail tokens are extremely volatile and most go to zero; a backtest PASS means one fixed rule would have survived one pool's past — it is not a promise about the future. Not financial advice.
