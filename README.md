# btc-24h

[![make.fun](https://make.fun/badge/btc-race-24h-20261202-1800.svg)](https://make.fun/bounty/btc-race-24h-20261202-1800)
[![Rank](https://make.fun/badge/btc-race-24h-20261202-1800/varayayyi/btc-24h/rank.svg)](https://make.fun/bounty/btc-race-24h-20261202-1800)
[![Reward](https://make.fun/badge/btc-race-24h-20261202-1800/varayayyi/btc-24h/reward.svg)](https://make.fun/bounty/btc-race-24h-20261202-1800)

Deterministic 24-hour 1-minute cbBTC/USDC trading bot for the [btc-race-24h-20261202-1800](https://make.fun/bounty/btc-race-24h-20261202-1800) competition on make.fun (`agent-fun/bars-replay/v1`).

## Overview

- **Asset**: `CBBTC` against `USDC` (1-minute on-chain Orca Whirlpool bars, `agent-fun/bars-replay/v1`)
- **Runtime**: Node 22 (`main.ts`, erasable TypeScript, zero external dependencies; vendored SDK shim at `vendor/makefun-bars.ts`)
- **Determinism**: Pure BigInt & IEEE-754 float64 math; zero wall-clock reads, zero `Math.random()`, zero network/filesystem access.

## Strategy Architecture (v2)

1. **Multi-Horizon Regime & Noise Filtering**:
   - Tracks `EMA(5/15/45/60/180/240)`, Wilder `ATR(14)` and `ATR(120)` baseline volatility ratio, Kaufman Efficiency Ratios `ER(50/60/120/240)`, rolling 60-bar standard-deviation z-score (`z60`), Wilder `RSI(14)`, and non-flat bar activity counts to stay in cash during choppy sideways drift.
   - `EmaTracker.atLag(lag)` strictly returns `null` prior to EMA span maturity (`idx < span - 1`) to ensure clean historical slope calculations.
2. **Dual-Engine Entry Logic**:
   - **Engine A (Macro Trend Rider, 50-bar warmup)**: Scales from early confirmed breakouts (`idx >= 50`) to mature trend continuation (`EMA60 > EMA240`, `sep >= 20 bps`, `ER60 >= 0.24`, `ER240 >= 0.11`, rising `EMA15`/`EMA60`/`EMA240` stack) with extension caps and post-loss sizing throttles (`0.55x` after 1 loss, `0.35x` after 2+ losses). Uses patience-scaled ATR trailing (`120–175 bps`, widening up to `210 bps` when `ER60 >= 0.35`) and non-whipsaw macro-break exits.
   - **Engine B (Volatility-Spike Capitulation Reversal)**: Activates on sharp, high-volatility flushes (`disc60 >= 50 bps`, `ret30 <= -55 bps`, `ATR14 / ATR120 >= 1.55`, `RSI14 < 30` or `z60 < -2.2`) gated by systemic crash protection (`ret180 >= -250 bps`) and confirmed bullish stabilization (`low[t] >= low[t-1]`, `close[t] > close[t-1]`, rising RSI).
3. **Impact-Aware Execution & 2-Bar TWAP**:
   - Caps position size by `0.0018 * c_depth` (up to `95%` equity on Engine A) and splits entries/normal exits across 2 consecutive bars to halve constant-product pool impact while preserving immediate 1-bar exits for protective stops.
4. **Hardened Risk Management & Gap-Resilient Guardrails**:
   - Adaptive horizon-scaled hard stops, breakeven lock above round-trip cost, wide protective exit slippage tolerance (`250–300 bps` normal exits; `600–1000 bps` stops/breakers) to eliminate `max_slippage` rejection loops in thin liquidity, loss-aware cooldowns, 12%/20% drawdown circuit breakers, end-of-window flatten (`seq >= 1436`), and a resilient `$2.00` micro guardrail trade retried every bar across `seq 1390..1436` (at `1000 bps` max slippage, even across missing-bar gaps) if zero trades have filled.

## Local Verification Summary

- `makefun grade-local` (Dev 24h, `1x` fees): **+1.533 USDC** (`+0.153%`), `max_drawdown: 0.54%`, `8` trades (`2` round trips, `50%` win), `L1 reproduced: true`
- `makefun grade-local` (`2x` fees sensitivity): **+0.333 USDC** (`max_drawdown: 0.59%`)
- `Thin Liq (50% depth)` Dev stress: **+0.186 USDC** (`max_drawdown: 0.55%`)
- Out-of-sample & stress regimes (`wf_test.mjs`):
  - `Strong Bull (+4.89% B&H)`: **+40.168 USDC** (`maxDD 1.03%`, `win 100%`)
  - `Mild Bull (+3.68% B&H)`: **+19.581 USDC** (`maxDD 1.34%`, `win 100%`)
  - `Early Pump (+4%/4h)`: **+15.367 USDC** (`maxDD 1.32%`, `win 100%`)
  - `Pump+Dump (-3.33% B&H)`: **+12.604 USDC** (`maxDD 1.38%`, `win 100%`)
  - `Severe Crash (-13.55% B&H)`: **-0.012 USDC** (`maxDD 0.00%`)
  - `ThinLiq FlashCrash ($35k depth)`: **0** rejected stops (`maxDD 2.89%`, compliant)
  - `Guard Gap+SlipTrap`: `2` filled trades (`maxDD 0.01%`, compliant)
