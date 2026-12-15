#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BrowserManager } from "./browser/browser-manager.js";
import { runCli } from "./cli.js";
import { loadConfig, resolveProjectRoot } from "./config.js";
import { logger } from "./logger.js";
import { AiStudioWebProvider } from "./providers/aistudio-web.js";
import { ApiThinkingProvider } from "./providers/api-provider.js";
import { detectGeminiDesktopApp } from "./providers/gemini-app-detector.js";
import { GeminiWebProvider } from "./providers/gemini-web.js";
import { pullLatestWebTurn } from "./providers/web-runner.js";
import { QuotaLedger } from "./quota/ledger.js";
import { PoolOrchestrator } from "./router/orchestrator.js";
import { SessionStore } from "./router/session-store.js";
import { ALL_POOL_IDS, PoolAuthRequiredError } from "./types.js";

const CLI_COMMANDS = new Set([
  "quickstart",
  "setup",
  "login",
  "doctor",
  "status",
  "help",
  "--help",
  "-h",
  "--version",
  "-v",
]);

const POOL_ENUM = z.enum(ALL_POOL_IDS);

function jsonResult(payload: unknown, isError = false) {
  return {
    isError,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function readPackageVersion(): string {
  try {
    const pkgPath = path.join(resolveProjectRoot(), "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? "1.2.0";
  } catch {
    return "1.2.0";
  }
}

async function startMcpServer(): Promise<void> {
  const config = loadConfig();
  const ledger = QuotaLedger.fromConfig(config);
  const sessions = new SessionStore(config.dataDir);
  const browserManager = new BrowserManager(config);

  const freeApiProvider = new ApiThinkingProvider("aistudio_api", config.pools.aistudio_api);
  const bonusApiProvider = new ApiThinkingProvider("bonus_api", config.pools.bonus_api);
  const aistudioProvider = new AiStudioWebProvider(config, browserManager);
  const geminiProvider = new GeminiWebProvider(config, browserManager);

  const orchestrator = new PoolOrchestrator({
    config,
    ledger,
    sessions,
    providers: {
      aistudio_api: freeApiProvider,
      bonus_api: bonusApiProvider,
      aistudio: aistudioProvider,
      gemini: geminiProvider,
    },
  });

  const server = new McpServer({
    name: "gemini-pool",
    version: readPackageVersion(),
  });

  server.tool(
    "pool_think",
    "Send a thinking/planning request across enabled Gemini quota pools (default Web-only: AI Studio Web -> Gemini Desktop/Web; optional opt-in: Free API & Bonus/Trial API) with quota>=10 handoff summarization and Antigravity fallback.",
    {
      task: z
        .string()
        .trim()
        .min(1)
        .describe("The user task or engineering problem to think through."),
      context: z
        .string()
        .optional()
        .describe("Relevant local files, constraints, errors, or code snippets."),
      session_id: z
        .string()
        .optional()
        .describe("Optional session ID to continue or relay an existing thinking chain."),
      workspace: z
        .string()
        .optional()
        .describe(
          "Current project/workspace path; when session_id is omitted (e.g. after /compact or restart), auto-resumes the latest Gemini conversation for this workspace."
        ),
      chat_url: z
        .string()
        .optional()
        .describe("Optional explicit Gemini/AI Studio conversation URL to continue directly inside that chat."),
      preferred_pool: POOL_ENUM.optional().describe(
        "Optional preferred starting pool (must be enabled in config.json)."
      ),
      force_handoff: z
        .boolean()
        .optional()
        .describe(
          "If true, summarize and hand off from the session's previous pool to the next available pool."
        ),
    },
    async (args) => {
      try {
        const result = await orchestrator.think({
          task: args.task,
          context: args.context,
          sessionId: args.session_id,
          workspace: args.workspace,
          chatUrl: args.chat_url,
          preferredPool: args.preferred_pool,
          forceHandoff: args.force_handoff,
        });
        return jsonResult(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error("pool_think failed", { error: message });
        return jsonResult(
          {
            status: "error",
            error: message,
            quota: ledger.getStatus(),
            instructionForAntigravity:
              "外部思考池调用出现异常，请先检查登录状态或配置；当前任务可由 Antigravity 直接思考并执行。",
          },
          true
        );
      }
    }
  );

  server.tool(
    "pool_quota_status",
    "Inspect enabled/disabled pools, estimated remaining quota, lifetime cap (for bonus API), cooldown state, threshold (>=10), and active Gemini transport.",
    {},
    async () => {
      const appInfo = await detectGeminiDesktopApp(config);
      const activeChain = config.priority.filter((p) => ledger.isEnabled(p));
      return jsonResult({
        activeChain: [...activeChain, "antigravity"],
        quota: ledger.getStatus(),
        priority: config.priority,
        geminiTransport: {
          active: geminiProvider.transport,
          desktopApp: appInfo,
        },
      });
    }
  );

  server.tool(
    "pool_quota_calibrate",
    "Manually calibrate remaining quota, daily limit, threshold, reset usage/lifetime counters, or clear cooldown for a pool.",
    {
      pool: POOL_ENUM.describe("Target quota pool."),
      remaining: z.number().int().min(0).optional().describe("Set estimated remaining requests."),
      daily_limit: z.number().int().min(1).optional().describe("Update daily limit."),
      threshold: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("Update handoff safety threshold (default 10)."),
      clear_cooldown: z
        .boolean()
        .optional()
        .describe("If true, clear exhausted cooldown immediately."),
      reset_usage: z
        .boolean()
        .optional()
        .describe("If true, reset daily used count to 0 and restore remaining to dailyLimit."),
      reset_lifetime: z
        .boolean()
        .optional()
        .describe("If true, reset lifetimeUsed counter (for bonus_api totalQuotaLimit)."),
    },
    async (args) => {
      const updated = ledger.calibrate(args.pool, {
        remaining: args.remaining,
        dailyLimit: args.daily_limit,
        threshold: args.threshold,
        clearCooldown: args.clear_cooldown,
        resetUsage: args.reset_usage,
        resetLifetime: args.reset_lifetime,
      });
      return jsonResult({ updated, quota: ledger.getStatus() });
    }
  );

  server.tool(
    "pool_handoff_inspect",
    "Inspect a thinking session's handoff history, turns, and HandoffPacket, or list recent sessions.",
    {
      session_id: z
        .string()
        .optional()
        .describe("Session ID to inspect. Omit to list recent sessions."),
    },
    async (args) => {
      if (args.session_id) {
        const record = sessions.get(args.session_id);
        if (!record) {
          return jsonResult({ found: false, session_id: args.session_id }, true);
        }
        return jsonResult({ found: true, session: record });
      }
      const recent = sessions.listRecent(10).map((s) => ({
        sessionId: s.sessionId,
        status: s.status,
        lastPool: s.lastPool,
        lastTransport: s.lastTransport,
        turnCount: s.turns?.length ?? 0,
        handoffCount: s.history.length,
        updatedAt: s.updatedAt,
        originalTask: s.originalTask.slice(0, 120),
      }));
      return jsonResult({ recentSessions: recent });
    }
  );

  server.tool(
    "pool_browser_login",
    "Open the persistent Chrome/Edge profile window at AI Studio and/or Gemini Web for one-time manual Google login.",
    {
      target: z
        .enum(["both", "aistudio", "gemini"])
        .optional()
        .describe("Which web UI(s) to open."),
    },
    async (args) => {
      const target = args.target ?? "both";
      try {
        const openedUrls = await browserManager.openLoginWindow(target);
        return jsonResult({
          openedUrls,
          userDataDir: config.browser.userDataDir,
          message:
            "请在弹出的浏览器窗口中完成 Google 登录；登录态会持久化保存在本地目录，后续无需重复登录。",
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error("pool_browser_login failed", { error: message });
        return jsonResult(
          {
            status: "error",
            error: message,
            hint: "请确认本机已安装 Chrome/Edge 浏览器，或在 config.json 中填写正确的 browser.executablePath。",
          },
          true
        );
      }
    }
  );

  server.tool(
    "pool_detect_env",
    "Detect installed Chrome/Edge/Brave browser, Gemini desktop app (shortcut/exe/CDP), enabled pools, and config paths.",
    {},
    async () => {
      const desktopApp = await detectGeminiDesktopApp(config);
      return jsonResult({
        platform: process.platform,
        nodeVersion: process.version,
        projectRoot: config.projectRoot,
        dataDir: config.dataDir,
        enabledPools: config.priority.filter((p) => ledger.isEnabled(p)),
        browserExecutable: config.browser.executablePath || null,
        userDataDir: config.browser.userDataDir,
        desktopApp,
      });
    }
  );

  server.tool(
    "pool_pull_latest",
    "Pull the latest model response from Gemini Web (or AI Studio Web) — useful after chatting directly in Gemini Web/Desktop App so Antigravity can execute the generated code locally without consuming extra quota.",
    {
      source: z
        .enum(["gemini", "aistudio"])
        .optional()
        .describe("Which web pool tab/history to read from (default: gemini)."),
      chat_url: z
        .string()
        .optional()
        .describe("Optional specific conversation URL to open before reading."),
    },
    async (args) => {
      const source = args.source ?? "gemini";
      const defaultUrl =
        source === "aistudio" ? config.pools.aistudio.url : config.pools.gemini.url;
      const selectors =
        source === "aistudio" ? config.selectors.aiStudio : config.selectors.gemini;

      try {
        const pulled = await browserManager.withLock(async () => {
          const page = await browserManager.getPage(source, defaultUrl);
          return await pullLatestWebTurn(page, {
            pool: source,
            defaultUrl,
            chatUrl: args.chat_url,
            selectors,
          });
        });

        if (!pulled.latestText) {
          return jsonResult({
            status: "empty",
            pool: pulled.pool,
            url: pulled.url,
            turnCount: pulled.turnCount,
            message:
              "未检测到当前页面有已生成的模型回复。请先在 Gemini 打开对应对话（或传入 chat_url）后再拉取。",
          });
        }

        return jsonResult({
          status: "completed",
          pool: pulled.pool,
          url: pulled.url,
          turnCount: pulled.turnCount,
          latestResponse: pulled.latestText,
          instructionForAntigravity:
            "已从外部 Gemini 对话抓取最新回复（未消耗额外池配额）。请直接按 latestResponse 中的代码与命令在本地落盘、构建并验证。",
        });
      } catch (err) {
        if (err instanceof PoolAuthRequiredError) {
          return jsonResult({
            status: "auth_required",
            pool: err.pool,
            url: err.url,
            message: err.message,
          });
        }
        const message = err instanceof Error ? err.message : String(err);
        logger.error("pool_pull_latest failed", { error: message });
        return jsonResult({ status: "error", error: message }, true);
      }
    }
  );

  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const cleanExit = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await browserManager.close();
    process.exit(0);
  };

  transport.onclose = () => {
    void cleanExit();
  };
  process.stdin.on("end", () => {
    void cleanExit();
  });
  process.stdin.on("close", () => {
    void cleanExit();
  });

  await server.connect(transport);
  logger.info("gemini-pool MCP server connected via stdio");
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length > 0 && CLI_COMMANDS.has(argv[0])) {
    const code = await runCli(argv);
    process.exit(code);
  }
  await startMcpServer();
}

main().catch((err) => {
  logger.error("Fatal error in gemini-pool MCP server", {
    error: err instanceof Error ? err.stack ?? err.message : String(err),
  });
  process.exit(1);
});
