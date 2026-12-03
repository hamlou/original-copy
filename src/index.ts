import { CONFIG } from "./config.js";
import { ExternalWalletSync } from "./discovery/externalSync.js";
import { FreeDexDiscovery } from "./discovery/freeDexDiscovery.js";
import { WalletTracker } from "./discovery/walletTracker.js";
import { curveSpotPriceSol, getSolUsdPrice } from "./execution/costModel.js";
import { LiveExecutor } from "./execution/liveExecutor.js";
import { PaperExecutor } from "./execution/paperExecutor.js";
import { DexWhaleFeed } from "./feeds/dexWhaleFeed.js";
import { PumpFeed } from "./feeds/pumpFeed.js";
import { startDashboard } from "./dashboard/server.js";
import { DevBlacklist } from "./safety/devBlacklist.js";
import { DexSwapEvent, IExecutor, PumpEvent, TokenState } from "./types.js";

const pumpTokens = new Map<string, TokenState>();
const tracker = new WalletTracker({ persist: true });
const devBlacklist = new DevBlacklist();
const externalSync = new ExternalWalletSync(tracker);
const executor: IExecutor = CONFIG.mode === "LIVE" ? new LiveExecutor() : new PaperExecutor();

function getOrCreateToken(mint: string, slot: number, ts: number): TokenState {
  let t = pumpTokens.get(mint);
  if (!t) {
    t = {
      mint,
      name: mint.slice(0, 6),
      symbol: mint.slice(0, 6),
      creator: "",
      createdSlot: slot,
      createdAt: ts,
      vSol: 30e9,
      vTok: 1.073e15,
      realSol: 0,
      graduated: false,
      lastUpdate: ts,
      buyers: new Set(),
      bundledCount: 0,
      devSold: false,
      devBuySol: 0,
      devTok0: 0,
      devSoldTok: 0,
      slotStates: new Map(),
    };
    pumpTokens.set(mint, t);
  }
  return t;
}

function handleDexSwap(ev: DexSwapEvent): void {
  if (!tracker.isTrackedWhale(ev.whale)) return;
  const currentSlot = pumpFeed.stats.currentSlot || ev.slot;

  if (ev.isBuy) {
    const check = tracker.inspectBuy(ev.whale, ev.mint, ev.solAmount);
    tracker.recordDexSwap(ev.whale, ev.mint, true, ev.solAmount, ev.tokenAmount, ev.ts);

    // 1. Trickle-Buy Bait Defense (Monty)
    if (check.isTrickleBait) {
      executor.onTrickleBaitDetected(ev.whale, ev.mint, "DEX", currentSlot, pumpTokens, dexFeed.markets);
      return;
    }

    // 2. First-Buy-Only & Conviction-Size Gate (Insyder + Monty + Vic)
    if (CONFIG.firstBuyOnly && !check.isFirstBuyOnMint) return;
    if (!check.passesConvictionSize) return;
    if (ev.solAmount < CONFIG.minWhaleBuySol) return;

    const whaleFillPrice = ev.tokenAmount > 0 ? ev.solAmount / ev.tokenAmount : ev.priceSol;
    const refWhalePrice = Math.min(whaleFillPrice, ev.priceSol);
    const singleSize = PaperExecutor.computeConvictionSize(
      CONFIG.tradeSizeSol,
      ev.solAmount,
      check.whaleAvgBuySol,
      false
    );

    // Book 2: Single-Whale DEX
    executor.handleWhaleBuySignal({
      book: "DEX_WHALE_COPY",
      venue: "DEX",
      mint: ev.mint,
      symbol: ev.symbol,
      whaleAddress: ev.whale,
      whaleEntryPriceSol: refWhalePrice,
      currentPriceSol: ev.priceSol,
      signalSlot: currentSlot,
      sizeSol: singleSize,
      reason: `DEX ${ev.source} (${ev.solAmount.toFixed(2)} SOL)`,
    });

    // Book 3: Multi-Whale Cluster Confluence
    const clusterCount = tracker.recordConfluenceBuy(ev.mint, ev.whale, "DEX", ev.ts);
    if (clusterCount >= CONFIG.confluenceMinWhales) {
      const confSize = PaperExecutor.computeConvictionSize(
        CONFIG.tradeSizeSol,
        ev.solAmount,
        check.whaleAvgBuySol,
        true
      );
      executor.handleWhaleBuySignal({
        book: "CONFLUENCE_COPY",
        venue: "DEX",
        mint: ev.mint,
        symbol: ev.symbol,
        whaleAddress: ev.whale,
        whaleEntryPriceSol: refWhalePrice,
        currentPriceSol: ev.priceSol,
        signalSlot: currentSlot,
        sizeSol: confSize,
        reason: `Confluence ${clusterCount} whales on DEX`,
      });
    }

    // 5% random baseline sample on qualifying DEX swaps for cross-venue benchmark
    if (Math.random() < 0.05) {
      executor.handleWhaleBuySignal({
        book: "RANDOM_BASELINE",
        venue: "DEX",
        mint: ev.mint,
        symbol: ev.symbol,
        whaleEntryPriceSol: ev.priceSol,
        currentPriceSol: ev.priceSol,
        signalSlot: currentSlot,
        sizeSol: CONFIG.tradeSizeSol,
        reason: "Random DEX baseline control",
      });
    }
  } else {
    const sellFrac = tracker.recordDexSwap(ev.whale, ev.mint, false, ev.solAmount, ev.tokenAmount, ev.ts);
    executor.onWhaleSell(ev.whale, ev.mint, "DEX", currentSlot, pumpTokens, dexFeed.markets, sellFrac);
  }
}

const dexFeed = new DexWhaleFeed(
  handleDexSwap,
  () => tracker.getTrackedAddresses(),
  () => (executor instanceof PaperExecutor ? executor.getActiveDexMints(pumpTokens) : [])
);
const freeDexDiscovery = new FreeDexDiscovery(tracker, dexFeed.markets, handleDexSwap);

function handlePumpEvents(slot: number, events: PumpEvent[]): void {
  for (const ev of events) {
    if (ev.kind === "create") {
      const t = getOrCreateToken(ev.mint, ev.slot, ev.ts);
      t.name = ev.name || t.name;
      t.symbol = ev.symbol || t.symbol;
      t.creator = ev.creator;
      t.createdSlot = ev.slot;
      t.createdAt = ev.ts;
      devBlacklist.recordLaunch(ev.creator);
      continue;
    }

    if (ev.kind === "complete") {
      const t = pumpTokens.get(ev.mint);
      if (t) {
        t.graduated = true;
        if (t.creator) devBlacklist.recordMigration(t.creator);
        t.slotStates.set(slot, { vSol: t.vSol, vTok: t.vTok, realSol: t.realSol, graduated: true });
      }
      void dexFeed.fetchDexScreenerMarket(ev.mint);
      continue;
    }

    const t = getOrCreateToken(ev.mint, ev.slot, ev.ts);
    const preTradePrice = curveSpotPriceSol(t.vSol, t.vTok);
    t.vSol = ev.vSol;
    t.vTok = ev.vTok;
    t.realSol = ev.realSol;
    t.lastUpdate = ev.ts;
    t.slotStates.set(slot, { vSol: ev.vSol, vTok: ev.vTok, realSol: ev.realSol, graduated: t.graduated });

    if (t.slotStates.size > 30) {
      const oldest = t.slotStates.keys().next().value;
      if (oldest !== undefined) t.slotStates.delete(oldest);
    }

    if (ev.isBuy) {
      t.buyers.add(ev.user);
      if (ev.user === t.creator) {
        t.devBuySol += ev.solAmount;
        t.devTok0 += ev.tokenAmount;
      } else if (ev.slot <= t.createdSlot) {
        t.bundledCount++;
      }
    } else if (ev.user === t.creator) {
      t.devSold = true;
      t.devSoldTok += ev.tokenAmount;
      // Auto-blacklist serial rug dev if dumping >=90% within 10 minutes
      if (t.devTok0 > 0 && t.devSoldTok / t.devTok0 >= 0.9 && ev.ts - t.createdAt <= 600_000) {
        devBlacklist.recordQuickDump(t.creator, t.mint);
      }
    }

    const isTracked = tracker.isTrackedWhale(ev.user);
    const buyCheck = isTracked && ev.isBuy ? tracker.inspectBuy(ev.user, ev.mint, ev.solAmount) : null;

    // Update wallet indexer AFTER inspection
    const sellFrac = tracker.onTrade(ev, t);

    const postTradePrice = curveSpotPriceSol(t.vSol, t.vTok);

    if (isTracked) {
      if (ev.isBuy && buyCheck) {
        // 1. Trickle-Buy Bait Defense (Monty)
        if (buyCheck.isTrickleBait) {
          executor.onTrickleBaitDetected(ev.user, t.mint, "PUMP", slot, pumpTokens, dexFeed.markets);
          continue;
        }

        // 2. First-Buy-Only, Conviction Size, Serial Rug-Dev Blacklist & Liquidity Floors
        const raisedSol = t.realSol / 1e9;
        const devBlocked = devBlacklist.isBlacklisted(t.creator);
        if (
          (!CONFIG.firstBuyOnly || buyCheck.isFirstBuyOnMint) &&
          buyCheck.passesConvictionSize &&
          ev.solAmount >= CONFIG.minWhaleBuySol &&
          !t.graduated &&
          raisedSol >= CONFIG.pumpMinRaisedSol &&
          raisedSol <= CONFIG.pumpMaxRaisedSol &&
          t.bundledCount < 4 &&
          !t.devSold &&
          !devBlocked
        ) {
          const whaleFillPrice = ev.tokenAmount > 0 ? ev.solAmount / ev.tokenAmount : preTradePrice;
          const singleSize = PaperExecutor.computeConvictionSize(
            CONFIG.tradeSizeSol,
            ev.solAmount,
            buyCheck.whaleAvgBuySol,
            false
          );

          // Book 1: Single-Whale Pump.fun
          executor.handleWhaleBuySignal({
            book: "PUMP_WHALE_COPY",
            venue: "PUMP",
            mint: t.mint,
            symbol: t.symbol,
            whaleAddress: ev.user,
            whaleEntryPriceSol: whaleFillPrice,
            currentPriceSol: postTradePrice,
            signalSlot: slot,
            sizeSol: singleSize,
            reason: `Pump whale (${ev.solAmount.toFixed(2)} SOL, raised ${raisedSol.toFixed(0)} SOL)`,
          });

          // Book 3: Multi-Whale Cluster Confluence
          const clusterCount = tracker.recordConfluenceBuy(t.mint, ev.user, "PUMP", ev.ts);
          if (clusterCount >= CONFIG.confluenceMinWhales) {
            const confSize = PaperExecutor.computeConvictionSize(
              CONFIG.tradeSizeSol,
              ev.solAmount,
              buyCheck.whaleAvgBuySol,
              true
            );
            executor.handleWhaleBuySignal({
              book: "CONFLUENCE_COPY",
              venue: "PUMP",
              mint: t.mint,
              symbol: t.symbol,
              whaleAddress: ev.user,
              whaleEntryPriceSol: whaleFillPrice,
              currentPriceSol: postTradePrice,
              signalSlot: slot,
              sizeSol: confSize,
              reason: `Confluence ${clusterCount} whales on Pump`,
            });
          }
        }
      } else if (!ev.isBuy) {
        executor.onWhaleSell(ev.user, t.mint, "PUMP", slot, pumpTokens, dexFeed.markets, sellFrac);
      }
    }

    // Random baseline control (~0.1% of buys)
    if (ev.isBuy && !t.graduated && Math.random() < 0.001) {
      executor.handleWhaleBuySignal({
        book: "RANDOM_BASELINE",
        venue: "PUMP",
        mint: t.mint,
        symbol: t.symbol,
        whaleEntryPriceSol: postTradePrice,
        currentPriceSol: postTradePrice,
        signalSlot: slot,
        sizeSol: CONFIG.tradeSizeSol,
        reason: "Random baseline control",
      });
    }
  }

  executor.tickWatchQueue(slot, pumpTokens, dexFeed.markets);
}

const pumpFeed = new PumpFeed(handlePumpEvents, (slot) => {
  void executor.onSlotAdvance(slot, pumpTokens, dexFeed.markets);
});

async function main() {
  console.log("===================================================================");
  console.log(`  WHALE-COPY-SIM v3.3 (${CONFIG.mode}) | Entry: ${CONFIG.entryMode.toUpperCase()} | Exit: ${CONFIG.exitMode.toUpperCase()}`);
  console.log("===================================================================");
  if (CONFIG.dexEnabled && !CONFIG.heliusWebhookSecret) {
    console.warn("[SECURITY] HELIUS_WEBHOOK_SECRET is not set; POST /webhook/helius is unauthenticated.");
  }

  await getSolUsdPrice();
  await externalSync.syncAll();
  const initialStats = executor instanceof PaperExecutor ? executor.getWhaleCopierStats() : undefined;
  tracker.refreshLeaderboard(initialStats);

  pumpFeed.start();
  dexFeed.start();
  freeDexDiscovery.start();
  startDashboard(executor, tracker, () => pumpFeed.stats, dexFeed, devBlacklist);

  setInterval(() => {
    const slot = pumpFeed.stats.currentSlot;
    executor.tickWatchQueue(slot, pumpTokens, dexFeed.markets);
    executor.checkExits(slot, pumpTokens, dexFeed.markets);
  }, 1000);

  setInterval(async () => {
    await getSolUsdPrice();
    await externalSync.syncAll();
    const copierStats = executor instanceof PaperExecutor ? executor.getWhaleCopierStats() : undefined;
    const top = tracker.refreshLeaderboard(copierStats);
    console.log(
      `[LEADERBOARD] Whales: ${top.length}/${tracker.getTrackedCount()} | RugDevs blacklisted: ${devBlacklist.getBlacklistedCount()}`
    );
  }, CONFIG.leaderboardRefreshSec * 1000);

  setInterval(() => {
    if (executor instanceof PaperExecutor) executor.save();
    tracker.save();
    devBlacklist.save();
    const cutoff = Date.now() - 3_600_000;
    const snap = executor.getSnapshot();
    const openMints = new Set([
      ...snap.pumpBook.openPositions.map((p) => p.mint),
      ...snap.confluenceBook.openPositions.map((p) => p.mint),
      ...snap.randomBook.openPositions.map((p) => p.mint),
    ]);
    for (const [mint, t] of pumpTokens.entries()) {
      if (t.lastUpdate < cutoff && !openMints.has(mint)) pumpTokens.delete(mint);
    }
  }, 60_000);

  const shutdown = () => {
    console.log("\n[SHUTDOWN] Saving paper state & dev blacklist...");
    if (executor instanceof PaperExecutor) executor.save();
    tracker.save();
    devBlacklist.save();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
