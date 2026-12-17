import { HandoffPacket, PoolId, SessionRecord } from "../types.js";

const UI_CHROME_LINE_RE =
  /^(?:content_copy|thumb_up|thumb_down|more_vert|volume_up|share|refresh|edit|google|copy code)$/i;

const TRAILING_AISTUDIO_META_RE = /\s*(?:edit)?\d{1,2}:\d{2}\s*(?:AM|PM)\s*[·•]\s*\d+(?:\.\d+)?s\s*$/i;

export function stripUiChromeNoise(raw: string): string {
  const cleanedRaw = raw.replace(TRAILING_AISTUDIO_META_RE, "");
  const lines = cleanedRaw.split(/\r?\n/);
  while (lines.length > 0 && UI_CHROME_LINE_RE.test(lines[lines.length - 1].trim())) {
    lines.pop();
  }
  return lines.join("\n").trim();
}

export type PromptIntent = "qa" | "coding";

const FORCE_QA_PATTERNS: RegExp[] = [
  /暂不改代码/,
  /先不改代码/,
  /不要改代码/,
  /别改代码/,
  /不用写代码/,
  /先回答我/,
  /仅分析/,
  /只分析/,
  /纯问答/,
  /先讨论/,
  /\bno\s+code\s+changes?\b/i,
  /\banswer\s+only\b/i,
];

const STRONG_CODING_PATTERNS: RegExp[] = [
  /(修改|重构|实现|新增|编写|补全|落盘|修复|改造|优化代码|改一下|都修改)/,
  /(报错|异常|崩溃|编译失败|类型错误|测试失败|stack\s*trace|TypeError|ReferenceError|SyntaxError|TS\d{4})/i,
  /(完整代码|精确修改|diff|patch|单元测试|构建命令|脚本)/i,
  /\b[\w./-]+\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cpp|c|h|json|yaml|yml|sh|ps1)\b/i,
];

const QA_QUESTION_PATTERNS: RegExp[] = [
  /(能不能|可不可行|为什么|怎么看|是不是|区别|对比|原理|机制|优缺点|评估|分析一下|解释一下|建议)/,
  /\?$|？$/,
];

export function detectPromptIntent(task: string, context?: string): PromptIntent {
  const combined = `${task ?? ""}\n${context ?? ""}`.trim();
  if (!combined) return "qa";
  if (FORCE_QA_PATTERNS.some((re) => re.test(combined))) return "qa";
  if (STRONG_CODING_PATTERNS.some((re) => re.test(combined))) return "coding";
  if (QA_QUESTION_PATTERNS.some((re) => re.test(combined))) return "qa";
  return "coding";
}

export function buildThinkingPrompt(task: string, context?: string): string {
  const intent = detectPromptIntent(task, context);
  if (intent === "qa") {
    const sections = [
      "请作为资深系统架构师，针对以下问题给出客观、深入、直白的中文解答。",
      "",
      "回答要求：",
      "1. 先给明确结论，再按逻辑分层拆解原因、边界条件与取舍建议；不要套用“完整代码清单 / 构建验证命令”等模板八股文。",
      "2. 严格区分“已验证事实”与“工程推断”，不讲空泛套话；除非问题需要示例，否则不要强行附带无意义代码。",
      "3. 在回复最后一行单独输出 `STATUS: DONE`（不要加多余标点）。",
      "",
      `### 用户问题\n${task.trim()}`,
    ];
    if (context && context.trim()) {
      sections.push("", `### 相关上下文\n${context.trim()}`);
    }
    return sections.join("\n");
  }

  const sections = [
    "请作为资深全栈主程，针对以下开发/排错任务进行深度分析，并输出可直接落盘运行的代码修改方案。",
    "",
    "硬性工程约束：",
    "1. 严格对齐给定上下文中的真实文件路径、类型定义、导出签名与调用约定；禁止捏造不存在的模块或工具函数。",
    "2. 优先复用现有工具与最小侵入改动，避免无故重写无关模块。",
    "3. 完整覆盖边界条件：空值/缺省参数、异步超时与竞态、错误路径回退、资源与弹层清理。",
    "4. 禁止省略关键代码或使用 `// ...其余省略`；小中型文件给完整代码，大文件给精确可定位的修改块。",
    "",
    "请按以下精简结构输出：",
    "## 问题定位与修改要点",
    "## 完整代码与文件清单",
    "## 构建与验证命令",
    "## 风险与边界说明",
    "",
    "在回复最后一行，必须单独输出以下状态标记之一（不要加多余标点）：",
    "- 思考、构建步骤和完整代码已全部给齐：`STATUS: DONE`",
    "- 代码量极大、本轮尚未列完需要下一轮继续：`STATUS: CONTINUE`",
    "",
    `### 用户任务\n${task.trim()}`,
  ];

  if (context && context.trim()) {
    sections.push("", `### 本地项目上下文\n${context.trim()}`);
  }

  return sections.join("\n");
}

export function buildFollowUpPrompt(
  session: SessionRecord,
  followUpTask: string,
  context?: string
): string {
  const intent = detectPromptIntent(followUpTask, context);
  const lines = [
    intent === "qa"
      ? "请结合此前讨论记录，直接、客观地回答本轮追问，无需套用代码清单或构建命令模板。"
      : "你是资深全栈主程，正在同一会话（Session）中继续跟进后续开发/修复任务。请严格对齐已有类型与接口，输出最小侵入、可直接落盘的精确代码与验证命令。",
    "",
    `### 初始任务\n${session.originalTask.trim()}`,
    "",
    "### 前序思考与代码记录（摘录）",
    session.accumulatedThinking.slice(-8000),
    "",
    `### 本轮追问 / 增量任务\n${followUpTask.trim()}`,
  ];

  if (context && context.trim()) {
    lines.push("", `### 补充本地上下文\n${context.trim()}`);
  }

  lines.push(
    "",
    intent === "qa"
      ? "在回复最后一行单独输出 `STATUS: DONE`（不要加多余标点）。"
      : "请给出涉及文件的完整/精确修改代码与验证命令，并在最后一行单独输出 `STATUS: DONE`（本轮完成）或 `STATUS: CONTINUE`（仍需下一轮续接）。"
  );

  return lines.join("\n");
}

/**
 * Concise follow-up prompt when continuing inside the exact same native Web chat thread
 * (maximizes native KV cache hit and avoids re-sending previous turns).
 */
export function buildNativeFollowUpPrompt(
  followUpTask: string,
  context?: string
): string {
  const intent = detectPromptIntent(followUpTask, context);
  if (intent === "qa") {
    const lines = [
      "继续在当前同一对话中直接回答以下追问（基于上方已有上下文即可，不要重复铺垫，也不要强行套用代码清单或构建命令模板）。",
      "",
      `### 本轮追问\n${followUpTask.trim()}`,
    ];
    if (context && context.trim()) {
      lines.push("", `### 补充上下文\n${context.trim()}`);
    }
    lines.push("", "在回复最后一行单独输出 `STATUS: DONE`（不要加多余标点）。");
    return lines.join("\n");
  }

  const lines = [
    "继续在当前同一对话中处理本轮开发/报错修复（请直接基于上方已有上下文与代码继续推导，不要重复铺垫前文）。",
    "要求：严格对齐已有类型与导出签名、最小侵入改动、覆盖空值/超时/异常边界、禁止使用 `// ...省略`。",
    "",
    `### 本轮新需求 / 追问\n${followUpTask.trim()}`,
  ];

  if (context && context.trim()) {
    lines.push("", `### 本轮补充上下文 / 报错片段\n${context.trim()}`);
  }

  lines.push(
    "",
    "请直接输出修改要点、完整代码/精确变更块与验证命令，并在最后一行单独输出 `STATUS: DONE` 或 `STATUS: CONTINUE`。"
  );

  return lines.join("\n");
}

export function buildHandoffSummaryPrompt(
  originalTask: string,
  accumulatedThinking: string
): string {
  return [
    "当前模型额度即将到达安全阈值，需要把思考接力交给下一个模型池继续推进。",
    "请你立刻压缩并总结截至目前的全部思考进展，仅输出一段严格合法的 JSON（不要输出多余解释），字段如下：",
    "{",
    '  "summary": "一句话概括目前分析到的核心结论",',
    '  "completedPoints": ["已确定的结论或设计点1", "点2"],',
    '  "openQuestions": ["尚未解决或需要下一棒继续推导的问题1"],',
    '  "nextStep": "下一棒模型或执行器最应该立刻接着思考/执行的动作"',
    "}",
    "",
    `### 原始任务\n${originalTask.trim()}`,
    "",
    `### 已有思考记录\n${accumulatedThinking.slice(-12000)}`,
  ].join("\n");
}

export function buildResumePrompt(
  task: string,
  packet: HandoffPacket,
  context?: string
): string {
  const lines = [
    `你是接力思考的下一棒专家模型（上一棒来自 ${packet.sourcePool}）。请直接基于已有交接结论继续思考，不要重复已经完成的基础分析。`,
    "",
    "### 当前任务",
    task.trim(),
    "",
    "### 上一棒交接包 (HandoffPacket)",
    `- 总结: ${packet.summary}`,
    `- 已确定要点: ${packet.completedPoints.join("；") || "无"}`,
    `- 待解决/待深化: ${packet.openQuestions.join("；") || "无"}`,
    `- 建议下一步: ${packet.nextStep}`,
  ];

  if (packet.accumulatedDraft.trim()) {
    lines.push("", "### 上一棒草稿摘录", packet.accumulatedDraft.slice(-6000));
  }

  if (context && context.trim()) {
    lines.push("", "### 补充本地上下文", context.trim());
  }

  lines.push(
    "",
    "请补完剩余深度分析、构建命令与可直接落盘的完整代码清单（禁止省略关键代码）。",
    "在回复最后一行单独输出 `STATUS: DONE`（已完成）或 `STATUS: CONTINUE`（仍需续接）。"
  );

  return lines.join("\n");
}

export function parseThinkingOutput(rawText: string): {
  cleanText: string;
  needsContinue: boolean;
} {
  const sanitized = stripUiChromeNoise(rawText);
  // Match STATUS: DONE / CONTINUE on its own line OR immediately after sentence punctuation
  const statusRegex = /(?:^|\n|\s)\s*(?:>\s*)?[*`_~]*STATUS:\s*(DONE|CONTINUE)[*`_~.\s]*$/i;
  const match = sanitized.match(statusRegex);
  if (!match) {
    // Also handle punctuation directly glued to STATUS (e.g. "连通。STATUS: DONE")
    const gluedRegex = /[*`_~]*STATUS:\s*(DONE|CONTINUE)[*`_~.\s]*$/i;
    const glued = sanitized.match(gluedRegex);
    if (!glued) {
      return { cleanText: sanitized, needsContinue: false };
    }
    const flag = glued[1].toUpperCase();
    const cleanText = stripUiChromeNoise(sanitized.slice(0, glued.index ?? sanitized.length));
    return { cleanText, needsContinue: flag === "CONTINUE" };
  }
  const flag = match[1].toUpperCase();
  const cleanText = stripUiChromeNoise(sanitized.slice(0, match.index ?? sanitized.length));
  return {
    cleanText,
    needsContinue: flag === "CONTINUE",
  };
}

export function parseHandoffPacketFromSummary(
  sessionId: string,
  originalTask: string,
  sourcePool: PoolId,
  summaryRaw: string,
  accumulatedDraft: string
): HandoffPacket {
  const now = new Date().toISOString();
  const jsonMatch = summaryRaw.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as Partial<HandoffPacket>;
      return {
        sessionId,
        originalTask,
        summary:
          typeof parsed.summary === "string" && parsed.summary.trim()
            ? parsed.summary.trim()
            : summaryRaw.slice(0, 600),
        completedPoints: Array.isArray(parsed.completedPoints)
          ? parsed.completedPoints.map(String)
          : [],
        openQuestions: Array.isArray(parsed.openQuestions)
          ? parsed.openQuestions.map(String)
          : [],
        nextStep:
          typeof parsed.nextStep === "string" && parsed.nextStep.trim()
            ? parsed.nextStep.trim()
            : "继续完成剩余设计并交由 Antigravity 执行。",
        accumulatedDraft,
        sourcePool,
        createdAt: now,
      };
    } catch {
      // Fall back to plain text wrapper
    }
  }

  return {
    sessionId,
    originalTask,
    summary: summaryRaw.trim().slice(0, 800) || "上一棒已完成部分分析，等待续接。",
    completedPoints: [],
    openQuestions: ["基于已有草稿继续完成方案细节"],
    nextStep: "继续推导可执行修改步骤与验证方式。",
    accumulatedDraft,
    sourcePool,
    createdAt: now,
  };
}
