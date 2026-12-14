import { logger } from "../logger.js";
import {
  ApiPoolConfig,
  PoolAuthRequiredError,
  PoolId,
  PoolQuotaExhaustedError,
  PoolTransientError,
  ProviderThinkResult,
  TransportId,
} from "../types.js";
import { ProviderCallOptions, ThinkingProvider } from "./base.js";

export type FetchLike = typeof fetch;

function maskKey(key: string): string {
  if (key.length <= 6) return "***";
  return `***${key.slice(-4)}`;
}

export class ApiThinkingProvider implements ThinkingProvider {
  public readonly id: PoolId;
  public readonly transport: TransportId;
  private readonly cfg: ApiPoolConfig;
  private readonly fetchFn: FetchLike;
  private nextKeyIdx = 0;
  private readonly keyCooldownUntil = new Map<string, number>();

  constructor(id: "aistudio_api" | "bonus_api", cfg: ApiPoolConfig, fetchFn: FetchLike = fetch) {
    this.id = id;
    this.cfg = cfg;
    this.fetchFn = fetchFn;
    this.transport =
      id === "aistudio_api"
        ? "aistudio_api"
        : cfg.protocol === "openai"
          ? "bonus_api_openai"
          : "bonus_api_gemini";
  }

  private async callSingleKey(
    apiKey: string,
    prompt: string,
    timeoutMs: number
  ): Promise<string> {
    const base = this.cfg.baseUrl.replace(/\/+$/, "");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      let url: string;
      let headers: Record<string, string>;
      let body: string;

      if (this.cfg.protocol === "openai") {
        url = `${base}/chat/completions`;
        headers = {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        };
        body = JSON.stringify({
          model: this.cfg.model,
          messages: [{ role: "user", content: prompt }],
        });
      } else {
        url = `${base}/models/${encodeURIComponent(this.cfg.model)}:generateContent`;
        // Send API key in header instead of URL query string so it never leaks in URL logs
        headers = {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        };
        body = JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
        });
      }

      const res = await this.fetchFn(url, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
      });

      const rawBody = await res.text();

      if (res.status === 429) {
        throw new PoolQuotaExhaustedError(
          this.id,
          `HTTP 429 quota/rate limit on key ${maskKey(apiKey)}: ${rawBody.slice(0, 180)}`
        );
      }

      if (res.status === 401 || res.status === 403) {
        const lower = rawBody.toLowerCase();
        if (
          lower.includes("quota") ||
          lower.includes("resource_exhausted") ||
          lower.includes("insufficient_quota") ||
          lower.includes("billing")
        ) {
          throw new PoolQuotaExhaustedError(
            this.id,
            `HTTP ${res.status} quota/credit exhausted on key ${maskKey(apiKey)}: ${rawBody.slice(0, 180)}`
          );
        }
        throw new PoolAuthRequiredError(
          this.id,
          base,
          `API pool "${this.id}" rejected key ${maskKey(apiKey)} (HTTP ${res.status}). Check apiKeys in config.json.`
        );
      }

      if (!res.ok) {
        throw new PoolTransientError(
          this.id,
          `API pool "${this.id}" returned HTTP ${res.status}: ${rawBody.slice(0, 200)}`
        );
      }

      const json = JSON.parse(rawBody) as Record<string, any>;
      if (this.cfg.protocol === "openai") {
        const content = json.choices?.[0]?.message?.content;
        const text = Array.isArray(content)
          ? content.map((c: any) => c?.text ?? "").join("")
          : String(content ?? "");
        if (!text.trim()) {
          throw new PoolTransientError(this.id, `Empty response from OpenAI-compatible endpoint ${base}`);
        }
        return text.trim();
      }

      const parts = json.candidates?.[0]?.content?.parts;
      let text = "";
      if (Array.isArray(parts)) {
        // Filter out Gemini 2.5 thinking scratchpad parts (thought: true) so only the final answer is returned
        const answerParts = parts.filter((p: any) => !p?.thought && typeof p?.text === "string");
        const chosen = answerParts.length > 0 ? answerParts : parts;
        text = chosen.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("");
      }
      if (!text.trim()) {
        throw new PoolTransientError(
          this.id,
          `Empty candidate text from Gemini API (${JSON.stringify(json.promptFeedback ?? {}).slice(0, 140)})`
        );
      }
      return text.trim();
    } catch (err: any) {
      if (
        err instanceof PoolQuotaExhaustedError ||
        err instanceof PoolAuthRequiredError ||
        err instanceof PoolTransientError
      ) {
        throw err;
      }
      if (err?.name === "AbortError") {
        throw new PoolTransientError(this.id, `API request timed out after ${timeoutMs}ms`);
      }
      throw new PoolTransientError(
        this.id,
        `API network/parse failure: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async executeWithKeyRotation(
    prompt: string,
    opts?: ProviderCallOptions
  ): Promise<ProviderThinkResult> {
    if (!this.cfg.enabled) {
      throw new PoolTransientError(this.id, `Pool "${this.id}" is disabled in config.`);
    }
    const keys = this.cfg.apiKeys;
    if (!keys || keys.length === 0) {
      throw new PoolAuthRequiredError(
        this.id,
        this.cfg.baseUrl,
        `Pool "${this.id}" is enabled but has no apiKeys configured.`
      );
    }

    const timeoutMs = opts?.timeoutMs ?? 120_000;
    const now = Date.now();
    let quotaErrors = 0;
    let authErrors = 0;
    let lastError: Error | null = null;

    for (let offset = 0; offset < keys.length; offset++) {
      const idx = (this.nextKeyIdx + offset) % keys.length;
      const key = keys[idx];
      const cooledUntil = this.keyCooldownUntil.get(key) ?? 0;
      if (cooledUntil > now && keys.length > 1) {
        quotaErrors++;
        continue;
      }

      try {
        const text = await this.callSingleKey(key, prompt, timeoutMs);
        this.nextKeyIdx = (idx + 1) % keys.length;
        this.keyCooldownUntil.delete(key);
        return {
          text,
          transport: this.transport,
          needsContinue: false,
        };
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (err instanceof PoolQuotaExhaustedError) {
          quotaErrors++;
          this.keyCooldownUntil.set(key, Date.now() + 60_000);
          logger.info("API key hit rate/quota limit; rotating to next key if available", {
            pool: this.id,
            key: maskKey(key),
            totalKeys: keys.length,
          });
          continue;
        }
        if (err instanceof PoolAuthRequiredError) {
          authErrors++;
          continue;
        }
        throw err;
      }
    }

    if (quotaErrors > 0 && quotaErrors + authErrors >= keys.length) {
      throw new PoolQuotaExhaustedError(
        this.id,
        lastError?.message ?? `All ${keys.length} API key(s) in pool "${this.id}" are quota-exhausted.`
      );
    }

    if (authErrors >= keys.length) {
      throw (
        lastError ??
        new PoolAuthRequiredError(this.id, this.cfg.baseUrl, `All API keys in "${this.id}" failed auth.`)
      );
    }

    throw lastError ?? new PoolTransientError(this.id, `API pool "${this.id}" failed.`);
  }

  think(prompt: string, opts?: ProviderCallOptions): Promise<ProviderThinkResult> {
    return this.executeWithKeyRotation(prompt, opts);
  }

  summarize(prompt: string, opts?: ProviderCallOptions): Promise<ProviderThinkResult> {
    return this.executeWithKeyRotation(prompt, opts);
  }
}
