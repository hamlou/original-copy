import crypto from "crypto";
import { CONFIG } from "../config.js";
import { BookName, PullbackWatchItem, Venue } from "../types.js";

/**
 * Latency Defense Engine v3:
 * - Venue-specific pullback windows: 60s on Pump.fun, 15m (900s) on Post-Grad DEX
 *   (catches the post-copy-trader crash Mitch described).
 * - Pre-Flight Max-Chase Abort Gate (ZERO gas burned if price already ran away).
 */
export class PullbackQueue {
  private items = new Map<string, PullbackWatchItem>();

  static maxChasePctFor(venue: Venue): number {
    return venue === "PUMP" ? CONFIG.pumpMaxChasePct : CONFIG.dexMaxChasePct;
  }

  static windowSecFor(venue: Venue): number {
    return venue === "PUMP" ? CONFIG.pumpPullbackWindowSec : CONFIG.dexPullbackWindowSec;
  }

  static isBeyondMaxChase(currentPriceSol: number, whaleEntryPriceSol: number, venue: Venue): boolean {
    if (whaleEntryPriceSol <= 0 || currentPriceSol <= 0) return false;
    const premiumPct = ((currentPriceSol - whaleEntryPriceSol) / whaleEntryPriceSol) * 100;
    return premiumPct > PullbackQueue.maxChasePctFor(venue);
  }

  static isWithinPullbackZone(currentPriceSol: number, whaleEntryPriceSol: number): boolean {
    if (whaleEntryPriceSol <= 0 || currentPriceSol <= 0) return true;
    const premiumPct = ((currentPriceSol - whaleEntryPriceSol) / whaleEntryPriceSol) * 100;
    return premiumPct <= CONFIG.pullbackMaxPremiumPct;
  }

  addWatch(params: {
    book: BookName;
    venue: Venue;
    mint: string;
    symbol: string;
    whaleAddress: string;
    whaleEntryPriceSol: number;
    sizeSol: number;
    signalSlot: number;
    reason: string;
  }): PullbackWatchItem {
    const key = `${params.book}:${params.mint}`;
    const now = Date.now();
    const winSec = PullbackQueue.windowSecFor(params.venue);
    const item: PullbackWatchItem = {
      id: crypto.randomUUID().slice(0, 8),
      book: params.book,
      venue: params.venue,
      mint: params.mint,
      symbol: params.symbol,
      whaleAddress: params.whaleAddress,
      whaleEntryPriceSol: params.whaleEntryPriceSol,
      maxEntryPriceSol: params.whaleEntryPriceSol * (1 + CONFIG.pullbackMaxPremiumPct / 100),
      sizeSol: params.sizeSol,
      signalSlot: params.signalSlot,
      createdAt: now,
      expiresAt: now + winSec * 1000,
      reason: params.reason,
    };
    this.items.set(key, item);
    return item;
  }

  has(book: BookName, mint: string): boolean {
    return this.items.has(`${book}:${mint}`);
  }

  evaluate(
    getLivePrice: (venue: Venue, mint: string) => number | null,
    now = Date.now()
  ): { triggered: Array<{ item: PullbackWatchItem; fillSignalPriceSol: number }>; expired: PullbackWatchItem[] } {
    const triggered: Array<{ item: PullbackWatchItem; fillSignalPriceSol: number }> = [];
    const expired: PullbackWatchItem[] = [];

    for (const [key, item] of this.items.entries()) {
      if (now >= item.expiresAt) {
        expired.push(item);
        this.items.delete(key);
        continue;
      }
      const livePrice = getLivePrice(item.venue, item.mint);
      if (livePrice !== null && livePrice > 0 && livePrice <= item.maxEntryPriceSol) {
        triggered.push({ item, fillSignalPriceSol: livePrice });
        this.items.delete(key);
      }
    }

    return { triggered, expired };
  }

  size(): number {
    return this.items.size;
  }

  getWatchedMints(venue?: Venue): string[] {
    const out = new Set<string>();
    for (const item of this.items.values()) {
      if (!venue || item.venue === venue) {
        out.add(item.mint);
      }
    }
    return [...out];
  }

  cancelByWhale(whaleAddress: string, mint: string): number {
    let removed = 0;
    for (const [key, item] of this.items.entries()) {
      if (item.mint === mint && (item.whaleAddress === whaleAddress || item.book === "CONFLUENCE_COPY")) {
        this.items.delete(key);
        removed++;
      }
    }
    return removed;
  }
}
