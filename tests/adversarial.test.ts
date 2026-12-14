import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { acquireFileLock } from "../src/browser/file-lock.js";
import { createDefaultConfig, expandEnvPath, loadConfig } from "../src/config.js";
import {
  classifyInlineTurnError,
  isAuthGateUrl,
  isUnsupportedRegionUrl,
  matchQuotaAlertText,
} from "../src/providers/web-runner.js";
import { parseThinkingOutput } from "../src/router/prompts.js";

describe("Adversarial Regression Suite", () => {
  const tempDirs: string[] = [];

  after(() => {
    for (const d of tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("does not self-poison quota when alert/status contains normal words or HTTP 429 discussion", () => {
    const cfg = createDefaultConfig();
    const aiKw = cfg.selectors.aiStudio.quotaErrorKeywords;
    const gemKw = cfg.selectors.gemini.quotaErrorKeywords;

    // Bare keywords like "429", "quota", "配额", "rate limit" must NOT be in defaults
    for (const dangerousBare of ["429", "quota", "配额", "rate limit"]) {
      assert.equal(aiKw.includes(dangerousBare), false, `AI Studio keywords must not include bare "${dangerousBare}"`);
      assert.equal(gemKw.includes(dangerousBare), false, `Gemini keywords must not include bare "${dangerousBare}"`);
    }

    // Benign UI status toasts must NOT match
    assert.equal(
      matchQuotaAlertText(["Draft saved", "Copied HTTP 429 handler snippet", "配额管理模块已保存"], aiKw),
      null
    );

    // Oversized text blocks (>600 chars, e.g. accidental container) are ignored
    assert.equal(
      matchQuotaAlertText(["quota exceeded ".repeat(60)], aiKw),
      null
    );

    // Genuine rate-limit alert banners MUST match
    assert.ok(matchQuotaAlertText(["Error: Quota exceeded for model gemini-pro"], aiKw));
    assert.ok(matchQuotaAlertText(["You've reached your usage limit. Try again later."], gemKw));
    assert.ok(matchQuotaAlertText(["您已达到使用上限，请稍后再试"], gemKw));
  });

  it("parses markdown-decorated STATUS markers and strips Angular Material toolbar noise", () => {
    const raw1 = "Here is the plan.\n\n**STATUS: CONTINUE**\ncontent_copy\nthumb_up\nthumb_down";
    const parsed1 = parseThinkingOutput(raw1);
    assert.equal(parsed1.needsContinue, true);
    assert.equal(parsed1.cleanText, "Here is the plan.");

    const raw2 = "Final step list.\n> `STATUS: DONE.`\nmore_vert";
    const parsed2 = parseThinkingOutput(raw2);
    assert.equal(parsed2.needsContinue, false);
    assert.equal(parsed2.cleanText, "Final step list.");

    const raw3 = "校验响应包含暗号即可确认连通。STATUS: DONE";
    const parsed3 = parseThinkingOutput(raw3);
    assert.equal(parsed3.needsContinue, false);
    assert.equal(parsed3.cleanText, "校验响应包含暗号即可确认连通。");
  });

  it("recovers dead-PID stale locks and serializes concurrent file lock contenders", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-pool-lock-"));
    tempDirs.push(dir);
    const lockFile = path.join(dir, "browser.lock");

    // Plant a stale lock owned by a non-existent PID
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: 99999999, acquiredAt: Date.now() }),
      "utf8"
    );

    const release1 = await acquireFileLock(lockFile, { timeoutMs: 2000, pollMs: 30 });
    const events: string[] = [];
    events.push("lock1-acquired");

    const contender = (async () => {
      const release2 = await acquireFileLock(lockFile, { timeoutMs: 3000, pollMs: 30 });
      events.push("lock2-acquired");
      release2();
    })();

    await new Promise((r) => setTimeout(r, 120));
    events.push("lock1-releasing");
    release1();
    await contender;

    assert.deepEqual(events, ["lock1-acquired", "lock1-releasing", "lock2-acquired"]);
    assert.equal(fs.existsSync(lockFile), false);
  });

  it("expands ~, Windows %VAR%, and Unix $VAR in config paths", () => {
    process.env.GEMINI_POOL_TEST_VAR = "custom_dir";
    assert.ok(expandEnvPath("~/profile").startsWith(os.homedir()));
    assert.equal(expandEnvPath("%GEMINI_POOL_TEST_VAR%/sub"), "custom_dir/sub");
    assert.equal(expandEnvPath("${GEMINI_POOL_TEST_VAR}/sub"), "custom_dir/sub");
    delete process.env.GEMINI_POOL_TEST_VAR;
  });

  it("targets turn-level containers (never child ms-cmark-node / .markdown chunks) and clamps bad config numbers", () => {
    const cfg = createDefaultConfig();
    for (const sel of cfg.selectors.aiStudio.responseTurn) {
      assert.equal(sel.endsWith("ms-cmark-node"), false, `Selector "${sel}" would truncate multi-chunk answers`);
    }
    for (const sel of cfg.selectors.gemini.responseTurn) {
      assert.equal(sel.endsWith(".markdown"), false, `Selector "${sel}" would truncate multi-block answers`);
    }

    assert.equal(isAuthGateUrl("https://accounts.google.com/v3/signin/identifier"), true);
    assert.equal(isAuthGateUrl("https://ai.google.dev/aistudio"), true);
    assert.equal(isAuthGateUrl("https://aistudio.google.com/prompts/new_chat"), false);
    assert.equal(isUnsupportedRegionUrl("https://aistudio.google.com/docs/available-regions"), true);
    assert.equal(isUnsupportedRegionUrl("https://aistudio.google.com/prompts/new_chat"), false);

    // Inline AI Studio turn errors (account verification & inline quota errors)
    const verifyErr = classifyInlineTurnError(
      "aistudio",
      "error Your account must be verified before it can continue using the Gemini API. Verify your account at https://aistudio.google.com/verify-account.",
      cfg.selectors.aiStudio.quotaErrorKeywords
    );
    assert.equal(verifyErr?.name, "PoolAuthRequiredError");

    const inlineQuotaErr = classifyInlineTurnError(
      "aistudio",
      "error You exceeded your current quota, please check your plan.",
      cfg.selectors.aiStudio.quotaErrorKeywords
    );
    assert.equal(inlineQuotaErr?.name, "PoolQuotaExhaustedError");

    // Normal answer mentioning verify-account in a code comment must NOT trigger
    const benignTurn = classifyInlineTurnError(
      "aistudio",
      "## 修改方案\n正常的技术方案文本，不含错误前缀。",
      cfg.selectors.aiStudio.quotaErrorKeywords
    );
    assert.equal(benignTurn, null);

    // Clamp broken/negative config numbers written by beginner typo
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-pool-badcfg-"));
    tempDirs.push(dir);
    const badCfgPath = path.join(dir, "bad-config.json");
    fs.writeFileSync(
      badCfgPath,
      JSON.stringify({
        handoffThreshold: -5,
        pools: { aistudio: { dailyLimit: 0, cooldownMinutes: -10 } },
        browser: { responseTimeoutMs: 10, stabilityMs: -1 },
      }),
      "utf8"
    );
    const loaded = loadConfig(badCfgPath);
    assert.equal(loaded.handoffThreshold, 10);
    assert.equal(loaded.pools.aistudio.dailyLimit, 1);
    assert.equal(loaded.pools.aistudio.cooldownMinutes, 1);
    assert.equal(loaded.browser.responseTimeoutMs, 5000);
    assert.equal(loaded.browser.stabilityMs, 500);
  });
});
