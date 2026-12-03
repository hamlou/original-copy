import express from "express";
import { CONFIG } from "../config.js";
import { evaluateAllBooks } from "../analytics/judge.js";
import { WalletTracker } from "../discovery/walletTracker.js";
import { DexWhaleFeed } from "../feeds/dexWhaleFeed.js";
import { FeedStats } from "../feeds/pumpFeed.js";
import { DevBlacklist } from "../safety/devBlacklist.js";
import { IExecutor } from "../types.js";

export function startDashboard(
  executor: IExecutor,
  tracker: WalletTracker,
  getFeedStats: () => FeedStats,
  dexFeed: DexWhaleFeed,
  devBlacklist: DevBlacklist
): void {
  const app = express();
  app.use(express.json({ limit: "2mb" }));

  app.post("/webhook/helius", async (req, res) => {
    if (CONFIG.heliusWebhookSecret) {
      const auth = req.headers.authorization || "";
      if (auth !== CONFIG.heliusWebhookSecret && auth !== `Bearer ${CONFIG.heliusWebhookSecret}`) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
    }
    try {
      const body = Array.isArray(req.body) ? req.body : [req.body];
      const count = await dexFeed.ingestHeliusPayload(body);
      res.json({ ok: true, swapsProcessed: count });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  app.get("/api/status", (_req, res) => {
    const snap = executor.getSnapshot();
    const judges = evaluateAllBooks(snap.pumpBook, snap.dexBook, snap.confluenceBook, snap.randomBook);

    const recentClosed = [
      ...snap.pumpBook.closedTrades,
      ...snap.dexBook.closedTrades,
      ...snap.confluenceBook.closedTrades,
    ]
      .sort((a, b) => b.exitTs - a.exitTs)
      .slice(0, 30);
    const allOpen = [
      ...snap.pumpBook.openPositions,
      ...snap.dexBook.openPositions,
      ...snap.confluenceBook.openPositions,
    ];

    res.json({
      mode: snap.mode,
      config: {
        lane: CONFIG.execLane,
        landSlots: CONFIG.landSlots,
        entryMode: CONFIG.entryMode,
        exitMode: CONFIG.exitMode,
        pumpPullbackSec: CONFIG.pumpPullbackWindowSec,
        dexPullbackSec: CONFIG.dexPullbackWindowSec,
        firstBuyOnly: CONFIG.firstBuyOnly,
        rugcheckEnabled: CONFIG.rugcheckEnabled,
      },
      feed: getFeedStats(),
      dexFeed: dexFeed.stats,
      blacklistedDevs: devBlacklist.getBlacklistedCount(),
      judges,
      pumpBook: snap.pumpBook,
      dexBook: snap.dexBook,
      confluenceBook: snap.confluenceBook,
      watchQueueCount: snap.watchQueueCount,
      allOpen,
      recentClosed,
      leaderboard: tracker.getLeaderboard(),
      totalWalletsIndexed: tracker.getTrackedCount(),
    });
  });

  app.get("/", (_req, res) => {
    res.type("html").send(DASHBOARD_HTML);
  });

  app.listen(CONFIG.port, () => {
    console.log(`[DASHBOARD] Live at http://localhost:${CONFIG.port}`);
  });
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Whale Copy Sim v3 — Pump + DEX + Confluence</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0b0f17; color: #e5e7eb; margin: 0; padding: 24px; }
    h1 { margin: 0 0 6px; font-size: 22px; }
    .sub { color: #9ca3af; font-size: 13px; margin-bottom: 18px; }
    .grid3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 14px; margin-bottom: 16px; }
    .grid5 { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 18px; }
    .card { background: #131a26; border: 1px solid #1f2937; border-radius: 10px; padding: 14px; }
    .label { font-size: 11px; color: #9ca3af; text-transform: uppercase; letter-spacing: 0.04em; }
    .val { font-size: 19px; font-weight: 700; margin-top: 4px; }
    .pos { color: #34d399; } .neg { color: #f87171; } .muted { color: #9ca3af; font-size: 12px; margin-top: 4px; }
    table { width: 100%; border-collapse: collapse; background: #131a26; border: 1px solid #1f2937; border-radius: 10px; overflow: hidden; margin-bottom: 22px; font-size: 13px; }
    th, td { padding: 9px 11px; text-align: left; border-bottom: 1px solid #1f2937; }
    th { background: #182233; color: #9ca3af; font-weight: 600; }
    a { color: #60a5fa; text-decoration: none; }
    .badge { padding: 3px 8px; border-radius: 99px; font-size: 11px; font-weight: 600; }
    .TRUSTED { background: #064e3b; color: #34d399; }
    .PROMISING { background: #78350f; color: #fbbf24; }
    .NO_EDGE { background: #7f1d1d; color: #f87171; }
    .COLLECTING_DATA { background: #1e3a8a; color: #93c5fd; }
    .PUMP_WHALE_COPY { background: #312e81; color: #c7d2fe; }
    .DEX_WHALE_COPY { background: #065f46; color: #a7f3d0; }
    .CONFLUENCE_COPY { background: #701a75; color: #f5d0fe; }
  </style>
</head>
<body>
  <h1>Whale Copy Sim v3 <span class="badge COLLECTING_DATA">PAPER</span></h1>
  <div class="sub" id="feedInfo">Connecting...</div>

  <div class="grid3">
    <div class="card">
      <div class="label">Book 1: Pump.fun Single-Whale <span id="pumpV" class="badge COLLECTING_DATA">--</span></div>
      <div class="val" id="pumpBal">--</div>
      <div class="muted" id="pumpMeta">--</div>
    </div>
    <div class="card">
      <div class="label">Book 2: Post-Grad DEX Single-Whale <span id="dexV" class="badge COLLECTING_DATA">--</span></div>
      <div class="val" id="dexBal">--</div>
      <div class="muted" id="dexMeta">--</div>
    </div>
    <div class="card">
      <div class="label">Book 3: Multi-Whale Confluence (2+ Whales) <span id="confV" class="badge COLLECTING_DATA">--</span></div>
      <div class="val" id="confBal">--</div>
      <div class="muted" id="confMeta">--</div>
    </div>
  </div>

  <div class="grid5">
    <div class="card"><div class="label">Pullback Queue</div><div class="val" id="watchQ">0</div></div>
    <div class="card"><div class="label">Dip Fills / Expired</div><div class="val pos" id="pbStats">0 / 0</div></div>
    <div class="card"><div class="label">Trickle-Bait Exits</div><div class="val pos" id="trickleExits">0</div></div>
    <div class="card"><div class="label">2x Moonbag Partials</div><div class="val pos" id="moonbags">0</div></div>
    <div class="card"><div class="label">RugCheck / RugDevs Blk</div><div class="val" id="safetyBlk">0 / 0</div></div>
  </div>

  <h3>Dynamic Copyable Whales (Slow-Whale & Anti-Baiting Filtered)</h3>
  <table>
    <thead><tr><th>Wallet</th><th>Source</th><th>Closed</th><th>Win%</th><th>PnL (SOL)</th><th>Avg Buy</th><th>Avg Hold</th><th>Copier Est%</th></tr></thead>
    <tbody id="whalesBody"><tr><td colspan="8">Indexing wallets...</td></tr></tbody>
  </table>

  <h3>Open Positions</h3>
  <table>
    <thead><tr><th>Book</th><th>Token</th><th>Whale</th><th>Size (SOL)</th><th>2x Initials?</th><th>Age</th></tr></thead>
    <tbody id="openBody"><tr><td colspan="6">No open positions</td></tr></tbody>
  </table>

  <h3>Recent Closed Paper Trades</h3>
  <table>
    <thead><tr><th>Book</th><th>Token</th><th>Hold</th><th>Net PnL</th><th>Net %</th><th>Fees</th><th>Moonbag?</th><th>Reason</th></tr></thead>
    <tbody id="closedBody"><tr><td colspan="8">No closed trades yet</td></tr></tbody>
  </table>

  <script>
    const escHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

    async function refresh() {
      try {
        const d = await (await fetch('/api/status')).json();
        document.getElementById('feedInfo').textContent =
          'Slot ' + d.feed.currentSlot + ' | Pump WS ' + d.feed.liveSockets + '/' + d.feed.totalSockets +
          ' | DEX Swaps ' + d.dexFeed.swapsParsed + ' | Entry: ' + d.config.entryMode.toUpperCase() +
          ' (Pump ' + d.config.pumpPullbackSec + 's / DEX ' + Math.round(d.config.dexPullbackSec/60) + 'm) | Exit: ' + d.config.exitMode.toUpperCase() +
          ' | Wallets: ' + d.totalWalletsIndexed;

        const setBook = (prefix, book, j) => {
          const openCost = (book.openPositions || []).reduce((s, p) => s + (p.sizeSol || 0), 0);
          const eq = book.cashSol + book.ataLockedSol + openCost;
          document.getElementById(prefix + 'Bal').textContent = eq.toFixed(4) + ' SOL | $1000 -> $' + j.projected1000Usd;
          document.getElementById(prefix + 'V').className = 'badge ' + escHtml(j.status);
          document.getElementById(prefix + 'V').textContent = j.status;
          document.getElementById(prefix + 'Meta').textContent = j.summary + ' | Fees: -' + book.totalFeesSol.toFixed(4) + ' SOL';
        };
        setBook('pump', d.pumpBook, d.judges.pump);
        setBook('dex', d.dexBook, d.judges.dex);
        setBook('conf', d.confluenceBook, d.judges.confluence);

        const books = [d.pumpBook, d.dexBook, d.confluenceBook];
        const sum = (k) => books.reduce((a, b) => a + (b[k] || 0), 0);
        document.getElementById('watchQ').textContent = d.watchQueueCount;
        document.getElementById('pbStats').textContent = sum('pullbackFillsCount') + ' / ' + sum('pullbackExpiredCount');
        document.getElementById('trickleExits').textContent = sum('trickleBaitExitsCount');
        document.getElementById('moonbags').textContent = sum('moonbagPartialsCount');
        document.getElementById('safetyBlk').textContent = d.dexFeed.rejectedRugCheck + ' / ' + d.blacklistedDevs;

        document.getElementById('whalesBody').innerHTML = d.leaderboard.length ? d.leaderboard.map(w =>
          '<tr><td><a target="_blank" rel="noopener noreferrer" href="https://gmgn.ai/sol/address/' + encodeURIComponent(w.address) + '">' + escHtml(w.address.slice(0,8) + '...' + w.address.slice(-4)) + '</a></td>' +
          '<td>' + escHtml(w.source) + '</td><td>' + w.closedTrades + '</td><td>' + (w.winRate*100).toFixed(1) + '%</td>' +
          '<td class="pos">+' + w.realizedPnlSol.toFixed(2) + '</td><td>' + w.avgBuySol.toFixed(2) + ' SOL</td>' +
          '<td>' + w.avgHoldSec.toFixed(0) + 's</td><td class="' + (w.avgCopierRetPct>=0?'pos':'neg') + '">' + w.avgCopierRetPct.toFixed(1) + '%</td></tr>'
        ).join('') : '<tr><td colspan="8">Indexing wallets... (or paste wallets into data/custom_wallets.json)</td></tr>';

        document.getElementById('openBody').innerHTML = d.allOpen.length ? d.allOpen.map(p =>
          '<tr><td><span class="badge ' + escHtml(p.book) + '">' + escHtml(String(p.book).replace('_WHALE_COPY','')) + '</span></td>' +
          '<td><a target="_blank" rel="noopener noreferrer" href="https://dexscreener.com/solana/' + encodeURIComponent(p.mint) + '">' + escHtml(p.symbol) + '</a></td>' +
          '<td>' + escHtml(p.whaleAddress ? p.whaleAddress.slice(0,8)+'..' : 'cluster') + '</td><td>' + p.sizeSol.toFixed(3) + '</td>' +
          '<td>' + (p.initialsTaken ? 'YES (Moonbag)' : 'No') + '</td><td>' + Math.round((Date.now()-p.entryTs)/1000) + 's</td></tr>'
        ).join('') : '<tr><td colspan="6">No open positions</td></tr>';

        document.getElementById('closedBody').innerHTML = d.recentClosed.length ? d.recentClosed.map(t =>
          '<tr><td><span class="badge ' + escHtml(t.book) + '">' + escHtml(String(t.book).replace('_WHALE_COPY','')) + '</span></td>' +
          '<td><a target="_blank" rel="noopener noreferrer" href="https://dexscreener.com/solana/' + encodeURIComponent(t.mint) + '">' + escHtml(t.symbol) + '</a></td><td>' + t.holdSec + 's</td>' +
          '<td class="' + (t.netPnlSol>=0?'pos':'neg') + '">' + (t.netPnlSol>=0?'+':'') + t.netPnlSol.toFixed(4) + '</td>' +
          '<td class="' + (t.netRetPct>=0?'pos':'neg') + '">' + (t.netRetPct>=0?'+':'') + t.netRetPct.toFixed(1) + '%</td>' +
          '<td>' + t.totalFeesSol.toFixed(5) + '</td><td>' + (t.initialsTaken ? '2x+' : '-') + '</td><td>' + escHtml(t.exitReason) + '</td></tr>'
        ).join('') : '<tr><td colspan="8">No closed trades yet</td></tr>';
      } catch {}
    }
    refresh();
    setInterval(refresh, 3000);
  </script>
</body>
</html>`;
