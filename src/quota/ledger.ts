import fs from "node:fs";
import path from "node:path";
import { ensureDataDirProtected } from "../config.js";
import { ALL_POOL_IDS, AppConfig, PoolId, QuotaPoolState, QuotaSnapshot } from "../types.js";

export interface PoolLedgerConfig {
  enabled?: boolean;
  unlimited?: boolean;
  dailyLimit: number;
  totalQuotaLimit?: number | null;
  resetHourLocal: number;
  cooldownMinutes: number;
}

export interface LedgerOptions {
  filePath: string;
  aistudio_api?: PoolLedgerConfig;
  bonus_api?: PoolLedgerConfig;
  aistudio: PoolLedgerConfig;
  gemini: PoolLedgerConfig;
  threshold: number;
  nowFn?: () => number;
}

interface PersistedLedger {
  version: 2;
  threshold: number;
  configSnapshot?: {
    threshold: number;
    dailyLimits: Partial<Record<PoolId, number>>;
  };
  aistudio_api: QuotaPoolState;
  bonus_api: QuotaPoolState;
  aistudio: QuotaPoolState;
  gemini: QuotaPoolState;
}

export function computeNextResetIso(resetHourLocal: number, nowMs: number): string {
  const now = new Date(nowMs);
  const next = new Date(now);
  next.setHours(resetHourLocal, 0, 0, 0);
  if (next.getTime() <= nowMs) {
    next.setDate(next.getDate() + 1);
  }
  return next.toISOString();
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  const serialized = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpPath, serialized, "utf8");

  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      sleepSync(15 * (attempt + 1));
    }
  }

  try {
    fs.writeFileSync(filePath, serialized, "utf8");
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
  if (!fs.existsSync(filePath) && lastErr) {
    throw lastErr;
  }
}

export class QuotaLedger {
  private readonly poolCfgs: Record<PoolId, Required<PoolLedgerConfig>>;
  private readonly filePath: string;
  private readonly defaultThreshold: number;
  private readonly nowFn: () => number;
  private state: PersistedLedger;
  private lastLoadedMtimeMs = 0;

  constructor(opts: LedgerOptions) {
    this.filePath = opts.filePath;
    this.defaultThreshold = opts.threshold;
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.poolCfgs = {
      aistudio_api: {
        enabled: opts.aistudio_api?.enabled ?? false,
        unlimited: opts.aistudio_api?.unlimited ?? false,
        dailyLimit: opts.aistudio_api?.dailyLimit ?? 100,
        totalQuotaLimit: opts.aistudio_api?.totalQuotaLimit ?? null,
        resetHourLocal: opts.aistudio_api?.resetHourLocal ?? 0,
        cooldownMinutes: opts.aistudio_api?.cooldownMinutes ?? 60,
      },
      bonus_api: {
        enabled: opts.bonus_api?.enabled ?? false,
        unlimited: opts.bonus_api?.unlimited ?? false,
        dailyLimit: opts.bonus_api?.dailyLimit ?? 200,
        totalQuotaLimit: opts.bonus_api?.totalQuotaLimit ?? null,
        resetHourLocal: opts.bonus_api?.resetHourLocal ?? 0,
        cooldownMinutes: opts.bonus_api?.cooldownMinutes ?? 60,
      },
      aistudio: {
        enabled: opts.aistudio.enabled ?? true,
        unlimited: opts.aistudio.unlimited ?? false,
        dailyLimit: opts.aistudio.dailyLimit,
        totalQuotaLimit: opts.aistudio.totalQuotaLimit ?? null,
        resetHourLocal: opts.aistudio.resetHourLocal,
        cooldownMinutes: opts.aistudio.cooldownMinutes,
      },
      gemini: {
        enabled: opts.gemini.enabled ?? true,
        unlimited: opts.gemini.unlimited ?? false,
        dailyLimit: opts.gemini.dailyLimit,
        totalQuotaLimit: opts.gemini.totalQuotaLimit ?? null,
        resetHourLocal: opts.gemini.resetHourLocal,
        cooldownMinutes: opts.gemini.cooldownMinutes,
      },
    };

    ensureDataDirProtected(path.dirname(opts.filePath));
    this.state = this.loadOrInit();
    this.refreshWindows();
  }

  static fromConfig(config: AppConfig, nowFn?: () => number): QuotaLedger {
    return new QuotaLedger({
      filePath: path.join(config.dataDir, "quota-ledger.json"),
      aistudio_api: {
        ...config.pools.aistudio_api,
        // Require BOTH enabled=true AND at least 1 API key
        enabled: config.pools.aistudio_api.enabled && config.pools.aistudio_api.apiKeys.length > 0,
      },
      bonus_api: {
        ...config.pools.bonus_api,
        enabled: config.pools.bonus_api.enabled && config.pools.bonus_api.apiKeys.length > 0,
      },
      aistudio: config.pools.aistudio,
      gemini: config.pools.gemini,
      threshold: config.handoffThreshold,
      nowFn,
    });
  }

  private createPoolState(pool: PoolId, threshold: number): QuotaPoolState {
    const nowMs = this.nowFn();
    const poolCfg = this.poolCfgs[pool];
    return {
      pool,
      enabled: poolCfg.enabled,
      unlimited: poolCfg.unlimited,
      dailyLimit: poolCfg.dailyLimit,
      used: 0,
      remaining: poolCfg.dailyLimit,
      lifetimeUsed: 0,
      totalQuotaLimit: poolCfg.totalQuotaLimit,
      threshold,
      resetAt: computeNextResetIso(poolCfg.resetHourLocal, nowMs),
      exhaustedUntil: null,
      lastObservedSignal: null,
      updatedAt: new Date(nowMs).toISOString(),
    };
  }

  private mergeLoadedPool(
    pool: PoolId,
    rawPool: Partial<QuotaPoolState> | undefined,
    threshold: number,
    prevConfigSnapshot?: PersistedLedger["configSnapshot"]
  ): QuotaPoolState {
    const base = this.createPoolState(pool, threshold);
    const cfg = this.poolCfgs[pool];
    if (!rawPool) return base;

    const prevCfgDaily = prevConfigSnapshot?.dailyLimits?.[pool];
    const configDailyChanged =
      typeof prevCfgDaily === "number" && prevCfgDaily !== cfg.dailyLimit;

    const prevCfgThreshold = prevConfigSnapshot?.threshold;
    const configThresholdChanged =
      typeof prevCfgThreshold === "number" && prevCfgThreshold !== this.defaultThreshold;

    const used = typeof rawPool.used === "number" ? rawPool.used : 0;
    const dailyLimit = configDailyChanged
      ? cfg.dailyLimit
      : (rawPool.dailyLimit ?? cfg.dailyLimit);
    const remaining = configDailyChanged
      ? Math.max(0, dailyLimit - used)
      : (rawPool.remaining ?? Math.max(0, dailyLimit - used));

    let poolThreshold =
      typeof rawPool.threshold === "number" && rawPool.threshold >= 1
        ? Math.floor(rawPool.threshold)
        : threshold;
    if (configThresholdChanged && poolThreshold === prevCfgThreshold) {
      poolThreshold = this.defaultThreshold;
    }

    return {
      ...base,
      ...rawPool,
      pool,
      enabled: cfg.enabled,
      unlimited: cfg.unlimited,
      dailyLimit,
      used,
      remaining,
      totalQuotaLimit: cfg.totalQuotaLimit,
      lifetimeUsed: typeof rawPool.lifetimeUsed === "number" ? rawPool.lifetimeUsed : 0,
      threshold: poolThreshold,
    };
  }

  private buildConfigSnapshot(): NonNullable<PersistedLedger["configSnapshot"]> {
    return {
      threshold: this.defaultThreshold,
      dailyLimits: {
        aistudio_api: this.poolCfgs.aistudio_api.dailyLimit,
        bonus_api: this.poolCfgs.bonus_api.dailyLimit,
        aistudio: this.poolCfgs.aistudio.dailyLimit,
        gemini: this.poolCfgs.gemini.dailyLimit,
      },
    };
  }

  private readFromDisk(): PersistedLedger | null {
    if (!fs.existsSync(this.filePath)) return null;
    try {
      const stat = fs.statSync(this.filePath);
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Record<string, any>;
      if (parsed.aistudio && parsed.gemini) {
        const prevSnap = parsed.configSnapshot as PersistedLedger["configSnapshot"] | undefined;
        const configThresholdChanged =
          typeof prevSnap?.threshold === "number" && prevSnap.threshold !== this.defaultThreshold;

        const threshold = configThresholdChanged
          ? this.defaultThreshold
          : typeof parsed.threshold === "number" && parsed.threshold >= 1
            ? Math.floor(parsed.threshold)
            : this.defaultThreshold;

        this.lastLoadedMtimeMs = stat.mtimeMs;
        return {
          version: 2,
          threshold,
          configSnapshot: this.buildConfigSnapshot(),
          aistudio_api: this.mergeLoadedPool("aistudio_api", parsed.aistudio_api, threshold, prevSnap),
          bonus_api: this.mergeLoadedPool("bonus_api", parsed.bonus_api, threshold, prevSnap),
          aistudio: this.mergeLoadedPool("aistudio", parsed.aistudio, threshold, prevSnap),
          gemini: this.mergeLoadedPool("gemini", parsed.gemini, threshold, prevSnap),
        };
      }
    } catch {
      // Fall through if corrupted
    }
    return null;
  }

  private loadOrInit(): PersistedLedger {
    const loaded = this.readFromDisk();
    if (loaded) return loaded;

    const fresh: PersistedLedger = {
      version: 2,
      threshold: this.defaultThreshold,
      configSnapshot: this.buildConfigSnapshot(),
      aistudio_api: this.createPoolState("aistudio_api", this.defaultThreshold),
      bonus_api: this.createPoolState("bonus_api", this.defaultThreshold),
      aistudio: this.createPoolState("aistudio", this.defaultThreshold),
      gemini: this.createPoolState("gemini", this.defaultThreshold),
    };
    this.persistState(fresh);
    return fresh;
  }

  private syncIfExternallyModified(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const stat = fs.statSync(this.filePath);
      if (stat.mtimeMs > this.lastLoadedMtimeMs) {
        const reloaded = this.readFromDisk();
        if (reloaded) {
          this.state = reloaded;
        }
      }
    } catch {
      // Ignore transient stat race
    }
  }

  private persistState(target: PersistedLedger = this.state): void {
    atomicWriteJson(this.filePath, target);
    try {
      this.lastLoadedMtimeMs = fs.statSync(this.filePath).mtimeMs;
    } catch {
      // ignore
    }
  }

  private computeEffectiveRemaining(s: QuotaPoolState): number {
    if (s.totalQuotaLimit !== null) {
      const capLeft = Math.max(0, s.totalQuotaLimit - s.lifetimeUsed);
      return Math.min(s.remaining, capLeft);
    }
    return s.remaining;
  }

  private refreshPool(pool: PoolId): boolean {
    const nowMs = this.nowFn();
    const s = this.state[pool];
    let dirty = false;

    const resetMs = Date.parse(s.resetAt);
    if (Number.isNaN(resetMs) || nowMs >= resetMs) {
      s.used = 0;
      s.remaining = s.dailyLimit;
      s.exhaustedUntil = null;
      s.lastObservedSignal = "window_reset";
      s.resetAt = computeNextResetIso(this.poolCfgs[pool].resetHourLocal, nowMs);
      s.updatedAt = new Date(nowMs).toISOString();
      dirty = true;
    }

    if (s.exhaustedUntil) {
      const untilMs = Date.parse(s.exhaustedUntil);
      if (!Number.isNaN(untilMs) && nowMs >= untilMs) {
        s.exhaustedUntil = null;
        if (s.remaining <= 0 && s.used < s.dailyLimit) {
          s.remaining = Math.max(0, s.dailyLimit - s.used);
        }
        s.lastObservedSignal = "cooldown_expired";
        s.updatedAt = new Date(nowMs).toISOString();
        dirty = true;
      }
    }

    return dirty;
  }

  private refreshWindows(): void {
    this.syncIfExternallyModified();
    let dirty = false;
    for (const pool of ALL_POOL_IDS) {
      if (this.refreshPool(pool)) dirty = true;
    }
    if (dirty) {
      this.persistState();
    }
  }

  isEnabled(pool: PoolId): boolean {
    return this.state[pool].enabled;
  }

  isCoolingDown(pool: PoolId): boolean {
    this.refreshWindows();
    const until = this.state[pool].exhaustedUntil;
    if (!until) return false;
    return this.nowFn() < Date.parse(until);
  }

  getRemaining(pool: PoolId): number {
    this.refreshWindows();
    return this.computeEffectiveRemaining(this.state[pool]);
  }

  getThreshold(pool?: PoolId): number {
    this.refreshWindows();
    return pool ? this.state[pool].threshold : this.state.threshold;
  }

  canAcceptThinking(pool: PoolId): boolean {
    this.refreshWindows();
    const s = this.state[pool];
    if (!s.enabled) return false;
    const cooling = s.exhaustedUntil ? this.nowFn() < Date.parse(s.exhaustedUntil) : false;
    if (cooling) return false;
    if (s.unlimited) return true;
    return this.computeEffectiveRemaining(s) >= s.threshold;
  }

  canSummarize(pool: PoolId): boolean {
    this.refreshWindows();
    const s = this.state[pool];
    if (!s.enabled) return false;
    const cooling = s.exhaustedUntil ? this.nowFn() < Date.parse(s.exhaustedUntil) : false;
    if (cooling) return false;
    if (s.unlimited) return true;
    return this.computeEffectiveRemaining(s) >= 1;
  }

  getStatus(): QuotaSnapshot {
    this.refreshWindows();
    const snapshotPool = (p: PoolId): QuotaPoolState => ({
      ...this.state[p],
      remaining: this.computeEffectiveRemaining(this.state[p]),
    });
    return {
      aistudio_api: snapshotPool("aistudio_api"),
      bonus_api: snapshotPool("bonus_api"),
      aistudio: snapshotPool("aistudio"),
      gemini: snapshotPool("gemini"),
      threshold: this.state.threshold,
      timestamp: new Date(this.nowFn()).toISOString(),
    };
  }

  consume(pool: PoolId, amount = 1): QuotaPoolState {
    this.refreshWindows();
    const s = this.state[pool];
    const delta = Math.max(0, Math.floor(amount));
    s.used += delta;
    s.lifetimeUsed += delta;
    if (!s.unlimited) {
      s.remaining = Math.max(0, s.remaining - delta);
    }
    s.lastObservedSignal = `consumed:${delta}`;
    s.updatedAt = new Date(this.nowFn()).toISOString();
    this.persistState();
    return { ...s, remaining: this.computeEffectiveRemaining(s) };
  }

  markTransientFailure(pool: PoolId, reason: string): QuotaPoolState {
    this.refreshWindows();
    const s = this.state[pool];
    s.lastObservedSignal = `transient_error:${reason.slice(0, 180)}`;
    s.updatedAt = new Date(this.nowFn()).toISOString();
    this.persistState();
    return { ...s, remaining: this.computeEffectiveRemaining(s) };
  }

  markExhausted(pool: PoolId, reason: string, cooldownMinutes?: number): QuotaPoolState {
    this.refreshWindows();
    const nowMs = this.nowFn();
    const s = this.state[pool];
    const mins = cooldownMinutes ?? this.poolCfgs[pool].cooldownMinutes;
    s.remaining = 0;
    s.exhaustedUntil = new Date(nowMs + mins * 60_000).toISOString();
    s.lastObservedSignal = `exhausted:${reason.slice(0, 200)}`;
    s.updatedAt = new Date(nowMs).toISOString();
    this.persistState();
    return { ...s, remaining: 0 };
  }

  calibrate(
    pool: PoolId,
    patch: {
      remaining?: number;
      dailyLimit?: number;
      threshold?: number;
      clearCooldown?: boolean;
      resetUsage?: boolean;
      resetLifetime?: boolean;
    }
  ): QuotaPoolState {
    this.refreshWindows();
    const s = this.state[pool];
    if (typeof patch.dailyLimit === "number" && patch.dailyLimit >= 1) {
      s.dailyLimit = Math.floor(patch.dailyLimit);
    }
    if (patch.resetUsage) {
      s.used = 0;
      s.remaining = s.dailyLimit;
      s.exhaustedUntil = null;
    }
    if (patch.resetLifetime) {
      s.lifetimeUsed = 0;
    }
    if (typeof patch.remaining === "number" && patch.remaining >= 0) {
      s.remaining = Math.floor(patch.remaining);
      s.used = Math.max(0, s.dailyLimit - s.remaining);
    }
    if (typeof patch.threshold === "number" && patch.threshold >= 1) {
      s.threshold = Math.floor(patch.threshold);
    }
    if (patch.clearCooldown) {
      s.exhaustedUntil = null;
      // Restore unused daily remaining (matching automatic cooldown expiry) if user didn't pass explicit remaining
      if (patch.remaining === undefined && !patch.resetUsage && s.remaining <= 0) {
        s.remaining = Math.max(0, s.dailyLimit - s.used);
      }
    }
    s.lastObservedSignal = "manual_calibrate";
    s.updatedAt = new Date(this.nowFn()).toISOString();
    this.persistState();
    return { ...s, remaining: this.computeEffectiveRemaining(s) };
  }
}
