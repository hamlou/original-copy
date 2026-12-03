import {
  BookName,
  DexMarketState,
  ExecutorSnapshot,
  IExecutor,
  OpenPosition,
  TokenState,
  Venue,
} from "../types.js";

export class LiveExecutor implements IExecutor {
  public readonly mode = "LIVE" as const;

  constructor() {
    throw new Error(
      "LIVE mode is locked by safety gate. Validate strategy in PAPER mode until Judge status = TRUSTED."
    );
  }

  handleWhaleBuySignal(_params: {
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
    return "REJECTED_RISK";
  }
  enqueueSell(
    _pos: OpenPosition,
    _signalSlot: number,
    _signalPriceSol: number,
    _reason: string,
    _sellFraction?: number
  ): void {}
  async onSlotAdvance(
    _currentSlot: number,
    _pumpTokens: Map<string, TokenState>,
    _dexMarkets: Map<string, DexMarketState>
  ): Promise<void> {}
  tickWatchQueue(
    _currentSlot: number,
    _pumpTokens: Map<string, TokenState>,
    _dexMarkets: Map<string, DexMarketState>,
    _now?: number
  ): void {}
  checkExits(
    _currentSlot: number,
    _pumpTokens: Map<string, TokenState>,
    _dexMarkets: Map<string, DexMarketState>
  ): void {}
  onWhaleSell(
    _whale: string,
    _mint: string,
    _venue: Venue,
    _currentSlot: number,
    _pumpTokens: Map<string, TokenState>,
    _dexMarkets: Map<string, DexMarketState>,
    _sellFrac?: number
  ): void {}
  onTrickleBaitDetected(
    _whale: string,
    _mint: string,
    _venue: Venue,
    _currentSlot: number,
    _pumpTokens: Map<string, TokenState>,
    _dexMarkets: Map<string, DexMarketState>
  ): number {
    return 0;
  }
  getSnapshot(): ExecutorSnapshot {
    throw new Error("Not implemented");
  }
}
