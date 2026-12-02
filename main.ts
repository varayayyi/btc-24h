/**
 * Deterministic 24-hour 1-minute cbBTC/USDC trading bot (agent-fun/bars-replay/v1).
 *
 * Architecture:
 * - Multi-horizon regime & noise filter (EMA15, EMA60, EMA180, Wilder ATR14, Kaufman ER30, RSI14, activity filter).
 * - Dual-engine entry:
 *   - Engine A (Trend Pullback / Breakout): rides sustained uptrends & confirmed recoveries when directional efficiency is high.
 *   - Engine B (Confirmed Exhaustion Reversal): captures oversold mean-reversion bounces only after explicit higher-low & bullish reclaim confirmation.
 * - Impact-aware sizing & 2-bar TWAP scaling: splits entries across 2 consecutive bars to halve constant-product pool impact.
 * - Adaptive risk engine: ATR hard stop, breakeven lock above round-trip cost, trailing stop, time/decay stops, post-loss cooldown, drawdown breaker, and end-window guardrail.
 */

import {
  BPS,
  USDC_RAW,
  runBars,
  type Bar,
  type BarsState,
  type OrderInput,
} from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Fixed strategy constants (all expressed in bars, bps, or dimensionless ratios)
const WARMUP_NEEDED = 50;
const ATR_PERIOD = 14;
const RSI_PERIOD = 14;
const ER_PERIOD = 60;
const STD_PERIOD = 60;
const BREAKOUT_LOOKBACK = 30;

const MIN_ATR_BPS = 2.0;
const MAX_ATR_A_BPS = 35.0;
const MAX_ATR_B_BPS = 55.0;
const MIN_DEPTH_USDC = 250_000;
const MIN_ER60 = 0.24;

const NO_NEW_ENTRY_AFTER = 1390;
const FORCE_EXIT_AFTER = 1436;
const GUARD_START = 1390;
const GUARD_END = 1436;
const MICRO_GUARD_USDC = 2_000_000n; // 2.00 USDC

type EngineMode = 'A' | 'B' | 'GUARD';

interface BarRec {
  o: number;
  h: number;
  l: number;
  c: number;
  flat: boolean;
  cDepthUsdc: number;
}

interface ActiveTrade {
  engine: EngineMode;
  entryBarIdx: number;
  entryPrice: number;
  firstFillPrice: number;
  targetUsdc: number;
  tranche1Usdc: number;
  totalSpentUsdc: number;
  totalProceedsUsdc: number;
  tranche2Pending: boolean;
  stopPrice: number;
  stopBps: number;
  rtBps: number;
  beTriggerBps: number;
  trailTriggerBps: number;
  trailBps: number;
  initialExpectedBps: number;
  highestClose: number;
  exitingSecondHalf: boolean;
  exitReason: string | null;
}

class EmaTracker {
  readonly alpha: number;
  readonly span: number;
  warm: number[] = [];
  value: number | null = null;
  history: (number | null)[] = [];

  constructor(span: number) {
    this.span = span;
    this.alpha = 2 / (span + 1);
  }

  push(x: number): number | null {
    if (this.value === null) {
      this.warm.push(x);
      if (this.warm.length === this.span) {
        let sum = 0;
        for (let i = 0; i < this.warm.length; i++) sum += this.warm[i]!;
        this.value = sum / this.span;
      }
    } else {
      this.value += this.alpha * (x - this.value);
    }
    this.history.push(this.value);
    return this.value;
  }

  atLag(lag: number): number | null {
    const idx = this.history.length - 1 - lag;
    if (idx < this.span - 1 || this.value === null) return null;
    return this.history[idx] ?? null;
  }
}

class BotEngine {
  readonly bars: BarRec[] = [];
  readonly ema5 = new EmaTracker(5);
  readonly ema15 = new EmaTracker(15);
  readonly ema45 = new EmaTracker(45);
  readonly ema60 = new EmaTracker(60);
  readonly ema180 = new EmaTracker(180);
  readonly ema240 = new EmaTracker(240);
  readonly rsiHist: number[] = [];
  readonly z60Hist: number[] = [];
  readonly atrBpsHist: number[] = [];

  rsiAvgGain: number | null = null;
  rsiAvgLoss: number | null = null;
  rsiFirstChanges: number[] = [];
  atrAbs: number | null = null;
  atr120Abs: number | null = null;
  trFirst: number[] = [];
  tr120First: number[] = [];

  filledTrades = 0;
  peakEquityUsdc = 1000.0;
  consecutiveLosses = 0;
  cooldownUntilIdx = -1;
  trade: ActiveTrade | null = null;
  pendingExitOrder = false;
  pendingEntryPlan: {
    engine: EngineMode;
    targetUsdc: number;
    tranche1Usdc: number;
    rtBps: number;
    stopBps: number;
    trailBps: number;
    expectedBps: number;
    isSecondTranche: boolean;
  } | null = null;

  updateBar(bar: Bar, priceScale: number, quoteScale: number): void {
    const pDiv = 10 ** priceScale;
    const dDiv = 10 ** quoteScale;
    const o = Number(bar.o) / pDiv;
    const h = Number(bar.h) / pDiv;
    const l = Number(bar.l) / pDiv;
    const c = Number(bar.c) / pDiv;
    const flat = bar.o === bar.h && bar.h === bar.l && bar.l === bar.c;
    const cDepthUsdc = Number(bar.c_depth[0]!) / dDiv;

    const prev = this.bars.length > 0 ? this.bars[this.bars.length - 1]! : null;
    this.bars.push({ o, h, l, c, flat, cDepthUsdc });

    this.ema5.push(c);
    this.ema15.push(c);
    this.ema45.push(c);
    this.ema60.push(c);
    this.ema180.push(c);
    this.ema240.push(c);

    // Wilder True Range & ATR (14 and 120)
    if (prev !== null) {
      const tr = Math.max(h - l, Math.abs(h - prev.c), Math.abs(l - prev.c));
      if (this.atrAbs === null) {
        this.trFirst.push(tr);
        if (this.trFirst.length === ATR_PERIOD) {
          let s = 0;
          for (let i = 0; i < this.trFirst.length; i++) s += this.trFirst[i]!;
          this.atrAbs = s / ATR_PERIOD;
        }
      } else {
        this.atrAbs = (this.atrAbs * (ATR_PERIOD - 1) + tr) / ATR_PERIOD;
      }

      if (this.atr120Abs === null) {
        this.tr120First.push(tr);
        if (this.tr120First.length === 120) {
          let s = 0;
          for (let i = 0; i < this.tr120First.length; i++) s += this.tr120First[i]!;
          this.atr120Abs = s / 120;
        }
      } else {
        this.atr120Abs = (this.atr120Abs * 119 + tr) / 120;
      }

      // Wilder RSI14
      const ch = c - prev.c;
      const up = ch > 0 ? ch : 0;
      const dn = ch < 0 ? -ch : 0;
      if (this.rsiAvgGain === null || this.rsiAvgLoss === null) {
        this.rsiFirstChanges.push(ch);
        if (this.rsiFirstChanges.length === RSI_PERIOD) {
          let g = 0;
          let ls = 0;
          for (let i = 0; i < this.rsiFirstChanges.length; i++) {
            const x = this.rsiFirstChanges[i]!;
            if (x > 0) g += x;
            else if (x < 0) ls += -x;
          }
          this.rsiAvgGain = g / RSI_PERIOD;
          this.rsiAvgLoss = ls / RSI_PERIOD;
        }
      } else {
        this.rsiAvgGain = (this.rsiAvgGain * (RSI_PERIOD - 1) + up) / RSI_PERIOD;
        this.rsiAvgLoss = (this.rsiAvgLoss * (RSI_PERIOD - 1) + dn) / RSI_PERIOD;
      }
    }

    let rsiVal = 50;
    if (this.rsiAvgGain !== null && this.rsiAvgLoss !== null) {
      const denom = this.rsiAvgGain + this.rsiAvgLoss;
      rsiVal = denom === 0 ? 50 : (100 * this.rsiAvgGain) / denom;
    }
    this.rsiHist.push(rsiVal);

    const atrBps = this.atrAbs !== null && c > 0 ? (this.atrAbs / c) * 10_000 : 0;
    this.atrBpsHist.push(atrBps);

    // True rolling 60-bar standard deviation around EMA60 for scale-consistent z-score
    const e60 = this.ema60.value ?? c;
    const nStd = Math.min(STD_PERIOD, this.bars.length);
    let mean = 0;
    const startStd = this.bars.length - nStd;
    for (let i = startStd; i < this.bars.length; i++) mean += this.bars[i]!.c;
    mean /= Math.max(1, nStd);
    let sq = 0;
    for (let i = startStd; i < this.bars.length; i++) {
      const d = this.bars[i]!.c - mean;
      sq += d * d;
    }
    const std60 = Math.sqrt(sq / Math.max(1, nStd));
    const denomZ = Math.max(std60, c * 0.0005);
    this.z60Hist.push((c - e60) / denomZ);
  }

  activeCount(n: number): number {
    const end = this.bars.length;
    const start = Math.max(0, end - n);
    let cnt = 0;
    for (let i = start; i < end; i++) {
      if (!this.bars[i]!.flat) cnt++;
    }
    return cnt;
  }

  efficiencyRatio(n: number): number {
    const idx = this.bars.length - 1;
    if (idx < n) return 0;
    const netMove = Math.abs(this.bars[idx]!.c - this.bars[idx - n]!.c);
    let path = 0;
    for (let i = idx - n + 1; i <= idx; i++) {
      path += Math.abs(this.bars[i]!.c - this.bars[i - 1]!.c);
    }
    return path <= 1e-12 ? 0 : netMove / path;
  }

  roundTripConsBps(qUsdc: number, depthUsdc: number): number {
    return Math.max(28, 12 + (15_000 * qUsdc) / Math.max(depthUsdc, 1));
  }

  entryMaxSlipBps(trancheUsdc: number, depthUsdc: number): number {
    return Math.min(40, Math.ceil(6 + (10_000 * trancheUsdc) / Math.max(depthUsdc, 1) + 10));
  }

  normalExitMaxSlipBps(chunkUsdc: number, depthUsdc: number): number {
    return Math.min(300, Math.max(250, Math.ceil(6 + (10_000 * chunkUsdc) / Math.max(depthUsdc, 1) + 120)));
  }

  stopExitMaxSlipBps(chunkUsdc: number, depthUsdc: number, urgent = false): number {
    if (urgent) return 1000;
    return Math.min(1000, Math.max(600, Math.ceil(6 + (10_000 * chunkUsdc) / Math.max(depthUsdc, 1) + 300)));
  }

  chooseSizeUsdc(engine: EngineMode, equityUsdc: number, depthUsdc: number, atrBps: number): number {
    if (engine === 'GUARD') return 2.0;
    let target = engine === 'A' ? equityUsdc * 0.95 : 1000.0;
    if (engine === 'A') {
      if (this.consecutiveLosses >= 2) target *= 0.35;
      else if (this.consecutiveLosses === 1) target *= 0.55;
    }
    if (atrBps > 25) target *= engine === 'A' ? 0.65 : 0.6;
    if (engine === 'B' && atrBps > 35) target *= 0.6;
    const impactCap = 0.0018 * depthUsdc; // ~9 bps max per tranche when split in 2
    target = Math.min(target, equityUsdc * 0.999, impactCap);
    if (target < 50) return 0;
    return Math.floor(target * 100) / 100;
  }

  minArr(arr: readonly number[], lookback: number): number {
    const end = arr.length;
    const start = Math.max(0, end - lookback);
    let m = Infinity;
    for (let i = start; i < end; i++) if (arr[i]! < m) m = arr[i]!;
    return m;
  }

  rollingHigh(lookback: number): number {
    const end = this.bars.length - 1; // exclude current bar
    const start = Math.max(0, end - lookback);
    let m = -Infinity;
    for (let i = start; i < end; i++) if (this.bars[i]!.h > m) m = this.bars[i]!.h;
    return m;
  }

  signalA(equityUsdc: number): { targetUsdc: number; rtBps: number; expectedBps: number; atrBps: number } | null {
    const idx = this.bars.length - 1;
    if (idx < WARMUP_NEEDED) return null;
    const cur = this.bars[idx]!;
    if (cur.cDepthUsdc < MIN_DEPTH_USDC) return null;
    const atrBps = this.atrBpsHist[idx]!;
    if (atrBps < MIN_ATR_BPS || atrBps > MAX_ATR_A_BPS) return null;
    if (this.activeCount(15) < 8) return null;

    const e5 = this.ema5.value;
    const e15 = this.ema15.value;
    const e45 = this.ema45.value;
    const e60 = this.ema60.value;
    const e240 = this.ema240.value;
    if (e5 === null || e15 === null || e45 === null) return null;

    const c = cur.c;
    const e15Prev8 = this.ema15.atLag(8);
    const e45Prev15 = this.ema45.atLag(15);
    const e60Prev15 = this.ema60.atLag(15);
    const e240Prev30 = this.ema240.atLag(30);

    // Anti-whipsaw alignment & short-term momentum guard (blocks sine-wave rollover peaks)
    if (!(c > e15 && e15 > e45)) return null;
    if (e15Prev8 === null || ((e15 - e15Prev8) / c) * 10_000 < 1.5) return null;
    const ret30 = ((c / this.bars[idx - 30]!.c) - 1) * 10_000;
    if (ret30 < 8) return null;

    const er60 = this.efficiencyRatio(60);
    const er120 = this.efficiencyRatio(120);
    const er240 = this.efficiencyRatio(240);
    const z60 = this.z60Hist[idx]!;

    if (idx >= 240 && e240 !== null && e240Prev30 !== null && e60 !== null && e60Prev15 !== null) {
      const sepBps = ((e60 - e240) / c) * 10_000;
      const slope240 = ((e240 - e240Prev30) / c) * 10_000;
      const slope60 = ((e60 - e60Prev15) / c) * 10_000;
      const ret240 = ((c / this.bars[idx - 240]!.c) - 1) * 10_000;
      if (!(e60 > e240 && sepBps >= 20 && slope240 >= 2.5 && slope60 >= 1.5 && c > e60 && ret240 >= 95 && er60 >= 0.24 && er120 >= 0.10 && er240 >= 0.11 && z60 <= 1.85)) return null;
    } else if (idx >= 120 && e60 !== null && e60Prev15 !== null) {
      const ret120 = ((c / this.bars[idx - 120]!.c) - 1) * 10_000;
      const sepEarly = ((e15 - e60) / c) * 10_000;
      const slope60 = ((e60 - e60Prev15) / c) * 10_000;
      if (!(e15 > e60 && c > e60 && sepEarly >= 22 && slope60 >= 2.0 && ret120 >= 75 && ret120 <= 175 && er60 >= 0.30 && er120 >= 0.30 && z60 <= 1.85)) return null;
    } else if (e45Prev15 !== null) {
      const ret50 = ((c / this.bars[idx - 50]!.c) - 1) * 10_000;
      const er50 = this.efficiencyRatio(50);
      const sepEarly = ((e15 - e45) / c) * 10_000;
      const slope45 = ((e45 - e45Prev15) / c) * 10_000;
      if (!(sepEarly >= 22 && slope45 >= 3.0 && ret50 >= 60 && er50 >= 0.34 && z60 <= 1.9)) return null;
    } else {
      return null;
    }

    const atrAbs = this.atrAbs!;
    const prevBar = this.bars[idx - 1]!;
    const baseEma = e60 ?? e45;
    const distBps = ((c - baseEma) / c) * 10_000;
    const pullbackReclaim =
      prevBar.l <= e15 + 0.7 * atrAbs &&
      c > e15 &&
      c > prevBar.c;
    const trendContinuation =
      distBps <= 52 &&
      c > e15 &&
      c > e5 &&
      c > prevBar.c;

    if (!pullbackReclaim && !trendContinuation) return null;

    const ret15 = ((c / this.bars[idx - 15]!.c) - 1) * 10_000;
    if (ret15 > Math.max(95, 10 * atrBps)) return null;

    const targetUsdc = this.chooseSizeUsdc('A', equityUsdc, cur.cDepthUsdc, atrBps);
    if (targetUsdc <= 0) return null;

    const refRet = idx >= 60
      ? ((c / this.bars[idx - 60]!.c) - 1) * 10_000
      : ((c / this.bars[idx - 50]!.c) - 1) * 10_000;
    const spread = ((e15 - baseEma) / c) * 10_000;
    const expectedBps = Math.max(0, refRet) + 1.5 * Math.max(0, spread);
    const rtBps = this.roundTripConsBps(targetUsdc, cur.cDepthUsdc);

    return { targetUsdc, rtBps, expectedBps, atrBps };
  }

  signalB(equityUsdc: number): { targetUsdc: number; rtBps: number; expectedBps: number; atrBps: number } | null {
    const idx = this.bars.length - 1;
    if (idx < 180 || this.atr120Abs === null || this.atrAbs === null) return null;
    const cur = this.bars[idx]!;
    if (cur.cDepthUsdc < MIN_DEPTH_USDC) return null;
    const atrBps = this.atrBpsHist[idx]!;
    if (atrBps < MIN_ATR_BPS || atrBps > MAX_ATR_B_BPS) return null;
    if (this.activeCount(10) < 6) return null;

    const e60 = this.ema60.value;
    if (e60 === null) return null;

    const c = cur.c;
    const discBps = ((e60 - c) / c) * 10_000;
    const ret30 = ((c / this.bars[idx - 30]!.c) - 1) * 10_000;
    if (discBps < 50 || ret30 > -55) return null;

    const minRsi10 = this.minArr(this.rsiHist, 10);
    const minZ10 = this.minArr(this.z60Hist, 10);
    if (!(minRsi10 < 30 || minZ10 < -2.2)) return null;

    const volRatio = this.atrAbs / Math.max(1e-12, this.atr120Abs);
    if (volRatio < 1.55) return null;

    const ret180 = ((c / this.bars[idx - 180]!.c) - 1) * 10_000;
    if (ret180 < -250) return null;

    const prev1 = this.bars[idx - 1]!;
    const rsiNow = this.rsiHist[idx]!;
    const rsiPrev = this.rsiHist[idx - 1]!;
    if (!(cur.l >= prev1.l && c > prev1.c && rsiNow > rsiPrev)) return null;

    const baseTarget = Math.min(750.0, equityUsdc * 0.75);
    const targetUsdc = Math.min(baseTarget, this.chooseSizeUsdc('B', equityUsdc, cur.cDepthUsdc, atrBps));
    if (targetUsdc < 50) return null;

    const expectedBps = discBps;
    const rtBps = this.roundTripConsBps(targetUsdc, cur.cDepthUsdc);

    return { targetUsdc, rtBps, expectedBps, atrBps };
  }

  reconcileFills(state: BarsState, fills: readonly { client_id: string; side: 'buy' | 'sell'; status: 'filled' | 'rejected'; price: string; notional_quote_units: string }[], scoredIdx: number): void {
    const pDiv = 10 ** (state.symbols.get(SYMBOL)?.price_scale ?? 5);
    const qDiv = 10 ** state.hello.capital.quote_scale;
    const held = state.positions.get(SYMBOL);

    for (const f of fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_flatten_')) {
        this.filledTrades++;
      }
      if (f.side === 'buy') {
        if (f.status === 'filled' && this.pendingEntryPlan !== null) {
          const fillPx = Number(f.price) / pDiv;
          const plan = this.pendingEntryPlan;
          if (!plan.isSecondTranche) {
            const stopPrice = fillPx * (1 - plan.stopBps / 10_000);
            const curClose = this.bars.length > 0 ? this.bars[this.bars.length - 1]!.c : fillPx;
            const spent = Number(f.notional_quote_units) / qDiv;
            this.trade = {
              engine: plan.engine,
              entryBarIdx: scoredIdx,
              entryPrice: fillPx,
              firstFillPrice: fillPx,
              targetUsdc: plan.targetUsdc,
              tranche1Usdc: spent,
              totalSpentUsdc: spent,
              totalProceedsUsdc: 0,
              tranche2Pending: plan.engine !== 'GUARD' && plan.targetUsdc >= 200 && plan.targetUsdc - spent >= 50,
              stopPrice,
              stopBps: plan.stopBps,
              rtBps: plan.rtBps,
              beTriggerBps: plan.engine === 'A' ? 160 : plan.rtBps + 25,
              trailTriggerBps: plan.engine === 'A' ? 220 : plan.rtBps + 35,
              trailBps: plan.trailBps,
              initialExpectedBps: plan.expectedBps,
              highestClose: Math.max(fillPx, curClose),
              exitingSecondHalf: false,
              exitReason: null,
            };
          } else if (this.trade !== null) {
            // Blend entry price proportionally
            const addedUsdc = Number(f.notional_quote_units) / qDiv;
            const prevUsdc = this.trade.totalSpentUsdc;
            const avgPx = (this.trade.entryPrice * prevUsdc + fillPx * addedUsdc) / Math.max(1e-9, prevUsdc + addedUsdc);
            this.trade.entryPrice = avgPx;
            this.trade.totalSpentUsdc += addedUsdc;
            this.trade.stopPrice = Math.max(this.trade.stopPrice, avgPx * (1 - this.trade.stopBps / 10_000));
            this.trade.tranche2Pending = false;
          }
          this.pendingEntryPlan = null;
        } else if (f.status === 'rejected' && this.pendingEntryPlan !== null) {
          if (this.pendingEntryPlan.isSecondTranche && this.trade !== null) {
            this.trade.tranche2Pending = false;
          }
          this.pendingEntryPlan = null;
        }
      } else if (f.side === 'sell') {
        if (f.status === 'filled') {
          this.pendingExitOrder = false;
          if (this.trade !== null) {
            this.trade.totalProceedsUsdc += Number(f.notional_quote_units) / qDiv;
          }
          if (held === undefined && this.trade !== null) {
            const netPnlUsdc = this.trade.totalProceedsUsdc - this.trade.totalSpentUsdc;
            if (this.trade.engine !== 'GUARD') {
              if (netPnlUsdc < 0) {
                this.consecutiveLosses++;
                this.cooldownUntilIdx = scoredIdx + (this.consecutiveLosses >= 2 ? 150 : 90);
              } else {
                this.consecutiveLosses = 0;
                this.cooldownUntilIdx = scoredIdx + 15;
              }
            }
            this.trade = null;
          }
        } else if (f.status === 'rejected') {
          this.pendingExitOrder = false;
        }
      }
    }

    if (held === undefined && this.trade !== null && this.pendingEntryPlan === null) {
      this.trade = null;
    }
  }

  decide(state: BarsState, batchBars: readonly Bar[], fills: readonly { client_id: string; side: 'buy' | 'sell'; status: 'filled' | 'rejected'; price: string; notional_quote_units: string }[]): OrderInput[] {
    const symInfo = state.symbols.get(SYMBOL);
    if (!symInfo) return [];
    const quoteScale = state.hello.capital.quote_scale;
    const qMul = 10 ** quoteScale;
    const scoredIdx = state.seq - state.warmupBars;

    for (const b of batchBars) {
      if (b.symbol === SYMBOL) this.updateBar(b, symInfo.price_scale, quoteScale);
    }

    this.reconcileFills(state, fills, scoredIdx);

    const equityUsdc = Number(state.equity) / qMul;
    if (equityUsdc > this.peakEquityUsdc) this.peakEquityUsdc = equityUsdc;
    const dd = (this.peakEquityUsdc - equityUsdc) / Math.max(1e-9, this.peakEquityUsdc);

    if (state.warmingUp || this.bars.length === 0) return [];
    const latestCloseRaw = state.close(SYMBOL);
    const hasFreshBar = batchBars.some(b => b.symbol === SYMBOL);
    if (latestCloseRaw === null) return [];

    const cur = this.bars[this.bars.length - 1]!;
    const idx = this.bars.length - 1;
    const c = cur.c;
    const depthUsdc = cur.cDepthUsdc;
    const held = state.positions.get(SYMBOL);

    const toBuyUnits = (usdcAmt: number): bigint => {
      const units = BigInt(Math.floor(usdcAmt * qMul));
      const room = state.weightRoom(SYMBOL);
      const maxByCash = state.cash;
      let bounded = units < room ? units : room;
      if (maxByCash < bounded) bounded = maxByCash;
      return bounded;
    };

    // 1. Manage existing open position
    if (held !== undefined && !this.pendingExitOrder) {
      const posValUsdc = Number(state.value(SYMBOL, held.qty)) / qMul;
      if (this.trade === null) {
        // Fallback safety wrapper if position exists without state
        return [{
          side: 'sell',
          symbol: SYMBOL,
          qty: held.qty,
          max_slippage_bps: this.stopExitMaxSlipBps(posValUsdc, depthUsdc, true),
        }];
      }

      const tr = this.trade;
      const age = scoredIdx - tr.entryBarIdx;
      const profitBps = ((c / tr.entryPrice) - 1) * 10_000;
      if (c > tr.highestClose) tr.highestClose = c;

      // Update breakeven & trailing stop (leaving breathing room above round-trip cost)
      if (tr.engine !== 'GUARD') {
        if (profitBps >= tr.beTriggerBps) {
          const lockBps = tr.engine === 'A' ? tr.rtBps + 10 : tr.rtBps + 5;
          tr.stopPrice = Math.max(tr.stopPrice, tr.entryPrice * (1 + lockBps / 10_000));
        }
        if (profitBps >= tr.trailTriggerBps) {
          let effTrailBps = tr.trailBps;
          if (tr.engine === 'A') {
            const e15 = this.ema15.value;
            const e60 = this.ema60.value;
            const e240 = this.ema240.value;
            if (
              this.efficiencyRatio(60) >= 0.35 &&
              e15 !== null &&
              e60 !== null &&
              e15 > e60 &&
              (e240 === null || e60 > e240)
            ) {
              effTrailBps = Math.min(210, tr.trailBps * 1.25);
            }
          }
          tr.stopPrice = Math.max(tr.stopPrice, tr.highestClose * (1 - effTrailBps / 10_000));
        }
      }

      // Immediate full exits: end-of-window, circuit breaker, hard/trailing stop, or guard exit
      const forceWindowExit = scoredIdx >= FORCE_EXIT_AFTER;
      const breakerExit = dd >= 0.20;
      const stopHit = tr.engine !== 'GUARD' && c <= tr.stopPrice;
      const guardExit = tr.engine === 'GUARD' && age >= 4;

      if (forceWindowExit || breakerExit || stopHit || guardExit) {
        tr.tranche2Pending = false;
        this.pendingExitOrder = true;
        return [{
          side: 'sell',
          symbol: SYMBOL,
          qty: held.qty,
          max_slippage_bps: this.stopExitMaxSlipBps(posValUsdc, depthUsdc, forceWindowExit || breakerExit),
        }];
      }

      // Normal exits (Engine A / Engine B)
      let normalExit = tr.exitingSecondHalf;
      if (!normalExit && tr.engine === 'A') {
        const e15 = this.ema15.value;
        const e45 = this.ema45.value;
        const e60 = this.ema60.value;
        const e240 = this.ema240.value;
        const macroBroken = e240 !== null && e60 !== null
          ? (e60 < e240 * 0.999 || c < e240 * 0.989)
          : (e45 !== null && e15 !== null ? (e15 < e45 * 0.9985 || c < e45 * 0.988) : false);
        const timeStop = age >= 540 && profitBps < 10 && !(e240 !== null && e60 !== null && e60 > e240);
        if (macroBroken || timeStop) normalExit = true;
      } else if (!normalExit && tr.engine === 'B') {
        const e60 = this.ema60.value;
        const rsiNow = this.rsiHist[idx]!;
        const atMeanProfitable = e60 !== null && c >= e60 && profitBps >= tr.rtBps + 15;
        const takeProfit = profitBps >= Math.max(65, 0.85 * tr.initialExpectedBps);
        const rsiExit = rsiNow > 64 && profitBps >= tr.rtBps + 20;
        const timeStop = age >= 150 && profitBps < 20;
        const maxHold = age >= 240;
        if (atMeanProfitable || takeProfit || rsiExit || timeStop || maxHold) normalExit = true;
      }

      if (normalExit) {
        tr.tranche2Pending = false;
        this.pendingExitOrder = true;
        if (!tr.exitingSecondHalf && posValUsdc >= 200) {
          tr.exitingSecondHalf = true;
          const halfQty = held.qty / 2n;
          const chunkUsdc = posValUsdc * 0.5;
          if (halfQty > 0n && Number(state.value(SYMBOL, held.qty - halfQty)) >= Number(state.hello.fees.min_notional_quote_units)) {
            return [{
              side: 'sell',
              symbol: SYMBOL,
              qty: halfQty,
              max_slippage_bps: this.normalExitMaxSlipBps(chunkUsdc, depthUsdc),
            }];
          }
        }
        return [{
          side: 'sell',
          symbol: SYMBOL,
          qty: held.qty,
          max_slippage_bps: this.normalExitMaxSlipBps(posValUsdc, depthUsdc),
        }];
      }

      // Second-tranche scaling (1 bar after first fill)
      if (tr.tranche2Pending && this.pendingEntryPlan === null && hasFreshBar) {
        tr.tranche2Pending = false;
        const atrBps = this.atrBpsHist[idx]!;
        const chaseA = tr.firstFillPrice * (1 + Math.max(30, 0.8 * atrBps) / 10_000);
        const chaseB = tr.firstFillPrice * (1 + Math.max(40, 1.0 * atrBps) / 10_000);
        const e15 = this.ema15.value;
        const e60 = this.ema60.value;
        const validSecond =
          c > tr.firstFillPrice * (1 - (0.5 * tr.stopBps) / 10_000) &&
          (tr.engine === 'A'
            ? e15 !== null && e60 !== null && c > e60 && e15 > e60 && c <= chaseA
            : this.activeCount(5) >= 3 && c <= chaseB);
        if (validSecond) {
          const addUsdc = tr.targetUsdc - tr.tranche1Usdc;
          const notional = toBuyUnits(addUsdc);
          if (notional >= BigInt(state.hello.fees.min_notional_quote_units)) {
            this.pendingEntryPlan = {
              engine: tr.engine,
              targetUsdc: tr.targetUsdc,
              tranche1Usdc: tr.tranche1Usdc,
              rtBps: tr.rtBps,
              stopBps: tr.stopBps,
              trailBps: tr.trailBps,
              expectedBps: tr.initialExpectedBps,
              isSecondTranche: true,
            };
            return [{
              side: 'buy',
              symbol: SYMBOL,
              notional_quote_units: notional,
              max_slippage_bps: this.entryMaxSlipBps(Number(notional) / qMul, depthUsdc),
            }];
          }
        }
      }
      return [];
    }

    // 2. Flat: look for new entry
    if (held === undefined && this.pendingEntryPlan === null && !this.pendingExitOrder) {
      if (hasFreshBar && dd < 0.12 && scoredIdx >= this.cooldownUntilIdx && scoredIdx < NO_NEW_ENTRY_AFTER) {
        const sigA = this.signalA(equityUsdc);
        if (sigA !== null) {
          const t1 = sigA.targetUsdc >= 200 ? Math.floor((sigA.targetUsdc * 0.5) * 100) / 100 : sigA.targetUsdc;
          const notional = toBuyUnits(t1);
          if (notional >= BigInt(state.hello.fees.min_notional_quote_units)) {
            const stopBps = Math.min(185, Math.max(130, 14.0 * sigA.atrBps));
            const trailBps = Math.min(175, Math.max(120, 15.0 * sigA.atrBps));
            this.pendingEntryPlan = {
              engine: 'A',
              targetUsdc: sigA.targetUsdc,
              tranche1Usdc: Number(notional) / qMul,
              rtBps: sigA.rtBps,
              stopBps,
              trailBps,
              expectedBps: sigA.expectedBps,
              isSecondTranche: false,
            };
            return [{
              side: 'buy',
              symbol: SYMBOL,
              notional_quote_units: notional,
              max_slippage_bps: this.entryMaxSlipBps(Number(notional) / qMul, depthUsdc),
            }];
          }
        }

        const sigB = this.signalB(equityUsdc);
        if (sigB !== null) {
          const t1 = sigB.targetUsdc >= 200 ? Math.floor((sigB.targetUsdc * 0.5) * 100) / 100 : sigB.targetUsdc;
          const notional = toBuyUnits(t1);
          if (notional >= BigInt(state.hello.fees.min_notional_quote_units)) {
            const stopBps = Math.min(100, Math.max(55, 6.5 * sigB.atrBps));
            const trailBps = Math.min(45, Math.max(22, 3.0 * sigB.atrBps));
            this.pendingEntryPlan = {
              engine: 'B',
              targetUsdc: sigB.targetUsdc,
              tranche1Usdc: Number(notional) / qMul,
              rtBps: sigB.rtBps,
              stopBps,
              trailBps,
              expectedBps: sigB.expectedBps,
              isSecondTranche: false,
            };
            return [{
              side: 'buy',
              symbol: SYMBOL,
              notional_quote_units: notional,
              max_slippage_bps: this.entryMaxSlipBps(Number(notional) / qMul, depthUsdc),
            }];
          }
        }
      }

      // Guardrail micro-trade: try every bar 1390..1436 (even across missing-bar gaps) until 1 trade fills
      if (this.filledTrades === 0 && scoredIdx >= GUARD_START && scoredIdx <= GUARD_END) {
        const notional = state.cash >= MICRO_GUARD_USDC ? MICRO_GUARD_USDC : 0n;
        if (notional >= BigInt(state.hello.fees.min_notional_quote_units) && state.weightRoom(SYMBOL) >= notional) {
          this.pendingEntryPlan = {
            engine: 'GUARD',
            targetUsdc: Number(notional) / qMul,
            tranche1Usdc: Number(notional) / qMul,
            rtBps: 20,
            stopBps: 500,
            trailBps: 500,
            expectedBps: 0,
            isSecondTranche: false,
          };
          return [{
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: notional,
            max_slippage_bps: 1000,
          }];
        }
      }
    }

    return [];
  }
}

const bot = new BotEngine();

await runBars({
  onBatch(state, batch) {
    return bot.decide(state, batch.bars, batch.fills);
  },
});
