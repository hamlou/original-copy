import crypto from "crypto";
import WebSocket from "ws";
import { CONFIG } from "../config.js";
import { PumpEvent } from "../types.js";
import { toBase58 } from "../utils/base58.js";
import { CurveConsistencyFilter } from "../utils/consistency.js";

const disc = (name: string) =>
  crypto.createHash("sha256").update("event:" + name).digest().subarray(0, 8).toString("hex");

const TE_DISC = disc("TradeEvent");
const CE_DISC = disc("CreateEvent");
const CPE_DISC = disc("CompleteEvent");

const readU64 = (buf: Buffer, offset: number) => Number(buf.readBigUInt64LE(offset));

export interface FeedStats {
  liveSockets: number;
  totalSockets: number;
  currentSlot: number;
  txProcessed: number;
  deduped: number;
  rejectedForeign: number;
  rejectedNonSolCurve: number;
  rejectedInconsistent: number;
  reconnects: number;
  lastMsgTs: number;
}

export class PumpFeed {
  private seenSigs = new Map<string, number>();
  private liveSockets = new Set<number>();
  private consistency = new CurveConsistencyFilter();
  private onEvents: (slot: number, events: PumpEvent[]) => void;
  private onSlot: (slot: number) => void;

  public stats: FeedStats = {
    liveSockets: 0,
    totalSockets: CONFIG.rpcWsUrls.length,
    currentSlot: 0,
    txProcessed: 0,
    deduped: 0,
    rejectedForeign: 0,
    rejectedNonSolCurve: 0,
    rejectedInconsistent: 0,
    reconnects: 0,
    lastMsgTs: Date.now(),
  };

  constructor(
    onEvents: (slot: number, events: PumpEvent[]) => void,
    onSlot: (slot: number) => void
  ) {
    this.onEvents = onEvents;
    this.onSlot = onSlot;
  }

  start(): void {
    const configuredUrls = [...CONFIG.rpcWsUrls];
    if (CONFIG.heliusApiKey) {
      configuredUrls.push(`wss://mainnet.helius-rpc.com/?api-key=${CONFIG.heliusApiKey}`);
    }
    // Avoid opening duplicate provider connections when RPC_WS_URLS contains repeats.
    const urls = [...new Set(configuredUrls)];
    if (urls.length !== configuredUrls.length) {
      console.warn(`[PUMP FEED] Removed ${configuredUrls.length - urls.length} duplicate WebSocket URL(s).`);
    }
    this.stats.totalSockets = urls.length;
    urls.forEach((url, idx) => this.connectSocket(idx, url));

    setInterval(() => {
      const cutoff = Date.now() - 120_000;
      for (const [sig, ts] of this.seenSigs.entries()) {
        if (ts < cutoff) this.seenSigs.delete(sig);
      }
      this.consistency.prune();
    }, 60_000);

    setInterval(() => {
      const gapSec = Math.round((Date.now() - this.stats.lastMsgTs) / 1000);
      if (gapSec > 90) {
        console.warn(`[PUMP FEED WATCHDOG] No messages for ${gapSec}s. Live: ${this.liveSockets.size}/${this.stats.totalSockets}`);
      }
    }, 30_000);
  }

  private connectSocket(idx: number, url: string): void {
    const ws = new WebSocket(url);
    let lastAlive = Date.now();

    ws.on("open", () => {
      this.liveSockets.add(idx);
      this.stats.liveSockets = this.liveSockets.size;
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "logsSubscribe",
          params: [{ mentions: [CONFIG.pumpProgramId] }, { commitment: "processed" }],
        })
      );
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "slotSubscribe" }));
      console.log(`[PUMP FEED #${idx}] Connected to ${url.split("?")[0]}`);
    });

    ws.on("message", (raw) => {
      lastAlive = Date.now();
      this.stats.lastMsgTs = lastAlive;
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.method === "slotNotification") {
        const slot = msg.params?.result?.slot;
        if (typeof slot === "number" && slot > this.stats.currentSlot) {
          this.stats.currentSlot = slot;
          this.onSlot(slot);
        }
        return;
      }

      const val = msg.params?.result?.value;
      const slot = msg.params?.result?.context?.slot;
      if (!val || val.err || !Array.isArray(val.logs) || typeof slot !== "number") return;

      if (this.seenSigs.has(val.signature)) {
        this.stats.deduped++;
        return;
      }
      this.seenSigs.set(val.signature, Date.now());
      this.stats.txProcessed++;

      if (slot > this.stats.currentSlot) {
        this.stats.currentSlot = slot;
        this.onSlot(slot);
      }

      const events = this.parseLogs(val.logs, slot, val.signature);
      if (events.length > 0) this.onEvents(slot, events);
    });

    const reconnect = (code?: number, reason?: Buffer) => {
      this.liveSockets.delete(idx);
      this.stats.liveSockets = this.liveSockets.size;
      this.stats.reconnects++;
      const safeReason = reason?.toString("utf8").replace(/[\\r\\n]/g, " ").slice(0, 120) || "no reason supplied";
      console.warn(`[PUMP FEED #${idx}] Disconnected (code=${code ?? "unknown"}, reason=${safeReason}). Reconnecting...`);
      setTimeout(() => this.connectSocket(idx, url), 3000 + Math.random() * 2000);
    };

    ws.on("close", reconnect);
    ws.on("error", (err: Error) => {
      console.warn(`[PUMP FEED #${idx}] WebSocket error: ${err.message}`);
      try {
        ws.terminate();
      } catch {}
    });

    const pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        if (Date.now() - lastAlive > 45_000) ws.terminate();
        else ws.ping();
      } else {
        clearInterval(pingTimer);
      }
    }, 15_000);
  }

  private parseLogs(logs: string[], slot: number, sig: string): PumpEvent[] {
    const out: PumpEvent[] = [];
    const stack: string[] = [];
    const ts = Date.now();

    for (const line of logs) {
      if (line.startsWith("Program ") && line.includes(" invoke [")) {
        stack.push(line.split(" ")[1]);
        continue;
      }
      if (line.startsWith("Program ") && (line.endsWith(" success") || line.includes(" failed"))) {
        stack.pop();
        continue;
      }
      if (!line.startsWith("Program data: ")) continue;

      if (stack[stack.length - 1] !== CONFIG.pumpProgramId) {
        this.stats.rejectedForeign++;
        continue;
      }

      const buf = Buffer.from(line.slice(14), "base64");
      if (buf.length < 16) continue;
      const d = buf.subarray(0, 8).toString("hex");

      try {
        if (d === TE_DISC && buf.length >= 121) {
          const vSol = readU64(buf, 97);
          const vTok = readU64(buf, 105);
          const realSol = readU64(buf, 113);

          if (Math.abs(vSol - realSol - 30e9) > 0.1e9) {
            this.stats.rejectedNonSolCurve++;
            continue;
          }

          const mint = toBase58(buf.subarray(8, 40));
          const solAmount = readU64(buf, 40) / 1e9;
          const tokenAmount = readU64(buf, 48);
          const isBuy = buf[56] === 1;
          const user = toBase58(buf.subarray(57, 89));

          if (!this.consistency.accept(mint, isBuy, solAmount, vSol, ts)) {
            this.stats.rejectedInconsistent++;
            continue;
          }

          out.push({
            kind: "trade",
            slot,
            ts,
            sig,
            mint,
            user,
            isBuy,
            solAmount,
            tokenAmount,
            vSol,
            vTok,
            realSol,
          });
        } else if (d === CE_DISC) {
          let o = 8;
          const readStr = () => {
            const len = buf.readUInt32LE(o);
            const str = buf.subarray(o + 4, o + 4 + len).toString("utf8");
            o += 4 + len;
            return str;
          };
          const name = readStr();
          const symbol = readStr();
          readStr();
          const mint = toBase58(buf.subarray(o, o + 32));
          const creator = toBase58(buf.subarray(o + 64, o + 96));
          out.push({ kind: "create", slot, ts, mint, creator, name, symbol });
        } else if (d === CPE_DISC && buf.length >= 72) {
          const mint = toBase58(buf.subarray(40, 72));
          out.push({ kind: "complete", slot, ts, mint });
        }
      } catch {}
    }
    return out;
  }
}
