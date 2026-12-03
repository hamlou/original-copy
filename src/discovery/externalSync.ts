import fs from "fs";
import path from "path";
import { CONFIG } from "../config.js";
import { getCachedSolUsd } from "../execution/costModel.js";
import { WalletTracker } from "./walletTracker.js";

export class ExternalWalletSync {
  private tracker: WalletTracker;
  private customPath: string;

  constructor(tracker: WalletTracker) {
    this.tracker = tracker;
    this.customPath = path.resolve(process.cwd(), "data/custom_wallets.json");
  }

  async syncAll(): Promise<void> {
    this.loadManualFile();
    if (CONFIG.birdeyeApiKey) await this.syncBirdeyeTopTraders();
    if (CONFIG.solanaTrackerApiKey) await this.syncSolanaTrackerTopTraders();
  }

  private loadManualFile(): void {
    try {
      if (!fs.existsSync(this.customPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.customPath, "utf8"));
      const alwaysFollow = Array.isArray(raw.alwaysFollow) ? raw.alwaysFollow : [];
      const blacklist = Array.isArray(raw.blacklist) ? raw.blacklist : [];
      this.tracker.setManualLists(alwaysFollow, blacklist);
    } catch (err) {
      console.warn("[SYNC] Failed reading data/custom_wallets.json:", (err as Error).message);
    }
  }

  private async syncBirdeyeTopTraders(): Promise<void> {
    try {
      const res = await fetch(
        "https://public-api.birdeye.so/trader/gainers-losers?type=1W&sort_by=PnL&sort_type=desc&offset=0&limit=25",
        {
          headers: { "X-API-KEY": CONFIG.birdeyeApiKey, "x-chain": "solana" },
          signal: AbortSignal.timeout(6000),
        }
      );
      if (!res.ok) return;
      const json: any = await res.json();
      const items = json?.data?.items || [];
      const solUsd = Math.max(10, getCachedSolUsd());
      let added = 0;
      for (const item of items) {
        if (!item.address) continue;
        this.tracker.ingestExternalWallet(item.address, "birdeye", {
          winRate: 0.6,
          pnlSol: Number(item.pnl || 0) / solUsd,
          closedTrades: Number(item.trade_count || 10),
        });
        added++;
      }
      if (added > 0) console.log(`[SYNC] Imported ${added} wallets from Birdeye`);
    } catch (err) {
      console.warn("[SYNC] Birdeye sync error:", (err as Error).message);
    }
  }

  private async syncSolanaTrackerTopTraders(): Promise<void> {
    try {
      const res = await fetch("https://data.solanatracker.io/top-traders/all", {
        headers: { "x-api-key": CONFIG.solanaTrackerApiKey },
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) return;
      const json: any = await res.json();
      const wallets = json?.wallets || [];
      const solUsd = Math.max(10, getCachedSolUsd());
      let added = 0;
      for (const w of wallets.slice(0, 25)) {
        if (!w.wallet) continue;
        const summary = w.summary || {};
        const winRate = Number(summary.winPercentage || 0) / 100;
        const pnlSol = Number(summary.realized || 0) / solUsd;
        const total = Number(summary.totalWins || 0) + Number(summary.totalLosses || 0);
        if (winRate >= CONFIG.minWinRate && total >= CONFIG.minClosedTrades) {
          this.tracker.ingestExternalWallet(w.wallet, "solanatracker", {
            winRate,
            pnlSol,
            closedTrades: total,
          });
          added++;
        }
      }
      if (added > 0) console.log(`[SYNC] Imported ${added} wallets from SolanaTracker`);
    } catch (err) {
      console.warn("[SYNC] SolanaTracker sync error:", (err as Error).message);
    }
  }
}
