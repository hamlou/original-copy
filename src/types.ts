export type Venue = "PUMP" | "DEX";
export type BookName = "PUMP_WHALE_COPY" | "DEX_WHALE_COPY" | "CONFLUENCE_COPY" | "RANDOM_BASELINE";

export interface PumpCreateEvent {
  kind: "create";
  slot: number;
  ts: number;
  mint: string;
  creator: string;
  name: string;
  symbol: string;
}

export interface PumpTradeEvent {
  kind: "trade";
  slot: number;
  ts: number;
  sig: string;
  mint: string;
  user: string;
  isBuy: boolean;
  solAmount: number;
  tokenAmount: number;
  vSol: number;
  vTok: number;
  realSol: number;
}

export interface PumpCompleteEvent {
  kind: "complete";
  slot: number;
  ts: number;
  mint: string;
}

export type PumpEvent = PumpCreateEvent | PumpTradeEvent | PumpCompleteEvent;

export interface DexSwapEvent {
  sig: string;
  slot: number;
  ts: number;
  source: string;
  whale: string;
  mint: string;
  symbol: string;
  isBuy: boolean;
  solAmount: number;
  tokenAmount: number;
  priceSol: number;
  liquidityUsd: number;
  mcapUsd: number;
}

export interface DexMarketState {
  mint: string;
  pairAddress?: string;
  symbol: string;
  dexId: string;
  priceSol: number;
  priceUsd: number;
  liquidityUsd: number;
  mcapUsd: number;
  lastUpdate: number;
  decimals?: number;
}

export interface TokenState {
  mint: string;
  name: string;
  symbol: string;
  creator: string;
  createdSlot: number;
  createdAt: number;
  vSol: number;
  vTok: number;
  realSol: number;
  graduated: boolean;
  lastUpdate: number;
  buyers: Set<string>;
  bundledCount: number;
  devSold: boolean;
  devBuySol: number;
  devTok0: number;
  devSoldTok: number;
  slotStates: Map<number, { vSol: number; vTok: number; realSol: number; graduated: boolean }>;
}

export interface WalletClosedTrade {
  mint: string;
  entryTs: number;
  exitTs: number;
  holdSec: number;
  entrySol: number;
  exitSol: number;
  pnlSol: number;
  retPct: number;
  wasSlot0: boolean;
  copierRetPct: number;
  postBuySpikePct?: number;
}

export interface WalletProfile {
  address: string;
  source: "live_indexer" | "birdeye" | "solanatracker" | "manual";
  closedTrades: number;
  wins: number;
  winRate: number;
  realizedPnlSol: number;
  pnlExBestSol: number;
  avgHoldSec: number;
  avgBuySol: number;
  slot0Ratio: number;
  avgCopierRetPct: number;
  avgPostBuySpikePct?: number;
  copyabilityScore: number;
  lastActiveTs: number;
  baiterFlag: boolean;
  baiterReason?: string;
}

export interface TradeBuyInspection {
  isFirstBuyOnMint: boolean;
  isTrickleBait: boolean;
  passesConvictionSize: boolean;
  whaleAvgBuySol: number;
  firstBuySol: number;
  reason?: string;
}

export interface PullbackWatchItem {
  id: string;
  book: BookName;
  venue: Venue;
  mint: string;
  symbol: string;
  whaleAddress: string;
  whaleEntryPriceSol: number;
  maxEntryPriceSol: number;
  sizeSol: number;
  signalSlot: number;
  createdAt: number;
  expiresAt: number;
  reason: string;
}

export interface PendingOrder {
  id: string;
  side: "BUY" | "SELL";
  book: BookName;
  venue: Venue;
  mint: string;
  symbol: string;
  whaleAddress?: string;
  whaleEntryPriceSol?: number;
  signalSlot: number;
  targetLandSlot: number;
  signalPriceSol: number;
  sizeSol: number;
  tokenAmount: number;
  sellFraction?: number; // 0.5 for 2x initials moonbag sell, 1.0 for full exit
  reason: string;
  viaPullback?: boolean;
  createdAt: number;
}

export interface OpenPosition {
  id: string;
  book: BookName;
  venue: Venue;
  mint: string;
  symbol: string;
  whaleAddress?: string;
  entryTs: number;
  entrySlot: number;
  entryPriceSol: number;
  peakPriceSol: number;
  tokenAmount: number;
  sizeSol: number;
  entryFeesSol: number;
  ataRentLockedSol: number;
  initialsTaken: boolean;
  realizedPartialSol: number;
  partialFeesSol: number;
  pendingSell: boolean;
}

export interface ClosedTradeRecord {
  id: string;
  book: BookName;
  venue: Venue;
  mint: string;
  symbol: string;
  whaleAddress?: string;
  entryTs: number;
  exitTs: number;
  holdSec: number;
  sizeSol: number;
  grossExitSol: number;
  netPnlSol: number;
  netRetPct: number;
  totalFeesSol: number;
  initialsTaken: boolean;
  exitReason: string;
}

export interface BookState {
  name: BookName;
  initialSol: number;
  cashSol: number;
  ataLockedSol: number;
  totalFeesSol: number;
  failedTxCount: number;
  slippageFailCount: number;
  preFlightAbortCount: number;
  pullbackFillsCount: number;
  pullbackExpiredCount: number;
  trickleBaitExitsCount: number;
  moonbagPartialsCount: number;
  fillsCount: number;
  openPositions: OpenPosition[];
  closedTrades: ClosedTradeRecord[];
}

export interface ExecutorSnapshot {
  mode: "PAPER" | "LIVE";
  pumpBook: BookState;
  dexBook: BookState;
  confluenceBook: BookState;
  randomBook: BookState;
  pendingOrders: number;
  watchQueueCount: number;
}

export interface IExecutor {
  readonly mode: "PAPER" | "LIVE";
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
  }): "QUEUED_IMMEDIATE" | "WATCHING_PULLBACK" | "ABORTED_MAX_CHASE" | "REJECTED_RISK";
  enqueueSell(
    pos: OpenPosition,
    signalSlot: number,
    signalPriceSol: number,
    reason: string,
    sellFraction?: number
  ): void;
  onSlotAdvance(
    currentSlot: number,
    pumpTokens: Map<string, TokenState>,
    dexMarkets: Map<string, DexMarketState>
  ): Promise<void>;
  tickWatchQueue(
    currentSlot: number,
    pumpTokens: Map<string, TokenState>,
    dexMarkets: Map<string, DexMarketState>,
    now?: number
  ): void;
  checkExits(
    currentSlot: number,
    pumpTokens: Map<string, TokenState>,
    dexMarkets: Map<string, DexMarketState>
  ): void;
  onWhaleSell(
    whale: string,
    mint: string,
    venue: Venue,
    currentSlot: number,
    pumpTokens: Map<string, TokenState>,
    dexMarkets: Map<string, DexMarketState>,
    sellFrac?: number
  ): void;
  onTrickleBaitDetected(
    whale: string,
    mint: string,
    venue: Venue,
    currentSlot: number,
    pumpTokens: Map<string, TokenState>,
    dexMarkets: Map<string, DexMarketState>
  ): number;
  getSnapshot(): ExecutorSnapshot;
}
