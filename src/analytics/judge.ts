import { BookState } from "../types.js";

export interface JudgeReport {
  book: string;
  status: "COLLECTING_DATA" | "NO_EDGE" | "PROMISING" | "TRUSTED";
  tradesCount: number;
  uniqueCoins: number;
  winRatePct: number;
  meanRetPerCoinPct: number;
  ci95LowPct: number;
  ci95HighPct: number;
  randomMeanRetPct: number;
  edgeVsRandomPct: number;
  totalNetPnlSol: number;
  totalFeesSol: number;
  projected1000Usd: number;
  summary: string;
}

export function evaluateBook(targetBook: BookState, randomBook: BookState): JudgeReport {
  const coinReturns = groupByCoin(targetBook);
  const randReturns = groupByCoin(randomBook);

  const n = coinReturns.length;
  const mean = n > 0 ? avg(coinReturns) : 0;
  const randMean = randReturns.length > 0 ? avg(randReturns) : 0;
  const edge = mean - randMean;

  const [ciLow, ciHigh] = bootstrapCI(coinReturns, 500);
  const wins = targetBook.closedTrades.filter((t) => t.netPnlSol > 0).length;
  const winRatePct =
    targetBook.closedTrades.length > 0 ? (wins / targetBook.closedTrades.length) * 100 : 0;
  const totalNetPnlSol = targetBook.closedTrades.reduce((s, t) => s + t.netPnlSol, 0);

  const openCostBasisSol = targetBook.openPositions.reduce((sum, p) => sum + p.sizeSol, 0);
  const equity = targetBook.cashSol + targetBook.ataLockedSol + openCostBasisSol;
  const roiPct = ((equity - targetBook.initialSol) / targetBook.initialSol) * 100;
  const projected1000Usd = Math.round(1000 * (1 + roiPct / 100));

  let status: JudgeReport["status"] = "COLLECTING_DATA";
  let summary = `Need 30 unique coins (${n}/30).`;

  if (n >= 30) {
    if (mean >= 2.0 && ciLow > 0 && edge > 2.0) {
      status = "TRUSTED";
      summary = `PASS: +${mean.toFixed(2)}%/coin (95% CI [${ciLow.toFixed(1)}%, ${ciHigh.toFixed(1)}%]), beats random by +${edge.toFixed(2)}%. Ready for tiny ($20-$50) live test.`;
    } else if (mean > 0 && edge > 0) {
      status = "PROMISING";
      summary = `Positive (+${mean.toFixed(2)}%/coin), CI still crosses 0 or edge < 2%. Keep collecting.`;
    } else {
      status = "NO_EDGE";
      summary = `No edge after real fees (${mean.toFixed(2)}%/coin vs random ${randMean.toFixed(2)}%). Do NOT deploy real SOL.`;
    }
  }

  return {
    book: targetBook.name,
    status,
    tradesCount: targetBook.closedTrades.length,
    uniqueCoins: n,
    winRatePct,
    meanRetPerCoinPct: mean,
    ci95LowPct: ciLow,
    ci95HighPct: ciHigh,
    randomMeanRetPct: randMean,
    edgeVsRandomPct: edge,
    totalNetPnlSol,
    totalFeesSol: targetBook.totalFeesSol,
    projected1000Usd,
    summary,
  };
}

export function evaluateAllBooks(
  pumpBook: BookState,
  dexBook: BookState,
  confluenceBook: BookState,
  randomBook: BookState
): { pump: JudgeReport; dex: JudgeReport; confluence: JudgeReport } {
  return {
    pump: evaluateBook(pumpBook, randomBook),
    dex: evaluateBook(dexBook, randomBook),
    confluence: evaluateBook(confluenceBook, randomBook),
  };
}

function groupByCoin(book: BookState): number[] {
  const byMint = new Map<string, number[]>();
  for (const t of book.closedTrades) {
    const arr = byMint.get(t.mint) || [];
    arr.push(t.netRetPct);
    byMint.set(t.mint, arr);
  }
  return [...byMint.values()].map((arr) => avg(arr));
}

function avg(arr: number[]): number {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
}

function bootstrapCI(values: number[], rounds: number): [number, number] {
  if (values.length < 5) return [0, 0];
  const means: number[] = [];
  for (let r = 0; r < rounds; r++) {
    let sum = 0;
    for (let i = 0; i < values.length; i++) {
      sum += values[Math.floor(Math.random() * values.length)];
    }
    means.push(sum / values.length);
  }
  means.sort((a, b) => a - b);
  return [means[Math.floor(rounds * 0.025)], means[Math.floor(rounds * 0.975)]];
}
