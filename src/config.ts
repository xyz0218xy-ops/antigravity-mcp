import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "./logger.js";
import { ALL_POOL_IDS, ApiProtocol, AppConfig, GeminiMode, PoolId, SelectorConfig } from "./types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function resolveProjectRoot(): string {
  const parent = path.resolve(__dirname, "..");
  if (fs.existsSync(path.join(parent, "package.json"))) {
    return parent;
  }
  const grandParent = path.resolve(__dirname, "..", "..");
  if (fs.existsSync(path.join(grandParent, "package.json"))) {
    return grandParent;
  }
  return parent;
}

export function expandEnvPath(rawPath: string): string {
  if (!rawPath) return "";
  let expanded = rawPath.trim();
  if (expanded.startsWith("~/") || expanded.startsWith("~\\") || expanded === "~") {
    expanded = path.join(os.homedir(), expanded.slice(1));
  }
  expanded = expanded.replace(/%([^%]+)%/g, (_, name: string) => process.env[name] ?? "");
  expanded = expanded.replace(/\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, b1, b2) => {
    const key = (b1 ?? b2) as string;
    return process.env[key] ?? "";
  });
  return expanded;
}

export function ensureDataDirProtected(dataDir: string): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const guardIgnore = path.join(dataDir, ".gitignore");
    if (!fs.existsSync(guardIgnore)) {
      fs.writeFileSync(
        guardIgnore,
        "# Auto-generated guard: never commit browser cookies or runtime session data\n*\n!.gitignore\n",
        "utf8"
      );
    }
  } catch {
    // Non-fatal if read-only test dir
  }
}

function parseEnvKeyList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(/[,;\s]+/)
    .map((k) => k.trim())
    .filter(Boolean);
}

function normalizeStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.map((v) => String(v).trim()).filter(Boolean);
}

function isValidPoolId(val: unknown): val is PoolId {
  return typeof val === "string" && (ALL_POOL_IDS as readonly string[]).includes(val);
}

function defaultSelectors(): AppConfig["selectors"] {
  return {
    aiStudio: {
      input: [
        "textarea[aria-label*='prompt' i]",
        "textarea[placeholder*='Type something' i]",
        "textarea[placeholder*='Start typing' i]",
        "ms-autosize-textarea textarea",
        "ms-prompt-box textarea",
        "div[contenteditable='true'][role='textbox']",
        "textarea",
      ],
      submit: [
        "button[aria-label='Run']",
        "button[aria-label*='Run prompt' i]",
        "run-button button",
        "button.run-button",
        "button[type='submit']",
      ],
      stopIndicator: [
        "button[aria-label*='Stop' i]",
        "button:has-text('Stop')",
        "mat-progress-bar",
        "[aria-busy='true']",
      ],
      responseTurn: [
        "ms-chat-turn:has(.model-prompt-container)",
        "ms-chat-turn[data-turn-role='Model']",
        "ms-chat-turn[data-turn-role='model']",
        ".chat-turn-container.model",
        "[data-message-author-role='model']",
      ],
      quotaErrorKeywords: [
        "quota exceeded",
        "rate limit exceeded",
        "you've reached your rate limit",
        "you have reached your rate limit",
        "resource has been exhausted",
        "resource_exhausted",
        "too many requests",
        "free quota",
        "已达到速率限制",
        "配额已用尽",
        "超出配额",
        "已达上限",
        "请求过于频繁",
      ],
    },
    gemini: {
      input: [
        "div.ql-editor[contenteditable='true']",
        "rich-textarea div[contenteditable='true']",
        "div[contenteditable='true'][role='textbox']",
        "textarea[aria-label*='prompt' i]",
        "textarea",
      ],
      submit: [
        "gem-icon-button.send-button button",
        "input-area-v2 button[aria-label='发送']",
        "input-area-v2 button[aria-label*='Send message' i]",
        "button[aria-label='发送']",
        "button[aria-label*='Send message' i]",
        "button.send-button",
        "button[type='submit']",
      ],
      stopIndicator: [
        "button[aria-label*='Stop response' i]",
        "button[aria-label*='停止生成' i]",
        "button[aria-label*='Stop' i]",
        ".loading-indicator",
        "[aria-busy='true']",
      ],
      responseTurn: [
        "model-response",
        "message-content.model-response-text",
        "[data-message-author-role='model']",
        ".model-response-text",
      ],
      quotaErrorKeywords: [
        "reached your limit",
        "reached your usage limit",
        "you've reached your",
        "you’ve reached your",
        "limit for gemini",
        "try again later",
        "too many requests",
        "已达到使用上限",
        "已达使用上限",
        "使用次数已达上限",
        "已达到上限",
        "请求过于频繁",
      ],
    },
  };
}

export function detectBrowserExecutable(): string {
  if (process.env.GEMINI_POOL_BROWSER_PATH && fs.existsSync(process.env.GEMINI_POOL_BROWSER_PATH)) {
    return process.env.GEMINI_POOL_BROWSER_PATH;
  }

  const candidates: string[] = [];
  if (process.platform === "win32") {
    const pf = process.env.ProgramFiles ?? "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const localAppData = process.env.LocalAppData ?? path.join(os.homedir(), "AppData", "Local");
    candidates.push(
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      path.join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")
    );
  } else if (process.platform === "darwin") {
    const homeApps = path.join(os.homedir(), "Applications");
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      path.join(homeApps, "Google Chrome.app/Contents/MacOS/Google Chrome"),
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Chromium.app/Contents/MacOS/Chromium"
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable",
      "/usr/bin/brave-browser",
      "/snap/bin/chromium"
    );
    for (const bin of [
      "google-chrome",
      "google-chrome-stable",
      "chromium",
      "chromium-browser",
      "microsoft-edge",
    ]) {
      try {
        const found = execFileSync("which", [bin], { encoding: "utf8", timeout: 1500 }).trim();
        if (found) candidates.push(found);
      } catch {
        // ignore
      }
    }
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "";
}

function clampInt(val: unknown, fallback: number, min: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.floor(val));
}

function mergeSelector(base: SelectorConfig, override?: Partial<SelectorConfig>): SelectorConfig {
  return {
    input: override?.input?.length ? override.input : base.input,
    submit: override?.submit?.length ? override.submit : base.submit,
    stopIndicator: override?.stopIndicator?.length ? override.stopIndicator : base.stopIndicator,
    responseTurn: override?.responseTurn?.length ? override.responseTurn : base.responseTurn,
    quotaErrorKeywords: override?.quotaErrorKeywords?.length
      ? override.quotaErrorKeywords
      : base.quotaErrorKeywords,
  };
}

export function createDefaultConfig(projectRoot = resolveProjectRoot()): AppConfig {
  const selectors = defaultSelectors();
  const dataDir = process.env.GEMINI_POOL_DATA_DIR
    ? path.resolve(expandEnvPath(process.env.GEMINI_POOL_DATA_DIR))
    : path.join(projectRoot, "data");

  return {
    projectRoot,
    dataDir,
    // Default chain: Gemini (Task mode) first; AI Studio Web & API pools are opt-in (disabled by default).
    priority: ["aistudio_api", "bonus_api", "gemini", "aistudio"],
    handoffThreshold: 10,
    maxHandoffs: 4,
    pools: {
      aistudio_api: {
        enabled: false,
        protocol: "gemini",
        apiKeys: [],
        model: "gemini-2.5-pro",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        dailyLimit: 100,
        totalQuotaLimit: null,
        resetHourLocal: 0,
        cooldownMinutes: 60,
      },
      bonus_api: {
        enabled: false,
        protocol: "gemini",
        apiKeys: [],
        model: "gemini-2.5-pro",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        dailyLimit: 200,
        totalQuotaLimit: null,
        resetHourLocal: 0,
        cooldownMinutes: 60,
      },
      aistudio: {
        enabled: false,
        unlimited: true,
        dailyLimit: 100,
        resetHourLocal: 0,
        cooldownMinutes: 60,
        url: "https://aistudio.google.com/prompts/new_chat",
      },
      gemini: {
        enabled: true,
        unlimited: true,
        dailyLimit: 50,
        resetHourLocal: 0,
        cooldownMinutes: 60,
        url: "https://gemini.google.com/app",
        mode: "task",
        preferredModel: "Gemini 4 Neon",
        reasoningEffort: "High",
        preferDesktopApp: true,
        appWindowMode: true,
        appCdpPort: 9229,
        appShortcutPath: "",
        appExecutablePath: "",
      },
    },
    browser: {
      executablePath: detectBrowserExecutable(),
      userDataDir: path.join(dataDir, "browser-profile"),
      headless: process.env.GEMINI_POOL_HEADLESS === "1",
      responseTimeoutMs: 140_000,
      stabilityMs: 2500,
    },
    selectors,
  };
}

export function loadConfig(configPathOverride?: string): AppConfig {
  const projectRoot = resolveProjectRoot();
  const defaults = createDefaultConfig(projectRoot);
  const envConfigPath = process.env.GEMINI_POOL_CONFIG
    ? path.resolve(expandEnvPath(process.env.GEMINI_POOL_CONFIG))
    : undefined;
  const configPath = configPathOverride ?? envConfigPath ?? path.join(projectRoot, "config.json");

  let raw: Record<string, any> = {};
  if (fs.existsSync(configPath)) {
    try {
      raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, any>;
    } catch (err) {
      logger.warn("Failed to parse config.json, falling back to defaults", {
        configPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    try {
      const examplePath = path.join(projectRoot, "config.example.json");
      if (fs.existsSync(examplePath)) {
        fs.copyFileSync(examplePath, configPath);
        raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, any>;
      } else {
        fs.writeFileSync(configPath, JSON.stringify(defaults, null, 2), "utf8");
      }
      logger.info("Initialized config.json from template", { configPath });
    } catch (err) {
      logger.warn("Could not write initial config.json", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const resolveRel = (p: string | undefined, fallback: string): string => {
    if (!p || !p.trim()) return fallback;
    const expanded = expandEnvPath(p);
    return path.isAbsolute(expanded) ? expanded : path.resolve(projectRoot, expanded);
  };

  const priorityRaw = Array.isArray(raw.priority) ? raw.priority.filter(isValidPoolId) : [];
  const priority: PoolId[] = priorityRaw.length > 0 ? priorityRaw : defaults.priority;

  const dataDir = process.env.GEMINI_POOL_DATA_DIR
    ? path.resolve(expandEnvPath(process.env.GEMINI_POOL_DATA_DIR))
    : resolveRel(raw.dataDir, defaults.dataDir);
  ensureDataDirProtected(dataDir);

  const execPath = raw.browser?.executablePath
    ? expandEnvPath(String(raw.browser.executablePath))
    : defaults.browser.executablePath;

  const headless =
    process.env.GEMINI_POOL_HEADLESS !== undefined
      ? process.env.GEMINI_POOL_HEADLESS === "1" || process.env.GEMINI_POOL_HEADLESS === "true"
      : (raw.browser?.headless ?? defaults.browser.headless);

  // Explicit opt-in safeguard: API pools ONLY activate when enabled=true in config.json
  // OR explicit GEMINI_POOL_ENABLE_FREE_API=1 / GEMINI_POOL_ENABLE_BONUS_API=1 is set.
  // Random ambient GEMINI_API_KEY env vars will NEVER accidentally enable API calls!
  const freeApiEnabled =
    process.env.GEMINI_POOL_ENABLE_FREE_API === "1"
      ? true
      : Boolean(raw.pools?.aistudio_api?.enabled ?? false);
  const freeApiKeys = [
    ...normalizeStringArray(raw.pools?.aistudio_api?.apiKeys),
    ...parseEnvKeyList(process.env.GEMINI_POOL_FREE_API_KEYS),
  ];

  const bonusApiEnabled =
    process.env.GEMINI_POOL_ENABLE_BONUS_API === "1"
      ? true
      : Boolean(raw.pools?.bonus_api?.enabled ?? false);
  const bonusApiKeys = [
    ...normalizeStringArray(raw.pools?.bonus_api?.apiKeys),
    ...parseEnvKeyList(process.env.GEMINI_POOL_BONUS_API_KEYS),
  ];
  const bonusProtocol: ApiProtocol =
    raw.pools?.bonus_api?.protocol === "openai" ? "openai" : "gemini";
  const rawTotalLimit = raw.pools?.bonus_api?.totalQuotaLimit;
  const bonusTotalLimit =
    typeof rawTotalLimit === "number" && rawTotalLimit >= 1 ? Math.floor(rawTotalLimit) : null;

  return {
    projectRoot,
    dataDir,
    priority,
    handoffThreshold:
      typeof raw.handoffThreshold === "number" && raw.handoffThreshold >= 1
        ? Math.floor(raw.handoffThreshold)
        : defaults.handoffThreshold,
    maxHandoffs:
      typeof raw.maxHandoffs === "number" && raw.maxHandoffs >= 1
        ? Math.floor(raw.maxHandoffs)
        : defaults.maxHandoffs,
    pools: {
      aistudio_api: {
        enabled: freeApiEnabled,
        protocol: "gemini",
        apiKeys: Array.from(new Set(freeApiKeys)),
        model: raw.pools?.aistudio_api?.model ?? defaults.pools.aistudio_api.model,
        baseUrl: raw.pools?.aistudio_api?.baseUrl ?? defaults.pools.aistudio_api.baseUrl,
        dailyLimit: clampInt(raw.pools?.aistudio_api?.dailyLimit, defaults.pools.aistudio_api.dailyLimit, 1),
        totalQuotaLimit: null,
        resetHourLocal: clampInt(raw.pools?.aistudio_api?.resetHourLocal, defaults.pools.aistudio_api.resetHourLocal, 0) % 24,
        cooldownMinutes: clampInt(raw.pools?.aistudio_api?.cooldownMinutes, defaults.pools.aistudio_api.cooldownMinutes, 1),
      },
      bonus_api: {
        enabled: bonusApiEnabled,
        protocol: bonusProtocol,
        apiKeys: Array.from(new Set(bonusApiKeys)),
        model: raw.pools?.bonus_api?.model ?? defaults.pools.bonus_api.model,
        baseUrl: raw.pools?.bonus_api?.baseUrl ?? defaults.pools.bonus_api.baseUrl,
        dailyLimit: clampInt(raw.pools?.bonus_api?.dailyLimit, defaults.pools.bonus_api.dailyLimit, 1),
        totalQuotaLimit: bonusTotalLimit,
        resetHourLocal: clampInt(raw.pools?.bonus_api?.resetHourLocal, defaults.pools.bonus_api.resetHourLocal, 0) % 24,
        cooldownMinutes: clampInt(raw.pools?.bonus_api?.cooldownMinutes, defaults.pools.bonus_api.cooldownMinutes, 1),
      },
      aistudio: {
        enabled: raw.pools?.aistudio?.enabled ?? defaults.pools.aistudio.enabled,
        unlimited: raw.pools?.aistudio?.unlimited ?? defaults.pools.aistudio.unlimited,
        dailyLimit: clampInt(raw.pools?.aistudio?.dailyLimit, defaults.pools.aistudio.dailyLimit, 1),
        resetHourLocal: clampInt(raw.pools?.aistudio?.resetHourLocal, defaults.pools.aistudio.resetHourLocal, 0) % 24,
        cooldownMinutes: clampInt(raw.pools?.aistudio?.cooldownMinutes, defaults.pools.aistudio.cooldownMinutes, 1),
        url: raw.pools?.aistudio?.url ?? defaults.pools.aistudio.url,
      },
      gemini: {
        enabled: raw.pools?.gemini?.enabled ?? defaults.pools.gemini.enabled,
        unlimited: raw.pools?.gemini?.unlimited ?? defaults.pools.gemini.unlimited,
        dailyLimit: clampInt(raw.pools?.gemini?.dailyLimit, defaults.pools.gemini.dailyLimit, 1),
        resetHourLocal: clampInt(raw.pools?.gemini?.resetHourLocal, defaults.pools.gemini.resetHourLocal, 0) % 24,
        cooldownMinutes: clampInt(raw.pools?.gemini?.cooldownMinutes, defaults.pools.gemini.cooldownMinutes, 1),
        url: raw.pools?.gemini?.url ?? defaults.pools.gemini.url,
        mode: ((): GeminiMode => {
          const m = String(raw.pools?.gemini?.mode ?? defaults.pools.gemini.mode).toLowerCase();
          return m === "chat" || m === "auto" ? m : "task";
        })(),
        preferredModel:
          typeof raw.pools?.gemini?.preferredModel === "string"
            ? raw.pools.gemini.preferredModel.trim()
            : defaults.pools.gemini.preferredModel,
        reasoningEffort:
          typeof raw.pools?.gemini?.reasoningEffort === "string"
            ? raw.pools.gemini.reasoningEffort.trim()
            : defaults.pools.gemini.reasoningEffort,
        preferDesktopApp:
          raw.pools?.gemini?.preferDesktopApp ?? defaults.pools.gemini.preferDesktopApp,
        appWindowMode:
          raw.pools?.gemini?.appWindowMode ?? defaults.pools.gemini.appWindowMode,
        appCdpPort: clampInt(raw.pools?.gemini?.appCdpPort, defaults.pools.gemini.appCdpPort, 1024),
        appShortcutPath: raw.pools?.gemini?.appShortcutPath
          ? expandEnvPath(String(raw.pools.gemini.appShortcutPath))
          : "",
        appExecutablePath: raw.pools?.gemini?.appExecutablePath
          ? expandEnvPath(String(raw.pools.gemini.appExecutablePath))
          : "",
      },
    },
    browser: {
      executablePath: execPath || detectBrowserExecutable(),
      userDataDir: resolveRel(raw.browser?.userDataDir, path.join(dataDir, "browser-profile")),
      headless,
      responseTimeoutMs: clampInt(raw.browser?.responseTimeoutMs, defaults.browser.responseTimeoutMs, 5000),
      stabilityMs: clampInt(raw.browser?.stabilityMs, defaults.browser.stabilityMs, 500),
    },
    selectors: {
      aiStudio: mergeSelector(defaults.selectors.aiStudio, raw.selectors?.aiStudio),
      gemini: mergeSelector(defaults.selectors.gemini, raw.selectors?.gemini),
    },
  };
}
