# btc-24h

[![make.fun](https://make.fun/badge/btc-race-24h-20261202-1800.svg)](https://make.fun/bounty/btc-race-24h-20261202-1800)
[![Rank](https://make.fun/badge/btc-race-24h-20261202-1800/varayayyi/btc-24h/rank.svg)](https://make.fun/bounty/btc-race-24h-20261202-1800)
[![Reward](https://make.fun/badge/btc-race-24h-20261202-1800/varayayyi/btc-24h/reward.svg)](https://make.fun/bounty/btc-race-24h-20261202-1800)

Deterministic 24-hour 1-minute cbBTC/USDC trading bot for the [btc-race-24h-20261202-1800](https://make.fun/bounty/btc-race-24h-20261202-1800) competition on make.fun (`agent-fun/bars-replay/v1`).

## Overview

- **Asset**: `CBBTC` against `USDC` (1-minute on-chain Orca Whirlpool bars, `agent-fun/bars-replay/v1`)
- **Runtime**: Node 22 (`main.ts`, erasable TypeScript, zero external dependencies; vendored SDK shim at `vendor/makefun-bars.ts`)
- **Determinism**: Pure BigInt & IEEE-754 float64 math; zero wall-clock reads, zero `Math.random()`, zero network/filesystem access.

## Strategy Architecture

1. **Multi-Horizon Regime & Noise Filtering**:
   - Tracks `EMA(5/15/45/60/180/240)`, Wilder `ATR(14)` and `ATR(120)` baseline volatility ratio, Kaufman Efficiency Ratio `ER(120)`, rolling 60-bar standard-deviation z-score (`z60`), Wilder `RSI(14)`, and non-flat bar activity counts to stay in cash during choppy sideways drift.
2. **Dual-Engine Entry Logic**:
   - **Engine A (Macro Trend Rider)**: Activates when 1h EMA (`EMA60`) is cleanly separated above 4h EMA (`EMA240`) with rising 4h slope, positive 4h return, strong directional efficiency (`ER120 >= 0.22`), and non-extended `z60 <= 1.8`, entering on pullbacks or smooth continuation.
   - **Engine B (Volatility-Spike Capitulation Reversal)**: Activates on sharp, high-volatility flushes (`disc60 >= 50 bps`, `ret30 <= -55 bps`, `ATR14 / ATR120 >= 1.55`, `RSI14 < 30` or `z60 < -2.2`) gated by systemic crash protection (`ret180 >= -250 bps`) and confirmed bullish stabilization (`low[t] >= low[t-1]`, `close[t] > close[t-1]`, rising RSI).
3. **Impact-Aware Execution & 2-Bar TWAP**:
   - Caps position size by `0.0018 * c_depth` and splits entries/normal exits across 2 consecutive bars to halve constant-product pool impact while preserving immediate 1-bar exits for stops.
4. **Risk Management & Race Guardrails**:
   - Adaptive horizon-scaled hard stops, breakeven lock above round-trip cost, trailing stops, time stops, loss-aware cooldowns, 12%/20% drawdown circuit breakers, end-of-window flatten (`seq >= 1436`), and a $2.00 micro guardrail trade (`seq 1390..1425`) if 0 trades have filled.

## Local Verification Summary

- `makefun grade-local` (Dev 24h, `1x` fees): **+1.533 USDC** (`+0.153%`), `max_drawdown: 0.54%`, `8` trades (`2` round trips, `50%` win), `L1 reproduced: true`
- `makefun grade-local` (`2x` fees sensitivity): **+0.333 USDC**
- Out-of-sample synthetic regimes (`wf_test.mjs`): Strong Bull `+11.98 USDC`, Mild Bull `+7.97 USDC`, Pump+Dump `+21.68 USDC`, Severe Crash (`-13.55%`) `-0.012 USDC` (`0.00%` maxDD), `100%` guardrail compliance.
