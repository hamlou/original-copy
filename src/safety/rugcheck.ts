import { CONFIG } from "../config.js";

export interface RugCheckVerdict {
  safe: boolean;
  score: number;
  dangerFlags: string[];
  reason: string;
}

interface CacheEntry {
  verdict: RugCheckVerdict;
  ts: number;
}

const CRITICAL_RISK_KEYWORDS = [
  "mint authority",
  "freeze authority",
  "copycat",
  "honeypot",
  "low amount of lp",
  "single holder",
  "top 10 holders high",
  "mutable",
];

/**
 * Free RugCheck API v1 Pre-Trade Gate (https://api.rugcheck.xyz/v1/tokens/{mint}/report/summary).
 * Respects free tier (3 req/s) via in-memory 5-min caching + gentle throttle.
 */
export class RugCheckGate {
  private cache = new Map<string, CacheEntry>();
  private lastCallTs = 0;

  /**
   * Pure evaluator (exported for unit verification).
   */
  static evaluateSummaryPayload(payload: any): RugCheckVerdict {
    if (!payload || typeof payload !== "object") {
      return {
        safe: !CONFIG.rugcheckFailClosed,
        score: 100,
        dangerFlags: ["EMPTY_REPORT"],
        reason: "Empty RugCheck response",
      };
    }

    const score = Number(payload.score_normalised ?? payload.score ?? 0);
    const risks: any[] = Array.isArray(payload.risks) ? payload.risks : [];
    const dangerFlags: string[] = [];

    for (const r of risks) {
      const level = String(r?.level || "").toLowerCase();
      const name = String(r?.name || r?.description || "");
      const nameLower = name.toLowerCase();

      if (level === "danger" || level === "critical" || level === "high") {
        dangerFlags.push(name || "HIGH_RISK");
      } else if (
        level === "warn" &&
        CRITICAL_RISK_KEYWORDS.some((kw) => nameLower.includes(kw)) &&
        !nameLower.includes("mutable metadata") // mutable metadata alone is standard on Pump/memes
      ) {
        dangerFlags.push(name);
      }
    }

    if (dangerFlags.length > 0) {
      return {
        safe: false,
        score,
        dangerFlags,
        reason: `RugCheck blocked: ${dangerFlags.slice(0, 2).join(", ")}`,
      };
    }

    if (score > CONFIG.rugcheckMaxRiskScore) {
      return {
        safe: false,
        score,
        dangerFlags: [`SCORE_${score}`],
        reason: `RugCheck score ${score} > max ${CONFIG.rugcheckMaxRiskScore}`,
      };
    }

    return {
      safe: true,
      score,
      dangerFlags: [],
      reason: `RugCheck PASS (score=${score})`,
    };
  }

  async checkMint(mint: string): Promise<RugCheckVerdict> {
    if (!CONFIG.rugcheckEnabled) {
      return { safe: true, score: 0, dangerFlags: [], reason: "RugCheck disabled" };
    }

    const cached = this.cache.get(mint);
    if (cached && Date.now() - cached.ts < 300_000) {
      return cached.verdict;
    }

    // Gentle 350ms spacing to stay comfortably below free 3 req/s limit
    const waitMs = Math.max(0, 350 - (Date.now() - this.lastCallTs));
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    this.lastCallTs = Date.now();

    try {
      const res = await fetch(`https://api.rugcheck.xyz/v1/tokens/${mint}/report/summary`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) {
        const verdict: RugCheckVerdict = {
          safe: !CONFIG.rugcheckFailClosed,
          score: 100,
          dangerFlags: [`HTTP_${res.status}`],
          reason: `RugCheck HTTP ${res.status}`,
        };
        return verdict;
      }

      const payload = await res.json();
      const verdict = RugCheckGate.evaluateSummaryPayload(payload);
      this.cache.set(mint, { verdict, ts: Date.now() });
      return verdict;
    } catch (err) {
      return {
        safe: !CONFIG.rugcheckFailClosed,
        score: 100,
        dangerFlags: ["NETWORK_ERROR"],
        reason: `RugCheck fetch error: ${(err as Error).message}`,
      };
    }
  }
}
