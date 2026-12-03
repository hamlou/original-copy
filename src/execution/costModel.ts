import { CONFIG } from "../config.js";
import { DexMarketState, TokenState } from "../types.js";

let cachedSolUsd = 180;
let lastSolUsdFetch = 0;
const mintDecimalsCache = new Map<string, number>();

export async function fetchMintDecimals(mint: string): Promise<number | null> {
  const cached = mintDecimalsCache.get(mint);
  if (cached !== undefined) return cached;
  if (!CONFIG.heliusApiKey) return null;
  try {
    const res = await fetch(`https://mainnet.helius-rpc.com/?api-key=${CONFIG.heliusApiKey}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "decimals",
        method: "getTokenSupply",
        params: [mint],
      }),
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) return null;
    const data: any = await res.json();
    const dec = data?.result?.value?.decimals;
    if (typeof dec === "number" && Number.isInteger(dec) && dec >= 0 && dec <= 18) {
      mintDecimalsCache.set(mint, dec);
      return dec;
    }
    return null;
  } catch {
    return null;
  }
}

export async function getSolUsdPrice(): Promise<number> {
  if (Date.now() - lastSolUsdFetch < 60_000 && cachedSolUsd > 0) return cachedSolUsd;
  try {
    const res = await fetch("https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT", {
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) {
      const data: any = await res.json();
      const px = Number(data?.price);
      if (px > 0) {
        cachedSolUsd = px;
        lastSolUsdFetch = Date.now();
      }
    }
  } catch {}
  return cachedSolUsd;
}

export function getCachedSolUsd(): number {
  return cachedSolUsd;
}

export function curveSpotPriceSol(vSolLamports: number, vTokRaw: number): number {
  if (vTokRaw <= 0) return 0;
  return vSolLamports / 1e9 / vTokRaw;
}

export function simulatePumpBuy(
  vSolLamports: number,
  vTokRaw: number,
  sizeSol: number
): { tokensOut: number; dexFeeSol: number; effectivePriceSol: number } {
  const feeRate = CONFIG.pumpFeePct / 100;
  const dexFeeSol = sizeSol * feeRate;
  const netSolLamports = (sizeSol - dexFeeSol) * 1e9;
  const k = vSolLamports * vTokRaw;
  const newVSol = vSolLamports + netSolLamports;
  const newVTok = k / newVSol;
  const tokensOut = Math.max(0, vTokRaw - newVTok);
  const effectivePriceSol = tokensOut > 0 ? sizeSol / tokensOut : 0;
  return { tokensOut, dexFeeSol, effectivePriceSol };
}

export function simulatePumpSell(
  state: { vSol: number; vTok: number; graduated: boolean },
  tokenAmount: number
): { solOut: number; dexFeeSol: number; effectivePriceSol: number } {
  if (tokenAmount <= 0 || state.vTok <= 0) {
    return { solOut: 0, dexFeeSol: 0, effectivePriceSol: 0 };
  }
  const feeRate = CONFIG.pumpFeePct / 100;
  const grossLamports = state.vSol - (state.vSol * state.vTok) / (state.vTok + tokenAmount);
  const grossSol = Math.max(0, grossLamports / 1e9);
  const dexFeeSol = grossSol * feeRate;
  let solOut = grossSol - dexFeeSol;
  if (state.graduated) {
    solOut *= 1 - CONFIG.gradSellHaircutPct / 100;
  }
  const effectivePriceSol = tokenAmount > 0 ? solOut / tokenAmount : 0;
  return { solOut, dexFeeSol, effectivePriceSol };
}

export function simulateDexBuy(
  sizeSol: number,
  market: DexMarketState,
  solUsd: number,
  jupQuote?: { outAmount: number; priceImpactPct: number } | null
): { tokensOut: number; dexFeeSol: number; effectivePriceSol: number; priceImpactPct: number } {
  const feeRate = CONFIG.dexFeePct / 100;
  const dexFeeSol = sizeSol * feeRate;

  if (jupQuote && jupQuote.outAmount > 0) {
    const hasDecimals = typeof market.decimals === "number" && market.decimals >= 0 && market.decimals <= 18;
    if (hasDecimals) {
      const tokensOut = jupQuote.outAmount / 10 ** market.decimals!;
      const effectivePriceSol = tokensOut > 0 ? sizeSol / tokensOut : 0;
      return { tokensOut, dexFeeSol: 0, effectivePriceSol, priceImpactPct: jupQuote.priceImpactPct };
    }
    const impactFrac = Math.min(0.25, Math.max(0, jupQuote.priceImpactPct / 100));
    const effectiveSpot = market.priceSol * (1 + impactFrac);
    const tokensOut = effectiveSpot > 0 ? sizeSol / effectiveSpot : 0;
    const effectivePriceSol = tokensOut > 0 ? sizeSol / tokensOut : 0;
    return { tokensOut, dexFeeSol: 0, effectivePriceSol, priceImpactPct: jupQuote.priceImpactPct };
  }

  const sizeUsd = sizeSol * solUsd;
  const halfLiqUsd = Math.max(1000, market.liquidityUsd / 2);
  const impactFrac = Math.min(0.25, sizeUsd / (halfLiqUsd + sizeUsd));
  const netSol = sizeSol - dexFeeSol;
  const effectiveSpot = market.priceSol * (1 + impactFrac);
  const tokensOut = effectiveSpot > 0 ? netSol / effectiveSpot : 0;
  const effectivePriceSol = tokensOut > 0 ? sizeSol / tokensOut : 0;
  return { tokensOut, dexFeeSol, effectivePriceSol, priceImpactPct: impactFrac * 100 };
}

export function simulateDexSell(
  tokenAmount: number,
  market: DexMarketState,
  solUsd: number,
  jupQuote?: { outAmount: number; priceImpactPct: number } | null
): { solOut: number; dexFeeSol: number; effectivePriceSol: number } {
  if (tokenAmount <= 0 || market.priceSol <= 0) {
    return { solOut: 0, dexFeeSol: 0, effectivePriceSol: 0 };
  }
  const feeRate = CONFIG.dexFeePct / 100;

  if (jupQuote && jupQuote.outAmount > 0) {
    const solOut = Math.max(0, jupQuote.outAmount / 1e9);
    return { solOut, dexFeeSol: 0, effectivePriceSol: tokenAmount > 0 ? solOut / tokenAmount : 0 };
  }

  const grossSol = tokenAmount * market.priceSol;
  const sizeUsd = grossSol * solUsd;
  const halfLiqUsd = Math.max(1000, market.liquidityUsd / 2);
  const impactFrac = Math.min(0.25, sizeUsd / (halfLiqUsd + sizeUsd));
  const afterImpactSol = grossSol * (1 - impactFrac);
  const dexFeeSol = afterImpactSol * feeRate;
  const solOut = Math.max(0, afterImpactSol - dexFeeSol);
  return { solOut, dexFeeSol, effectivePriceSol: tokenAmount > 0 ? solOut / tokenAmount : 0 };
}

export async function fetchJupiterQuote(
  inputMint: string,
  outputMint: string,
  amountAtomic: number,
  slippageBps = Math.round(CONFIG.slippageTolerancePct * 100)
): Promise<{ outAmount: number; priceImpactPct: number } | null> {
  if (!CONFIG.jupiterApiKey) return null;
  try {
    const url = `https://api.jup.ag/swap/v1/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${Math.floor(
      amountAtomic
    )}&slippageBps=${slippageBps}&restrictIntermediateTokens=true`;
    const res = await fetch(url, {
      headers: { "x-api-key": CONFIG.jupiterApiKey },
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) return null;
    const data: any = await res.json();
    if (!data?.outAmount) return null;
    return {
      outAmount: Number(data.outAmount),
      priceImpactPct: Math.abs(Number(data.priceImpactPct || 0)) * 100,
    };
  } catch {
    return null;
  }
}

export function txNetworkFeeSol(): number {
  return CONFIG.baseFeeSol + CONFIG.priorityFeeSol + CONFIG.jitoTipSol;
}

export function failedTxFeeSol(): number {
  return CONFIG.baseFeeSol + CONFIG.priorityFeeSol;
}

export function getStateAtSlot(
  token: TokenState,
  targetSlot: number
): { vSol: number; vTok: number; realSol: number; graduated: boolean } {
  let bestSlot = -1;
  for (const s of token.slotStates.keys()) {
    if (s <= targetSlot && s > bestSlot) bestSlot = s;
  }
  if (bestSlot !== -1) return token.slotStates.get(bestSlot)!;
  return {
    vSol: token.vSol,
    vTok: token.vTok,
    realSol: token.realSol,
    graduated: token.graduated,
  };
}
