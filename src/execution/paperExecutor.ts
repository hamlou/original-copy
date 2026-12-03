import crypto from "crypto";
import fs from "fs";
import path from "path";
import { CONFIG } from "../config.js";
import {
  BookName,
  BookState,
  ClosedTradeRecord,
  DexMarketState,
  ExecutorSnapshot,
  IExecutor,
  OpenPosition,
  PendingOrder,
  TokenState,
  Venue,
} from "../types.js";
import {
  curveSpotPriceSol,
  failedTxFeeSol,
  fetchJupiterQuote,
  fetchMintDecimals,
  getCachedSolUsd,
  getStateAtSlot,
  simulateDexBuy,
  simulateDexSell,
  simulatePumpBuy,
  simulatePumpSell,
  txNetworkFeeSol,
} from "./costModel.js";
import { PullbackQueue } from "./pullbackQueue.js";

function createBook(name: BookName): BookState {
  return {
    name,
    initialSol: CONFIG.initialSol,
    cashSol: CONFIG.initialSol,
    ataLockedSol: 0,
    totalFeesSol: 0,
    failedTxCount: 0,
    slippageFailCount: 0,
    preFlightAbortCount: 0,
    pullbackFillsCount: 0,
    pullbackExpiredCount: 0,
    trickleBaitExitsCount: 0,
    moonbagPartialsCount: 0,
    fillsCount: 0,
    openPositions: [],
    closedTrades: [],
  };
}

/**
 * Realistic Solana Paper Trading Executor v3.
 * 4 side-by-side books:
 *  - PUMP_WHALE_COPY (Single-whale Pump.fun)
 *  - DEX_WHALE_COPY  (Single-whale Post-Grad DEX)
 *  - CONFLUENCE_COPY (Multi-whale cluster confluence >= 2 whales)
 *  - RANDOM_BASELINE (Control book for the Judge)
 *
 * Includes:
 *  - Venue-specific Pullback Watch Queue (60s Pump / 15m DEX) + Pre-Flight Max-Chase Abort
 *  - 2-Stage "Take Initials at 2x" Moonbag Exit (50% partial sell at +100%, ride 50% on loose trail)
 *  - Immediate Front-Run Exit on Trickle-Buy Bait detection
 */
export class PaperExecutor implements IExecutor {
  public readonly mode = "PAPER" as const;
  private pumpBook: BookState = createBook("PUMP_WHALE_COPY");
  private dexBook: BookState = createBook("DEX_WHALE_COPY");
  private confluenceBook: BookState = createBook("CONFLUENCE_COPY");
  private randomBook: BookState = createBook("RANDOM_BASELINE");
  private pending: PendingOrder[] = [];
  public pullbackQueue = new PullbackQueue();
  private stateFile: string;
  private tradesLogFile: string;
  private persistEnabled: boolean;

  constructor(options?: { persist?: boolean; stateFile?: string }) {
    this.persistEnabled = options?.persist ?? true;
    this.stateFile = options?.stateFile || path.resolve(process.cwd(), "data/paper_state.json");
    this.tradesLogFile = path.resolve(process.cwd(), "data/trades.jsonl");
    if (this.persistEnabled) this.restore();
  }

  private getBook(book: BookName): BookState {
    if (book === "PUMP_WHALE_COPY") return this.pumpBook;
    if (book === "DEX_WHALE_COPY") return this.dexBook;
    if (book === "CONFLUENCE_COPY") return this.confluenceBook;
    return this.randomBook;
  }

  private allStrategyBooks(): BookState[] {
    return [this.pumpBook, this.dexBook, this.confluenceBook];
  }

  private canEnter(bookName: BookName, mint: string, sizeSol: number): boolean {
    const book = this.getBook(bookName);
    if (book.openPositions.length >= CONFIG.maxOpenPositions) return false;
    if (book.openPositions.some((p) => p.mint === mint)) return false;
    if (this.pending.some((o) => o.book === bookName && o.mint === mint && o.side === "BUY")) return false;
    if (this.pullbackQueue.has(bookName, mint)) return false;
    if (bookName !== "RANDOM_BASELINE") {
      const existingExposure = this.allStrategyBooks().reduce(
        (sum, b) => sum + b.openPositions.filter((p) => p.mint === mint).reduce((s, p) => s + p.sizeSol, 0),
        0
      );
      const pendingExposure = this.pending
        .filter((o) => o.book !== "RANDOM_BASELINE" && o.mint === mint && o.side === "BUY")
        .reduce((s, o) => s + o.sizeSol, 0);
      if (existingExposure + pendingExposure + sizeSol > CONFIG.maxExposurePerMintSol + 1e-9) {
        return false;
      }
    }
    const requiredSol = sizeSol + txNetworkFeeSol() + CONFIG.ataRentSol;
    return book.cashSol >= requiredSol;
  }

  handleWhaleBuySignal(params: {
    book: BookName;
    venue: Venue;
    mint: string;
    symbol: string;
    whaleAddress?: string;
    whaleEntryPriceSol: number;
    currentPriceSol: number;
    signalSlot: number;
    sizeSol: number;
    reason: string;
  }): "QUEUED_IMMEDIATE" | "WATCHING_PULLBACK" | "ABORTED_MAX_CHASE" | "REJECTED_RISK" {
    if (!this.canEnter(params.book, params.mint, params.sizeSol)) {
      return "REJECTED_RISK";
    }

    const book = this.getBook(params.book);
    const isRandom = params.book === "RANDOM_BASELINE";

    if (!isRandom) {
      if (
        CONFIG.entryMode === "pullback" &&
        !PullbackQueue.isWithinPullbackZone(params.currentPriceSol, params.whaleEntryPriceSol)
      ) {
        this.pullbackQueue.addWatch({
          book: params.book,
          venue: params.venue,
          mint: params.mint,
          symbol: params.symbol,
          whaleAddress: params.whaleAddress || "cluster",
          whaleEntryPriceSol: params.whaleEntryPriceSol,
          sizeSol: params.sizeSol,
          signalSlot: params.signalSlot,
          reason: params.reason,
        });
        return "WATCHING_PULLBACK";
      }

      if (PullbackQueue.isBeyondMaxChase(params.currentPriceSol, params.whaleEntryPriceSol, params.venue)) {
        book.preFlightAbortCount++;
        return "ABORTED_MAX_CHASE";
      }
    }

    this.pending.push({
      id: crypto.randomUUID().slice(0, 8),
      side: "BUY",
      book: params.book,
      venue: params.venue,
      mint: params.mint,
      symbol: params.symbol,
      whaleAddress: params.whaleAddress,
      whaleEntryPriceSol: params.whaleEntryPriceSol,
      signalSlot: params.signalSlot,
      targetLandSlot: params.signalSlot + CONFIG.landSlots,
      signalPriceSol: params.currentPriceSol,
      sizeSol: params.sizeSol,
      tokenAmount: 0,
      reason: params.reason,
      viaPullback: false,
      createdAt: Date.now(),
    });
    return "QUEUED_IMMEDIATE";
  }

  tickWatchQueue(
    currentSlot: number,
    pumpTokens: Map<string, TokenState>,
    dexMarkets: Map<string, DexMarketState>,
    now = Date.now()
  ): void {
    const getLivePrice = (venue: Venue, mint: string): number | null => {
      if (venue === "PUMP") {
        const t = pumpTokens.get(mint);
        return t ? curveSpotPriceSol(t.vSol, t.vTok) : null;
      }
      const m = dexMarkets.get(mint);
      return m ? m.priceSol : null;
    };

    const { triggered, expired } = this.pullbackQueue.evaluate(getLivePrice, now);

    for (const exp of expired) {
      this.getBook(exp.book).pullbackExpiredCount++;
    }

    for (const { item, fillSignalPriceSol } of triggered) {
      if (!this.canEnter(item.book, item.mint, item.sizeSol)) continue;
      this.pending.push({
        id: item.id,
        side: "BUY",
        book: item.book,
        venue: item.venue,
        mint: item.mint,
        symbol: item.symbol,
        whaleAddress: item.whaleAddress,
        whaleEntryPriceSol: item.whaleEntryPriceSol,
        signalSlot: currentSlot,
        targetLandSlot: currentSlot + CONFIG.landSlots,
        signalPriceSol: fillSignalPriceSol,
        sizeSol: item.sizeSol,
        tokenAmount: 0,
        reason: `${item.reason} [PULLBACK]`,
        viaPullback: true,
        createdAt: now,
      });
    }
  }

  enqueueSell(
    pos: OpenPosition,
    signalSlot: number,
    signalPriceSol: number,
    reason: string,
    sellFraction = 1.0
  ): void {
    if (pos.pendingSell) return;
    pos.pendingSell = true;
    const frac = Math.min(1, Math.max(0.1, sellFraction));

    this.pending.push({
      id: crypto.randomUUID().slice(0, 8),
      side: "SELL",
      book: pos.book,
      venue: pos.venue,
      mint: pos.mint,
      symbol: pos.symbol,
      whaleAddress: pos.whaleAddress,
      signalSlot,
      targetLandSlot: signalSlot + CONFIG.landSlots,
      signalPriceSol,
      sizeSol: 0,
      tokenAmount: pos.tokenAmount * frac,
      sellFraction: frac,
      reason,
      createdAt: Date.now(),
    });
  }

  async onSlotAdvance(
    currentSlot: number,
    pumpTokens: Map<string, TokenState>,
    dexMarkets: Map<string, DexMarketState>
  ): Promise<void> {
    const ready: PendingOrder[] = [];
    const remaining: PendingOrder[] = [];

    for (const order of this.pending) {
      if (currentSlot < order.targetLandSlot) {
        remaining.push(order);
      } else {
        ready.push(order);
      }
    }

    this.pending = remaining;

    for (const order of ready) {
      const book = this.getBook(order.book);

      if (Math.random() < CONFIG.landFailRate) {
        book.failedTxCount++;
        if (order.side === "SELL") {
          const pos = book.openPositions.find((p) => p.mint === order.mint);
          if (pos) pos.pendingSell = false;
        }
        continue;
      }

      if (order.venue === "PUMP") {
        this.executePumpOrder(order, book, pumpTokens, dexMarkets);
      } else {
        await this.executeDexOrder(order, book, dexMarkets);
      }
    }
  }

  private executePumpOrder(
    order: PendingOrder,
    book: BookState,
    pumpTokens: Map<string, TokenState>,
    dexMarkets?: Map<string, DexMarketState>
  ): void {
    const token = pumpTokens.get(order.mint);
    if (!token) {
      if (order.side === "SELL") {
        const pos = book.openPositions.find((p) => p.mint === order.mint);
        if (pos) pos.pendingSell = false;
      }
      return;
    }

    const landState = getStateAtSlot(token, order.targetLandSlot);
    const landPrice = curveSpotPriceSol(landState.vSol, landState.vTok);

    if (order.side === "BUY") {
      if (
        order.book !== "RANDOM_BASELINE" &&
        order.whaleEntryPriceSol &&
        PullbackQueue.isBeyondMaxChase(landPrice, order.whaleEntryPriceSol, order.venue)
      ) {
        book.preFlightAbortCount++;
        return;
      }
      const slipPct =
        order.signalPriceSol > 0 ? ((landPrice - order.signalPriceSol) / order.signalPriceSol) * 100 : 0;
      if (slipPct > CONFIG.slippageTolerancePct) {
        const burned = failedTxFeeSol();
        book.cashSol -= burned;
        book.totalFeesSol += burned;
        book.slippageFailCount++;
        return;
      }

      const sim = simulatePumpBuy(landState.vSol, landState.vTok, order.sizeSol);
      if (sim.tokensOut <= 0) return;

      this.recordBuyFill(order, book, sim.tokensOut, sim.dexFeeSol, sim.effectivePriceSol, slipPct);
    } else {
      const idx = book.openPositions.findIndex((p) => p.mint === order.mint);
      if (idx === -1) return;
      const pos = book.openPositions[idx];
      const dexMarket = token.graduated ? dexMarkets?.get(order.mint) : undefined;
      if (token.graduated && dexMarket && dexMarket.priceSol > 0) {
        const sim = simulateDexSell(order.tokenAmount / 1e6, dexMarket, getCachedSolUsd());
        this.recordSellFill(order, book, idx, pos, sim.solOut, sim.dexFeeSol);
      } else {
        const sim = simulatePumpSell(landState, order.tokenAmount);
        this.recordSellFill(order, book, idx, pos, sim.solOut, sim.dexFeeSol);
      }
    }
  }

  private async executeDexOrder(
    order: PendingOrder,
    book: BookState,
    dexMarkets: Map<string, DexMarketState>
  ): Promise<void> {
    const market = dexMarkets.get(order.mint);
    if (!market || market.priceSol <= 0) {
      if (order.side === "SELL") {
        const pos = book.openPositions.find((p) => p.mint === order.mint);
        if (pos) pos.pendingSell = false;
      }
      return;
    }

    const solUsd = getCachedSolUsd();

    if (order.side === "BUY") {
      if (
        order.book !== "RANDOM_BASELINE" &&
        order.whaleEntryPriceSol &&
        PullbackQueue.isBeyondMaxChase(market.priceSol, order.whaleEntryPriceSol, order.venue)
      ) {
        book.preFlightAbortCount++;
        return;
      }
      const slipPct =
        order.signalPriceSol > 0
          ? ((market.priceSol - order.signalPriceSol) / order.signalPriceSol) * 100
          : 0;
      if (slipPct > CONFIG.slippageTolerancePct) {
        const burned = failedTxFeeSol();
        book.cashSol -= burned;
        book.totalFeesSol += burned;
        book.slippageFailCount++;
        return;
      }

      if (CONFIG.jupiterApiKey && market.decimals === undefined) {
        const dec = await fetchMintDecimals(order.mint);
        if (dec !== null) market.decimals = dec;
      }

      const jupQuote = await fetchJupiterQuote(
        CONFIG.solMint,
        order.mint,
        Math.round(order.sizeSol * 1e9)
      );
      const sim = simulateDexBuy(order.sizeSol, market, solUsd, jupQuote);
      if (sim.tokensOut <= 0) return;

      this.recordBuyFill(order, book, sim.tokensOut, sim.dexFeeSol, sim.effectivePriceSol, slipPct);
    } else {
      const idx = book.openPositions.findIndex((p) => p.mint === order.mint);
      if (idx === -1) return;
      const pos = book.openPositions[idx];
      if (CONFIG.jupiterApiKey && market.decimals === undefined) {
        const dec = await fetchMintDecimals(order.mint);
        if (dec !== null) market.decimals = dec;
      }
      const hasDecimals = typeof market.decimals === "number" && market.decimals >= 0 && market.decimals <= 18;
      const jupQuote = hasDecimals
        ? await fetchJupiterQuote(order.mint, CONFIG.solMint, Math.round(order.tokenAmount * 10 ** market.decimals!))
        : null;
      const sim = simulateDexSell(order.tokenAmount, market, solUsd, jupQuote);
      this.recordSellFill(order, book, idx, pos, sim.solOut, sim.dexFeeSol);
    }
  }

  private recordBuyFill(
    order: PendingOrder,
    book: BookState,
    tokensOut: number,
    dexFeeSol: number,
    effectivePriceSol: number,
    slipPct: number
  ): void {
    const netFee = txNetworkFeeSol();
    const totalDebit = order.sizeSol + netFee + CONFIG.ataRentSol;
    if (book.cashSol < totalDebit) return;

    book.cashSol -= totalDebit;
    book.ataLockedSol += CONFIG.ataRentSol;
    book.totalFeesSol += netFee + dexFeeSol;
    book.fillsCount++;
    if (order.viaPullback) book.pullbackFillsCount++;

    book.openPositions.push({
      id: order.id,
      book: order.book,
      venue: order.venue,
      mint: order.mint,
      symbol: order.symbol,
      whaleAddress: order.whaleAddress,
      entryTs: Date.now(),
      entrySlot: order.targetLandSlot,
      entryPriceSol: effectivePriceSol,
      peakPriceSol: effectivePriceSol,
      tokenAmount: tokensOut,
      sizeSol: order.sizeSol,
      entryFeesSol: netFee + dexFeeSol,
      ataRentLockedSol: CONFIG.ataRentSol,
      initialsTaken: false,
      realizedPartialSol: 0,
      partialFeesSol: 0,
      pendingSell: false,
    });

    if (order.book !== "RANDOM_BASELINE") {
      console.log(
        `[PAPER BUY:${order.book}] ${order.symbol} | ${order.sizeSol} SOL | slip=${slipPct.toFixed(1)}% | ${order.viaPullback ? "PULLBACK" : "DIRECT"}`
      );
    }
  }

  private recordSellFill(
    order: PendingOrder,
    book: BookState,
    idx: number,
    pos: OpenPosition,
    solOut: number,
    dexFeeSol: number
  ): void {
    const netFee = txNetworkFeeSol();
    const isPartial = (order.sellFraction ?? 1.0) < 0.99;

    if (isPartial) {
      // 2-Stage Moonbag Partial Exit: recover initials, keep ATA rent locked for remaining 50%
      book.cashSol += solOut - netFee;
      book.totalFeesSol += netFee + dexFeeSol;
      book.fillsCount++;
      book.moonbagPartialsCount++;

      pos.tokenAmount = Math.max(0, pos.tokenAmount - order.tokenAmount);
      pos.initialsTaken = true;
      pos.realizedPartialSol += solOut - netFee;
      pos.partialFeesSol += netFee + dexFeeSol;
      pos.pendingSell = false;

      if (order.book !== "RANDOM_BASELINE") {
        console.log(
          `[MOONBAG 2X:${pos.book}] ${pos.symbol} | Sold 50% for ${(solOut - netFee).toFixed(4)} SOL (initials secured, riding remaining 50%)`
        );
      }
      return;
    }

    // Full / Final Exit: refund ATA rent & finalize exact trade accounting
    const totalTradeFees = pos.entryFeesSol + pos.partialFeesSol + netFee + dexFeeSol;

    book.cashSol += solOut + pos.ataRentLockedSol - netFee;
    book.ataLockedSol = Math.max(0, book.ataLockedSol - pos.ataRentLockedSol);
    book.totalFeesSol += netFee + dexFeeSol;
    book.fillsCount++;

    const totalCashOut = pos.realizedPartialSol + (solOut - netFee);
    const totalCashIn = pos.sizeSol + txNetworkFeeSol();
    const exactNetPnl = totalCashOut - totalCashIn;
    const netRetPct = (exactNetPnl / totalCashIn) * 100;

    const record: ClosedTradeRecord = {
      id: pos.id,
      book: pos.book,
      venue: pos.venue,
      mint: pos.mint,
      symbol: pos.symbol,
      whaleAddress: pos.whaleAddress,
      entryTs: pos.entryTs,
      exitTs: Date.now(),
      holdSec: Math.round((Date.now() - pos.entryTs) / 1000),
      sizeSol: pos.sizeSol,
      grossExitSol: pos.realizedPartialSol + solOut,
      netPnlSol: exactNetPnl,
      netRetPct,
      totalFeesSol: totalTradeFees,
      initialsTaken: pos.initialsTaken,
      exitReason: order.reason,
    };

    book.openPositions.splice(idx, 1);
    book.closedTrades.push(record);
    if (this.persistEnabled) this.appendTradeLog(record);

    if (order.book !== "RANDOM_BASELINE") {
      const sign = exactNetPnl >= 0 ? "+" : "";
      console.log(
        `[PAPER SELL:${pos.book}] ${pos.symbol} | ${order.reason} | ${sign}${exactNetPnl.toFixed(4)} SOL (${sign}${netRetPct.toFixed(1)}%)`
      );
    }
  }

  private getSpotPrice(
    venue: Venue,
    mint: string,
    pumpTokens: Map<string, TokenState>,
    dexMarkets: Map<string, DexMarketState>
  ): number {
    if (venue === "PUMP") {
      const t = pumpTokens.get(mint);
      if (t?.graduated) {
        const dm = dexMarkets.get(mint);
        if (dm && dm.priceSol > 0) return dm.priceSol / 1e6;
      }
      return t ? curveSpotPriceSol(t.vSol, t.vTok) : 0;
    }
    return dexMarkets.get(mint)?.priceSol || 0;
  }

  onWhaleSell(
    whale: string,
    mint: string,
    venue: Venue,
    currentSlot: number,
    pumpTokens: Map<string, TokenState>,
    dexMarkets: Map<string, DexMarketState>,
    sellFrac = 1.0
  ): void {
    this.pullbackQueue.cancelByWhale(whale, mint);
    if (!CONFIG.mirrorWhaleSell) return;
    if (sellFrac < CONFIG.mirrorSellMinFrac) return;
    const spot = this.getSpotPrice(venue, mint, pumpTokens, dexMarkets);
    if (spot <= 0) return;

    for (const book of this.allStrategyBooks()) {
      for (const pos of book.openPositions) {
        if (pos.mint === mint && pos.whaleAddress === whale && !pos.pendingSell) {
          this.enqueueSell(pos, currentSlot, spot, "WHALE_MIRROR_SELL", 1.0);
        }
      }
    }
  }

  /**
   * Monty's Trickle-Buy Bait Defense:
   * Immediately front-run exits any open position when the copied whale fires a tiny bait buy.
   */
  onTrickleBaitDetected(
    whale: string,
    mint: string,
    venue: Venue,
    currentSlot: number,
    pumpTokens: Map<string, TokenState>,
    dexMarkets: Map<string, DexMarketState>
  ): number {
    this.pullbackQueue.cancelByWhale(whale, mint);
    const spot = this.getSpotPrice(venue, mint, pumpTokens, dexMarkets);
    if (spot <= 0) return 0;
    let exited = 0;

    for (const book of this.allStrategyBooks()) {
      for (const pos of book.openPositions) {
        if (pos.mint === mint && (pos.whaleAddress === whale || book.name === "CONFLUENCE_COPY") && !pos.pendingSell) {
          book.trickleBaitExitsCount++;
          this.enqueueSell(pos, currentSlot, spot, "TRICKLE_BAIT_EXIT", 1.0);
          exited++;
        }
      }
    }
    return exited;
  }

  checkExits(
    currentSlot: number,
    pumpTokens: Map<string, TokenState>,
    dexMarkets: Map<string, DexMarketState>
  ): void {
    const now = Date.now();
    for (const book of [this.pumpBook, this.dexBook, this.confluenceBook, this.randomBook]) {
      for (const pos of book.openPositions) {
        if (pos.pendingSell) continue;

        const spot = this.getSpotPrice(pos.venue, pos.mint, pumpTokens, dexMarkets);
        if (spot <= 0) continue;
        if (spot > pos.peakPriceSol) pos.peakPriceSol = spot;

        const pnlPct = ((spot - pos.entryPriceSol) / pos.entryPriceSol) * 100;
        const peakPnlPct =
          pos.entryPriceSol > 0 ? ((pos.peakPriceSol - pos.entryPriceSol) / pos.entryPriceSol) * 100 : 0;
        const drawdownFromPeakPct =
          pos.peakPriceSol > 0 ? ((pos.peakPriceSol - spot) / pos.peakPriceSol) * 100 : 0;
        const holdMin = (now - pos.entryTs) / 60_000;

        if (!pos.initialsTaken && peakPnlPct >= CONFIG.breakevenArmPct && pnlPct <= CONFIG.breakevenFloorPct) {
          this.enqueueSell(pos, currentSlot, spot, "BREAKEVEN_SHIELD", 1.0);
          continue;
        }

        if (
          pos.venue === "PUMP" &&
          !pos.initialsTaken &&
          holdMin >= CONFIG.pumpDeadCoinMin &&
          peakPnlPct < CONFIG.pumpDeadCoinMaxGainPct
        ) {
          this.enqueueSell(pos, currentSlot, spot, "DEAD_COIN_EXIT", 1.0);
          continue;
        }

        if (CONFIG.exitMode === "moonbag") {
          // Stage 1: Take 50% initials at 2x (+100%)
          if (!pos.initialsTaken && pnlPct >= CONFIG.takeInitialsAtPct) {
            this.enqueueSell(pos, currentSlot, spot, `TAKE_INITIALS_2X (+${pnlPct.toFixed(0)}%)`, 0.5);
            continue;
          }
          // Stage 2: Once initials are secured, ride remaining 50% moonbag on looser trail
          if (pos.initialsTaken) {
            if (drawdownFromPeakPct >= CONFIG.moonbagTrailPct) {
              this.enqueueSell(pos, currentSlot, spot, `MOONBAG_TRAIL -${CONFIG.moonbagTrailPct}%`, 1.0);
            } else if (holdMin >= CONFIG.maxHoldMinutes * 2) {
              this.enqueueSell(pos, currentSlot, spot, `MOONBAG_TIMEOUT`, 1.0);
            }
            continue;
          }
        } else {
          if (pnlPct >= CONFIG.takeProfitPct) {
            this.enqueueSell(pos, currentSlot, spot, `TP +${CONFIG.takeProfitPct}%`, 1.0);
            continue;
          }
        }

        // Standard stop-loss / pre-moonbag trailing stop / timeout
        if (pnlPct <= -CONFIG.stopLossPct) {
          this.enqueueSell(pos, currentSlot, spot, `SL -${CONFIG.stopLossPct}%`, 1.0);
        } else if (pnlPct >= 20 && drawdownFromPeakPct >= CONFIG.trailingStopPct) {
          this.enqueueSell(pos, currentSlot, spot, `TRAIL -${CONFIG.trailingStopPct}%`, 1.0);
        } else if (holdMin >= CONFIG.maxHoldMinutes) {
          this.enqueueSell(pos, currentSlot, spot, `TIMEOUT ${CONFIG.maxHoldMinutes}m`, 1.0);
        }
      }
    }
  }

  static computeConvictionSize(
    baseSizeSol: number,
    whaleBuySol: number,
    whaleAvgBuySol: number,
    isConfluence = false
  ): number {
    if (!CONFIG.convictionSizingEnabled) {
      return Math.min(baseSizeSol, CONFIG.maxExposurePerMintSol);
    }
    const ratio = whaleAvgBuySol > 0 ? whaleBuySol / whaleAvgBuySol : 1.0;
    let mult = 1.0;
    if (isConfluence || ratio >= 1.5) {
      mult = 1.5;
    } else if (ratio < 0.75) {
      mult = 0.6;
    }
    return Math.min(CONFIG.maxExposurePerMintSol, baseSizeSol * mult);
  }

  getWhaleCopierStats(): Map<string, { trades: number; netPnlSol: number; lastExitTs: number }> {
    const stats = new Map<string, { trades: number; netPnlSol: number; lastExitTs: number }>();
    for (const book of this.allStrategyBooks()) {
      for (const t of book.closedTrades) {
        if (!t.whaleAddress) continue;
        const cur = stats.get(t.whaleAddress) || { trades: 0, netPnlSol: 0, lastExitTs: 0 };
        cur.trades += 1;
        cur.netPnlSol += t.netPnlSol;
        if (t.exitTs > cur.lastExitTs) cur.lastExitTs = t.exitTs;
        stats.set(t.whaleAddress, cur);
      }
    }
    return stats;
  }

  getActiveDexMints(pumpTokens?: Map<string, TokenState>): string[] {
    const out = new Set<string>();
    for (const book of [this.pumpBook, this.dexBook, this.confluenceBook, this.randomBook]) {
      for (const pos of book.openPositions) {
        if (pos.venue === "DEX" || (pos.venue === "PUMP" && pumpTokens?.get(pos.mint)?.graduated)) {
          out.add(pos.mint);
        }
      }
    }
    for (const order of this.pending) {
      if (order.venue === "DEX") out.add(order.mint);
    }
    for (const mint of this.pullbackQueue.getWatchedMints("DEX")) {
      out.add(mint);
    }
    return [...out];
  }

  getSnapshot(): ExecutorSnapshot {
    return {
      mode: this.mode,
      pumpBook: this.pumpBook,
      dexBook: this.dexBook,
      confluenceBook: this.confluenceBook,
      randomBook: this.randomBook,
      pendingOrders: this.pending.length,
      watchQueueCount: this.pullbackQueue.size(),
    };
  }

  save(): void {
    if (!this.persistEnabled) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(
        this.stateFile,
        JSON.stringify(
          {
            savedAt: Date.now(),
            pumpBook: this.pumpBook,
            dexBook: this.dexBook,
            confluenceBook: this.confluenceBook,
            randomBook: this.randomBook,
          },
          null,
          2
        )
      );
    } catch (err) {
      console.warn("[STATE] Save failed:", (err as Error).message);
    }
  }

  private restore(): void {
    try {
      if (!fs.existsSync(this.stateFile)) return;
      const data = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      if (data.pumpBook) this.pumpBook = { ...createBook("PUMP_WHALE_COPY"), ...data.pumpBook };
      if (data.dexBook) this.dexBook = { ...createBook("DEX_WHALE_COPY"), ...data.dexBook };
      if (data.confluenceBook) this.confluenceBook = { ...createBook("CONFLUENCE_COPY"), ...data.confluenceBook };
      if (data.randomBook) this.randomBook = { ...createBook("RANDOM_BASELINE"), ...data.randomBook };
      for (const book of [this.pumpBook, this.dexBook, this.confluenceBook, this.randomBook]) {
        for (const pos of book.openPositions) {
          pos.pendingSell = false;
        }
      }
      console.log(
        `[STATE] Restored | Pump=${this.pumpBook.cashSol.toFixed(3)} | DEX=${this.dexBook.cashSol.toFixed(3)} | Confluence=${this.confluenceBook.cashSol.toFixed(3)} SOL`
      );
    } catch {}
  }

  private appendTradeLog(record: ClosedTradeRecord): void {
    try {
      fs.mkdirSync(path.dirname(this.tradesLogFile), { recursive: true });
      fs.appendFileSync(this.tradesLogFile, JSON.stringify(record) + "\n");
    } catch {}
  }
}
