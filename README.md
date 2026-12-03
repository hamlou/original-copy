# Whale-Copy-Sim v3 (Pump.fun + Post-Grad DEX + Multi-Whale Confluence)

A realistic Solana whale copy-trading simulator running **3 strategy books side-by-side** against a **Random Baseline**:
1. **Book 1 (`PUMP_WHALE_COPY`)**: Single-whale pre-graduation Pump.fun (with invoke-stack + 30-SOL + consistency guards + serial rug-dev blacklist + `PUMP_MIN_RAISED_SOL` floor).
2. **Book 2 (`DEX_WHALE_COPY`)**: Single-whale post-graduation DEX (Raydium / PumpSwap / Meteora) via Helius Enhanced Webhooks (`POST /webhook/helius`) + local Helius poller + free **RugCheck API v1** gate + Jupiter Swap v1 / AMM quotes.
3. **Book 3 (`CONFLUENCE_COPY`)**: Multi-whale cluster confluence (only enters when **2+ independent tracked whales** buy the same token within 15 minutes).

## Video-Derived Edge & Defense Upgrades in v3
- **Trickle-Buy Bait Detector & Front-Run Exit**: Blocks tiny follow-up bait buys (`< 20%` of initial buy or `< 0.15 SOL`) and immediately exits your open position (`TRICKLE_BAIT_EXIT`) before the whale dumps.
- **Free RugCheck Pre-Trade Gate**: Checks `api.rugcheck.xyz/v1/tokens/{mint}/report/summary` before DEX entries (fail-closed on danger flags or high risk score).
- **First-Buy-Only & Conviction-Size Gate**: Skips 2nd/3rd/4th scale-in buys and requires buys to be `>= 50%` of the whale's average buy size.
- **2-Stage "Take Initials at 2x" Moonbag Exit**: Sells 50% at `+100%` to lock in your full initial SOL + fees, then rides the remaining 50% moonbag on a loose `-35%` trailing stop.
- **Venue-Specific Pullback Windows + Serial Rug-Dev Auto-Blacklist**: `60s` pullback window on Pump.fun, `15m` on Post-Grad DEX (catches post-copy-trader wicks), plus automatic blacklisting of repeat rug deployers.

## Quick Start (Local — Antigravity / Windows)
```bash
cp .env.example .env
npm install
npm run verify   # Runs all 10 automated verification checks
npm run dev      # Starts live simulator + dashboard at http://localhost:3456
```

## Deploy to Contabo VPS (PM2)
```bash
npm install
pm2 start ecosystem.config.cjs
pm2 save
```
