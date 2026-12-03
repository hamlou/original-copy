import fs from "fs";
import path from "path";
import { CONFIG } from "../config.js";
import {
  PumpTradeEvent,
  TokenState,
  TradeBuyInspection,
  Venue,
  WalletClosedTrade,
  WalletProfile,
} from "../types.js";
import { curveSpotPriceSol, getStateAtSlot } from "../execution/costModel.js";

interface OpenLot {
  mint: string;
  entryTs: number;
  entrySlot: number;
  firstBuySol: number;
  entrySol: number;
  tokens: number;
  buyCount: number;
  wasSlot0: boolean;
}

interface InternalWallet {
  address: string;
  source: WalletProfile["source"];
  lots: Map<string, OpenLot>;
  history: WalletClosedTrade[];
  buySizes: number[];
  lastActiveTs: number;
  externalBoost?: {
    winRate: number;
    pnlSol: number;
    closedTrades: number;
  };
}

interface ConfluenceEntry {
  whale: string;
  ts: number;
  venue: Venue;
}

/**
 * Dynamic Top-Wallet Leaderboard v3:
 * - Anti-Baiting & Slow-Whale filters (hold time, slot-0 ratio, shadow copier return)
 * - First-Buy-Only & Conviction-Size inspection (skips 2nd/3rd buys & tiny probes)
 * - Trickle-Buy Bait Detector (detects tiny follow-up buys before whale dumps)
 * - Multi-Whale Cluster Confluence Tracker (fires when >=2 tracked whales buy same mint)
 */
export class WalletTracker {
  private wallets = new Map<string, InternalWallet>();
  private leaderboard: WalletProfile[] = [];
  private topSet = new Set<string>();
  private manualAlwaysFollow = new Set<string>();
  private blacklist = new Set<string>();
  private confluenceMap = new Map<string, ConfluenceEntry[]>();
  private copiedMints = new Map<string, number>();
  private persistEnabled: boolean;
  private stateFile: string;

  constructor(options?: { persist?: boolean; stateFile?: string }) {
    this.persistEnabled = options?.persist ?? false;
    this.stateFile = options?.stateFile || path.resolve(process.cwd(), "data/wallet_tracker.json");
    if (this.persistEnabled) this.restore();
  }

  setManualLists(alwaysFollow: string[], blacklist: string[]): void {
    this.manualAlwaysFollow = new Set(alwaysFollow);
    this.blacklist = new Set(blacklist);
    for (const addr of alwaysFollow) {
      if (!this.wallets.has(addr)) {
        this.wallets.set(addr, {
          address: addr,
          source: "manual",
          lots: new Map(),
          history: [],
          buySizes: [],
          lastActiveTs: Date.now(),
        });
      }
    }
  }

  ingestExternalWallet(
    address: string,
    source: "birdeye" | "solanatracker",
    stats: { winRate: number; pnlSol: number; closedTrades: number }
  ): void {
    if (this.blacklist.has(address)) return;
    const existing = this.wallets.get(address);
    if (existing) {
      existing.externalBoost = stats;
      existing.lastActiveTs = Date.now();
    } else {
      this.wallets.set(address, {
        address,
        source,
        lots: new Map(),
        history: [],
        buySizes: [],
        lastActiveTs: Date.now(),
        externalBoost: stats,
      });
    }
  }

  /**
   * Inspects a whale buy BEFORE recording it into lots:
   * - Detects First-Buy-Only violations (buyCount >= 1)
   * - Detects Trickle-Buy Baiting (whale already holds & fires tiny follow-up buy)
   * - Checks Conviction Size Ratio (>= 50% of whale's historical average buy size)
   */
  inspectBuy(whale: string, mint: string, solAmount: number, now = Date.now()): TradeBuyInspection {
    const w = this.wallets.get(whale);
    const existingLot = w?.lots.get(mint);
    const whaleAvgBuySol =
      w && w.buySizes.length >= 3
        ? w.buySizes.reduce((a, b) => a + b, 0) / w.buySizes.length
        : solAmount;

    if (existingLot) {
      const isTrickleBait =
        solAmount <= CONFIG.trickleMaxSol ||
        (existingLot.firstBuySol > 0 && solAmount < existingLot.firstBuySol * CONFIG.trickleBuyRatio);

      return {
        isFirstBuyOnMint: false,
        isTrickleBait,
        passesConvictionSize: solAmount >= whaleAvgBuySol * CONFIG.minConvictionRatio,
        whaleAvgBuySol,
        firstBuySol: existingLot.firstBuySol,
        reason: isTrickleBait
          ? `TRICKLE_BAIT: ${solAmount.toFixed(3)} SOL follow-up vs ${existingLot.firstBuySol.toFixed(2)} SOL initial`
          : `NOT_FIRST_BUY (buy #${existingLot.buyCount + 1})`,
      };
    }

    const cdKey = `${whale}:${mint}`;
    const lastBuyTs = this.copiedMints.get(cdKey);
    const cooldownMs = CONFIG.walletMintCooldownHours * 3600_000;
    if (lastBuyTs !== undefined && now - lastBuyTs < cooldownMs) {
      return {
        isFirstBuyOnMint: false,
        isTrickleBait: false,
        passesConvictionSize: solAmount >= whaleAvgBuySol * CONFIG.minConvictionRatio,
        whaleAvgBuySol,
        firstBuySol: solAmount,
        reason: `COOLDOWN_24H (already traded ${mint.slice(0, 6)} with ${whale.slice(0, 6)})`,
      };
    }
    this.copiedMints.set(cdKey, now);
    if (this.copiedMints.size > 50_000) {
      const first = this.copiedMints.keys().next().value;
      if (first) this.copiedMints.delete(first);
    }

    const passesConvictionSize =
      !w || w.buySizes.length < 3 || solAmount >= whaleAvgBuySol * CONFIG.minConvictionRatio;

    return {
      isFirstBuyOnMint: true,
      isTrickleBait: false,
      passesConvictionSize,
      whaleAvgBuySol,
      firstBuySol: solAmount,
      reason: passesConvictionSize
        ? undefined
        : `LOW_CONVICTION (${solAmount.toFixed(2)} SOL < ${(whaleAvgBuySol * CONFIG.minConvictionRatio).toFixed(2)} SOL)`,
    };
  }

  /**
   * Records a DEX whale buy/sell into the wallet's lots so trickle-bait & first-buy checks work on DEX too.
   */
  recordDexSwap(whale: string, mint: string, isBuy: boolean, solAmount: number, tokenAmount: number, ts: number): number {
    if (this.blacklist.has(whale)) return isBuy ? 0 : 1.0;
    let w = this.wallets.get(whale);
    if (!w) {
      w = {
        address: whale,
        source: "live_indexer",
        lots: new Map(),
        history: [],
        buySizes: [],
        lastActiveTs: ts,
      };
      this.wallets.set(whale, w);
    }
    w.lastActiveTs = ts;

    if (isBuy) {
      const lot = w.lots.get(mint);
      if (lot) {
        lot.entrySol += solAmount;
        lot.tokens += tokenAmount;
        lot.buyCount++;
      } else {
        w.buySizes.push(solAmount);
        if (w.buySizes.length > 50) w.buySizes.shift();
        w.lots.set(mint, {
          mint,
          entryTs: ts,
          entrySlot: 0,
          firstBuySol: solAmount,
          entrySol: solAmount,
          tokens: tokenAmount,
          buyCount: 1,
          wasSlot0: false,
        });
      }
      return 0;
    } else {
      const lot = w.lots.get(mint);
      if (!lot || lot.tokens <= 0) return 1.0;
      const sellFrac = Math.min(1, tokenAmount / lot.tokens);
      const costBasisSol = lot.entrySol * sellFrac;
      const pnlSol = solAmount - costBasisSol;
      const retPct = costBasisSol > 0 ? (pnlSol / costBasisSol) * 100 : 0;
      const holdSec = Math.max(0, (ts - lot.entryTs) / 1000);
      // DEX pools are deeper: conservative copier slippage/fee haircut ~3% roundtrip
      const copierRetPct = retPct - 3.0;

      w.history.push({
        mint,
        entryTs: lot.entryTs,
        exitTs: ts,
        holdSec,
        entrySol: costBasisSol,
        exitSol: solAmount,
        pnlSol,
        retPct,
        wasSlot0: false,
        copierRetPct,
      });

      if (sellFrac >= 0.9) w.lots.delete(mint);
      else {
        lot.tokens -= tokenAmount;
        lot.entrySol -= costBasisSol;
      }
      return sellFrac;
    }
  }

  /**
   * Tracks multi-whale cluster confluence. Returns distinct tracked whale count for this mint within the window.
   */
  recordConfluenceBuy(mint: string, whale: string, venue: Venue, now = Date.now()): number {
    const cutoff = now - CONFIG.confluenceWindowMin * 60_000;
    const list = (this.confluenceMap.get(mint) || []).filter((e) => e.ts >= cutoff);
    if (!list.some((e) => e.whale === whale)) {
      list.push({ whale, ts: now, venue });
    }
    this.confluenceMap.set(mint, list);
    return list.length;
  }

  onTrade(ev: PumpTradeEvent, token: TokenState): number {
    if (this.blacklist.has(ev.user)) return ev.isBuy ? 0 : 1.0;

    let w = this.wallets.get(ev.user);
    if (!w) {
      w = {
        address: ev.user,
        source: "live_indexer",
        lots: new Map(),
        history: [],
        buySizes: [],
        lastActiveTs: ev.ts,
      };
      this.wallets.set(ev.user, w);
    }
    w.lastActiveTs = ev.ts;

    if (ev.isBuy) {
      const lot = w.lots.get(ev.mint);
      const wasSlot0 = ev.slot <= token.createdSlot;
      if (lot) {
        lot.entrySol += ev.solAmount;
        lot.tokens += ev.tokenAmount;
        lot.buyCount++;
      } else {
        w.buySizes.push(ev.solAmount);
        if (w.buySizes.length > 50) w.buySizes.shift();
        w.lots.set(ev.mint, {
          mint: ev.mint,
          entryTs: ev.ts,
          entrySlot: ev.slot,
          firstBuySol: ev.solAmount,
          entrySol: ev.solAmount,
          tokens: ev.tokenAmount,
          buyCount: 1,
          wasSlot0,
        });
      }
      return 0;
    } else {
      const lot = w.lots.get(ev.mint);
      if (!lot || lot.tokens <= 0) return 1.0;

      const sellFrac = Math.min(1, ev.tokenAmount / lot.tokens);
      const costBasisSol = lot.entrySol * sellFrac;
      const pnlSol = ev.solAmount - costBasisSol;
      const retPct = costBasisSol > 0 ? (pnlSol / costBasisSol) * 100 : 0;
      const holdSec = Math.max(0, (ev.ts - lot.entryTs) / 1000);

      const entryState = getStateAtSlot(token, lot.entrySlot);
      const whaleEntryPrice = curveSpotPriceSol(entryState.vSol, entryState.vTok);
      const entryDelayedState = getStateAtSlot(token, lot.entrySlot + CONFIG.landSlots);
      const copierEntryPrice = curveSpotPriceSol(entryDelayedState.vSol, entryDelayedState.vTok);
      const exitPrice = curveSpotPriceSol(ev.vSol, ev.vTok);
      let copierRetPct = retPct;
      if (copierEntryPrice > 0 && exitPrice > 0) {
        copierRetPct = ((exitPrice * (1 - (CONFIG.pumpFeePct * 2) / 100)) / copierEntryPrice - 1) * 100;
      }
      let postBuySpikePct: number | undefined;
      if (whaleEntryPrice > 0 && copierEntryPrice > 0) {
        postBuySpikePct = ((copierEntryPrice - whaleEntryPrice) / whaleEntryPrice) * 100;
      }

      w.history.push({
        mint: ev.mint,
        entryTs: lot.entryTs,
        exitTs: ev.ts,
        holdSec,
        entrySol: costBasisSol,
        exitSol: ev.solAmount,
        pnlSol,
        retPct,
        wasSlot0: lot.wasSlot0,
        copierRetPct,
        postBuySpikePct,
      });

      if (sellFrac >= 0.95) {
        w.lots.delete(ev.mint);
      } else {
        lot.tokens -= ev.tokenAmount;
        lot.entrySol -= costBasisSol;
      }
      return sellFrac;
    }
  }

  refreshLeaderboard(
    copierStats?: Map<string, { trades: number; netPnlSol: number; lastExitTs: number }>
  ): WalletProfile[] {
    const windowCutoff = Date.now() - CONFIG.walletWindowHours * 3600_000;
    const cooldownCutoff = Date.now() - CONFIG.whaleCooldownHours * 3600_000;
    const candidates: WalletProfile[] = [];

    for (const w of this.wallets.values()) {
      if (this.blacklist.has(w.address)) continue;

      w.history = w.history.filter((h) => h.exitTs >= windowCutoff);

      const isManual = this.manualAlwaysFollow.has(w.address);
      const closed = w.history.length;

      if (closed === 0 && !w.externalBoost && !isManual) {
        if (Date.now() - w.lastActiveTs > 1800_000 && w.lots.size === 0) {
          this.wallets.delete(w.address);
        }
        continue;
      }

      const wins = w.history.filter((h) => h.pnlSol > 0).length;
      const winRate = closed > 0 ? wins / closed : w.externalBoost?.winRate ?? 0;
      const realizedPnlSol =
        closed > 0 ? w.history.reduce((s, h) => s + h.pnlSol, 0) : w.externalBoost?.pnlSol ?? 0;

      // PnL excluding single best coin (eliminates lucky 1-hit-wonder wallets)
      let pnlExBestSol = realizedPnlSol;
      if (closed >= 2) {
        const pnlByMint = new Map<string, number>();
        for (const h of w.history) {
          pnlByMint.set(h.mint, (pnlByMint.get(h.mint) || 0) + h.pnlSol);
        }
        const bestCoinPnl = Math.max(0, ...pnlByMint.values());
        pnlExBestSol = realizedPnlSol - bestCoinPnl;
      }
      const avgHoldSec =
        closed > 0 ? w.history.reduce((s, h) => s + h.holdSec, 0) / closed : CONFIG.minAvgHoldSec;
      const avgBuySol =
        w.buySizes.length > 0 ? w.buySizes.reduce((a, b) => a + b, 0) / w.buySizes.length : 1.0;
      const slot0Ratio =
        closed > 0 ? w.history.filter((h) => h.wasSlot0).length / closed : 0;
      const avgCopierRetPct =
        closed > 0 ? w.history.reduce((s, h) => s + h.copierRetPct, 0) / closed : 5;
      const spikeSamples = w.history
        .map((h) => h.postBuySpikePct)
        .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
      const avgPostBuySpikePct =
        spikeSamples.length > 0 ? spikeSamples.reduce((a, b) => a + b, 0) / spikeSamples.length : undefined;

      let baiterFlag = false;
      let baiterReason: string | undefined;
      if (closed >= 3 && avgHoldSec < CONFIG.minAvgHoldSec) {
        baiterFlag = true;
        baiterReason = `Hold too short (${avgHoldSec.toFixed(1)}s < ${CONFIG.minAvgHoldSec}s)`;
      } else if (closed >= 3 && slot0Ratio > CONFIG.maxSlot0Ratio) {
        baiterFlag = true;
        baiterReason = `High slot-0 bundle ratio (${(slot0Ratio * 100).toFixed(0)}%)`;
      } else if (closed >= 4 && avgCopierRetPct < CONFIG.minCopierEstPct) {
        baiterFlag = true;
        baiterReason = `Low copier edge (${avgCopierRetPct.toFixed(1)}% < +${CONFIG.minCopierEstPct}% after fees)`;
      } else if (
        spikeSamples.length >= 4 &&
        avgPostBuySpikePct !== undefined &&
        avgPostBuySpikePct > CONFIG.maxWhalePostBuySpikePct
      ) {
        baiterFlag = true;
        baiterReason = `Crowded: +${CONFIG.landSlots}-slot spike ${avgPostBuySpikePct.toFixed(1)}% > ${CONFIG.maxWhalePostBuySpikePct}%`;
      }

      const cs = copierStats?.get(w.address);
      const inCopierCooldown =
        !isManual &&
        !!cs &&
        cs.trades >= CONFIG.whaleCooldownMinTrades &&
        cs.netPnlSol < 0 &&
        cs.lastExitTs >= cooldownCutoff;

      const effectiveClosed = Math.max(closed, w.externalBoost?.closedTrades ?? 0);

      const copyabilityScore = isManual
        ? 9999
        : baiterFlag
        ? -999
        : realizedPnlSol * 0.4 + winRate * 20 + avgCopierRetPct * 0.5;

      const passesExBest = !CONFIG.requirePositiveExBest || closed < 3 || pnlExBestSol > 0;
      const qualifies =
        isManual ||
        (!baiterFlag &&
          !inCopierCooldown &&
          passesExBest &&
          effectiveClosed >= CONFIG.minClosedTrades &&
          winRate >= CONFIG.minWinRate &&
          realizedPnlSol >= CONFIG.minRealizedPnlSol);

      if (qualifies) {
        candidates.push({
          address: w.address,
          source: isManual ? "manual" : w.source,
          closedTrades: effectiveClosed,
          wins,
          winRate,
          realizedPnlSol,
          pnlExBestSol,
          avgHoldSec,
          avgBuySol,
          slot0Ratio,
          avgCopierRetPct,
          avgPostBuySpikePct,
          copyabilityScore,
          lastActiveTs: w.lastActiveTs,
          baiterFlag,
          baiterReason,
        });
      }
    }

    candidates.sort((a, b) => b.copyabilityScore - a.copyabilityScore);
    this.leaderboard = candidates.slice(0, CONFIG.topWhalesCount);
    this.topSet = new Set(this.leaderboard.map((w) => w.address));
    return this.leaderboard;
  }

  isTrackedWhale(address: string): boolean {
    return this.topSet.has(address) || this.manualAlwaysFollow.has(address);
  }

  getTrackedAddresses(): string[] {
    return [...new Set([...this.topSet, ...this.manualAlwaysFollow])];
  }

  getLeaderboard(): WalletProfile[] {
    return this.leaderboard;
  }

  getTrackedCount(): number {
    return this.wallets.size;
  }

  save(): void {
    if (!this.persistEnabled) return;
    try {
      const cutoff = Date.now() - CONFIG.walletWindowHours * 3600_000;
      const serialized: Array<{
        address: string;
        source: WalletProfile["source"];
        history: WalletClosedTrade[];
        buySizes: number[];
        lastActiveTs: number;
        externalBoost?: InternalWallet["externalBoost"];
      }> = [];

      for (const w of this.wallets.values()) {
        const recentHistory = w.history.filter((h) => h.exitTs >= cutoff);
        if (recentHistory.length === 0 && !w.externalBoost && w.lastActiveTs < cutoff) continue;
        serialized.push({
          address: w.address,
          source: w.source,
          history: recentHistory,
          buySizes: w.buySizes.slice(-50),
          lastActiveTs: w.lastActiveTs,
          externalBoost: w.externalBoost,
        });
      }

      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(
        this.stateFile,
        JSON.stringify({ savedAt: Date.now(), wallets: serialized })
      );
    } catch (err) {
      console.warn("[WALLET TRACKER] Save failed:", (err as Error).message);
    }
  }

  restore(): void {
    try {
      if (!fs.existsSync(this.stateFile)) return;
      const data = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      if (!Array.isArray(data?.wallets)) return;

      const cutoff = Date.now() - CONFIG.walletWindowHours * 3600_000;
      let restored = 0;
      for (const w of data.wallets) {
        if (!w?.address) continue;
        const history: WalletClosedTrade[] = Array.isArray(w.history)
          ? w.history.filter((h: WalletClosedTrade) => h.exitTs >= cutoff)
          : [];
        if (history.length === 0 && !w.externalBoost && (w.lastActiveTs || 0) < cutoff) continue;
        this.wallets.set(w.address, {
          address: w.address,
          source: w.source || "live_indexer",
          lots: new Map(),
          history,
          buySizes: Array.isArray(w.buySizes) ? w.buySizes.slice(-50) : [],
          lastActiveTs: Number(w.lastActiveTs || Date.now()),
          externalBoost: w.externalBoost,
        });
        restored++;
      }
      if (restored > 0) {
        this.refreshLeaderboard();
        console.log(`[WALLET TRACKER] Restored ${restored} wallets (${this.leaderboard.length} on leaderboard).`);
      }
    } catch {}
  }
}
