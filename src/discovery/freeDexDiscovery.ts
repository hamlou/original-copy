import { CONFIG } from "../config.js";
import { getCachedSolUsd } from "../execution/costModel.js";
import { RugCheckGate } from "../safety/rugcheck.js";
import { DexMarketState, DexSwapEvent } from "../types.js";
import { WalletTracker } from "./walletTracker.js";

export interface FreeDexDiscoveryStats {
  enabled: boolean;
  scansCompleted: number;
  poolsScanned: number;
  dexWalletsIndexed: number;
  swapsIngested: number;
  lastScanTs: number;
}

/**
 * 100% FREE, KEYLESS Post-Graduation DEX Whale Discovery Engine.
 * Replaces paid Birdeye / SolanaTracker APIs by combining:
 *   1. GeckoTerminal Public API v2 (`/networks/solana/trending_pools` + `/pools/{pool}/trades`) — zero API key
 *   2. DexScreener Public API (`/tokens/v1/solana/{mint}`) — zero API key
 *   3. RugCheck Public API v1 — zero API key
 *
 * Discovers pure post-graduation DEX swing whales across Raydium, PumpSwap, Meteora, and Orca,
 * indexes their full closed-trade PnL/win-rate history, and emits live DEX copy signals.
 */
export class FreeDexDiscovery {
  private tracker: WalletTracker;
  private markets: Map<string, DexMarketState>;
  private rugCheck = new RugCheckGate();
  private onSwap: (ev: DexSwapEvent) => void;
  private seenTxHashes = new Set<string>();
  private poolCursor = 0;

  public stats: FreeDexDiscoveryStats = {
    enabled: CONFIG.freeDexDiscoveryEnabled,
    scansCompleted: 0,
    poolsScanned: 0,
    dexWalletsIndexed: 0,
    swapsIngested: 0,
    lastScanTs: 0,
  };

  constructor(
    tracker: WalletTracker,
    markets: Map<string, DexMarketState>,
    onSwap: (ev: DexSwapEvent) => void
  ) {
    this.tracker = tracker;
    this.markets = markets;
    this.onSwap = onSwap;
  }

  start(): void {
    if (!CONFIG.freeDexDiscoveryEnabled) return;
    console.log(
      `[FREE DEX DISCOVERY] Active (GeckoTerminal + DexScreener, 0 API keys) — scanning every ${CONFIG.freeDexScanIntervalSec}s`
    );
    // Run initial scan shortly after boot, then periodically
    setTimeout(() => void this.scanOnce(), 5000);
    setInterval(() => void this.scanOnce(), CONFIG.freeDexScanIntervalSec * 1000);
  }

  /**
   * Parses GeckoTerminal `/pools/{address}/trades` JSON payload (exported for unit tests).
   */
  static parseGeckoTradesPayload(
    payload: any,
    poolMeta: { mint: string; symbol: string; dexId: string; priceSol: number; liquidityUsd: number; mcapUsd: number },
    solUsd: number
  ): DexSwapEvent[] {
    const out: DexSwapEvent[] = [];
    const rows: any[] = Array.isArray(payload?.data) ? payload.data : [];

    for (const row of rows) {
      const attr = row?.attributes;
      if (!attr) continue;
      const sig = String(attr.tx_hash || "");
      const whale = String(attr.tx_from_address || "");
      const kind = String(attr.kind || "").toLowerCase();
      if (!sig || !whale || (kind !== "buy" && kind !== "sell")) continue;

      const volUsd = Number(attr.volume_in_usd || 0);
      if (volUsd < CONFIG.freeDexMinTradeUsd) continue;

      const isBuy = kind === "buy";
      const solAmount = solUsd > 0 ? volUsd / solUsd : 0;
      const tokenAmount = Number(isBuy ? attr.to_token_amount : attr.from_token_amount) || 0;
      const priceUsd = Number(isBuy ? attr.price_to_in_usd : attr.price_from_in_usd) || 0;
      const priceSol = priceUsd > 0 && solUsd > 0 ? priceUsd / solUsd : poolMeta.priceSol;
      const ts = attr.block_timestamp ? Date.parse(attr.block_timestamp) : Date.now();

      if (solAmount <= 0 || tokenAmount <= 0) continue;

      out.push({
        sig,
        slot: 0,
        ts: Number.isNaN(ts) ? Date.now() : ts,
        source: poolMeta.dexId.toUpperCase(),
        whale,
        mint: poolMeta.mint,
        symbol: poolMeta.symbol,
        isBuy,
        solAmount,
        tokenAmount,
        priceSol,
        liquidityUsd: poolMeta.liquidityUsd,
        mcapUsd: poolMeta.mcapUsd,
      });
    }

    return out;
  }

  async scanOnce(): Promise<void> {
    try {
      const pools = await this.fetchTrendingSolanaPools();
      if (pools.length === 0) return;

      // Rotate through 4 trending pools per cycle to stay well below GeckoTerminal's 30 req/min free limit
      const batch: typeof pools = [];
      for (let i = 0; i < Math.min(4, pools.length); i++) {
        batch.push(pools[(this.poolCursor + i) % pools.length]);
      }
      this.poolCursor = (this.poolCursor + batch.length) % pools.length;

      const solUsd = Math.max(10, getCachedSolUsd());

      for (const pool of batch) {
        await new Promise((r) => setTimeout(r, 2200)); // ~27 req/min max, zero 429s
        const tradesRes = await fetch(
          `https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool.poolAddress}/trades?trade_volume_in_usd_greater_than=${CONFIG.freeDexMinTradeUsd}`,
          {
            headers: { Accept: "application/json" },
            signal: AbortSignal.timeout(5000),
          }
        );
        if (!tradesRes.ok) continue;
        const payload = await tradesRes.json();
        const swaps = FreeDexDiscovery.parseGeckoTradesPayload(payload, pool, solUsd);

        // Process oldest-first so buy lots exist before sells in the same batch
        swaps.sort((a, b) => a.ts - b.ts);

        for (const ev of swaps) {
          if (this.seenTxHashes.has(ev.sig)) continue;
          this.seenTxHashes.add(ev.sig);
          if (this.seenTxHashes.size > 15_000) {
            const first = this.seenTxHashes.values().next().value;
            if (first) this.seenTxHashes.delete(first);
          }

          this.stats.swapsIngested++;

          // Only emit live copy signals for fresh swaps (< 2 min old) on RugCheck-safe tokens
          const isFresh = Date.now() - ev.ts < 120_000;
          if (isFresh && this.tracker.isTrackedWhale(ev.whale)) {
            if (ev.isBuy) {
              const rc = await this.rugCheck.checkMint(ev.mint);
              if (rc.safe) this.onSwap(ev);
            } else {
              this.onSwap(ev);
            }
          } else {
            // Historical/background swap: index into WalletTracker to build multi-day DEX PnL & win-rate stats!
            this.tracker.recordDexSwap(ev.whale, ev.mint, ev.isBuy, ev.solAmount, ev.tokenAmount, ev.ts);
          }
        }
        this.stats.poolsScanned++;
      }

      this.stats.scansCompleted++;
      this.stats.dexWalletsIndexed = this.tracker.getTrackedCount();
      this.stats.lastScanTs = Date.now();
    } catch {
      // silent retry next cycle
    }
  }

  private async fetchTrendingSolanaPools(): Promise<
    Array<{
      poolAddress: string;
      mint: string;
      symbol: string;
      dexId: string;
      priceSol: number;
      liquidityUsd: number;
      mcapUsd: number;
    }>
  > {
    const res = await fetch("https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?page=1", {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const json: any = await res.json();
    const list: any[] = Array.isArray(json?.data) ? json.data : [];
    const solUsd = Math.max(10, getCachedSolUsd());
    const out: Array<{
      poolAddress: string;
      mint: string;
      symbol: string;
      dexId: string;
      priceSol: number;
      liquidityUsd: number;
      mcapUsd: number;
    }> = [];

    for (const item of list) {
      const attr = item?.attributes;
      if (!attr) continue;
      const poolAddress = String(attr.address || "");
      const liqUsd = Number(attr.reserve_in_usd || 0);
      const mcapUsd = Number(attr.market_cap_usd || attr.fdv_usd || 0);
      const baseTokenId = String(item?.relationships?.base_token?.data?.id || "");
      const mint = baseTokenId.startsWith("solana_") ? baseTokenId.slice(7) : "";
      const dexId = String(item?.relationships?.dex?.data?.id || "dex");
      const nameStr = String(attr.name || "");
      const symbol = nameStr.split("/")[0]?.trim() || mint.slice(0, 6);
      const priceUsd = Number(attr.base_token_price_usd || 0);
      const priceSol = priceUsd > 0 ? priceUsd / solUsd : 0;

      if (!poolAddress || !mint || priceSol <= 0) continue;
      if (liqUsd < CONFIG.dexMinLiquidityUsd || mcapUsd < CONFIG.dexMinMcapUsd) continue;

      const existingMkt = this.markets.get(mint);
      if (existingMkt?.pairAddress && existingMkt.pairAddress !== poolAddress) {
        continue;
      }
      if (existingMkt && existingMkt.priceSol > 0 && Date.now() - existingMkt.lastUpdate < 30_000) {
        const jumpPct = Math.abs((priceSol - existingMkt.priceSol) / existingMkt.priceSol) * 100;
        if (jumpPct > CONFIG.dexMaxTickJumpPct) continue;
      }
      this.markets.set(mint, {
        mint,
        pairAddress: poolAddress,
        symbol,
        dexId,
        priceSol,
        priceUsd,
        liquidityUsd: liqUsd,
        mcapUsd,
        lastUpdate: Date.now(),
        decimals: existingMkt?.decimals,
      });

      out.push({ poolAddress, mint, symbol, dexId, priceSol, liquidityUsd: liqUsd, mcapUsd });
    }

    return out;
  }
}
