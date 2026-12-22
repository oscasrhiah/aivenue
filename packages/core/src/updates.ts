import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeAtomic } from './sharedFile';
import type { HostInfo, UpdateInfo } from './types';

const LATEST = 'https://api.github.com/repos/oscasrhiah/aivenue/releases/latest';
/** The release page (GitHub leads it to the latest one). Fixed: no address from an answer is ever opened. */
const PAGE = 'https://github.com/oscasrhiah/aivenue/releases/latest';
const DAY_MS = 24 * 3600_000;
/** A release's files are uploaded within this time after they are built; uploaded later, they are of another build. */
const UPLOAD_MS = 2 * 3600_000;

/** What update.json keeps: when GitHub was asked, and the release it named. The app and VS Code share it; each compares it with its own version and build. */
interface Kept {
  askedAt: number;
  version: string;
  files: { name: string; at: number }[];
}

const NUMBER = /^v?(\d+)\.(\d+)\.(\d+)$/;
const parts = (v: string) => NUMBER.exec(v)?.slice(1).map(Number);

/** When a build was made, from its id ("9432555-202611210950", UTC). Undefined for one that is no release ("dev", "local-…"). */
function madeAt(build: string): number | undefined {
  const m = /^[0-9a-f]{7,40}-(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)$/.exec(build);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : undefined;
}

/**
 * Whether a newer Aivenue is out: asks GitHub for the latest release of its own repository, once a day at most, shortly
 * after the start and while it stays open. Nothing is downloaded, and whatever goes wrong is silent.
 */
export class UpdateCheck {
  private file: string;
  private made: number | undefined;
  private told: string;
  private timers: NodeJS.Timeout[] = [];

  /** `ask`: the request, for tests. */
  constructor(private o: { dataDir: string; host: HostInfo['host']; version: string; build: string; platform?: NodeJS.Platform; on: () => boolean; tell: (u: UpdateInfo | null) => void; ask?: () => Promise<Pick<Response, 'ok' | 'json'>>; afterMs?: number }) {
    this.file = path.join(o.dataDir, 'update.json');
    // (Not a hub without a shell: the page in a browser, the acceptance checks.)
    this.made = o.host === 'browser' ? undefined : parts(o.version) && madeAt(o.build);
    this.told = JSON.stringify(this.newer());
    if (this.made) this.timers = [setTimeout(() => void this.look(), o.afterMs ?? 5000), setInterval(() => void this.look(), 3600_000)];
    for (const t of this.timers) t.unref();
  }

  close(): void {
    for (const t of this.timers) clearInterval(t);
  }

  private kept(): Kept {
    let v: Partial<Kept> | undefined;
    try {
      v = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      // never asked
    }
    return { askedAt: Number(v?.askedAt) || 0, version: String(v?.version ?? ''), files: Array.isArray(v?.files) ? v.files.filter(Boolean) : [] };
  }

  private keep(k: Kept): boolean {
    try {
      writeAtomic(this.file, JSON.stringify(k));
      return true;
    } catch {
      return false;
    }
  }

  /** What is newer than this Aivenue, as far as GitHub's last answer says. */
  newer(): UpdateInfo | null {
    if (!this.made || !this.o.on()) return null;
    const { version, files } = this.kept();
    const [theirs, mine] = [parts(version), parts(this.o.version)!];
    if (!theirs) return null;
    const i = theirs.findIndex((n, k) => n !== mine[k]);
    if (i >= 0) return theirs[i] > mine[i] ? { version, url: PAGE } : null;
    // The same version built again. Only by the file for this shell and system: another one can be added days later.
    const own = this.o.host === 'vscode' ? /\.vsix$/ : (this.o.platform ?? process.platform) === 'win32' ? /\.exe$/ : /linux.*\.tar\.gz$/;
    return files.some((f) => own.test(f.name) && f.at > this.made! + UPLOAD_MS) ? { version, rebuilt: true, url: PAGE } : null;
  }

  /** Ask GitHub if it is time to, and say what changed. */
  async look(): Promise<void> {
    const kept = this.kept();
    const asked = { ...kept, askedAt: Date.now() };
    // (The time is written before asking: the app and VS Code may be starting side by side.)
    if (this.made && this.o.on() && Math.abs(asked.askedAt - kept.askedAt) >= DAY_MS && this.keep(asked)) {
      try {
        const res = await (this.o.ask?.() ?? fetch(LATEST, { headers: { 'user-agent': 'Aivenue' }, signal: AbortSignal.timeout(10_000) }));
        const r = res.ok ? ((await res.json()) as { tag_name?: string; draft?: boolean; prerelease?: boolean; assets?: { name?: string; updated_at?: string }[] }) : undefined;
        if (r && !r.draft && !r.prerelease && parts(String(r.tag_name))) this.keep({ ...asked, version: String(r.tag_name).replace(/^v/, ''), files: (r.assets ?? []).map((a) => ({ name: String(a.name), at: Date.parse(String(a.updated_at)) })) });
      } catch {
        // GitHub could not be reached: tried again within the hour
        this.keep(kept);
      }
    }
    const now = this.newer();
    if (JSON.stringify(now) === this.told) return;
    this.told = JSON.stringify(now);
    this.o.tell(now);
  }
}
