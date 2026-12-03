interface SeriesTracker {
  v: number[];
  c: number[];
  last0: number;
}

export class CurveConsistencyFilter {
  private series = new Map<string, SeriesTracker>();

  accept(mint: string, isBuy: boolean, solAmount: number, vSol: number, ts: number): boolean {
    const exp = (isBuy ? solAmount : -solAmount) * 1e9;
    const s = this.series.get(mint);
    if (!s) {
      this.series.set(mint, { v: [vSol], c: [1], last0: ts });
      return true;
    }

    const fits = (prevVSol: number) =>
      Math.abs(vSol - (prevVSol + exp)) <= 0.02 * Math.abs(exp) + 0.02e9;

    if (fits(s.v[0])) {
      s.v[0] = vSol;
      s.c[0]++;
      s.last0 = ts;
      return true;
    }

    for (let i = 1; i < s.v.length; i++) {
      if (fits(s.v[i])) {
        s.v[i] = vSol;
        s.c[i]++;
        if (ts - s.last0 > 60_000 && s.c[i] >= 5) {
          s.v = [s.v[i]];
          s.c = [1];
          s.last0 = ts;
          return true;
        }
        return false;
      }
    }

    if (s.v.length < 4) {
      s.v.push(vSol);
      s.c.push(1);
    } else {
      s.v[3] = vSol;
      s.c[3] = 1;
    }
    return false;
  }

  prune(maxAgeMs = 3_600_000): void {
    const cutoff = Date.now() - maxAgeMs;
    for (const [mint, s] of this.series.entries()) {
      if (s.last0 < cutoff) this.series.delete(mint);
    }
  }
}
