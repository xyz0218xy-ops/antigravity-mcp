import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createDefaultConfig } from "../src/config.js";
import { ThinkingProvider } from "../src/providers/base.js";
import { QuotaLedger } from "../src/quota/ledger.js";
import { PoolOrchestrator } from "../src/router/orchestrator.js";
import { SessionStore } from "../src/router/session-store.js";
import {
  PoolAuthRequiredError,
  PoolId,
  PoolQuotaExhaustedError,
  PoolTransientError,
  TransportId,
} from "../src/types.js";

describe("PoolOrchestrator", () => {
  const tempDirs: string[] = [];

  function setup(opts?: {
    aistudioRemaining?: number;
    geminiRemaining?: number;
    aistudioThink?: ThinkingProvider["think"];
    aistudioSummarize?: ThinkingProvider["summarize"];
    geminiThink?: ThinkingProvider["think"];
    geminiSummarize?: ThinkingProvider["summarize"];
  }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-pool-orch-"));
    tempDirs.push(dir);
    const config = createDefaultConfig(dir);
    config.dataDir = dir;
    // Enable both web pools with aistudio->gemini priority for two-pool relay test cases
    config.priority = ["aistudio", "gemini"];
    config.pools.aistudio.enabled = true;
    config.pools.aistudio.unlimited = false;
    config.pools.gemini.enabled = true;
    config.pools.gemini.unlimited = false;
    const ledger = QuotaLedger.fromConfig(config);
    if (opts?.aistudioRemaining !== undefined) {
      ledger.calibrate("aistudio", { remaining: opts.aistudioRemaining });
    }
    if (opts?.geminiRemaining !== undefined) {
      ledger.calibrate("gemini", { remaining: opts.geminiRemaining });
    }
    const sessions = new SessionStore(dir);

    const makeProvider = (
      id: PoolId,
      transport: TransportId,
      thinkFn?: ThinkingProvider["think"],
      sumFn?: ThinkingProvider["summarize"]
    ): ThinkingProvider => ({
      id,
      transport,
      think:
        thinkFn ??
        (async () => ({
          text: `Answer from ${id}\nSTATUS: DONE`,
          transport,
          needsContinue: false,
        })),
      summarize:
        sumFn ??
        (async () => ({
          text: JSON.stringify({
            summary: `Summary from ${id}`,
            completedPoints: ["Step 1 done"],
            openQuestions: ["Step 2 remaining"],
            nextStep: "Finish step 2",
          }),
          transport,
          needsContinue: false,
        })),
    });

    const orchestrator = new PoolOrchestrator({
      config,
      ledger,
      sessions,
      providers: {
        aistudio: makeProvider("aistudio", "aistudio_web", opts?.aistudioThink, opts?.aistudioSummarize),
        gemini: makeProvider("gemini", "gemini_app", opts?.geminiThink, opts?.geminiSummarize),
      },
    });

    return { orchestrator, ledger, sessions };
  }

  after(() => {
    for (const d of tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("prioritizes AI Studio when both pools have >= 10 quota", async () => {
    const { orchestrator, ledger } = setup({ aistudioRemaining: 20, geminiRemaining: 20 });
    const res = await orchestrator.think({ task: "Design module A" });

    assert.equal(res.status, "completed");
    assert.equal(res.activePool, "aistudio");
    assert.equal(res.transportUsed, "aistudio_web");
    assert.equal(ledger.getRemaining("aistudio"), 19);
    assert.equal(ledger.getRemaining("gemini"), 20);
  });

  it("preserves prior turn memory on multi-turn follow-up with the same sessionId", async () => {
    const promptsSeen: string[] = [];
    let callIdx = 0;
    const { orchestrator } = setup({
      aistudioRemaining: 25,
      geminiRemaining: 20,
      aistudioThink: async (prompt) => {
        promptsSeen.push(prompt);
        callIdx++;
        return {
          text: callIdx === 1 ? "Initial architecture V1\nSTATUS: DONE" : "OAuth2 refresh detail V2\nSTATUS: DONE",
          transport: "aistudio_web",
          needsContinue: false,
        };
      },
    });

    const turn1 = await orchestrator.think({ task: "Design auth architecture", sessionId: "multi_1" });
    assert.equal(turn1.latestThinking, "Initial architecture V1");

    const turn2 = await orchestrator.think({ task: "Add OAuth2 refresh token details", sessionId: "multi_1" });
    assert.equal(turn2.status, "completed");
    // Second prompt MUST carry Turn 1's architecture output forward
    assert.match(promptsSeen[1], /Initial architecture V1/);
    assert.match(promptsSeen[1], /Add OAuth2 refresh token details/);
    // latestThinking has ONLY turn 2's concise delta, while thinkingOutput keeps full history
    assert.equal(turn2.latestThinking, "OAuth2 refresh detail V2");
    assert.match(turn2.thinkingOutput, /Initial architecture V1/);
    assert.match(turn2.thinkingOutput, /OAuth2 refresh detail V2/);
  });

  it("reuses persisted web chatUrl and startNewChat=false on same-session follow-up", async () => {
    const seenOpts: Array<{ chatUrl?: string; startNewChat?: boolean; prompt: string }> = [];
    const { orchestrator } = setup({
      aistudioRemaining: 5,
      geminiRemaining: 25,
      geminiThink: async (prompt, opts) => {
        seenOpts.push({ chatUrl: opts?.chatUrl, startNewChat: opts?.startNewChat, prompt });
        return {
          text: seenOpts.length === 1 ? "First turn design\nSTATUS: DONE" : "Second turn refinement\nSTATUS: DONE",
          transport: "gemini_web",
          needsContinue: false,
          chatUrl: "https://gemini.google.com/app/chat_998877",
        };
      },
    });

    const t1 = await orchestrator.think({ task: "Design cache layer", sessionId: "native_chat_1" });
    assert.equal(t1.status, "completed");
    assert.equal(seenOpts[0].chatUrl, undefined);
    assert.equal(seenOpts[0].startNewChat, true);

    const t2 = await orchestrator.think({ task: "Add TTL eviction", sessionId: "native_chat_1" });
    assert.equal(t2.status, "completed");
    assert.equal(seenOpts[1].chatUrl, "https://gemini.google.com/app/chat_998877");
    assert.equal(seenOpts[1].startNewChat, false);
    // Native follow-up skips re-stuffing Turn 1 text since Gemini keeps native context/KV cache
    assert.doesNotMatch(seenOpts[1].prompt, /First turn design/);
    assert.match(seenOpts[1].prompt, /Add TTL eviction/);
  });

  it("auto-resumes existing Gemini conversation by workspace when sessionId is omitted", async () => {
    const seenOpts: Array<{ chatUrl?: string; startNewChat?: boolean; prompt: string }> = [];
    const { orchestrator } = setup({
      aistudioRemaining: 5,
      geminiRemaining: 25,
      geminiThink: async (prompt, opts) => {
        seenOpts.push({ chatUrl: opts?.chatUrl, startNewChat: opts?.startNewChat, prompt });
        return {
          text: "Done in existing chat\nSTATUS: DONE",
          transport: "gemini_web",
          needsContinue: false,
          chatUrl: "https://gemini.google.com/app/ws_chat_001",
        };
      },
    });

    const t1 = await orchestrator.think({
      task: "Initial module setup",
      workspace: "C:\\Users\\Public\\Demo\\ProjectA",
    });
    assert.equal(seenOpts[0].startNewChat, true);

    // Simulate post-/compact or restart: caller omits sessionId, only passes workspace
    const t2 = await orchestrator.think({
      task: "Add unit tests in same Gemini thread",
      workspace: "c:/users/public/demo/projecta/",
    });
    assert.equal(t2.sessionId, t1.sessionId);
    assert.equal(seenOpts[1].chatUrl, "https://gemini.google.com/app/ws_chat_001");
    assert.equal(seenOpts[1].startNewChat, false);
    assert.match(seenOpts[1].prompt, /Add unit tests in same Gemini thread/);
  });

  it("routes directly to Gemini when AI Studio is below 10", async () => {
    const { orchestrator, ledger } = setup({ aistudioRemaining: 9, geminiRemaining: 15 });
    const res = await orchestrator.think({ task: "Fix auth bug" });

    assert.equal(res.status, "completed");
    assert.equal(res.activePool, "gemini");
    assert.equal(res.transportUsed, "gemini_app");
    assert.equal(ledger.getRemaining("aistudio"), 9);
    assert.equal(ledger.getRemaining("gemini"), 14);
  });

  it("automatically continues multi-part thinking on the same pool when STATUS: CONTINUE and quota >= 10", async () => {
    let calls = 0;
    const { orchestrator, ledger } = setup({
      aistudioRemaining: 30,
      geminiRemaining: 20,
      aistudioThink: async () => {
        calls++;
        if (calls === 1) {
          return {
            text: "Part 1: Database schema\nSTATUS: CONTINUE",
            transport: "aistudio_web",
            needsContinue: true,
          };
        }
        return {
          text: "Part 2: API endpoints & tests\nSTATUS: DONE",
          transport: "aistudio_web",
          needsContinue: false,
        };
      },
    });

    const res = await orchestrator.think({ task: "Design full backend" });
    assert.equal(res.status, "completed");
    assert.equal(calls, 2);
    assert.equal(res.activePool, "aistudio");
    assert.equal(ledger.getRemaining("aistudio"), 28);
    assert.match(res.latestThinking, /Part 1: Database schema/);
    assert.match(res.latestThinking, /Part 2: API endpoints & tests/);
  });

  it("summarizes and relays mid-thinking when AI Studio drops below 10 and emits markdown **STATUS: CONTINUE**", async () => {
    let geminiPromptSeen = "";
    const { orchestrator, ledger } = setup({
      aistudioRemaining: 10,
      geminiRemaining: 15,
      aistudioThink: async () => ({
        text: "Draft analysis part 1\n**STATUS: CONTINUE**",
        transport: "aistudio_web",
        needsContinue: true,
      }),
      geminiThink: async (prompt) => {
        geminiPromptSeen = prompt;
        return {
          text: "Completed part 2 plan\n`STATUS: DONE`",
          transport: "gemini_app",
          needsContinue: false,
        };
      },
    });

    const res = await orchestrator.think({ task: "Refactor architecture" });

    assert.equal(res.status, "completed");
    assert.equal(res.activePool, "gemini");
    assert.equal(ledger.getRemaining("aistudio"), 8); // 10 - 1 think - 1 summarize
    assert.equal(ledger.getRemaining("gemini"), 14);
    assert.match(geminiPromptSeen, /HandoffPacket/);
    assert.match(geminiPromptSeen, /Summary from aistudio/);
    assert.match(res.thinkingOutput, /Draft analysis part 1/);
    assert.match(res.thinkingOutput, /Completed part 2 plan/);
  });

  it("handles runtime quota exhaustion in Gemini and relays back to AI Studio", async () => {
    let aistudioSawPartial = "";
    const { orchestrator, ledger } = setup({
      aistudioRemaining: 18,
      geminiRemaining: 15,
      geminiThink: async () => {
        throw new PoolQuotaExhaustedError("gemini", "reached your usage limit", "Gemini partial insight");
      },
      aistudioThink: async (prompt) => {
        aistudioSawPartial = prompt;
        return {
          text: "AI Studio finished it\nSTATUS: DONE",
          transport: "aistudio_web",
          needsContinue: false,
        };
      },
    });

    const res = await orchestrator.think({
      task: "Analyze perf bottleneck",
      preferredPool: "gemini",
    });

    assert.equal(res.status, "completed");
    assert.equal(res.activePool, "aistudio");
    assert.equal(ledger.getRemaining("gemini"), 0);
    assert.equal(ledger.isCoolingDown("gemini"), true);
    assert.match(aistudioSawPartial, /Gemini partial insight/);
  });

  it("fails over on transient DOM/timeout error without zeroing quota, and falls back to Antigravity if all fail", async () => {
    const { orchestrator, ledger } = setup({
      aistudioRemaining: 20,
      geminiRemaining: 15,
      aistudioThink: async () => {
        throw new PoolTransientError("aistudio", "Input selector not found");
      },
    });

    const failoverRes = await orchestrator.think({ task: "Implement retry queue" });
    assert.equal(failoverRes.status, "completed");
    assert.equal(failoverRes.activePool, "gemini");
    // AI Studio daily quota must NOT be wiped out by a transient DOM/network glitch
    assert.equal(ledger.getRemaining("aistudio"), 20);
    assert.equal(ledger.getRemaining("gemini"), 14);

    // Now test both pools throwing transient errors -> clean Antigravity fallback instead of crash
    const bothBroken = setup({
      aistudioRemaining: 20,
      geminiRemaining: 15,
      aistudioThink: async () => {
        throw new PoolTransientError("aistudio", "Timeout");
      },
      geminiThink: async () => {
        throw new PoolTransientError("gemini", "Network offline");
      },
    });
    const fallbackRes = await bothBroken.orchestrator.think({ task: "Offline task" });
    assert.equal(fallbackRes.status, "fallback_to_antigravity");
    assert.equal(fallbackRes.activePool, "antigravity");
  });

  it("falls back to Antigravity when both pools are below threshold 10", async () => {
    const { orchestrator } = setup({ aistudioRemaining: 9, geminiRemaining: 9 });
    const res = await orchestrator.think({ task: "Build new feature" });

    assert.equal(res.status, "fallback_to_antigravity");
    assert.equal(res.activePool, "antigravity");
    assert.equal(res.transportUsed, "antigravity");
  });

  it("falls back to the other pool on auth error without burning quota", async () => {
    const { orchestrator, ledger } = setup({
      aistudioRemaining: 20,
      geminiRemaining: 20,
      aistudioThink: async () => {
        throw new PoolAuthRequiredError("aistudio", "https://accounts.google.com/signin");
      },
    });

    const res = await orchestrator.think({ task: "Review PR" });

    assert.equal(res.status, "completed");
    assert.equal(res.activePool, "gemini");
    assert.equal(ledger.getRemaining("aistudio"), 20);
    assert.equal(ledger.getRemaining("gemini"), 19);
  });
});
