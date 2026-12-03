import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { CONFIG } from "./config.js";
import { evaluateAllBooks } from "./analytics/judge.js";
import { WalletTracker } from "./discovery/walletTracker.js";
import { simulateDexBuy, simulateDexSell } from "./execution/costModel.js";
import { PaperExecutor } from "./execution/paperExecutor.js";
import { PullbackQueue } from "./execution/pullbackQueue.js";
import { FreeDexDiscovery } from "./discovery/freeDexDiscovery.js";
import { DexWhaleFeed } from "./feeds/dexWhaleFeed.js";
import { DevBlacklist } from "./safety/devBlacklist.js";
import { RugCheckGate } from "./safety/rugcheck.js";
import { DexMarketState, TokenState } from "./types.js";

/**
 * 18-Part Automated Verification Suite (`npm run verify`).
 * Tests every v2 + v3 + v3.1 + v3.2 feature.
 */
async function runVerification() {
  console.log("Running Whale-Copy-Sim v3.3 Verification Suite (26 checks)...\n");
  CONFIG.landFailRate = 0;

  const exec = new PaperExecutor({ persist: false });
  const pumpTokens = new Map<string, TokenState>();
  const dexMarkets = new Map<string, DexMarketState>();

  // 1. Venue-Specific Pullback Windows (60s Pump vs 15m DEX)
  assert.strictEqual(PullbackQueue.windowSecFor("PUMP"), CONFIG.pumpPullbackWindowSec);
  assert.strictEqual(PullbackQueue.windowSecFor("DEX"), CONFIG.dexPullbackWindowSec);
  assert(PullbackQueue.windowSecFor("DEX") > PullbackQueue.windowSecFor("PUMP"), "DEX pullback window must be longer");
  console.log("[PASS] 1. Venue-Specific Pullback Windows (60s Pump vs 15m DEX)");

  // 2. Pullback Watch Queue: Spike -> Watch -> Retrace -> Fill
  CONFIG.entryMode = "pullback";
  dexMarkets.set("MINT_DIP", {
    mint: "MINT_DIP",
    symbol: "DIP",
    dexId: "raydium",
    priceSol: 0.00115,
    priceUsd: 0.2,
    liquidityUsd: 120_000,
    mcapUsd: 500_000,
    lastUpdate: Date.now(),
  });
  const r1 = exec.handleWhaleBuySignal({
    book: "DEX_WHALE_COPY",
    venue: "DEX",
    mint: "MINT_DIP",
    symbol: "DIP",
    whaleAddress: "WhaleA",
    whaleEntryPriceSol: 0.001,
    currentPriceSol: 0.00115,
    signalSlot: 100,
    sizeSol: 0.25,
    reason: "Test spike",
  });
  assert.strictEqual(r1, "WATCHING_PULLBACK");
  dexMarkets.get("MINT_DIP")!.priceSol = 0.00103;
  exec.tickWatchQueue(105, pumpTokens, dexMarkets);
  await exec.onSlotAdvance(105 + CONFIG.landSlots, pumpTokens, dexMarkets);
  assert.strictEqual(exec.getSnapshot().dexBook.pullbackFillsCount, 1);
  console.log("[PASS] 2. Pullback Watch Queue (waits on spike, fills on +3% micro-dip)");

  // 3. Mitch's 2x Moonbag Exit (50% partial sell at +100%, remaining 50% rides on loose trail)
  CONFIG.exitMode = "moonbag";
  dexMarkets.get("MINT_DIP")!.priceSol = 0.0022; // >2x entry!
  exec.checkExits(120, pumpTokens, dexMarkets);
  await exec.onSlotAdvance(120 + CONFIG.landSlots, pumpTokens, dexMarkets);
  const posAfter2x = exec.getSnapshot().dexBook.openPositions[0];
  assert(posAfter2x, "Remaining 50% moonbag must stay open");
  assert.strictEqual(posAfter2x.initialsTaken, true, "initialsTaken must be true after 2x");
  assert.strictEqual(exec.getSnapshot().dexBook.moonbagPartialsCount, 1);
  console.log("[PASS] 3. Mitch 2x Moonbag Exit (sold 50% initials, riding 50% risk-free)");

  // 4. Monty's Trickle-Buy Bait Detector + Immediate Front-Run Exit
  const tracker = new WalletTracker();
  tracker.recordDexSwap("WhaleA", "MINT_DIP", true, 2.0, 2000, Date.now());
  const baitCheck = tracker.inspectBuy("WhaleA", "MINT_DIP", 0.05); // tiny $10 bait buy!
  assert.strictEqual(baitCheck.isFirstBuyOnMint, false);
  assert.strictEqual(baitCheck.isTrickleBait, true, "Tiny follow-up buy must trigger trickle bait");
  const exitedCount = exec.onTrickleBaitDetected("WhaleA", "MINT_DIP", "DEX", 130, pumpTokens, dexMarkets);
  assert.strictEqual(exitedCount, 1, "Must immediately front-run exit open position on trickle bait");
  await exec.onSlotAdvance(130 + CONFIG.landSlots, pumpTokens, dexMarkets);
  assert.strictEqual(exec.getSnapshot().dexBook.openPositions.length, 0);
  assert.strictEqual(exec.getSnapshot().dexBook.trickleBaitExitsCount, 1);
  console.log("[PASS] 4. Monty Trickle-Buy Bait Detector & Front-Run Exit");

  // 5. Insyder's First-Buy-Only & Conviction-Size Ratio Gate
  for (let i = 0; i < 4; i++) tracker.recordDexSwap("WhaleB", `OLD_${i}`, true, 4.0, 1000, Date.now());
  const lowConv = tracker.inspectBuy("WhaleB", "NEW_MINT", 0.5); // 0.5 SOL vs 4.0 SOL avg (<50%)
  assert.strictEqual(lowConv.isFirstBuyOnMint, true);
  assert.strictEqual(lowConv.passesConvictionSize, false, "Tiny probe buy must fail conviction check");
  const highConv = tracker.inspectBuy("WhaleB", "NEW_MINT", 3.0);
  assert.strictEqual(highConv.passesConvictionSize, true);
  console.log("[PASS] 5. First-Buy-Only & Conviction-Size Ratio Gate");

  // 6. Insyder's Free RugCheck API Gate (Danger flag + high score rejection)
  const badRc = RugCheckGate.evaluateSummaryPayload({
    score_normalised: 85,
    risks: [{ name: "Mint Authority still enabled", level: "danger" }],
  });
  assert.strictEqual(badRc.safe, false);
  const goodRc = RugCheckGate.evaluateSummaryPayload({
    score_normalised: 10,
    risks: [{ name: "Mutable metadata", level: "warn" }],
  });
  assert.strictEqual(goodRc.safe, true);
  console.log("[PASS] 6. RugCheck Pre-Trade Safety Gate (blocks danger flags, allows clean tokens)");

  // 7. Monty's Serial Rug-Dev Auto-Blacklist
  const devBl = new DevBlacklist({ persist: false });
  devBl.recordLaunch("BadDev1");
  devBl.recordQuickDump("BadDev1", "Rug1");
  assert.strictEqual(devBl.isBlacklisted("BadDev1"), false);
  devBl.recordLaunch("BadDev1");
  devBl.recordQuickDump("BadDev1", "Rug2");
  assert.strictEqual(devBl.isBlacklisted("BadDev1"), true, "Dev with >=2 quick dumps must be blacklisted");
  console.log("[PASS] 7. Serial Rug-Dev Auto-Blacklist");

  // 8. Vic's Multi-Whale Cluster Confluence Book
  const c1 = tracker.recordConfluenceBuy("CLUSTER_MINT", "Whale1", "DEX");
  assert.strictEqual(c1, 1);
  const c2 = tracker.recordConfluenceBuy("CLUSTER_MINT", "Whale2", "DEX");
  assert.strictEqual(c2, 2, "2 distinct whales should trigger confluence");
  console.log("[PASS] 8. Multi-Whale Cluster Confluence Tracker (2+ whales)");

  // 9. Helius Webhook SWAP Parser (ignores airdrop spoofs, parses real Raydium buy)
  const dexFeed = new DexWhaleFeed(() => {}, () => []);
  const parsed = dexFeed.parseHeliusTransactions([
    {
      signature: "SpoofAirdropSig",
      slot: 300,
      type: "SWAP",
      source: "RAYDIUM",
      feePayer: "Whale1",
      nativeTransfers: [],
      tokenTransfers: [{ fromUserAccount: "Scammer", toUserAccount: "Whale1", mint: "FakeCoin", tokenAmount: 999999 }],
    },
    {
      signature: "RealRaydiumBuySig",
      slot: 301,
      type: "SWAP",
      source: "RAYDIUM",
      feePayer: "Whale1",
      nativeTransfers: [{ fromUserAccount: "Whale1", toUserAccount: "Pool", amount: 2_000_000_000 }],
      tokenTransfers: [{ fromUserAccount: "Pool", toUserAccount: "Whale1", mint: "RealCoin", tokenAmount: 50000 }],
    },
  ]);
  assert.strictEqual(parsed.length, 1, "Must ignore airdrop spoof and parse real buy");
  assert.strictEqual(parsed[0].mint, "RealCoin");
  console.log("[PASS] 9. Helius SWAP Parser (blocks airdrop spoofs, parses real DEX swaps)");

  // 10. 3-Book Side-by-Side Statistical Judge (Pump vs DEX vs Confluence vs Random)
  const snap = exec.getSnapshot();
  const judges = evaluateAllBooks(snap.pumpBook, snap.dexBook, snap.confluenceBook, snap.randomBook);
  assert.strictEqual(judges.pump.status, "COLLECTING_DATA");
  assert.strictEqual(judges.dex.status, "COLLECTING_DATA");
  assert.strictEqual(judges.confluence.status, "COLLECTING_DATA");
  console.log("[PASS] 10. 3-Book Side-by-Side Statistical Judge");


  // 11. One-Hit-Wonder Filter (PnL excluding best coin must be > 0)
  const tracker2 = new WalletTracker();
  CONFIG.minClosedTrades = 4;
  CONFIG.minRealizedPnlSol = 1.0;
  CONFIG.requirePositiveExBest = true;
  const nowTs = Date.now();
  tracker2.recordDexSwap("OneHitWonder", "C1", true, 2.0, 100, nowTs - 500_000);
  tracker2.recordDexSwap("OneHitWonder", "C1", false, 12.0, 100, nowTs - 400_000);
  for (let i = 2; i <= 4; i++) {
    tracker2.recordDexSwap("OneHitWonder", `C${i}`, true, 2.0, 100, nowTs - 300_000);
    tracker2.recordDexSwap("OneHitWonder", `C${i}`, false, 1.0, 100, nowTs - 200_000);
  }
  const lb2 = tracker2.refreshLeaderboard();
  assert.strictEqual(lb2.some((w) => w.address === "OneHitWonder"), false, "One-hit wonder must be rejected");
  console.log("[PASS] 11. One-Hit-Wonder Filter (rejects wallets unprofitable without their 1 lucky coin)");

  // 12. Free Keyless GeckoTerminal DEX Whale Parser (0 API keys)
  const geckoSwaps = FreeDexDiscovery.parseGeckoTradesPayload(
    {
      data: [
        {
          attributes: {
            tx_hash: "FreeGeckoTxHash999",
            tx_from_address: "DexSwingWhale777",
            kind: "buy",
            volume_in_usd: "1200",
            to_token_amount: "50000",
            price_to_in_usd: "0.024",
            block_timestamp: new Date().toISOString(),
          },
        },
      ],
    },
    { mint: "DexMint1", symbol: "SWING", dexId: "pumpswap", priceSol: 0.00015, liquidityUsd: 180_000, mcapUsd: 900_000 },
    160
  );
  assert.strictEqual(geckoSwaps.length, 1);
  assert.strictEqual(geckoSwaps[0].whale, "DexSwingWhale777");
  assert.strictEqual(geckoSwaps[0].source, "PUMPSWAP");
  console.log("[PASS] 12. Free Keyless GeckoTerminal DEX Whale Discovery Parser");

  // 13. Concurrent Promise.all onSlotAdvance fills a DEX order exactly once
  const exec13 = new PaperExecutor({ persist: false });
  const dex13 = new Map<string, DexMarketState>([
    [
      "MINT_RACE",
      {
        mint: "MINT_RACE",
        symbol: "RACE",
        dexId: "raydium",
        priceSol: 0.001,
        priceUsd: 0.18,
        liquidityUsd: 150_000,
        mcapUsd: 500_000,
        lastUpdate: Date.now(),
      },
    ],
  ]);
  const r13 = exec13.handleWhaleBuySignal({
    book: "DEX_WHALE_COPY",
    venue: "DEX",
    mint: "MINT_RACE",
    symbol: "RACE",
    whaleAddress: "WhaleRace",
    whaleEntryPriceSol: 0.001,
    currentPriceSol: 0.001,
    signalSlot: 200,
    sizeSol: 0.25,
    reason: "Race test",
  });
  assert.strictEqual(r13, "QUEUED_IMMEDIATE");
  await Promise.all([
    exec13.onSlotAdvance(200 + CONFIG.landSlots, pumpTokens, dex13),
    exec13.onSlotAdvance(200 + CONFIG.landSlots, pumpTokens, dex13),
  ]);
  assert.strictEqual(exec13.getSnapshot().dexBook.fillsCount, 1, "Concurrent onSlotAdvance must fill exactly once");
  assert.strictEqual(exec13.getSnapshot().dexBook.openPositions.length, 1);
  console.log("[PASS] 13. Concurrent onSlotAdvance fills DEX order exactly once");

  // 14. Landing-time max-chase abort in pullback mode increments preFlightAbortCount and burns 0 SOL gas
  const exec14 = new PaperExecutor({ persist: false });
  const dex14 = new Map<string, DexMarketState>([
    [
      "MINT_CHASE",
      {
        mint: "MINT_CHASE",
        symbol: "CHASE",
        dexId: "raydium",
        priceSol: 0.00102,
        priceUsd: 0.18,
        liquidityUsd: 150_000,
        mcapUsd: 500_000,
        lastUpdate: Date.now(),
      },
    ],
  ]);
  const initialCash14 = exec14.getSnapshot().dexBook.cashSol;
  const r14 = exec14.handleWhaleBuySignal({
    book: "DEX_WHALE_COPY",
    venue: "DEX",
    mint: "MINT_CHASE",
    symbol: "CHASE",
    whaleAddress: "WhaleChase",
    whaleEntryPriceSol: 0.001,
    currentPriceSol: 0.00102,
    signalSlot: 300,
    sizeSol: 0.25,
    reason: "Chase test",
  });
  assert.strictEqual(r14, "QUEUED_IMMEDIATE");
  // Price spikes +20% before landing (beyond 5% DEX max chase)
  dex14.get("MINT_CHASE")!.priceSol = 0.0012;
  await exec14.onSlotAdvance(300 + CONFIG.landSlots, pumpTokens, dex14);
  const snap14 = exec14.getSnapshot().dexBook;
  assert.strictEqual(snap14.preFlightAbortCount, 1, "Landing-time max-chase must increment preFlightAbortCount");
  assert.strictEqual(snap14.totalFeesSol, 0, "Pre-flight max-chase abort must burn 0 SOL gas");
  assert.strictEqual(snap14.cashSol, initialCash14);
  console.log("[PASS] 14. Landing-time max-chase abort increments preFlightAbortCount with 0 gas burned");

  // 15. maxExposurePerMintSol blocks a second strategy book from exceeding cross-book mint cap
  const exec15 = new PaperExecutor({ persist: false });
  const prevMaxExp = CONFIG.maxExposurePerMintSol;
  CONFIG.maxExposurePerMintSol = 0.4;
  try {
    const r15a = exec15.handleWhaleBuySignal({
      book: "DEX_WHALE_COPY",
      venue: "DEX",
      mint: "MINT_CAP",
      symbol: "CAP",
      whaleAddress: "WhaleCap1",
      whaleEntryPriceSol: 0.001,
      currentPriceSol: 0.001,
      signalSlot: 400,
      sizeSol: 0.25,
      reason: "Cap 1",
    });
    assert.strictEqual(r15a, "QUEUED_IMMEDIATE");
    const r15b = exec15.handleWhaleBuySignal({
      book: "CONFLUENCE_COPY",
      venue: "DEX",
      mint: "MINT_CAP",
      symbol: "CAP",
      whaleAddress: "WhaleCap2",
      whaleEntryPriceSol: 0.001,
      currentPriceSol: 0.001,
      signalSlot: 400,
      sizeSol: 0.25,
      reason: "Cap 2",
    });
    assert.strictEqual(r15b, "REJECTED_RISK", "Second strategy book exceeding maxExposurePerMintSol must be rejected");
  } finally {
    CONFIG.maxExposurePerMintSol = prevMaxExp;
  }
  console.log("[PASS] 15. maxExposurePerMintSol blocks cross-book mint exposure overflow");

  // 16. PaperExecutor restore resets pendingSell: true to false, and evaluateAllBooks counts open cost basis
  const tmpExecFile = path.join(os.tmpdir(), `wcs-exec-${Date.now()}.json`);
  try {
    const fakeState = {
      savedAt: Date.now(),
      dexBook: {
        initialSol: 10.0,
        cashSol: 9.5,
        ataLockedSol: 0.00203928,
        openPositions: [
          {
            id: "pos1",
            book: "DEX_WHALE_COPY",
            venue: "DEX",
            mint: "MINT_RESTORE",
            symbol: "RST",
            entryTs: Date.now(),
            entrySlot: 100,
            entryPriceSol: 0.001,
            peakPriceSol: 0.001,
            tokenAmount: 500,
            sizeSol: 0.5,
            entryFeesSol: 0.001,
            ataRentLockedSol: 0.00203928,
            initialsTaken: false,
            realizedPartialSol: 0,
            partialFeesSol: 0,
            pendingSell: true,
          },
        ],
        closedTrades: [],
      },
    };
    fs.writeFileSync(tmpExecFile, JSON.stringify(fakeState));
    const exec16 = new PaperExecutor({ persist: true, stateFile: tmpExecFile });
    const snap16 = exec16.getSnapshot();
    assert.strictEqual(snap16.dexBook.openPositions[0].pendingSell, false, "restore() must reset pendingSell to false");
    const j16 = evaluateAllBooks(snap16.pumpBook, snap16.dexBook, snap16.confluenceBook, snap16.randomBook);
    assert(j16.dex.projected1000Usd >= 1000, `projected1000Usd must include open position cost basis (got ${j16.dex.projected1000Usd})`);
  } finally {
    if (fs.existsSync(tmpExecFile)) fs.unlinkSync(tmpExecFile);
  }
  console.log("[PASS] 16. Restore resets pendingSell=false & Judge includes open position cost basis");

  // 17. DexWhaleFeed.selectRefreshBatches puts active open/watched mints first even with 40+ cached markets
  const manyMarkets = new Map<string, DexMarketState>();
  const now17 = Date.now();
  for (let i = 0; i < 45; i++) {
    manyMarkets.set(`CACHED_${i}`, {
      mint: `CACHED_${i}`,
      symbol: `C${i}`,
      dexId: "raydium",
      priceSol: 0.001,
      priceUsd: 0.18,
      liquidityUsd: 100_000,
      mcapUsd: 200_000,
      lastUpdate: now17 - i * 1000,
    });
  }
  const batches = DexWhaleFeed.selectRefreshBatches(manyMarkets, ["ACTIVE_OPEN_MINT", "ACTIVE_WATCH_MINT"], 30);
  assert(batches.length === 2, "47 mints must split into 2 batches of <=30");
  assert.strictEqual(batches[0][0], "ACTIVE_OPEN_MINT");
  assert.strictEqual(batches[0][1], "ACTIVE_WATCH_MINT");
  assert.strictEqual(batches[0].length, 30);
  console.log("[PASS] 17. DexWhaleFeed.selectRefreshBatches prioritizes active open/watched mints");

  // 18. WalletTracker save()+restore() retains tracked whales & simulateDexBuy/Sell use exact Jupiter outAmount
  const tmpTrackerFile = path.join(os.tmpdir(), `wcs-tracker-${Date.now()}.json`);
  try {
    const tSave = new WalletTracker({ persist: true, stateFile: tmpTrackerFile });
    const tNow = Date.now();
    for (let i = 0; i < CONFIG.minClosedTrades; i++) {
      tSave.recordDexSwap("PersistWhale", `PMINT_${i}`, true, 1.0, 1000, tNow - 240_000);
      tSave.recordDexSwap("PersistWhale", `PMINT_${i}`, false, 1.5, 1000, tNow - 10_000);
    }
    const lbBefore = tSave.refreshLeaderboard();
    assert(lbBefore.some((w) => w.address === "PersistWhale"), "PersistWhale must qualify before save");
    tSave.save();

    const tRestore = new WalletTracker({ persist: true, stateFile: tmpTrackerFile });
    assert(tRestore.isTrackedWhale("PersistWhale"), "Restored WalletTracker must retain tracked whale");

    const jupMarket: DexMarketState = {
      mint: "JUP_MINT",
      symbol: "JUPT",
      dexId: "jupiter",
      priceSol: 0.001,
      priceUsd: 0.18,
      liquidityUsd: 500_000,
      mcapUsd: 2_000_000,
      lastUpdate: Date.now(),
      decimals: 6,
    };
    const buySim = simulateDexBuy(0.5, jupMarket, 180, { outAmount: 123_456_789, priceImpactPct: 0.4 });
    assert(Math.abs(buySim.tokensOut - 123.456789) < 1e-9, "simulateDexBuy must use exact Jupiter outAmount / 10^decimals");
    assert.strictEqual(buySim.dexFeeSol, 0, "simulateDexBuy must not double-charge dexFeePct on Jupiter quote");

    const sellSim = simulateDexSell(100, jupMarket, 180, { outAmount: 450_000_000, priceImpactPct: 0.5 });
    assert(Math.abs(sellSim.solOut - 0.45) < 1e-9, "simulateDexSell must convert Jupiter lamports directly to SOL");
    assert.strictEqual(sellSim.dexFeeSol, 0, "simulateDexSell must not double-charge dexFeePct on Jupiter quote");
  } finally {
    if (fs.existsSync(tmpTrackerFile)) fs.unlinkSync(tmpTrackerFile);
  }
  console.log("[PASS] 18. WalletTracker persistence & exact Jupiter outAmount without double fees");

  // 19. onWhaleSell cancels pending PullbackQueue watches for that whale/mint
  const exec19 = new PaperExecutor({ persist: false });
  const dex19 = new Map<string, DexMarketState>([
    [
      "MINT_CANCEL",
      {
        mint: "MINT_CANCEL",
        symbol: "CNCL",
        dexId: "raydium",
        priceSol: 0.0012,
        priceUsd: 0.21,
        liquidityUsd: 150_000,
        mcapUsd: 500_000,
        lastUpdate: Date.now(),
      },
    ],
  ]);
  const r19 = exec19.handleWhaleBuySignal({
    book: "DEX_WHALE_COPY",
    venue: "DEX",
    mint: "MINT_CANCEL",
    symbol: "CNCL",
    whaleAddress: "WhaleCancel",
    whaleEntryPriceSol: 0.001,
    currentPriceSol: 0.0012,
    signalSlot: 500,
    sizeSol: 0.25,
    reason: "Cancel watch test",
  });
  assert.strictEqual(r19, "WATCHING_PULLBACK");
  assert.strictEqual(exec19.pullbackQueue.size(), 1);
  exec19.onWhaleSell("WhaleCancel", "MINT_CANCEL", "DEX", 502, pumpTokens, dex19, 1.0);
  assert.strictEqual(exec19.pullbackQueue.size(), 0, "onWhaleSell must cancel pending pullback watches");
  console.log("[PASS] 19. onWhaleSell cancels pending PullbackQueue watches for that whale/mint");

  // 20. sellFrac = 0.15 trim is ignored; sellFrac = 0.6 triggers WHALE_MIRROR_SELL
  const exec20 = new PaperExecutor({ persist: false });
  const dex20 = new Map<string, DexMarketState>([
    [
      "MINT_TRIM",
      {
        mint: "MINT_TRIM",
        symbol: "TRIM",
        dexId: "raydium",
        priceSol: 0.001,
        priceUsd: 0.18,
        liquidityUsd: 150_000,
        mcapUsd: 500_000,
        lastUpdate: Date.now(),
      },
    ],
  ]);
  exec20.handleWhaleBuySignal({
    book: "DEX_WHALE_COPY",
    venue: "DEX",
    mint: "MINT_TRIM",
    symbol: "TRIM",
    whaleAddress: "WhaleTrim",
    whaleEntryPriceSol: 0.001,
    currentPriceSol: 0.001,
    signalSlot: 600,
    sizeSol: 0.25,
    reason: "Trim test",
  });
  await exec20.onSlotAdvance(600 + CONFIG.landSlots, pumpTokens, dex20);
  assert.strictEqual(exec20.getSnapshot().dexBook.openPositions.length, 1);
  exec20.onWhaleSell("WhaleTrim", "MINT_TRIM", "DEX", 610, pumpTokens, dex20, 0.15);
  await exec20.onSlotAdvance(610 + CONFIG.landSlots, pumpTokens, dex20);
  assert.strictEqual(exec20.getSnapshot().dexBook.openPositions.length, 1, "15% trim must be ignored");
  exec20.onWhaleSell("WhaleTrim", "MINT_TRIM", "DEX", 620, pumpTokens, dex20, 0.6);
  await exec20.onSlotAdvance(620 + CONFIG.landSlots, pumpTokens, dex20);
  assert.strictEqual(exec20.getSnapshot().dexBook.openPositions.length, 0, "60% sell must trigger WHALE_MIRROR_SELL");
  assert.strictEqual(exec20.getSnapshot().dexBook.closedTrades[0].exitReason, "WHALE_MIRROR_SELL");
  console.log("[PASS] 20. sellFrac = 0.15 trim ignored; sellFrac = 0.6 triggers WHALE_MIRROR_SELL");

  // 21. Breakeven Shield exits at +3% after peaking at +45%
  const exec21 = new PaperExecutor({ persist: false });
  const dex21 = new Map<string, DexMarketState>([
    [
      "MINT_BE",
      {
        mint: "MINT_BE",
        symbol: "BESH",
        dexId: "raydium",
        priceSol: 0.001,
        priceUsd: 0.18,
        liquidityUsd: 150_000,
        mcapUsd: 500_000,
        lastUpdate: Date.now(),
      },
    ],
  ]);
  exec21.handleWhaleBuySignal({
    book: "DEX_WHALE_COPY",
    venue: "DEX",
    mint: "MINT_BE",
    symbol: "BESH",
    whaleAddress: "WhaleBE",
    whaleEntryPriceSol: 0.001,
    currentPriceSol: 0.001,
    signalSlot: 700,
    sizeSol: 0.25,
    reason: "Breakeven test",
  });
  await exec21.onSlotAdvance(700 + CONFIG.landSlots, pumpTokens, dex21);
  const entryPx21 = exec21.getSnapshot().dexBook.openPositions[0].entryPriceSol;
  dex21.get("MINT_BE")!.priceSol = entryPx21 * 1.45; // +45% peak
  exec21.checkExits(710, pumpTokens, dex21);
  assert.strictEqual(exec21.getSnapshot().dexBook.openPositions[0].pendingSell, false);
  dex21.get("MINT_BE")!.priceSol = entryPx21 * 1.03; // retraces to +3%
  exec21.checkExits(715, pumpTokens, dex21);
  await exec21.onSlotAdvance(715 + CONFIG.landSlots, pumpTokens, dex21);
  assert.strictEqual(exec21.getSnapshot().dexBook.openPositions.length, 0);
  assert.strictEqual(exec21.getSnapshot().dexBook.closedTrades[0].exitReason, "BREAKEVEN_SHIELD");
  console.log("[PASS] 21. Breakeven Shield exits at +3% after peaking at +45%");

  // 22. Per-whale copier feedback auto-cooldown removes a whale with 4+ losing copied trades
  const tracker22 = new WalletTracker();
  const t22 = Date.now();
  for (let i = 0; i < CONFIG.minClosedTrades; i++) {
    tracker22.recordDexSwap("LosingCopyWhale", `M22_${i}`, true, 1.0, 1000, t22 - 300_000);
    tracker22.recordDexSwap("LosingCopyWhale", `M22_${i}`, false, 1.4, 1000, t22 - 10_000);
  }
  const lb22Before = tracker22.refreshLeaderboard();
  assert(lb22Before.some((w) => w.address === "LosingCopyWhale"), "Whale should qualify before cooldown");
  const copierStats22 = new Map([
    ["LosingCopyWhale", { trades: CONFIG.whaleCooldownMinTrades, netPnlSol: -0.5, lastExitTs: t22 }],
  ]);
  const lb22After = tracker22.refreshLeaderboard(copierStats22);
  assert.strictEqual(
    lb22After.some((w) => w.address === "LosingCopyWhale"),
    false,
    "Whale with 4+ losing copied trades must be placed on cooldown"
  );
  console.log("[PASS] 22. Per-whale copier feedback auto-cooldown removes losing whale");

  // 23. Anti-crowd filter excludes a whale whose +landSlots post-buy spike averages >12%
  const tracker23 = new WalletTracker();
  const prevMinClosed23 = CONFIG.minClosedTrades;
  CONFIG.minClosedTrades = 4;
  try {
    const t23 = Date.now();
    for (let i = 0; i < 4; i++) {
      const mint = `CROWD_${i}`;
      const tok: TokenState = {
        mint,
        name: mint,
        symbol: mint,
        creator: "Dev23",
        createdSlot: 100,
        createdAt: t23 - 500_000,
        vSol: 30e9,
        vTok: 1.0e15,
        realSol: 25e9,
        graduated: false,
        lastUpdate: t23,
        buyers: new Set(),
        bundledCount: 0,
        devSold: false,
        devBuySol: 0,
        devTok0: 0,
        devSoldTok: 0,
        slotStates: new Map([
          [200, { vSol: 30e9, vTok: 1.0e15, realSol: 25e9, graduated: false }],
          [200 + CONFIG.landSlots, { vSol: 36e9, vTok: 1.0e15, realSol: 31e9, graduated: false }], // +20% spike!
        ]),
      };
      tracker23.onTrade(
        {
          kind: "trade",
          slot: 200,
          ts: t23 - 200_000,
          sig: `B23_${i}`,
          mint,
          user: "CrowdedWhale",
          isBuy: true,
          solAmount: 1.0,
          tokenAmount: 1000,
          vSol: 30e9,
          vTok: 1.0e15,
          realSol: 25e9,
        },
        tok
      );
      tracker23.onTrade(
        {
          kind: "trade",
          slot: 250,
          ts: t23 - 10_000,
          sig: `S23_${i}`,
          mint,
          user: "CrowdedWhale",
          isBuy: false,
          solAmount: 1.5,
          tokenAmount: 1000,
          vSol: 45e9,
          vTok: 1.0e15,
          realSol: 40e9,
        },
        tok
      );
    }
    const lb23 = tracker23.refreshLeaderboard();
    assert.strictEqual(
      lb23.some((w) => w.address === "CrowdedWhale"),
      false,
      "Crowded whale with >12% +landSlots spike must be excluded"
    );
  } finally {
    CONFIG.minClosedTrades = prevMinClosed23;
  }
  console.log("[PASS] 23. Anti-crowd filter excludes whale with >12% +landSlots spike");

  // 24. PaperExecutor.computeConvictionSize scales 0.6x / 1.0x / 1.5x within maxExposurePerMintSol
  const prevMaxExp24 = CONFIG.maxExposurePerMintSol;
  CONFIG.maxExposurePerMintSol = 0.5;
  try {
    const low = PaperExecutor.computeConvictionSize(0.25, 0.5, 1.0, false);
    const med = PaperExecutor.computeConvictionSize(0.25, 1.0, 1.0, false);
    const high = PaperExecutor.computeConvictionSize(0.25, 2.0, 1.0, false);
    const conf = PaperExecutor.computeConvictionSize(0.25, 0.5, 1.0, true);
    const capped = PaperExecutor.computeConvictionSize(0.4, 2.0, 1.0, true);
    assert(Math.abs(low - 0.15) < 1e-9, `Expected 0.15 (0.6x), got ${low}`);
    assert(Math.abs(med - 0.25) < 1e-9, `Expected 0.25 (1.0x), got ${med}`);
    assert(Math.abs(high - 0.375) < 1e-9, `Expected 0.375 (1.5x), got ${high}`);
    assert(Math.abs(conf - 0.375) < 1e-9, `Expected 0.375 (confluence 1.5x), got ${conf}`);
    assert(Math.abs(capped - 0.5) < 1e-9, `Expected cap at 0.5, got ${capped}`);
  } finally {
    CONFIG.maxExposurePerMintSol = prevMaxExp24;
  }
  console.log("[PASS] 24. PaperExecutor.computeConvictionSize scales 0.6x / 1.0x / 1.5x within cap");

  // 25. 24h Per-(Whale, Mint) Anti-Churn Cooldown
  const tracker25 = new WalletTracker();
  const tStart25 = Date.now();
  const firstCheck25 = tracker25.inspectBuy("ScalperW", "MINT_CHURN", 1.0, tStart25);
  assert.strictEqual(firstCheck25.isFirstBuyOnMint, true);
  tracker25.recordDexSwap("ScalperW", "MINT_CHURN", true, 1.0, 100, tStart25);
  tracker25.recordDexSwap("ScalperW", "MINT_CHURN", false, 1.05, 100, tStart25 + 20_000);
  const rebuyCheck25 = tracker25.inspectBuy("ScalperW", "MINT_CHURN", 1.0, tStart25 + 30_000);
  assert.strictEqual(rebuyCheck25.isFirstBuyOnMint, false, "Re-buy within 24h cooldown must be blocked");
  console.log("[PASS] 25. 24h Per-(Whale, Mint) Anti-Churn Cooldown");

  // 26. DEX Single-Pool Pinning & >45% Single-Tick Glitch Guard
  const dexFeed26 = new DexWhaleFeed(() => {}, () => []);
  dexFeed26.markets.set("WARREN_MINT", {
    mint: "WARREN_MINT",
    pairAddress: "PRIMARY_POOL_ADDR",
    symbol: "Warren",
    dexId: "pumpswap",
    priceSol: 0.001,
    priceUsd: 0.16,
    liquidityUsd: 120_000,
    mcapUsd: 600_000,
    lastUpdate: Date.now(),
  });
  const freeDisc26 = new FreeDexDiscovery(tracker25, dexFeed26.markets, () => {});
  const origFetch = globalThis.fetch;
  (globalThis as any).fetch = async () => ({
    ok: true,
    json: async () => ({
      data: [
        {
          attributes: {
            address: "SECONDARY_LOW_LIQ_POOL",
            reserve_in_usd: "80000",
            market_cap_usd: "500000",
            name: "Warren / SOL",
            base_token_price_usd: "1.60",
          },
          relationships: {
            base_token: { data: { id: "solana_WARREN_MINT" } },
            dex: { data: { id: "meteora" } },
          },
        },
      ],
    }),
  });
  try {
    await freeDisc26.scanOnce();
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.strictEqual(dexFeed26.markets.get("WARREN_MINT")!.priceSol, 0.001, "Secondary pool must not overwrite pinned pairAddress");
  console.log("[PASS] 26. DEX Single-Pool Pinning & Glitch Guard");

  console.log("\nALL 26 VERIFICATION CHECKS PASSED.");
}

runVerification().catch((err) => {
  console.error("VERIFICATION FAILED:", err);
  process.exit(1);
});
