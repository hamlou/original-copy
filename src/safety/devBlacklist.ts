import fs from "fs";
import path from "path";

export interface DevStats {
  launches: number;
  migrated: number;
  rugs: number;
  lastSeenTs: number;
}

/**
 * Serial Rug-Dev Auto-Blacklist (inspired by Monty's "track bad devs" rule).
 * Automatically flags creators who dump >=90% within 10 minutes on >=2 coins,
 * or launch >=5 coins with 0 graduations.
 */
export class DevBlacklist {
  private devs = new Map<string, DevStats>();
  private ruggedMints = new Set<string>();
  private filePath: string;
  private persistEnabled: boolean;

  constructor(options?: { persist?: boolean }) {
    this.persistEnabled = options?.persist ?? true;
    this.filePath = path.resolve(process.cwd(), "data/dev_blacklist.json");
    if (this.persistEnabled) this.restore();
  }

  recordLaunch(creator: string): void {
    if (!creator) return;
    const d = this.devs.get(creator) || { launches: 0, migrated: 0, rugs: 0, lastSeenTs: Date.now() };
    d.launches++;
    d.lastSeenTs = Date.now();
    this.devs.set(creator, d);
  }

  recordMigration(creator: string): void {
    if (!creator) return;
    const d = this.devs.get(creator) || { launches: 1, migrated: 0, rugs: 0, lastSeenTs: Date.now() };
    d.migrated++;
    d.lastSeenTs = Date.now();
    this.devs.set(creator, d);
  }

  recordQuickDump(creator: string, mint: string): void {
    if (!creator || this.ruggedMints.has(mint)) return;
    this.ruggedMints.add(mint);
    const d = this.devs.get(creator) || { launches: 1, migrated: 0, rugs: 0, lastSeenTs: Date.now() };
    d.rugs++;
    d.lastSeenTs = Date.now();
    this.devs.set(creator, d);
  }

  isBlacklisted(creator: string): boolean {
    if (!creator) return false;
    const d = this.devs.get(creator);
    if (!d) return false;
    if (d.rugs >= 2) return true;
    if (d.launches >= 5 && d.migrated === 0) return true;
    return false;
  }

  getBlacklistedCount(): number {
    let count = 0;
    for (const creator of this.devs.keys()) {
      if (this.isBlacklisted(creator)) count++;
    }
    return count;
  }

  save(): void {
    if (!this.persistEnabled) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const entries = [...this.devs.entries()].filter(([, d]) => d.rugs >= 1 || d.launches >= 3);
      fs.writeFileSync(this.filePath, JSON.stringify(entries, null, 2));
    } catch {}
  }

  private restore(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const entries = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (Array.isArray(entries)) {
        for (const [k, v] of entries) this.devs.set(k, v);
      }
    } catch {}
  }
}
