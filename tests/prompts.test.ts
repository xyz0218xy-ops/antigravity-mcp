import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildFollowUpPrompt,
  buildNativeFollowUpPrompt,
  buildThinkingPrompt,
  detectPromptIntent,
  parseThinkingOutput,
} from "../src/router/prompts.js";
import { SessionRecord } from "../src/types.js";

describe("Prompt intent routing & templates", () => {
  it("routes Q&A and analysis questions to qa intent without coding boilerplate", () => {
    assert.equal(detectPromptIntent("我们能不能算出具体剩余额度？先回答我"), "qa");
    assert.equal(detectPromptIntent("为什么 Gemini Neon 写的怪怪的？"), "qa");
    assert.equal(detectPromptIntent("请修改 src/index.ts，先不改代码，仅分析可行性"), "qa");

    const qaPrompt = buildThinkingPrompt("为什么 Gemini Neon 写的怪怪的？");
    assert.ok(!qaPrompt.includes("完整代码与文件清单"));
    assert.ok(!qaPrompt.includes("构建与验证命令"));
    assert.ok(qaPrompt.includes("STATUS: DONE"));

    const qaFollowUp = buildNativeFollowUpPrompt("是不是提示词的问题？");
    assert.ok(!qaFollowUp.includes("精确变更块"));
    assert.ok(qaFollowUp.includes("STATUS: DONE"));
  });

  it("routes implementation, bugfix, and file-targeted tasks to coding intent with engineering constraints", () => {
    assert.equal(detectPromptIntent("修改 src/providers/web-runner.ts 修复续聊超时"), "coding");
    assert.equal(detectPromptIntent("npm run build 报错 TS2345，帮我修复"), "coding");
    assert.equal(detectPromptIntent("都修改"), "coding");

    const codingPrompt = buildThinkingPrompt("修改 src/router/prompts.ts 增加意图分流");
    assert.ok(codingPrompt.includes("硬性工程约束"));
    assert.ok(codingPrompt.includes("## 完整代码与文件清单"));
    assert.ok(codingPrompt.includes("STATUS: CONTINUE"));

    const codingFollowUp = buildNativeFollowUpPrompt("请修复 web-runner.ts 的空指针异常");
    assert.ok(codingFollowUp.includes("严格对齐已有类型与导出签名"));
  });

  it("keeps buildFollowUpPrompt and parseThinkingOutput backward compatible", () => {
    const fakeSession: SessionRecord = {
      sessionId: "sess_test",
      originalTask: "实现功能",
      lastPool: "gemini",
      lastTransport: "gemini_web",
      status: "active",
      accumulatedThinking: "已有分析",
      handoffPacket: null,
      history: [],
      createdAt: "2026-12-17T00:00:00.000Z",
      updatedAt: "2026-12-17T00:00:00.000Z",
    };

    const followUpQa = buildFollowUpPrompt(fakeSession, "为什么这样设计？");
    assert.ok(followUpQa.includes("无需套用代码清单或构建命令模板"));

    const parsed = parseThinkingOutput("这是直接的回答。\nSTATUS: DONE");
    assert.equal(parsed.cleanText, "这是直接的回答。");
    assert.equal(parsed.needsContinue, false);
  });
});
