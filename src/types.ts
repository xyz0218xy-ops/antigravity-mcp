export const ALL_POOL_IDS = ["aistudio_api", "bonus_api", "aistudio", "gemini"] as const;

export type PoolId = (typeof ALL_POOL_IDS)[number];

export type ApiProtocol = "gemini" | "openai";

export type TransportId =
  | "aistudio_api"
  | "bonus_api_gemini"
  | "bonus_api_openai"
  | "aistudio_web"
  | "gemini_app"
  | "gemini_web"
  | "antigravity";

export interface QuotaPoolState {
  pool: PoolId;
  enabled: boolean;
  unlimited?: boolean;
  dailyLimit: number;
  used: number;
  remaining: number;
  lifetimeUsed: number;
  totalQuotaLimit: number | null;
  threshold: number;
  resetAt: string;
  exhaustedUntil: string | null;
  lastObservedSignal: string | null;
  updatedAt: string;
}

export interface QuotaSnapshot {
  aistudio_api: QuotaPoolState;
  bonus_api: QuotaPoolState;
  aistudio: QuotaPoolState;
  gemini: QuotaPoolState;
  threshold: number;
  timestamp: string;
}

export interface HandoffEntry {
  timestamp: string;
  fromPool: PoolId | "none";
  toPool: PoolId | "antigravity";
  transport: TransportId;
  reason: string;
  remainingAfter: number;
}

export interface HandoffPacket {
  sessionId: string;
  originalTask: string;
  summary: string;
  completedPoints: string[];
  openQuestions: string[];
  nextStep: string;
  accumulatedDraft: string;
  sourcePool: PoolId;
  createdAt: string;
}

export interface SessionTurn {
  turnIndex: number;
  timestamp: string;
  task: string;
  pool: PoolId;
  transport: TransportId;
  response: string;
}

export interface SessionRecord {
  sessionId: string;
  workspace?: string;
  originalTask: string;
  createdAt: string;
  updatedAt: string;
  lastPool: PoolId | null;
  lastTransport: TransportId | null;
  status: "active" | "completed" | "fallback_to_antigravity" | "auth_required";
  accumulatedThinking: string;
  handoffPacket: HandoffPacket | null;
  history: HandoffEntry[];
  turns?: SessionTurn[];
  poolUrls?: Partial<Record<PoolId, string>>;
}

export interface ThinkRequest {
  task: string;
  context?: string;
  sessionId?: string;
  workspace?: string;
  chatUrl?: string;
  preferredPool?: PoolId;
  forceHandoff?: boolean;
}

export interface ThinkResult {
  status: "completed" | "fallback_to_antigravity" | "auth_required";
  sessionId: string;
  activePool: PoolId | "antigravity";
  transportUsed: TransportId;
  uiState?: AppliedUiState;
  latestThinking: string;
  thinkingOutput: string;
  handoffPacket: HandoffPacket | null;
  handoffHistory: HandoffEntry[];
  quota: QuotaSnapshot;
  instructionForAntigravity: string;
}

export type GeminiMode = "task" | "chat" | "auto";

export interface GeminiUiOptions {
  mode: GeminiMode;
  preferredModel: string;
  reasoningEffort: string;
}

export interface AppliedUiState {
  requestedMode?: GeminiMode;
  modeApplied?: boolean;
  requestedModel?: string;
  modelApplied?: boolean;
  requestedEffort?: string;
  effortApplied?: boolean;
  note?: string;
}

export interface ProviderThinkResult {
  text: string;
  transport: TransportId;
  needsContinue: boolean;
  partialResponse?: boolean;
  uiState?: AppliedUiState;
  chatUrl?: string;
}

export class PoolQuotaExhaustedError extends Error {
  public readonly pool: PoolId;
  public readonly partialText: string;

  constructor(pool: PoolId, message: string, partialText = "") {
    super(message);
    this.name = "PoolQuotaExhaustedError";
    this.pool = pool;
    this.partialText = partialText;
  }
}

export class PoolAuthRequiredError extends Error {
  public readonly pool: PoolId;
  public readonly url: string;

  constructor(pool: PoolId, url: string, message?: string) {
    super(
      message ??
        `Pool "${pool}" requires manual login/credentials (${url}). Run pool_browser_login (for web pools) or check apiKeys in config.json.`
    );
    this.name = "PoolAuthRequiredError";
    this.pool = pool;
    this.url = url;
  }
}

export class PoolTransientError extends Error {
  public readonly pool: PoolId;

  constructor(pool: PoolId, message: string) {
    super(message);
    this.name = "PoolTransientError";
    this.pool = pool;
  }
}

export interface SelectorConfig {
  input: string[];
  submit: string[];
  stopIndicator: string[];
  responseTurn: string[];
  quotaErrorKeywords: string[];
}

export interface ApiPoolConfig {
  enabled: boolean;
  protocol: ApiProtocol;
  apiKeys: string[];
  model: string;
  baseUrl: string;
  dailyLimit: number;
  totalQuotaLimit: number | null;
  resetHourLocal: number;
  cooldownMinutes: number;
}

export interface AppConfig {
  projectRoot: string;
  dataDir: string;
  priority: PoolId[];
  handoffThreshold: number;
  maxHandoffs: number;
  pools: {
    aistudio_api: ApiPoolConfig;
    bonus_api: ApiPoolConfig;
    aistudio: {
      enabled: boolean;
      unlimited?: boolean;
      dailyLimit: number;
      resetHourLocal: number;
      cooldownMinutes: number;
      url: string;
    };
    gemini: {
      enabled: boolean;
      unlimited?: boolean;
      dailyLimit: number;
      resetHourLocal: number;
      cooldownMinutes: number;
      url: string;
      mode: GeminiMode;
      preferredModel: string;
      reasoningEffort: string;
      preferDesktopApp: boolean;
      appWindowMode: boolean;
      appCdpPort: number;
      appShortcutPath: string;
      appExecutablePath: string;
    };
  };
  browser: {
    executablePath: string;
    userDataDir: string;
    headless: boolean;
    responseTimeoutMs: number;
    stabilityMs: number;
  };
  selectors: {
    aiStudio: SelectorConfig;
    gemini: SelectorConfig;
  };
}
