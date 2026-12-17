import { Locator, Page } from "playwright-core";
import { logger } from "../logger.js";
import { stripUiChromeNoise } from "../router/prompts.js";
import {
  AppliedUiState,
  GeminiUiOptions,
  PoolAuthRequiredError,
  PoolId,
  PoolQuotaExhaustedError,
  PoolTransientError,
  SelectorConfig,
} from "../types.js";

export type SubmitShortcut = "Control+Enter" | "Enter";

export interface WebPromptOptions {
  pool: PoolId;
  url: string;
  chatUrl?: string;
  selectors: SelectorConfig;
  prompt: string;
  timeoutMs: number;
  stabilityMs: number;
  startNewChat?: boolean;
  submitShortcut?: SubmitShortcut;
  geminiUi?: GeminiUiOptions;
}

export interface WebPromptResult {
  text: string;
  uiState?: AppliedUiState;
  chatUrl?: string;
  partialResponse?: boolean;
}

const AUTH_URL_PATTERNS = [
  "accounts.google.com/signin",
  "accounts.google.com/v3/signin",
  "accounts.google.com/ServiceLogin",
  "accounts.google.com/InteractiveLogin",
  "accounts.google.com/AccountChooser",
  "workspace.google.com",
  "ai.google.dev/aistudio",
  "google.com/sorry/",
];

const AUTH_TEXT_PATTERNS = [
  "verify it's you",
  "confirm you're not a robot",
  "unusual traffic from your computer",
  "sign in to continue",
  "sign in to google ai studio",
  "登录以继续",
  "验证您的身份",
  "进行人机身份验证",
];

export function isAuthGateUrl(currentUrl: string): boolean {
  if (!currentUrl) return false;
  return AUTH_URL_PATTERNS.some((p) => currentUrl.includes(p));
}

/**
 * Detects Google region-restriction redirects (e.g. AI Studio accessed via unsupported proxy region)
 * so we fail over to Gemini in 1s instead of waiting 15s for an input box that won't render.
 */
export function isUnsupportedRegionUrl(currentUrl: string): boolean {
  if (!currentUrl) return false;
  return currentUrl.includes("/available-regions") || currentUrl.includes("region-not-supported");
}

/**
 * AI Studio often renders account verification, quota errors, or API errors *inline inside*
 * the model chat turn (prefixed with Material icon text "error  ...") instead of a toast banner.
 * Classify those inline error turns so we fail over cleanly instead of returning them as answers.
 */
export function classifyInlineTurnError(
  pool: PoolId,
  turnText: string,
  quotaKeywords: string[]
): Error | null {
  const trimmed = turnText.trim();
  if (!trimmed || trimmed.length > 600) return null;
  const lower = trimmed.toLowerCase();

  if (
    lower.includes("your account must be verified") ||
    lower.includes("aistudio.google.com/verify-account") ||
    (lower.startsWith("error") && lower.includes("verify your account"))
  ) {
    return new PoolAuthRequiredError(
      pool,
      "https://aistudio.google.com/verify-account",
      `AI Studio requires one-time Google account verification at https://aistudio.google.com/verify-account before continuing.`
    );
  }

  if (/^error[\s:]/i.test(trimmed)) {
    const quotaMatch = matchQuotaAlertText([trimmed], [
      ...quotaKeywords,
      "exceeded your current quota",
      "quota limit",
      "rate-limit",
    ]);
    if (quotaMatch) {
      return new PoolQuotaExhaustedError(pool, quotaMatch);
    }
    if (
      lower.includes("an internal error has occurred") ||
      lower.includes("failed to generate") ||
      lower.includes("service unavailable") ||
      lower.includes("permission denied")
    ) {
      return new PoolTransientError(pool, `Inline model turn error: ${trimmed.slice(0, 180)}`);
    }
  }

  return null;
}

/**
 * Pure classifier so we can unit-test quota detection against false positives.
 * Only evaluates strings extracted from dedicated alert/banner/toast UI elements
 * (never from user prompt inputs or model response markdown).
 */
export function matchQuotaAlertText(alertTexts: string[], keywords: string[]): string | null {
  if (!alertTexts.length || !keywords.length) return null;
  for (const raw of alertTexts) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 600) continue;
    const lower = trimmed.toLowerCase();
    for (const kw of keywords) {
      const target = kw.trim().toLowerCase();
      if (target && lower.includes(target)) {
        return `Matched quota alert "${kw}": ${trimmed.slice(0, 140)}`;
      }
    }
  }
  return null;
}

async function findFirstVisible(
  page: Page,
  selectors: string[],
  timeoutMs = 4000
): Promise<Locator | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const sel of selectors) {
      const loc = page.locator(sel).first();
      try {
        if ((await loc.count()) > 0 && (await loc.isVisible())) {
          return loc;
        }
      } catch {
        // ignore detached/invalid selector
      }
    }
    await page.waitForTimeout(250);
  }
  return null;
}

async function anySelectorVisible(page: Page, selectors: string[]): Promise<boolean> {
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    try {
      if ((await loc.count()) > 0 && (await loc.isVisible())) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

async function hasVisibleSignInButton(page: Page): Promise<boolean> {
  return await page
    .evaluate(() => {
      const signLinks = document.querySelectorAll(
        "a[href*='accounts.google.com/ServiceLogin'], a[href*='accounts.google.com/signin'], button[aria-label='Sign in'], button[aria-label='登录']"
      );
      for (const el of Array.from(signLinks)) {
        const htmlEl = el as HTMLElement;
        if (htmlEl.offsetParent !== null) {
          return true;
        }
      }
      return false;
    })
    .catch(() => false);
}

async function checkAuthOrCaptcha(page: Page, pool: PoolId, fallbackUrl: string): Promise<void> {
  const currentUrl = page.url();
  if (isAuthGateUrl(currentUrl)) {
    throw new PoolAuthRequiredError(pool, currentUrl);
  }

  const nonChatText = await page
    .evaluate(() => {
      const clone = document.body?.cloneNode(true) as HTMLElement | undefined;
      if (!clone) return "";
      clone
        .querySelectorAll(
          "ms-chat-turn, model-response, user-query, message-content, textarea, [contenteditable='true'], pre, code"
        )
        .forEach((el) => el.remove());
      return clone.innerText?.slice(0, 2000) ?? "";
    })
    .catch(() => "");

  const lower = nonChatText.toLowerCase();
  if (AUTH_TEXT_PATTERNS.some((k) => lower.includes(k))) {
    throw new PoolAuthRequiredError(
      pool,
      currentUrl || fallbackUrl,
      `Pool "${pool}" hit Google login or human verification gate at ${currentUrl}. Run '一键安装配置.bat' / 'npm run login' (or tool pool_browser_login) to sign in.`
    );
  }
}

async function detectQuotaBanner(page: Page, keywords: string[]): Promise<string | null> {
  const alertTexts = await page
    .evaluate(() => {
      const alertSelectors = [
        "[role='alert']",
        "[role='status']",
        ".mat-mdc-snack-bar-container",
        "snack-bar-container",
        ".cdk-overlay-container simple-snack-bar",
        ".cdk-overlay-container [role='alert']",
        "ms-error-card",
        ".error-banner",
        ".quota-banner",
        ".rate-limit-banner",
        ".error-message",
      ];
      const results: string[] = [];
      const seen = new Set<string>();
      for (const sel of alertSelectors) {
        document.querySelectorAll(sel).forEach((el) => {
          if (
            el.closest(
              "ms-chat-turn, model-response, user-query, message-content, textarea, [contenteditable='true'], pre, code"
            )
          ) {
            return;
          }
          const htmlEl = el as HTMLElement;
          if (htmlEl.offsetParent === null && getComputedStyle(htmlEl).position !== "fixed") {
            return;
          }
          const text = htmlEl.innerText?.trim();
          if (text && !seen.has(text)) {
            seen.add(text);
            results.push(text);
          }
        });
      }
      return results;
    })
    .catch(() => [] as string[]);

  return matchQuotaAlertText(alertTexts, keywords);
}

/**
 * Reads the full response text of the latest model turn container on the LIVE DOM
 * (preserving real block/code newlines via live innerText, instead of detached cloneNode textContent)
 * while excluding internal thinking accordions, screen-reader labels ("Gemini 说"), and toolbars.
 */
async function countAndReadLatestTurn(
  page: Page,
  selectors: string[]
): Promise<{ count: number; latestText: string }> {
  for (const sel of selectors) {
    const loc = page.locator(sel);
    try {
      const count = await loc.count();
      if (count > 0) {
        const rawText = await loc.nth(count - 1).evaluate((turnEl) => {
          const EXCLUDE_SELECTOR = [
            "ms-thought-chunk",
            "model-thoughts",
            ".thought-container",
            "[data-test-id*='thought']",
            "ms-chat-turn-options",
            "message-actions",
            ".turn-footer",
            ".response-footer",
            ".cdk-visually-hidden",
            ".sr-only",
            "button",
            "[role='button']",
          ].join(", ");

          // Prefer dedicated live content blocks (keeps exact innerText newlines without toolbar chrome)
          const contentNodes = Array.from(
            turnEl.querySelectorAll("message-content, ms-cmark-node, .markdown")
          ).filter((el) => {
            if (el.closest(EXCLUDE_SELECTOR)) return false;
            // Avoid double-counting nested matches (e.g. .markdown inside message-content)
            const parent = el.parentElement;
            if (parent && parent.closest("message-content, ms-cmark-node, .markdown")) return false;
            return true;
          }) as HTMLElement[];

          if (contentNodes.length > 0) {
            return contentNodes
              .map((el) => (el.innerText ?? "").trim())
              .filter(Boolean)
              .join("\n\n");
          }

          // Fallback: live innerText of turn container minus excluded blocks
          const hiddenBackup: Array<{ el: HTMLElement; prev: string }> = [];
          turnEl.querySelectorAll(EXCLUDE_SELECTOR).forEach((n) => {
            const h = n as HTMLElement;
            hiddenBackup.push({ el: h, prev: h.style.display });
            h.style.display = "none";
          });
          try {
            return (turnEl as HTMLElement).innerText ?? "";
          } finally {
            for (const item of hiddenBackup) {
              item.el.style.display = item.prev;
            }
          }
        });
        const text = stripUiChromeNoise(rawText);
        if (text) {
          return { count, latestText: text };
        }
        return { count, latestText: "" };
      }
    } catch {
      // try next selector
    }
  }
  return { count: 0, latestText: "" };
}

async function readInputLength(input: Locator, tagName: string): Promise<number> {
  try {
    if (tagName === "textarea" || tagName === "input") {
      return (await input.inputValue()).trim().length;
    }
    return (await input.innerText()).trim().length;
  } catch {
    return 0;
  }
}

async function dismissGeminiOnboardingModal(page: Page): Promise<boolean> {
  const containers = [
    "spark-onboarding-fre",
    "[role='dialog']:has-text('将任务交给 Gemini')",
    "[role='dialog']:has-text('Delegate tasks')",
    "mat-dialog-container",
  ];
  for (const containerSel of containers) {
    const container = page.locator(containerSel).first();
    if ((await container.count().catch(() => 0)) > 0 && (await container.isVisible().catch(() => false))) {
      const confirmBtn = container
        .locator("button")
        .filter({ hasText: /^\s*(继续|Continue|同意|I agree|Got it|知道了)\s*$/i })
        .first();
      if ((await confirmBtn.count().catch(() => 0)) > 0 && (await confirmBtn.isVisible().catch(() => false))) {
        await confirmBtn.click().catch(() => {});
        await page.waitForTimeout(800);
        logger.info("Dismissed Gemini onboarding/consent modal", { containerSel });
        return true;
      }
    }
  }
  return false;
}

// Cache mode+model combinations that have been verified to have no standalone effort toggle (e.g. Gemini Neon in Task mode)
const effortMissingModels = new Set<string>();

async function applyGeminiUiOptions(
  page: Page,
  ui: GeminiUiOptions,
  opts: { isFollowUp?: boolean } = {}
): Promise<AppliedUiState> {
  const isFollowUp = Boolean(opts.isFollowUp);
  const state: AppliedUiState = {
    requestedMode: ui.mode,
    modeApplied: false,
    requestedModel: ui.preferredModel || undefined,
    modelApplied: false,
    requestedEffort: ui.reasoningEffort || undefined,
    effortApplied: false,
  };
  const notes: string[] = [];

  // 1. Mode switch: "task" (任务模式) vs "chat" (对话模式)
  // On follow-up chats (/app/<id>), Gemini often hides the top-level chat-spark-toggle because the thread already inherits its mode.
  // Use a short 2s probe for follow-ups instead of waiting 20s and falsely reporting failure.
  if (ui.mode === "task" || ui.mode === "chat") {
    const labels = ui.mode === "task" ? ["任务", "Tasks", "Task"] : ["对话", "Chat"];
    const modeWaitMs = isFollowUp ? 2_000 : 20_000;
    await findFirstVisible(
      page,
      ["chat-spark-toggle button.gem-segmented-button-action", "button.gem-segmented-button-action"],
      modeWaitMs
    );
    let clicked = false;
    for (const label of labels) {
      const btn = page
        .locator("chat-spark-toggle button.gem-segmented-button-action, button.gem-segmented-button-action")
        .filter({ hasText: new RegExp(`^\\s*${label}\\s*$`, "i") })
        .first();
      if ((await btn.count().catch(() => 0)) > 0 && (await btn.isVisible().catch(() => false))) {
        const isSelected = async () =>
          btn
            .evaluate((el) => {
              return (
                el.getAttribute("aria-pressed") === "true" ||
                el.getAttribute("aria-checked") === "true" ||
                Boolean(el.closest(".gem-segmented-button-selected"))
              );
            })
            .catch(() => false);

        if (!(await isSelected())) {
          await btn.click().catch(() => {});
          await page.waitForTimeout(600);
          await dismissGeminiOnboardingModal(page);
        }
        state.modeApplied = await isSelected();
        clicked = true;
        logger.info("Configured Gemini Web mode toggle", {
          requestedMode: ui.mode,
          label,
          modeApplied: state.modeApplied,
        });
        break;
      }
    }
    if (!clicked) {
      if (isFollowUp) {
        state.modeApplied = true;
        notes.push(`续聊页面未显示模式切换栏，沿用当前会话既有模式 (${ui.mode})`);
      } else {
        notes.push(`未在当前页面找到「${ui.mode === "task" ? "任务" : "对话"}」模式切换按钮`);
      }
    }
  } else {
    state.modeApplied = true;
  }

  // 2. Unified Gemini Model & Effort Switcher (e.g. bard-mode-switcher showing "Neon 高" / "Gemini 4 Neon High")
  if (ui.preferredModel || ui.reasoningEffort) {
    const modelTrigger = await findFirstVisible(
      page,
      [
        "[data-test-id='bard-mode-menu-button'] button",
        "[data-test-id='bard-mode-menu-button']",
        "bard-mode-switcher button",
        "button[aria-label*='打开模式选择器']",
        "button[aria-label*='模型']",
        "button[aria-label*='model' i]",
      ],
      20_000
    );

    const modelTokens = ui.preferredModel
      ? Array.from(
          new Set(
            [ui.preferredModel, ui.preferredModel.split(/\s+/).pop() ?? ""].filter(Boolean)
          )
        )
      : [];
    const effortTokens = ui.reasoningEffort
      ? ui.reasoningEffort.toLowerCase() === "high"
        ? ["High", "高"]
        : ui.reasoningEffort.toLowerCase() === "medium"
          ? ["Medium", "中"]
          : ui.reasoningEffort.toLowerCase() === "low"
            ? ["Low", "低"]
            : [ui.reasoningEffort]
      : [];

    const matchesAny = (haystack: string, needles: string[]): boolean =>
      needles.some((n) => haystack.toLowerCase().includes(n.toLowerCase()));

    if (modelTrigger) {
      const readCurrentBadge = async (): Promise<string> => {
        const text = (await modelTrigger.innerText().catch(() => "")).trim();
        const aria = (await modelTrigger.getAttribute("aria-label").catch(() => "")) ?? "";
        return `${text} ${aria}`.trim();
      };

      const initialBadge = await readCurrentBadge();
      if (modelTokens.length > 0 && matchesAny(initialBadge, modelTokens)) {
        state.modelApplied = true;
      }
      if (effortTokens.length > 0 && matchesAny(initialBadge, effortTokens)) {
        state.effortApplied = true;
      }

      const cacheKey = `${ui.mode ?? "default"}::${initialBadge.toLowerCase()}`;
      if (state.modelApplied && effortTokens.length > 0 && !state.effortApplied && effortMissingModels.has(cacheKey)) {
        state.effortApplied = true;
        notes.push(`当前模型 (${initialBadge.slice(0, 40)}) 无独立强度开关，沿用内置推理档位`);
      }

      // Only open the mode switcher popover if model or effort is not already selected!
      if ((modelTokens.length > 0 && !state.modelApplied) || (effortTokens.length > 0 && !state.effortApplied)) {
        await modelTrigger.click().catch(() => {});
        await page.waitForTimeout(600);

        const optionPool =
          "gem-popover button, gem-popover gem-menu-item, gem-popover [role='menuitem'], gem-popover [role='menuitemradio'], gem-popover [role='option'], .cdk-overlay-container [role='menuitem'], .cdk-overlay-container [role='menuitemradio'], .cdk-overlay-container [role='option'], .cdk-overlay-container button";

        if (modelTokens.length > 0 && !state.modelApplied) {
          for (const tok of modelTokens) {
            const opt = page
              .locator(optionPool)
              .filter({ hasText: new RegExp(tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") })
              .first();
            if ((await opt.count().catch(() => 0)) > 0 && (await opt.isVisible().catch(() => false))) {
              await opt.click().catch(() => {});
              await page.waitForTimeout(450);
              state.modelApplied = true;
              break;
            }
          }
        }

        if (effortTokens.length > 0 && !state.effortApplied) {
          for (const tok of effortTokens) {
            const opt = page
              .locator(optionPool)
              .filter({ hasText: new RegExp(tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") })
              .first();
            if ((await opt.count().catch(() => 0)) > 0 && (await opt.isVisible().catch(() => false))) {
              await opt.click().catch(() => {});
              await page.waitForTimeout(400);
              state.effortApplied = true;
              break;
            }
          }
        }

        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(300);

        const afterBadge = await readCurrentBadge();
        if (modelTokens.length > 0 && matchesAny(afterBadge, modelTokens)) state.modelApplied = true;
        if (effortTokens.length > 0 && matchesAny(afterBadge, effortTokens)) state.effortApplied = true;
        if (!state.modelApplied && ui.preferredModel) {
          notes.push(`模式选择器中未匹配到 "${ui.preferredModel}" (当前: ${afterBadge.slice(0, 60)})`);
        }
        if (!state.effortApplied && ui.reasoningEffort) {
          if (state.modelApplied) {
            const resolvedKey = `${ui.mode ?? "default"}::${afterBadge.toLowerCase()}`;
            effortMissingModels.add(resolvedKey);
            state.effortApplied = true;
            notes.push(`当前模型 (${afterBadge.slice(0, 40)}) 无独立 "${ui.reasoningEffort}" 强度选项，已使用内置推理档位`);
          } else {
            notes.push(`模式选择器中未匹配到强度 "${ui.reasoningEffort}" (当前: ${afterBadge.slice(0, 60)})`);
          }
        }
      }

      logger.info("Verified Gemini model/effort switcher", {
        badge: initialBadge.slice(0, 80),
        modelApplied: state.modelApplied,
        effortApplied: state.effortApplied,
      });
    } else {
      notes.push(`未检测到模型选择器 bard-mode-switcher`);
    }
  }

  if (notes.length > 0) {
    state.note = notes.join("；");
  }
  return state;
}

function isAllowedPoolOrigin(currentUrl: string, expectedUrl: string): boolean {
  try {
    const current = new URL(currentUrl);
    const expected = new URL(expectedUrl);
    const expectedIsSecure = expected.protocol === "https:";
    const expectedIsLoopbackHttp =
      expected.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]", "::1"].includes(expected.hostname);
    return (
      (expectedIsSecure || expectedIsLoopbackHttp) &&
      current.protocol === expected.protocol &&
      current.origin === expected.origin &&
      !current.username &&
      !current.password
    );
  } catch {
    return false;
  }
}

function isPersistedChatUrl(pool: PoolId, currentUrl: string, expectedUrl: string): boolean {
  if (!currentUrl || !isAllowedPoolOrigin(currentUrl, expectedUrl)) return false;
  try {
    const u = new URL(currentUrl);
    if (pool === "gemini") {
      return /^\/app\/[a-zA-Z0-9_-]+/.test(u.pathname);
    }
    if (pool === "aistudio") {
      return /^\/prompts\/[a-zA-Z0-9_-]+/.test(u.pathname) && !u.pathname.endsWith("/new_chat");
    }
  } catch {
    return false;
  }
  return false;
}

function assertPoolOrigin(page: Page, pool: PoolId, expectedUrl: string): void {
  if (!isAllowedPoolOrigin(page.url(), expectedUrl)) {
    throw new PoolTransientError(pool, "Navigation left the configured pool origin; refusing to interact with that page.");
  }
}

function sameChatUrl(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.origin === ub.origin && ua.pathname.replace(/\/+$/, "") === ub.pathname.replace(/\/+$/, "");
  } catch {
    return false;
  }
}

async function resolvePersistedChatUrl(
  page: Page,
  pool: PoolId,
  expectedUrl: string
): Promise<string | undefined> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const current = page.url();
    if (isPersistedChatUrl(pool, current, expectedUrl)) {
      return current;
    }
    await page.waitForTimeout(300);
  }

  // Fallback for Gemini: read top conversation link in sidebar if URL pushState is delayed
  if (pool === "gemini") {
    try {
      const href = await page
        .locator("a[href^='/app/'], conversations-list a[href*='/app/']")
        .first()
        .getAttribute("href");
      if (href && /^\/app\/[a-zA-Z0-9_-]+/.test(href)) {
        const resolved = new URL(href, expectedUrl).href;
        if (isPersistedChatUrl(pool, resolved, expectedUrl)) return resolved;
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

export async function runWebPromptDetailed(
  page: Page,
  opts: WebPromptOptions
): Promise<WebPromptResult> {
  const {
    pool,
    url,
    chatUrl,
    selectors,
    prompt,
    timeoutMs,
    stabilityMs,
    startNewChat = true,
    submitShortcut = pool === "aistudio" ? "Control+Enter" : "Enter",
    geminiUi,
  } = opts;

  const requestedChatUrl = chatUrl?.trim();
  if (requestedChatUrl && !isPersistedChatUrl(pool, requestedChatUrl, url)) {
    throw new PoolTransientError(pool, "Rejected chat_url: it must match the configured pool origin and conversation path.");
  }
  const hasSavedChat = Boolean(requestedChatUrl);
  if (hasSavedChat && requestedChatUrl) {
    if (!sameChatUrl(page.url(), requestedChatUrl)) {
      await page.goto(requestedChatUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
    }
  } else if (startNewChat || !isAllowedPoolOrigin(page.url(), url)) {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
  }

  await page.waitForTimeout(1000);
  if (isUnsupportedRegionUrl(page.url())) {
    throw new PoolTransientError(
      pool,
      `Pool "${pool}" redirected to unsupported-region page (${page.url()}). Switch proxy to a supported region (e.g. US/JP/SG) or let orchestrator fail over to Gemini.`
    );
  }
  await checkAuthOrCaptcha(page, pool, url);
  assertPoolOrigin(page, pool, url);

  const preBanner = await detectQuotaBanner(page, selectors.quotaErrorKeywords);
  if (preBanner) {
    throw new PoolQuotaExhaustedError(pool, preBanner);
  }

  const input = await findFirstVisible(page, selectors.input, 30_000);
  if (!input) {
    await checkAuthOrCaptcha(page, pool, url);
    if (await hasVisibleSignInButton(page)) {
      throw new PoolAuthRequiredError(
        pool,
        page.url() || url,
        `Pool "${pool}" is not signed into Google yet (${page.url()}). Please sign in via '一键安装配置.bat' / 'npm run login' or tool pool_browser_login.`
      );
    }
    throw new PoolTransientError(
      pool,
      `Could not find prompt input element on ${page.url()}. You may need to sign in via 'npm run login' (or pool_browser_login) or update selectors in config.json.`
    );
  }

  if (pool === "gemini" && (await hasVisibleSignInButton(page))) {
    throw new PoolAuthRequiredError(
      pool,
      page.url() || url,
      `Gemini Web is currently in logged-out guest mode (${page.url()}). Please sign in via '一键安装配置.bat' / 'npm run login' or pool_browser_login.`
    );
  }

  assertPoolOrigin(page, pool, url);
  let uiState: AppliedUiState | undefined;
  if (pool === "gemini" && geminiUi) {
    uiState = await applyGeminiUiOptions(page, geminiUi, {
      isFollowUp: hasSavedChat || !startNewChat,
    });
  }

  const before = await countAndReadLatestTurn(page, selectors.responseTurn);

  await input.click();
  const tagName = await input.evaluate((el) => el.tagName.toLowerCase());
  if (tagName === "textarea" || tagName === "input") {
    await input.fill(prompt);
  } else {
    const modSelectAll = process.platform === "darwin" ? "Meta+A" : "Control+A";
    await page.keyboard.press(modSelectAll).catch(() => {});
    await page.keyboard.press("Backspace").catch(() => {});
    await input.fill(prompt).catch(() => {});
    if ((await readInputLength(input, tagName)) === 0) {
      await page.keyboard.insertText(prompt);
    }
  }

  await page.waitForTimeout(300);

  const triggerSubmit = async () => {
    assertPoolOrigin(page, pool, url);
    const submitBtn = await findFirstVisible(page, selectors.submit, 2000);
    if (submitBtn) {
      const isDisabled = await submitBtn.isDisabled().catch(() => false);
      if (!isDisabled) {
        await submitBtn.click();
        return;
      }
    }
    await page.keyboard.press(submitShortcut);
  };

  await triggerSubmit();
  if (pool === "gemini") {
    await page.waitForTimeout(800);
    if (await dismissGeminiOnboardingModal(page)) {
      const stillInInput = await readInputLength(input, tagName);
      if (stillInInput > 0) {
        await triggerSubmit();
      }
    }
  }

  const deadline = Date.now() + timeoutMs;
  let lastText = "";
  let stableSince = 0;
  let retriedSubmit = false;
  const submittedAt = Date.now();

  while (Date.now() < deadline) {
    await page.waitForTimeout(500);

    const quotaHit = await detectQuotaBanner(page, selectors.quotaErrorKeywords);
    const current = await countAndReadLatestTurn(page, selectors.responseTurn);
    const hasNewTurn =
      current.count > before.count ||
      (Boolean(current.latestText) && current.latestText !== before.latestText);
    const activeText = hasNewTurn ? current.latestText : "";

    if (quotaHit) {
      throw new PoolQuotaExhaustedError(pool, quotaHit, activeText);
    }

    const generating = await anySelectorVisible(page, selectors.stopIndicator);

    if (!retriedSubmit && !hasNewTurn && !generating && Date.now() - submittedAt > 4000) {
      retriedSubmit = true;
      if (pool === "gemini") {
        await dismissGeminiOnboardingModal(page);
      }
      const remainingInputLen = await readInputLength(input, tagName);
      if (remainingInputLen > 0) {
        logger.debug("Input still populated after initial submit; retrying submit shortcut", {
          pool,
          submitShortcut,
        });
        await triggerSubmit();
      }
    }

    if (activeText) {
      if (activeText !== lastText) {
        lastText = activeText;
        stableSince = Date.now();
      } else if (!generating && stableSince > 0 && Date.now() - stableSince >= stabilityMs) {
        const inlineErr = classifyInlineTurnError(pool, lastText, selectors.quotaErrorKeywords);
        if (inlineErr) {
          throw inlineErr;
        }
        logger.debug("Captured stable web response", {
          pool,
          chars: lastText.length,
        });
        const chatUrlOut = await resolvePersistedChatUrl(page, pool, url);
        return {
          text: lastText,
          uiState,
          chatUrl: chatUrlOut,
        };
      }
    }
  }

  if (lastText) {
    logger.warn("Response timed out waiting for stop/stability, returning partial text", {
      pool,
      chars: lastText.length,
    });
    const chatUrlOut = await resolvePersistedChatUrl(page, pool, url);
    return {
      text: lastText,
      uiState,
      chatUrl: chatUrlOut,
      partialResponse: true,
    };
  }

  throw new PoolTransientError(
    pool,
    `Timed out after ${timeoutMs}ms waiting for response from ${pool} at ${page.url()}`
  );
}

export async function runWebPrompt(page: Page, opts: WebPromptOptions): Promise<string> {
  const res = await runWebPromptDetailed(page, opts);
  return res.text;
}

export interface PullLatestResult {
  pool: PoolId;
  url: string;
  turnCount: number;
  latestText: string;
}

/**
 * Pulls the latest model response from an already-signed-in Gemini / AI Studio Web tab
 * (including conversations synced from Gemini Desktop App) without submitting a new prompt.
 */
export async function pullLatestWebTurn(
  page: Page,
  opts: {
    pool: PoolId;
    defaultUrl: string;
    chatUrl?: string;
    selectors: SelectorConfig;
  }
): Promise<PullLatestResult> {
  const { pool, defaultUrl, chatUrl, selectors } = opts;

  const requestedChatUrl = chatUrl?.trim();
  if (requestedChatUrl && !isPersistedChatUrl(pool, requestedChatUrl, defaultUrl)) {
    throw new PoolTransientError(pool, "Rejected chat_url: it must match the configured pool origin and conversation path.");
  }

  if (requestedChatUrl) {
    if (!sameChatUrl(page.url(), requestedChatUrl)) {
      await page.goto(requestedChatUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
    }
    await page.waitForTimeout(1500);
  } else if (!isAllowedPoolOrigin(page.url(), defaultUrl)) {
    await page.goto(defaultUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.waitForTimeout(1500);
  }

  await checkAuthOrCaptcha(page, pool, defaultUrl);
  assertPoolOrigin(page, pool, defaultUrl);
  if (pool === "gemini" && (await hasVisibleSignInButton(page))) {
    throw new PoolAuthRequiredError(
      pool,
      page.url() || defaultUrl,
      `Gemini Web is in guest mode (${page.url()}). Please sign in first via pool_browser_login.`
    );
  }

  let current = await countAndReadLatestTurn(page, selectors.responseTurn);

  // If currently on Gemini home (/app) with no turns rendered, try opening the most recent chat from sidebar
  if (current.count === 0 && pool === "gemini") {
    const recentSelectors = [
      "a[href^='/app/']",
      "conversations-list a",
      "[data-test-id='conversation']",
      ".conversation-items-container a",
    ];
    const recentItem = await findFirstVisible(page, recentSelectors, 3000);
    if (recentItem) {
      await recentItem.click().catch(() => {});
      await page.waitForTimeout(2000);
      current = await countAndReadLatestTurn(page, selectors.responseTurn);
    }
  }

  return {
    pool,
    url: page.url(),
    turnCount: current.count,
    latestText: current.latestText,
  };
}
