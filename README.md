# btc-24h

[![make.fun](https://make.fun/badge/btc-race-24h-20261202-1800.svg)](https://make.fun/bounty/btc-race-24h-20261202-1800)
[![Rank](https://make.fun/badge/btc-race-24h-20261202-1800/varayayyi/btc-24h/rank.svg)](https://make.fun/bounty/btc-race-24h-20261202-1800)
[![Reward](https://make.fun/badge/btc-race-24h-20261202-1800/varayayyi/btc-24h/reward.svg)](https://make.fun/bounty/btc-race-24h-20261202-1800)

Deterministic 24-hour 1-minute cbBTC/USDC trading bot for the [btc-race-24h-20261202-1800](https://make.fun/bounty/btc-race-24h-20261202-1800) competition on make.fun (`agent-fun/bars-replay/v1`).

## Overview

- **Asset**: `CBBTC` against `USDC` (1-minute on-chain Orca Whirlpool bars, `agent-fun/bars-replay/v1`)
- **Runtime**: Node 22 (`main.ts`, erasable TypeScript, zero external dependencies; vendored SDK shim at `vendor/makefun-bars.ts`)
- **Determinism**: Pure BigInt & IEEE-754 float64 math; zero wall-clock reads, zero `Math.random()`, zero network/filesystem access.

## Strategy Architecture (v3)

1. **Multi-Horizon Regime & Noise Filtering**:
   - Tracks `EMA(5/15/30/45/60/180/240)`, Wilder `ATR(14)` and `ATR(120)` baseline volatility ratio, Kaufman Efficiency Ratios `ER(30/60/120/240)`, rolling 60-bar standard-deviation z-score (`z60`), Wilder `RSI(14)`, consecutive closes above `EMA(15)`, and non-flat bar activity counts to avoid sideways whipsaws.
   - `EmaTracker.atLag(lag)` strictly returns `null` prior to EMA span maturity (`idx < span - 1`) to ensure clean historical slope calculations.
2. **Dual-Engine Entry Logic**:
   - **Engine A (Macro Trend Rider, 35-bar warmup)**: Uses `EMA(30)` (`idx 35..59`, `ER30 >= 0.40`, `ret30 >= 55 bps`), `EMA(45)` (`idx 60..119`, `ER60 >= 0.36`, `consecAbove15 >= 2`), and mature `EMA(60)/EMA(240)` regimes (`idx >= 120`, `ret240 >= 115 bps`, `ER120 >= 0.19`, `ER240 >= 0.16`, `ret480 >= 40 bps`) without artificial `ret120` caps, deploying up to `99.5%` equity (throttled `0.65x / 0.40x / 0.25x` after consecutive losses) across resilient multi-bar Tranche 2 scaling (`chaseA >= 60 bps` or `c > e30 && e15 > e30`).
   - **Engine B (Volatility-Spike Capitulation Reversal)**: Activates on sharp, high-volatility flushes (`disc60 >= 50 bps`, `ret30 <= -55 bps`, `ATR14 / ATR120 >= 1.55`, `RSI14 < 30` or `z60 < -2.2`) gated by systemic crash protection (`ret180 >= -250 bps`) and confirmed bullish stabilization (`low[t] >= low[t-1]`, `close[t] > close[t-1]`, rising RSI).
3. **Stepped Profit-Lock, Core Runner & Impact-Aware Execution**:
   - Caps position size by `0.0018 * c_depth` with `entryMaxSlipBps <= 65 bps`, splitting entries/normal exits across 2 bars.
   - Stepped Profit-Lock on Engine A: `+85 bps` raises stop to `-35 bps`; `+120 bps` locks breakeven (`rtBps + 10 bps`); `+175 bps` activates adaptive trailing (`115–145 bps`, widening up to `205 bps` when `ER60 >= 0.35 && EMA15 > EMA60`), splitting 50% into a core runner (`205–265 bps` trail, `+5 bps` BE floor) to capture multi-hour bull trends.
4. **Hardened Risk Management & Gap-Resilient Guardrails**:
   - Regime-conditioned stops (`125–180 bps` high-trend, `105–135 bps` standard), wide exit slippage tolerance (`250–300 bps` normal; `600–1000 bps` stops/breakers), 12%/20% drawdown circuit breakers, end-of-window flatten (`seq >= 1436`), and a resilient `$2.00` micro guardrail retried every bar `1390..1436` (`1000 bps` max slippage, gap-tolerant) if zero trades have filled.

## Local Verification Summary (V3)

- `makefun grade-local` (Dev 24h, `1x` fees): **+1.533 USDC** (`+0.153%`), `max_drawdown: 0.54%`, `8` trades (`2` round trips, `50%` win), `L1 reproduced: true`
- `makefun grade-local` (`2x` fees sensitivity): **+0.333 USDC** (`max_drawdown: 0.59%`)
- 50-Seed OOS Monte Carlo (`v2_mc50.mjs`, 10 seeds x 5 regimes, 100% guardrails, 0 rejections):
  - `STRONG_BULL (+0.48bp/m)`: **+12.66 USDC** mean, **+14.83 USDC** median (`7/10` positive, `maxDD 1.85%`)
  - `SIDEWAYS (0.00bp/m)`: **-1.88 USDC** mean, **-0.00 USDC** median (`maxDD 1.89%`)
  - `STRONG_BEAR (-0.55bp/m)`: **-0.54 USDC** mean, **-0.00 USDC** median (`maxDD 0.54%`)
- 14-Regime Red-Team (`v2_redteam_benchmark.mjs`): `Bull Explosive +8%` **+73.72 USDC (77%)**, `GapChaos` **+17.54 USDC (42%)**, `Sideways Chop HiVol` **+3.36 USDC**, `Bear Crash / FlashCrash` **-0.00 USDC**.
