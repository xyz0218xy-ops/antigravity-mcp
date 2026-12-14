import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createDefaultConfig } from "../src/config.js";
import { ApiThinkingProvider, FetchLike } from "../src/providers/api-provider.js";
import { ThinkingProvider } from "../src/providers/base.js";
import { QuotaLedger } from "../src/quota/ledger.js";
import { PoolOrchestrator } from "../src/router/orchestrator.js";
import { SessionStore } from "../src/router/session-store.js";
import { PoolQuotaExhaustedError } from "../src/types.js";

describe("Opt-In Free API & Bonus API Pools", () => {
  const tempDirs: string[] = [];

  after(() => {
    for (const d of tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("defaults to Gemini Task Mode (Gemini 4 Neon / High) with AI Studio & API pools disabled", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-pool-webonly-"));
    tempDirs.push(dir);
    const config = createDefaultConfig(dir);
    config.dataDir = dir;

    assert.equal(config.pools.aistudio_api.enabled, false);
    assert.equal(config.pools.bonus_api.enabled, false);
    assert.equal(config.pools.aistudio.enabled, false);
    assert.equal(config.pools.gemini.enabled, true);
    assert.equal(config.pools.gemini.mode, "task");
    assert.equal(config.pools.gemini.preferredModel, "Gemini 4 Neon");
    assert.equal(config.pools.gemini.reasoningEffort, "High");

    const ledger = QuotaLedger.fromConfig(config);
    assert.equal(ledger.canAcceptThinking("aistudio_api"), false);
    assert.equal(ledger.canAcceptThinking("bonus_api"), false);
    assert.equal(ledger.canAcceptThinking("aistudio"), false);
    assert.equal(ledger.canAcceptThinking("gemini"), true);

    let forbiddenCalled = false;
    const forbiddenProvider: ThinkingProvider = {
      id: "aistudio",
      transport: "aistudio_web",
      think: async () => {
        forbiddenCalled = true;
        return { text: "Should not run", transport: "aistudio_web", needsContinue: false };
      },
      summarize: async () => ({ text: "{}", transport: "aistudio_web", needsContinue: false }),
    };

    const geminiStub: ThinkingProvider = {
      id: "gemini",
      transport: "gemini_web",
      think: async () => ({
        text: "## 完整代码与文件清单\nPure Gemini Task Answer\nSTATUS: DONE",
        transport: "gemini_web",
        needsContinue: false,
        uiState: { requestedMode: "task", modeApplied: true },
      }),
      summarize: async () => ({ text: "{}", transport: "gemini_web", needsContinue: false }),
    };

    const orchestrator = new PoolOrchestrator({
      config,
      ledger,
      sessions: new SessionStore(dir),
      providers: {
        aistudio_api: forbiddenProvider,
        bonus_api: forbiddenProvider,
        aistudio: forbiddenProvider,
        gemini: geminiStub,
      },
    });

    const res = await orchestrator.think({ task: "Gemini task mode default" });
    assert.equal(forbiddenCalled, false, "Disabled AI Studio and API pools must NEVER be called");
    assert.equal(res.activePool, "gemini");
    assert.equal(res.transportUsed, "gemini_web");
    assert.equal(res.uiState?.modeApplied, true);
  });

  it("rotates across multiple free API keys on HTTP 429 and sends key via header (not URL)", async () => {
    const urlsSeen: string[] = [];
    const keysSeen: string[] = [];

    const mockFetch: FetchLike = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      urlsSeen.push(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const key = headers["x-goog-api-key"] ?? "";
      keysSeen.push(key);

      if (key === "FREE_KEY_1") {
        return new Response(JSON.stringify({ error: { message: "Quota exceeded" } }), {
          status: 429,
        });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: "Internal thinking scratchpad that must be filtered", thought: true },
                  { text: "Answered by Key 2\nSTATUS: DONE" },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as FetchLike;

    const provider = new ApiThinkingProvider(
      "aistudio_api",
      {
        enabled: true,
        protocol: "gemini",
        apiKeys: ["FREE_KEY_1", "FREE_KEY_2"],
        model: "gemini-2.5-pro",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        dailyLimit: 100,
        totalQuotaLimit: null,
        resetHourLocal: 0,
        cooldownMinutes: 60,
      },
      mockFetch
    );

    const res = await provider.think("Hello");
    assert.match(res.text, /Answered by Key 2/);
    assert.equal(res.text.includes("Internal thinking scratchpad"), false);
    assert.deepEqual(keysSeen, ["FREE_KEY_1", "FREE_KEY_2"]);
    // Ensure API key never appears in URL query parameters
    assert.equal(urlsSeen.some((u) => u.includes("FREE_KEY")), false);
  });

  it("supports OpenAI-compatible protocol for bonus/trial API credits", async () => {
    let authHeader = "";
    const mockFetch: FetchLike = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      authHeader = headers.Authorization ?? "";
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Bonus OpenAI compatible response\nSTATUS: DONE" } }],
        }),
        { status: 200 }
      );
    }) as FetchLike;

    const provider = new ApiThinkingProvider(
      "bonus_api",
      {
        enabled: true,
        protocol: "openai",
        apiKeys: ["sk-bonus-trial"],
        model: "google/gemini-2.5-pro",
        baseUrl: "https://openrouter.ai/api/v1",
        dailyLimit: 200,
        totalQuotaLimit: 50,
        resetHourLocal: 0,
        cooldownMinutes: 60,
      },
      mockFetch
    );

    const res = await provider.think("Plan microservice");
    assert.equal(authHeader, "Bearer sk-bonus-trial");
    assert.equal(res.transport, "bonus_api_openai");
    assert.match(res.text, /Bonus OpenAI compatible response/);
  });

  it("enforces totalQuotaLimit lifetime hard-stop on bonus_api even across daily resets", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-pool-cap-"));
    tempDirs.push(dir);
    const now = { ms: new Date(2026, 11, 14, 10, 0, 0).getTime() };

    const ledger = new QuotaLedger({
      filePath: path.join(dir, "quota-ledger.json"),
      bonus_api: {
        enabled: true,
        dailyLimit: 100,
        totalQuotaLimit: 12,
        resetHourLocal: 0,
        cooldownMinutes: 60,
      },
      aistudio: { enabled: true, dailyLimit: 50, resetHourLocal: 0, cooldownMinutes: 60 },
      gemini: { enabled: true, dailyLimit: 50, resetHourLocal: 0, cooldownMinutes: 60 },
      threshold: 10,
      nowFn: () => now.ms,
    });

    assert.equal(ledger.getRemaining("bonus_api"), 12);
    assert.equal(ledger.canAcceptThinking("bonus_api"), true);

    // Consume 3 calls -> lifetimeUsed = 3 -> cap left = 9 < threshold(10)
    ledger.consume("bonus_api", 3);
    assert.equal(ledger.getRemaining("bonus_api"), 9);
    assert.equal(ledger.canAcceptThinking("bonus_api"), false);

    // Advance to next day: daily used resets to 0, BUT lifetime cap STILL holds at 9!
    now.ms = new Date(2026, 11, 15, 1, 0, 0).getTime();
    assert.equal(ledger.getRemaining("bonus_api"), 9);
    assert.equal(ledger.canAcceptThinking("bonus_api"), false);
  });

  it("relays across all 4 external pools (aistudio_api -> bonus_api -> aistudio -> gemini) when opted in", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-pool-4stage-"));
    tempDirs.push(dir);
    const config = createDefaultConfig(dir);
    config.dataDir = dir;
    config.priority = ["aistudio_api", "bonus_api", "aistudio", "gemini"];
    config.pools.aistudio_api.enabled = true;
    config.pools.aistudio_api.apiKeys = ["k1"];
    config.pools.bonus_api.enabled = true;
    config.pools.bonus_api.apiKeys = ["k2"];
    config.pools.aistudio.enabled = true;

    const ledger = QuotaLedger.fromConfig(config);
    const sessions = new SessionStore(dir);

    const visited: string[] = [];
    const makeExhausting = (id: "aistudio_api" | "bonus_api" | "aistudio"): ThinkingProvider => ({
      id,
      transport: id === "aistudio" ? "aistudio_web" : id === "aistudio_api" ? "aistudio_api" : "bonus_api_gemini",
      think: async () => {
        visited.push(id);
        throw new PoolQuotaExhaustedError(id, `${id} exhausted`, `Partial from ${id}`);
      },
      summarize: async () => ({ text: "{}", transport: "aistudio_web", needsContinue: false }),
    });

    const geminiFinal: ThinkingProvider = {
      id: "gemini",
      transport: "gemini_web",
      think: async () => {
        visited.push("gemini");
        return { text: "Final stage 4 complete\nSTATUS: DONE", transport: "gemini_web", needsContinue: false };
      },
      summarize: async () => ({ text: "{}", transport: "gemini_web", needsContinue: false }),
    };

    const orchestrator = new PoolOrchestrator({
      config,
      ledger,
      sessions,
      providers: {
        aistudio_api: makeExhausting("aistudio_api"),
        bonus_api: makeExhausting("bonus_api"),
        aistudio: makeExhausting("aistudio"),
        gemini: geminiFinal,
      },
    });

    const res = await orchestrator.think({ task: "Mega 4-stage relay task" });
    assert.equal(res.status, "completed");
    assert.deepEqual(visited, ["aistudio_api", "bonus_api", "aistudio", "gemini"]);
    assert.equal(res.activePool, "gemini");
  });
});
