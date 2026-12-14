import { BrowserManager } from "../browser/browser-manager.js";
import { AppConfig, ProviderThinkResult } from "../types.js";
import { ProviderCallOptions, ThinkingProvider } from "./base.js";
import { runWebPrompt } from "./web-runner.js";

export class AiStudioWebProvider implements ThinkingProvider {
  public readonly id = "aistudio" as const;
  public readonly transport = "aistudio_web" as const;
  private readonly config: AppConfig;
  private readonly browserManager: BrowserManager;

  constructor(config: AppConfig, browserManager: BrowserManager) {
    this.config = config;
    this.browserManager = browserManager;
  }

  private execute(
    prompt: string,
    startNewChat: boolean,
    opts?: ProviderCallOptions
  ): Promise<ProviderThinkResult> {
    return this.browserManager.withLock(async () => {
      const page = await this.browserManager.getPage("aistudio", this.config.pools.aistudio.url);
      const text = await runWebPrompt(page, {
        pool: "aistudio",
        url: this.config.pools.aistudio.url,
        selectors: this.config.selectors.aiStudio,
        prompt,
        timeoutMs: opts?.timeoutMs ?? this.config.browser.responseTimeoutMs,
        stabilityMs: opts?.stabilityMs ?? this.config.browser.stabilityMs,
        startNewChat,
        submitShortcut: "Control+Enter",
      });
      return {
        text,
        transport: this.transport,
        needsContinue: false,
      };
    });
  }

  think(prompt: string, opts?: ProviderCallOptions): Promise<ProviderThinkResult> {
    return this.execute(prompt, true, opts);
  }

  summarize(prompt: string, opts?: ProviderCallOptions): Promise<ProviderThinkResult> {
    // Summary prompt is self-contained (includes originalTask + accumulatedThinking);
    // starting a clean turn avoids cross-session tab state collisions.
    return this.execute(prompt, true, opts);
  }
}
