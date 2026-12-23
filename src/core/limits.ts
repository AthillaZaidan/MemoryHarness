import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const REFRESH_AFTER_MS = 600_000;
const FIRST_WARNING = 0.8;
const LAST_WARNING = 0.95;
const NEARLY_USED_UP = 0.9;
const HAS_ROOM = 0.7;

export interface LimitWindow {
  name: string;
  used: number;
  resetsAt?: number;
  model?: string;
}

interface AccountLimits {
  checkedAt: number;
  windows: readonly LimitWindow[];
}

export type LimitSource = () => Promise<readonly LimitWindow[]>;

export interface LimitBookOptions {
  filePath?: string;
  sources?: Readonly<Record<string, LimitSource>>;
  now?: () => number;
}

export interface LimitWarning {
  window: LimitWindow;
  isLast: boolean;
}

const accountOf = (lane: string): string => lane.split(":", 1)[0]!;

const isWindow = (value: unknown): value is LimitWindow => {
  const { name, used, resetsAt } = (value ?? {}) as Partial<LimitWindow>;
  return typeof name === "string" && Number.isFinite(used) && (resetsAt === undefined || Number.isFinite(resetsAt));
};

function describeWait(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `${Math.round(hours / 24)} days`;
  return hours > 0 ? `${hours}h ${String(minutes % 60).padStart(2, "0")}m` : `${minutes}m`;
}

export const percentLeft = ({ used }: LimitWindow): number => Math.round(Math.min(1, Math.max(0, 1 - used)) * 100);

export function describeReset({ resetsAt }: LimitWindow, now: number): string {
  return resetsAt === undefined ? "" : `resets in ${describeWait(resetsAt - now)}`;
}

export function describeLimit(window: LimitWindow, now: number): string {
  const reset = describeReset(window, now);
  return `${percentLeft(window)}% of its ${window.name.replace("5 hours", "5-hour").replace("week", "weekly")} limit left${reset && ` (${reset})`}`;
}

export class LimitBook {
  private readonly options: LimitBookOptions;
  private readonly accounts = new Map<string, AccountLimits>();
  private readonly warned = new Set<string>();
  private readonly refreshing = new Map<string, Promise<void>>();

  constructor(options: LimitBookOptions = {}) {
    this.options = options;
    this.load();
  }

  record(lane: string, windows: readonly LimitWindow[]): void {
    if (windows.length === 0) return;
    this.accounts.set(accountOf(lane), { checkedAt: this.now(), windows });
    this.save();
  }

  windowsOf(lane: string): readonly LimitWindow[] {
    const now = this.now();
    return (this.accounts.get(accountOf(lane))?.windows ?? []).filter(
      ({ resetsAt }) => resetsAt === undefined || resetsAt > now,
    );
  }

  tightest(lane: string, modelId = lane): LimitWindow | undefined {
    return this.windowsOf(lane)
      .filter(({ model }) => model === undefined || modelId.includes(model))
      .toSorted((left, right) => right.used - left.used)[0];
  }

  takeWarning(lane: string, modelId: string): LimitWarning | undefined {
    const window = this.tightest(lane, modelId);
    if (!window || window.used < FIRST_WARNING) return undefined;
    const isLast = window.used >= LAST_WARNING;
    const key = [accountOf(lane), window.name, window.resetsAt, isLast].join(" ");
    if (this.warned.has(key)) return undefined;
    this.warned.add(key);
    return { window, isLast };
  }

  findRoomier(lane: string, modelId: string, others: readonly string[]): string | undefined {
    const own = this.tightest(lane, modelId);
    if (!own || own.used < NEARLY_USED_UP) return undefined;
    return others
      .flatMap((other) => {
        const used = this.tightest(other)?.used;
        return used !== undefined && used <= HAS_ROOM ? [{ other, used }] : [];
      })
      .toSorted((left, right) => left.used - right.used)[0]?.other;
  }

  async refresh(lanes: readonly string[]): Promise<void> {
    await Promise.all([...new Set(lanes.map(accountOf))].map((account) => this.refreshAccount(account)));
  }

  private refreshAccount(account: string): Promise<void> {
    const source = this.options.sources?.[account];
    const checkedAt = this.accounts.get(account)?.checkedAt ?? 0;
    if (!source || this.now() - checkedAt < REFRESH_AFTER_MS) return Promise.resolve();
    const running =
      this.refreshing.get(account) ??
      source()
        .then((windows) => this.record(account, windows))
        .catch(() => undefined)
        .finally(() => this.refreshing.delete(account));
    this.refreshing.set(account, running);
    return running;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private load(): void {
    const { filePath } = this.options;
    if (!filePath) return;
    try {
      const saved = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, Partial<AccountLimits>>;
      for (const [account, { checkedAt, windows }] of Object.entries(saved)) {
        if (!Array.isArray(windows) || !Number.isFinite(checkedAt)) continue;
        this.accounts.set(account, { checkedAt: checkedAt!, windows: windows.filter(isWindow) });
      }
    } catch {
      this.accounts.clear();
    }
  }

  private save(): void {
    const { filePath } = this.options;
    if (!filePath) return;
    try {
      mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const draft = `${filePath}.${process.pid}`;
      writeFileSync(draft, JSON.stringify(Object.fromEntries(this.accounts)), { mode: 0o600 });
      renameSync(draft, filePath);
    } catch {
      return;
    }
  }
}
