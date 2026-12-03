import { CONFIG } from "../config.js";
import { RugCheckGate } from "../safety/rugcheck.js";
import { DexMarketState, DexSwapEvent } from "../types.js";

const SUPPORTED_DEX_SOURCES = new Set([
  "RAYDIUM",
  "PUMP_AMM",
  "PUMPSWAP",
  "METEORA",
  "JUPITER",
  "ORCA",
]);

const WSOL = CONFIG.solMint;

export interface DexFeedStats {
  enabled: boolean;
  webhooksReceived: number;
  swapsParsed: number;
  rejectedLowLiquidity: number;
  rejectedRugCheck: number;
  polledWhalesCount: number;
  lastSwapTs: number;
  pollRequests: number;
  pollHttpErrors: number;
  pollExceptions: number;
  lastPollError: string;
  lastPollTs: number;
}

export class DexWhaleFeed {
  private seenSigs = new Set<string>();
  public markets = new Map<string, DexMarketState>();
  private rugCheck = new RugCheckGate();
  private onSwap: (ev: DexSwapEvent) => void;
  private getTrackedWhales: () => string[];
  private getPriorityMints: () => string[];

  public stats: DexFeedStats = {
    enabled: CONFIG.dexEnabled,
    webhooksReceived: 0,
    swapsParsed: 0,
    rejectedLowLiquidity: 0,
    rejectedRugCheck: 0,
    polledWhalesCount: 0,
    lastSwapTs: 0,
    pollRequests: 0,
    pollHttpErrors: 0,
    pollExceptions: 0,
    lastPollError: "",
    lastPollTs: 0,
  };

  private lastPollWarningTs = 0;

  constructor(
    onSwap: (ev: DexSwapEvent) => void,
    getTrackedWhales: () => string[],
    getPriorityMints: () => string[] = () => []
  ) {
    this.onSwap = onSwap;
    this.getTrackedWhales = getTrackedWhales;
    this.getPriorityMints = getPriorityMints;
  }

  static selectRefreshBatches(
    markets: Map<string, DexMarketState>,
    priorityMints: string[],
    batchSize = 30
  ): string[][] {
    const prioritySet = new Set<string>();
    const ordered: string[] = [];
    for (const m of priorityMints) {
      if (m && !prioritySet.has(m)) {
        prioritySet.add(m);
        ordered.push(m);
      }
    }
    const cachedOthers = [...markets.values()]
      .filter((m) => !prioritySet.has(m.mint))
      .sort((a, b) => b.lastUpdate - a.lastUpdate);
    for (const m of cachedOthers) {
      ordered.push(m.mint);
    }
    const batches: string[][] = [];
    for (let i = 0; i < ordered.length; i += batchSize) {
      batches.push(ordered.slice(i, i + batchSize));
    }
    return batches;
  }

  start(): void {
    if (!CONFIG.dexEnabled) return;

    if (CONFIG.heliusApiKey && CONFIG.dexHeliusPollEnabled) {
      console.log(`[DEX FEED] Helius whale poller enabled (${CONFIG.dexPollIntervalSec}s) + POST /webhook/helius + RugCheck gate.`);
      setInterval(() => {
        void this.pollTrackedWhales();
      }, CONFIG.dexPollIntervalSec * 1000);
    } else if (CONFIG.heliusApiKey) {
      console.log("[DEX FEED] Helius wallet polling disabled by DEX_HELIUS_POLL_ENABLED=false; webhook + free DEX discovery remain available.");
    } else {
      console.log("[DEX FEED] Webhook POST /webhook/helius ready + RugCheck gate (add HELIUS_API_KEY for local polling).");
    }

    setInterval(() => {
      void this.refreshMarketsBatch();
    }, 10_000);
  }

  parseHeliusTransactions(
    txs: any[]
  ): Array<{
    sig: string;
    slot: number;
    ts: number;
    source: string;
    whale: string;
    mint: string;
    isBuy: boolean;
    solAmount: number;
    tokenAmount: number;
  }> {
    const parsed: Array<{
      sig: string;
      slot: number;
      ts: number;
      source: string;
      whale: string;
      mint: string;
      isBuy: boolean;
      solAmount: number;
      tokenAmount: number;
    }> = [];

    if (!Array.isArray(txs)) return parsed;

    for (const tx of txs) {
      if (!tx || tx.transactionError) continue;
      const sig = String(tx.signature || "");
      if (!sig || this.seenSigs.has(sig)) continue;

      const type = String(tx.type || "").toUpperCase();
      const source = String(tx.source || "").toUpperCase();
      if (type !== "SWAP" && !SUPPORTED_DEX_SOURCES.has(source)) continue;
      if (source === "PUMP_FUN") continue;

      const whale = String(tx.feePayer || "");
      if (!whale) continue;

      const tokenTransfers: any[] = Array.isArray(tx.tokenTransfers) ? tx.tokenTransfers : [];
      const nativeTransfers: any[] = Array.isArray(tx.nativeTransfers) ? tx.nativeTransfers : [];

      let solDelta = 0;
      for (const nt of nativeTransfers) {
        const amt = Number(nt.amount || 0) / 1e9;
        if (nt.fromUserAccount === whale) solDelta -= amt;
        if (nt.toUserAccount === whale) solDelta += amt;
      }
      for (const tt of tokenTransfers) {
        if (tt.mint === WSOL) {
          const amt = Number(tt.tokenAmount || 0);
          if (tt.fromUserAccount === whale) solDelta -= amt;
          if (tt.toUserAccount === whale) solDelta += amt;
        }
      }

      let targetMint = "";
      let tokenDelta = 0;
      for (const tt of tokenTransfers) {
        if (!tt.mint || tt.mint === WSOL) continue;
        const amt = Number(tt.tokenAmount || 0);
        if (tt.toUserAccount === whale) {
          targetMint = tt.mint;
          tokenDelta += amt;
        } else if (tt.fromUserAccount === whale) {
          targetMint = tt.mint;
          tokenDelta -= amt;
        }
      }

      // Blocks fake airdrop / token-transfer spoofing (requires actual SOL spent/received)
      if (!targetMint || Math.abs(tokenDelta) <= 0 || Math.abs(solDelta) < 0.05) continue;

      const isBuy = tokenDelta > 0 && solDelta < 0;
      const isSell = tokenDelta < 0 && solDelta > 0;
      if (!isBuy && !isSell) continue;

      this.seenSigs.add(sig);
      if (this.seenSigs.size > 5000) {
        const first = this.seenSigs.values().next().value;
        if (first) this.seenSigs.delete(first);
      }

      parsed.push({
        sig,
        slot: Number(tx.slot || 0),
        ts: tx.timestamp ? Number(tx.timestamp) * 1000 : Date.now(),
        source: source || "DEX",
        whale,
        mint: targetMint,
        isBuy,
        solAmount: Math.abs(solDelta),
        tokenAmount: Math.abs(tokenDelta),
      });
    }

    return parsed;
  }

  async ingestHeliusPayload(txs: any[]): Promise<number> {
    this.stats.webhooksReceived++;
    const rawSwaps = this.parseHeliusTransactions(txs);
    let emitted = 0;

    for (const s of rawSwaps) {
      const market = await this.fetchDexScreenerMarket(s.mint);
      if (!market) continue;

      if (s.isBuy) {
        if (market.liquidityUsd < CONFIG.dexMinLiquidityUsd || market.mcapUsd < CONFIG.dexMinMcapUsd) {
          this.stats.rejectedLowLiquidity++;
          continue;
        }

        // RugCheck Pre-Trade Safety Gate
        const rc = await this.rugCheck.checkMint(s.mint);
        if (!rc.safe) {
          this.stats.rejectedRugCheck++;
          continue;
        }
      }

      this.stats.swapsParsed++;
      this.stats.lastSwapTs = Date.now();

      this.onSwap({
        sig: s.sig,
        slot: s.slot,
        ts: s.ts,
        source: s.source,
        whale: s.whale,
        mint: s.mint,
        symbol: market.symbol,
        isBuy: s.isBuy,
        solAmount: s.solAmount,
        tokenAmount: s.tokenAmount,
        priceSol: market.priceSol,
        liquidityUsd: market.liquidityUsd,
        mcapUsd: market.mcapUsd,
      });
      emitted++;
    }

    return emitted;
  }

  private notePollIssue(message: string): void {
    this.stats.lastPollError = message;
    if (Date.now() - this.lastPollWarningTs >= 60_000) {
      this.lastPollWarningTs = Date.now();
      console.warn(`[DEX FEED] Helius poll issue: ${message}`);
    }
  }

  private async pollTrackedWhales(): Promise<void> {
    const whales = this.getTrackedWhales().slice(0, 8);
    this.stats.polledWhalesCount = whales.length;
    this.stats.lastPollTs = Date.now();
    if (whales.length === 0) return;

    const batchSize = 4;
    for (let i = 0; i < whales.length; i += batchSize) {
      const batch = whales.slice(i, i + batchSize);
      await Promise.allSettled(
        batch.map(async (whale) => {
          try {
            const url = `https://api.helius.xyz/v0/addresses/${whale}/transactions?api-key=${CONFIG.heliusApiKey}&type=SWAP&limit=5`;
            const res = await fetch(url, { signal: AbortSignal.timeout(4500) });
            this.stats.pollRequests++;
            this.stats.lastPollTs = Date.now();
            if (!res.ok) {
              this.stats.pollHttpErrors++;
              this.notePollIssue(`HTTP ${res.status} for wallet ${whale.slice(0, 8)}…`);
              return;
            }
            const txs: any = await res.json();
            if (Array.isArray(txs) && txs.length > 0) {
              await this.ingestHeliusPayload(txs);
            }
          } catch (err) {
            this.stats.pollExceptions++;
            const errorName = err instanceof Error ? err.name : "UnknownError";
            this.notePollIssue(`${errorName} for wallet ${whale.slice(0, 8)}…`);
          }
        })
      );
    }
  }

  async fetchDexScreenerMarket(mint: string): Promise<DexMarketState | null> {
    const cached = this.markets.get(mint);
    if (cached && Date.now() - cached.lastUpdate < 8_000) return cached;

    try {
      const res = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${mint}`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return cached || null;
      const pairs: any = await res.json();
      if (!Array.isArray(pairs) || pairs.length === 0) return cached || null;

      pairs.sort((a: any, b: any) => Number(b?.liquidity?.usd || 0) - Number(a?.liquidity?.usd || 0));
      const pinned = cached?.pairAddress ? pairs.find((p: any) => p?.pairAddress === cached.pairAddress) : null;
      const best = pinned || pairs[0];
      const newPriceSol = Number(best?.priceNative || 0);
      if (newPriceSol <= 0) return cached || null;

      if (cached && cached.priceSol > 0 && Date.now() - cached.lastUpdate < 30_000) {
        const jumpPct = Math.abs((newPriceSol - cached.priceSol) / cached.priceSol) * 100;
        if (jumpPct > CONFIG.dexMaxTickJumpPct) return cached;
      }

      const market: DexMarketState = {
        mint,
        pairAddress: String(best?.pairAddress || cached?.pairAddress || ""),
        symbol: String(best?.baseToken?.symbol || mint.slice(0, 6)),
        dexId: String(best?.dexId || "dex"),
        priceSol: newPriceSol,
        priceUsd: Number(best?.priceUsd || 0),
        liquidityUsd: Number(best?.liquidity?.usd || 0),
        mcapUsd: Number(best?.marketCap || best?.fdv || 0),
        lastUpdate: Date.now(),
        decimals: cached?.decimals,
      };
      this.markets.set(mint, market);
      return market;
    } catch {
      return cached || null;
    }
  }

  private async refreshMarketsBatch(): Promise<void> {
    const now = Date.now();
    const priorityMints = this.getPriorityMints();
    const prioritySet = new Set(priorityMints);

    for (const [mint, m] of this.markets.entries()) {
      if (!prioritySet.has(mint) && now - m.lastUpdate > 30 * 60_000) {
        this.markets.delete(mint);
      }
    }

    const batches = DexWhaleFeed.selectRefreshBatches(this.markets, priorityMints, 30);
    if (batches.length === 0) return;

    for (const mints of batches) {
      try {
        const res = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${mints.join(",")}`, {
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) continue;
        const pairs: any = await res.json();
        if (!Array.isArray(pairs)) continue;

        const bestByMint = new Map<string, any>();
        for (const p of pairs) {
          const m = p?.baseToken?.address;
          if (!m) continue;
          const existing = this.markets.get(m);
          if (existing?.pairAddress && p?.pairAddress === existing.pairAddress) {
            bestByMint.set(m, p);
            continue;
          }
          const prev = bestByMint.get(m);
          if (existing?.pairAddress && prev?.pairAddress === existing.pairAddress) continue;
          if (!prev || Number(p?.liquidity?.usd || 0) > Number(prev?.liquidity?.usd || 0)) {
            bestByMint.set(m, p);
          }
        }

        const updateTs = Date.now();
        for (const [m, best] of bestByMint.entries()) {
          const priceSol = Number(best?.priceNative || 0);
          if (priceSol <= 0) continue;
          const existing = this.markets.get(m);
          if (existing && existing.priceSol > 0 && updateTs - existing.lastUpdate < 30_000) {
            const jumpPct = Math.abs((priceSol - existing.priceSol) / existing.priceSol) * 100;
            if (jumpPct > CONFIG.dexMaxTickJumpPct) continue;
          }
          this.markets.set(m, {
            mint: m,
            pairAddress: String(best?.pairAddress || existing?.pairAddress || ""),
            symbol: String(best?.baseToken?.symbol || m.slice(0, 6)),
            dexId: String(best?.dexId || "dex"),
            priceSol,
            priceUsd: Number(best?.priceUsd || 0),
            liquidityUsd: Number(best?.liquidity?.usd || 0),
            mcapUsd: Number(best?.marketCap || best?.fdv || 0),
            lastUpdate: updateTs,
            decimals: existing?.decimals,
          });
        }
      } catch {}
    }
  }
}
