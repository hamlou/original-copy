import dotenv from "dotenv";
dotenv.config();

const num = (k: string, def: number) => {
  const v = process.env[k];
  return v !== undefined && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : def;
};

const bool = (k: string, def: boolean) => {
  const v = process.env[k];
  if (v === undefined || v === "") return def;
  return v.toLowerCase() === "true" || v === "1";
};

export const CONFIG = {
  mode: (process.env.MODE || "PAPER").toUpperCase() as "PAPER" | "LIVE",
  port: num("PORT", 3456),

  // Feeds & APIs
  rpcWsUrls: (process.env.RPC_WS_URLS || "wss://api.mainnet-beta.solana.com,wss://api.mainnet-beta.solana.com")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  heliusApiKey: process.env.HELIUS_API_KEY || "",
  heliusWebhookSecret: process.env.HELIUS_WEBHOOK_SECRET || "",
  birdeyeApiKey: process.env.BIRDEYE_API_KEY || "",
  solanaTrackerApiKey: process.env.SOLANATRACKER_API_KEY || "",
  jupiterApiKey: process.env.JUPITER_API_KEY || "",

  // Post-Graduation DEX Whale Module
  dexEnabled: bool("DEX_ENABLED", true),
  dexPollIntervalSec: num("DEX_POLL_INTERVAL_SEC", 15),
  dexHeliusPollEnabled: bool("DEX_HELIUS_POLL_ENABLED", true),
  dexFeePct: num("DEX_FEE_PCT", 0.3),

  // RugCheck Pre-Trade Gate
  rugcheckEnabled: bool("RUGCHECK_ENABLED", true),
  rugcheckFailClosed: bool("RUGCHECK_FAIL_CLOSED", true),
  rugcheckMaxRiskScore: num("RUGCHECK_MAX_RISK_SCORE", 40),

  // Portfolio
  initialSol: num("INITIAL_SOL", 10.0),
  tradeSizeSol: num("TRADE_SIZE_SOL", 0.25),
  maxOpenPositions: num("MAX_OPEN_POSITIONS", 5),
  maxExposurePerMintSol: num("MAX_EXPOSURE_PER_MINT_SOL", 0.5),

  // Realistic Solana Execution & Cost Model
  execLane: (process.env.EXEC_LANE || "normal").toLowerCase() as "fast" | "normal",
  get landSlots(): number {
    return this.execLane === "fast" ? 1 : 2;
  },
  slippageTolerancePct: num("SLIPPAGE_TOLERANCE_PCT", 15),
  landFailRate: num("LAND_FAIL_RATE", 0.04),
  baseFeeSol: num("BASE_FEE_SOL", 0.000005),
  priorityFeeSol: num("PRIORITY_FEE_SOL", 0.0002),
  jitoTipSol: num("JITO_TIP_SOL", 0.0005),
  ataRentSol: num("ATA_RENT_SOL", 0.00203928),
  pumpFeePct: num("PUMP_FEE_PCT", 1.25),
  gradSellHaircutPct: num("GRAD_SELL_HAIRCUT_PCT", 3.0),

  // Latency Defense: Venue-Specific Pullback Windows + Pre-Flight Max-Chase
  entryMode: (process.env.ENTRY_MODE || "pullback").toLowerCase() as "pullback" | "immediate",
  pumpPullbackWindowSec: num("PUMP_PULLBACK_WINDOW_SEC", 60),
  dexPullbackWindowSec: num("DEX_PULLBACK_WINDOW_SEC", 900),
  pullbackMaxPremiumPct: num("PULLBACK_MAX_PREMIUM_PCT", 5),
  pumpMaxChasePct: num("PUMP_MAX_CHASE_PCT", 8),
  dexMaxChasePct: num("DEX_MAX_CHASE_PCT", 5),

  // Video-Derived Anti-Baiting, First-Buy-Only & Conviction Filters
  firstBuyOnly: bool("FIRST_BUY_ONLY", true),
  minConvictionRatio: num("MIN_CONVICTION_RATIO", 0.5),
  trickleBuyRatio: num("TRICKLE_BUY_RATIO", 0.2),
  trickleMaxSol: num("TRICKLE_MAX_SOL", 0.15),

  // Multi-Whale Cluster Confluence Book
  confluenceMinWhales: num("CONFLUENCE_MIN_WHALES", 2),
  confluenceWindowMin: num("CONFLUENCE_WINDOW_MIN", 15),

  // Free Keyless DEX Discovery (GeckoTerminal + DexScreener, zero billing required)
  freeDexDiscoveryEnabled: bool("FREE_DEX_DISCOVERY_ENABLED", true),
  freeDexScanIntervalSec: num("FREE_DEX_SCAN_INTERVAL_SEC", 45),
  freeDexMinTradeUsd: num("FREE_DEX_MIN_TRADE_USD", 400),

  // Slow-Whale Discovery & Liquidity Floors
  topWhalesCount: num("TOP_WHALES_COUNT", 15),
  minClosedTrades: num("MIN_CLOSED_TRADES", 10),
  minWinRate: num("MIN_WIN_RATE", 0.5),
  minRealizedPnlSol: num("MIN_REALIZED_PNL_SOL", 1.5),
  requirePositiveExBest: bool("REQUIRE_POSITIVE_EX_BEST", true),
  minAvgHoldSec: num("MIN_AVG_HOLD_SEC", 60),
  maxSlot0Ratio: num("MAX_SLOT0_RATIO", 0.3),
  minWhaleBuySol: num("MIN_WHALE_BUY_SOL", 0.3),
  pumpMinRaisedSol: num("PUMP_MIN_RAISED_SOL", 20),
  pumpMaxRaisedSol: num("PUMP_MAX_RAISED_SOL", 78),
  dexMinLiquidityUsd: num("DEX_MIN_LIQUIDITY_USD", 50000),
  dexMinMcapUsd: num("DEX_MIN_MCAP_USD", 100000),
  dexMaxTickJumpPct: num("DEX_MAX_TICK_JUMP_PCT", 45),
  walletWindowHours: num("WALLET_WINDOW_HOURS", 168),
  walletMintCooldownHours: num("WALLET_MINT_COOLDOWN_HOURS", 24),
  minCopierEstPct: num("MIN_COPIER_EST_PCT", 5.0),
  leaderboardRefreshSec: num("LEADERBOARD_REFRESH_SEC", 60),

  // Exit Rules (2x Moonbag vs Fixed TP)
  exitMode: (process.env.EXIT_MODE || "moonbag").toLowerCase() as "moonbag" | "fixed",
  mirrorWhaleSell: bool("MIRROR_WHALE_SELL", true),
  mirrorSellMinFrac: num("MIRROR_SELL_MIN_FRAC", 0.4),
  breakevenArmPct: num("BREAKEVEN_ARM_PCT", 35),
  breakevenFloorPct: num("BREAKEVEN_FLOOR_PCT", 3),
  pumpDeadCoinMin: num("PUMP_DEAD_COIN_MIN", 15),
  pumpDeadCoinMaxGainPct: num("PUMP_DEAD_COIN_MAX_GAIN_PCT", 10),
  maxWhalePostBuySpikePct: num("MAX_WHALE_POST_BUY_SPIKE_PCT", 12),
  whaleCooldownMinTrades: num("WHALE_COOLDOWN_MIN_TRADES", 4),
  whaleCooldownHours: num("WHALE_COOLDOWN_HOURS", 48),
  convictionSizingEnabled: bool("CONVICTION_SIZING_ENABLED", true),
  takeInitialsAtPct: num("TAKE_INITIALS_AT_PCT", 100),
  moonbagTrailPct: num("MOONBAG_TRAIL_PCT", 35),
  takeProfitPct: num("TAKE_PROFIT_PCT", 60),
  stopLossPct: num("STOP_LOSS_PCT", 40),
  trailingStopPct: num("TRAILING_STOP_PCT", 20),
  maxHoldMinutes: num("MAX_HOLD_MINUTES", 90),

  // Program IDs
  pumpProgramId: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
  solMint: "So11111111111111111111111111111111111111112",
};
