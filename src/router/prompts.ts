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

export function buildThinkingPrompt(task: string, context?: string): string {
  const sections = [
    "你是资深系统架构师与全栈主程。现在本地执行 Agent（Antigravity）将全部「深度思考、构建方案与代码编写」任务委托给你。",
    "你的输出会通过 MCP 返回给 Antigravity，由 Antigravity 直接照你的清单在本地创建/修改文件并执行构建和测试（你无法直接操作本地磁盘，所以务必把代码和命令写全、写准，不要省略）。",
    "",
    "请严格按以下结构输出：",
    "## 深度思考与架构设计",
    "（分析需求、边界条件、技术选型与模块拆分）",
    "",
    "## 完整代码与文件清单",
    "（逐个列出每个需新建或修改的精确文件路径，并给出**可直接落盘运行的完整代码**或精确修改对照块，禁止使用 `// ...其余省略` 敷衍）",
    "",
    "## 构建与验证命令",
    "（按顺序列出依赖安装、编译构建、测试运行与预期通过标准）",
    "",
    "## 风险与注意事项",
    "",
    "在回复最后一行，必须单独输出以下状态标记之一（不要加多余标点）：",
    "- 如果思考、构建步骤和完整代码已经全部给齐可直接交给 Antigravity 落地：`STATUS: DONE`",
    "- 如果代码量极大、本轮尚未列完所有文件需要下一轮继续：`STATUS: CONTINUE`",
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
  const lines = [
    "你是资深系统架构师与全栈主程，正在同一会话（Session）中继续跟进后续问题。请结合此前已完成的思考与代码方案，直接针对本次追问输出精确的增量/完整代码与构建验证命令，供本地 Agent（Antigravity）直接落盘执行。",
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
    "请给出涉及文件的完整/精确修改代码与验证命令，并在最后一行单独输出 `STATUS: DONE`（本轮完成）或 `STATUS: CONTINUE`（仍需下一轮续接）。"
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
  const lines = [
    "继续在当前同一对话中处理本轮新需求/报错修复（请直接基于上方已有的上下文与代码继续推导，不要重复铺垫前文）。",
    "",
    `### 本轮新需求 / 追问\n${followUpTask.trim()}`,
  ];

  if (context && context.trim()) {
    lines.push("", `### 本轮补充上下文 / 报错片段\n${context.trim()}`);
  }

  lines.push(
    "",
    "请直接输出修改后的完整代码/精确变更清单与验证命令，并在最后一行单独输出 `STATUS: DONE` 或 `STATUS: CONTINUE`。"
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
