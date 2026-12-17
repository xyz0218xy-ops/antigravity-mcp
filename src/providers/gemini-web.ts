import { BrowserManager } from "../browser/browser-manager.js";
import { logger } from "../logger.js";
import {
  AppConfig,
  PoolQuotaExhaustedError,
  ProviderThinkResult,
  TransportId,
} from "../types.js";
import { ProviderCallOptions, ThinkingProvider } from "./base.js";
import { ensureGeminiAppCdp } from "./gemini-app-detector.js";
import { runWebPromptDetailed } from "./web-runner.js";

export class GeminiWebProvider implements ThinkingProvider {
  public readonly id = "gemini" as const;
  public transport: TransportId = "gemini_web";
  private readonly config: AppConfig;
  private readonly browserManager: BrowserManager;

  constructor(config: AppConfig, browserManager: BrowserManager) {
    this.config = config;
    this.browserManager = browserManager;
  }

  private async execute(
    prompt: string,
    startNewChat: boolean,
    opts?: ProviderCallOptions
  ): Promise<ProviderThinkResult> {
    return this.browserManager.withLock(async () => {
      const timeoutMs = opts?.timeoutMs ?? this.config.browser.responseTimeoutMs;
      const stabilityMs = opts?.stabilityMs ?? this.config.browser.stabilityMs;
      const geminiUi = {
        mode: this.config.pools.gemini.mode,
        preferredModel: this.config.pools.gemini.preferredModel,
        reasoningEffort: this.config.pools.gemini.reasoningEffort,
      };

      const cdpEndpoint = await ensureGeminiAppCdp(this.config);
      if (cdpEndpoint) {
        try {
          const appPage = await this.browserManager.getDesktopAppPage(cdpEndpoint);
          this.transport = "gemini_app";
          const res = await runWebPromptDetailed(appPage, {
            pool: "gemini",
            url: this.config.pools.gemini.url,
            chatUrl: opts?.chatUrl,
            selectors: this.config.selectors.gemini,
            prompt,
            timeoutMs,
            stabilityMs,
            startNewChat,
            submitShortcut: "Enter",
            geminiUi,
          });
          return {
            text: res.text,
            transport: "gemini_app",
            needsContinue: false,
            partialResponse: res.partialResponse,
            uiState: res.uiState,
            chatUrl: res.chatUrl,
          };
        } catch (err) {
          // Gemini Desktop App and Gemini Web share the exact same quota pool!
          // Never swallow quota exhaustion (or discard partialText) by retrying on Gemini Web.
          if (err instanceof PoolQuotaExhaustedError) {
            throw err;
          }
          logger.warn("Gemini desktop CDP failed; falling back to persistent Gemini Web tab", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      this.transport = "gemini_web";
      const page = await this.browserManager.getPage("gemini", this.config.pools.gemini.url);
      const res = await runWebPromptDetailed(page, {
        pool: "gemini",
        url: this.config.pools.gemini.url,
        chatUrl: opts?.chatUrl,
        selectors: this.config.selectors.gemini,
        prompt,
        timeoutMs,
        stabilityMs,
        startNewChat,
        submitShortcut: "Enter",
        geminiUi,
      });
      return {
        text: res.text,
        transport: "gemini_web",
        needsContinue: false,
        partialResponse: res.partialResponse,
        uiState: res.uiState,
        chatUrl: res.chatUrl,
      };
    });
  }

  think(prompt: string, opts?: ProviderCallOptions): Promise<ProviderThinkResult> {
    const startNewChat = opts?.startNewChat ?? !opts?.chatUrl;
    return this.execute(prompt, startNewChat, opts);
  }

  summarize(prompt: string, opts?: ProviderCallOptions): Promise<ProviderThinkResult> {
    return this.execute(prompt, true, opts);
  }
}
