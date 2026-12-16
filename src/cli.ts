import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { BrowserManager } from "./browser/browser-manager.js";
import { loadConfig, resolveProjectRoot } from "./config.js";
import { detectGeminiDesktopApp } from "./providers/gemini-app-detector.js";
import { isAuthGateUrl } from "./providers/web-runner.js";
import { QuotaLedger } from "./quota/ledger.js";
import { SessionStore } from "./router/session-store.js";

export type SupportedClient = "antigravity" | "cursor" | "windsurf" | "claude" | "print";

export function resolveClientConfigPath(client: Exclude<SupportedClient, "print">): string {
  const home = os.homedir();
  switch (client) {
    case "antigravity":
      return path.join(home, ".gemini", "config", "mcp_config.json");
    case "cursor":
      return path.join(home, ".cursor", "mcp.json");
    case "windsurf":
      return path.join(home, ".codeium", "windsurf", "mcp_config.json");
    case "claude":
      if (process.platform === "win32") {
        const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
        return path.join(appData, "Claude", "claude_desktop_config.json");
      }
      if (process.platform === "darwin") {
        return path.join(
          home,
          "Library",
          "Application Support",
          "Claude",
          "claude_desktop_config.json"
        );
      }
      return path.join(home, ".config", "Claude", "claude_desktop_config.json");
  }
}

export function buildMcpServerEntry(projectRoot = resolveProjectRoot()) {
  const entryScript = path.join(projectRoot, "dist", "index.js");
  return {
    command: "node",
    args: [entryScript],
  };
}

function writeOut(line = ""): void {
  process.stdout.write(line + "\n");
}

function getLoginMarkerPath(dataDir: string): string {
  return path.join(dataDir, "login-state.json");
}

export function hasSavedLoginMarker(dataDir: string, userDataDir: string): boolean {
  if (fs.existsSync(getLoginMarkerPath(dataDir))) {
    return true;
  }
  // Fallback: check actual Chromium cookie SQLite file inside Default profile
  const cookieCandidates = [
    path.join(userDataDir, "Default", "Network", "Cookies"),
    path.join(userDataDir, "Default", "Cookies"),
  ];
  return cookieCandidates.some((p) => fs.existsSync(p));
}

function recordLoginMarker(dataDir: string): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      getLoginMarkerPath(dataDir),
      JSON.stringify({ verifiedAt: new Date().toISOString() }, null, 2),
      "utf8"
    );
  } catch {
    // non-fatal
  }
}

function printHelp(): void {
  writeOut(`gemini-pool-mcp — 多池接力思考路由器 (MCP Server)

最简小白用法:
  Windows 双击运行 "一键安装配置.bat"  或执行:  npm run quickstart

命令行用法:
  gemini-pool-mcp                     启动 MCP stdio 服务 (默认)
  gemini-pool-mcp quickstart          一键完成：环境自检 + 自动注册 IDE + 弹窗登录 Google
  gemini-pool-mcp setup [options]     仅注册 MCP 配置到 AI 客户端
  gemini-pool-mcp login [target]      弹出持久化浏览器登录 Google (关窗或按回车自动保存)
  gemini-pool-mcp doctor              检查 Node、浏览器、桌面端、登录状态与配额账本
  gemini-pool-mcp status              查看当前各池剩余额度与最近接力记录
  gemini-pool-mcp --help              查看帮助

Setup / Quickstart 选项:
  --client <antigravity|cursor|windsurf|claude|print>   目标客户端 (默认: antigravity)
  --config-path <path>                                  自定义 MCP 配置文件路径
  --global-rule                                         同时写入 Antigravity 全局自动外脑规则
  --skip-login                                          quickstart 时跳过弹出浏览器登录
  --force-login                                         quickstart 时强制重新弹出浏览器登录
  --dry-run                                             仅预览将写入的配置，不修改磁盘
`);
}

export function upsertGlobalRuleContent(existingContent: string, ruleBody: string): string {
  const START = "<!-- gemini-pool-mcp:start -->";
  const END = "<!-- gemini-pool-mcp:end -->";
  const block = `${START}\n${ruleBody.trim()}\n${END}`;

  if (!existingContent.trim()) {
    return `---\ntrigger: always_on\n---\n\n${block}\n`;
  }

  const startIdx = existingContent.indexOf(START);
  const endIdx = existingContent.indexOf(END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    return (
      existingContent.slice(0, startIdx).trimEnd() +
      "\n\n" +
      block +
      "\n" +
      existingContent.slice(endIdx + END.length).trimStart()
    );
  }

  return `${existingContent.trimEnd()}\n\n${block}\n`;
}

export async function runSetupCommand(args: string[]): Promise<number> {
  const projectRoot = resolveProjectRoot();
  const entryScript = path.join(projectRoot, "dist", "index.js");

  let client: SupportedClient = "antigravity";
  let customConfigPath = "";
  let customRulePath = "";
  let installGlobalRule = false;
  let dryRun = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--client" && args[i + 1]) {
      const val = args[++i].toLowerCase();
      if (
        val === "antigravity" ||
        val === "cursor" ||
        val === "windsurf" ||
        val === "claude" ||
        val === "print"
      ) {
        client = val;
      } else {
        writeOut(`Unknown --client "${val}". Supported: antigravity, cursor, windsurf, claude, print`);
        return 1;
      }
    } else if (a === "--config-path" && args[i + 1]) {
      customConfigPath = path.resolve(args[++i]);
    } else if (a === "--rule-path" && args[i + 1]) {
      customRulePath = path.resolve(args[++i]);
    } else if (a === "--global-rule") {
      installGlobalRule = true;
    } else if (a === "--dry-run") {
      dryRun = true;
    }
  }

  loadConfig();

  const serverEntry = buildMcpServerEntry(projectRoot);
  if (client === "print") {
    writeOut(
      JSON.stringify(
        {
          mcpServers: {
            "gemini-pool": serverEntry,
          },
        },
        null,
        2
      )
    );
    return 0;
  }

  if (!fs.existsSync(entryScript) && !dryRun) {
    writeOut(`Build output missing at ${entryScript}. Run "npm run build" first.`);
    return 1;
  }

  const targetPath = customConfigPath || resolveClientConfigPath(client);
  let parsed: Record<string, any> = { mcpServers: {} };
  if (fs.existsSync(targetPath)) {
    try {
      parsed = JSON.parse(fs.readFileSync(targetPath, "utf8")) as Record<string, any>;
    } catch (err) {
      writeOut(
        `Error: Existing MCP config at ${targetPath} is not valid JSON (${err instanceof Error ? err.message : String(err)}). Aborting to avoid data loss.`
      );
      return 1;
    }
  }

  if (!parsed.mcpServers || typeof parsed.mcpServers !== "object") {
    parsed.mcpServers = {};
  }
  parsed.mcpServers["gemini-pool"] = serverEntry;
  const outputJson = JSON.stringify(parsed, null, 2) + "\n";

  if (dryRun) {
    writeOut(`[Dry Run] Would update ${targetPath} with:\n${outputJson}`);
    return 0;
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  if (fs.existsSync(targetPath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupPath = `${targetPath}.bak-${stamp}`;
    fs.copyFileSync(targetPath, backupPath);
    writeOut(`[备份] 已备份原 MCP 配置至: ${backupPath}`);
  }

  fs.writeFileSync(targetPath, outputJson, "utf8");
  writeOut(`[成功] 已将 "gemini-pool" 注册到 ${client} 配置: ${targetPath}`);

  const ruleSrc = path.join(projectRoot, "rules", "AGENTS.md");
  if (installGlobalRule && client === "antigravity" && fs.existsSync(ruleSrc)) {
    const dest = customRulePath || path.join(os.homedir(), ".gemini", "config", "GEMINI.md");
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    let existingRule = "";
    if (fs.existsSync(dest)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const ruleBackup = `${dest}.bak-${stamp}`;
      fs.copyFileSync(dest, ruleBackup);
      writeOut(`[备份] 已备份原全局规则至: ${ruleBackup}`);
      existingRule = fs.readFileSync(dest, "utf8");
    }
    const ruleBody = fs.readFileSync(ruleSrc, "utf8");
    const mergedRule = upsertGlobalRuleContent(existingRule, ruleBody);
    fs.writeFileSync(dest, mergedRule, "utf8");
    writeOut(`[成功] 已无损写入全局自动外脑思考规则: ${dest}`);
  } else if (client === "antigravity") {
    writeOut(`[提示] 如需全局自动优先生效，可加 --global-rule，或将 ${ruleSrc} 复制到单个项目根目录。`);
  }

  return 0;
}

export async function runDoctorCommand(): Promise<number> {
  const config = loadConfig();
  const ledger = QuotaLedger.fromConfig(config);
  const desktopApp = await detectGeminiDesktopApp(config);
  const nodeMajor = Number(process.versions.node.split(".")[0]);

  const needsBrowser = config.pools.aistudio.enabled || config.pools.gemini.enabled;
  const browserPresent = Boolean(
    config.browser.executablePath && fs.existsSync(config.browser.executablePath)
  );

  const checks: Array<{ ok: boolean; label: string; detail: string }> = [
    {
      ok: nodeMajor >= 20,
      label: "Node.js Runtime (>=20)",
      detail: process.version,
    },
    {
      ok: !needsBrowser || browserPresent,
      label: "Chromium Browser (Chrome / Edge / Brave)",
      detail: browserPresent
        ? config.browser.executablePath
        : needsBrowser
          ? "NOT FOUND — 请先安装 Chrome 或 Edge 浏览器，或在 config.json 中指定 browser.executablePath"
          : "Not required (Web pools disabled; running in API-only mode)",
    },
    {
      ok: fs.existsSync(path.join(config.dataDir, ".gitignore")),
      label: "Data Directory & Cookie Leak Guard",
      detail: config.dataDir,
    },
    {
      ok: fs.existsSync(path.join(config.projectRoot, "dist", "index.js")),
      label: "Compiled MCP Entry (dist/index.js)",
      detail: path.join(config.projectRoot, "dist", "index.js"),
    },
    {
      ok: true,
      label: "Gemini Desktop App (Optional)",
      detail: desktopApp.installed
        ? `Installed (${desktopApp.executablePath}) | CDP ${desktopApp.cdpReachable ? "READY" : "inactive -> web fallback"}`
        : "Not installed -> using Gemini Web automatically",
    },
    {
      ok: true,
      label: "Active Relay Chain",
      detail: `${[...config.priority.filter((p) => ledger.isEnabled(p)), "antigravity"].join(" -> ")} (Optional API pools: aistudio_api=${ledger.isEnabled("aistudio_api") ? "ON" : "OFF"}, bonus_api=${ledger.isEnabled("bonus_api") ? "ON" : "OFF"})`,
    },
    {
      ok: true,
      label: "Quota Ledger",
      detail: `AI Studio Web: ${ledger.getStatus().aistudio.unlimited ? "unlimited" : ledger.getRemaining("aistudio")} | Gemini: ${ledger.getStatus().gemini.unlimited ? "unlimited" : ledger.getRemaining("gemini")} | Free API: ${ledger.isEnabled("aistudio_api") ? ledger.getRemaining("aistudio_api") : "disabled"} | Bonus API: ${ledger.isEnabled("bonus_api") ? ledger.getRemaining("bonus_api") : "disabled"}`,
    },
  ];

  writeOut("=== gemini-pool-mcp Environment Doctor ===");
  let allRequiredOk = true;
  for (const c of checks) {
    writeOut(`${c.ok ? "[PASS]" : "[FAIL]"} ${c.label}: ${c.detail}`);
    if (!c.ok) allRequiredOk = false;
  }

  const loggedIn = hasSavedLoginMarker(config.dataDir, config.browser.userDataDir);
  writeOut(
    `[INFO] Google Login Profile: ${config.browser.userDataDir} (${loggedIn ? "READY (cookies saved)" : "未登录 — 请双击 '一键安装配置.bat' 或运行 'npm run login'"})`
  );

  return allRequiredOk ? 0 : 1;
}

export async function runStatusCommand(): Promise<number> {
  const config = loadConfig();
  const ledger = QuotaLedger.fromConfig(config);
  const sessions = new SessionStore(config.dataDir);
  const status = ledger.getStatus();
  const desktopApp = await detectGeminiDesktopApp(config);

  const activeChain = [...config.priority.filter((p) => ledger.isEnabled(p)), "antigravity"];
  writeOut("=== Gemini Pool Quota Status ===");
  writeOut(`Active Relay Chain: ${activeChain.join(" -> ")}`);
  writeOut(`Handoff Threshold : >= ${status.threshold}`);
  writeOut(
    `Pool [aistudio_api]: ${status.aistudio_api.enabled ? `${status.aistudio_api.remaining}/${status.aistudio_api.dailyLimit} remaining` : "DISABLED (Web-only default)"}`
  );
  writeOut(
    `Pool [bonus_api]   : ${status.bonus_api.enabled ? `${status.bonus_api.remaining}/${status.bonus_api.dailyLimit} remaining (lifetime=${status.bonus_api.lifetimeUsed}/${status.bonus_api.totalQuotaLimit ?? "unlimited"})` : "DISABLED (Web-only default)"}`
  );
  writeOut(
    `Pool [aistudio]    : ${status.aistudio.enabled ? `${status.aistudio.unlimited ? "UNLIMITED" : `${status.aistudio.remaining}/${status.aistudio.dailyLimit} remaining`} | used=${status.aistudio.used} | cooling=${Boolean(status.aistudio.exhaustedUntil)}` : "DISABLED"}`
  );
  writeOut(
    `Pool [gemini]      : ${status.gemini.enabled ? `${status.gemini.unlimited ? "UNLIMITED" : `${status.gemini.remaining}/${status.gemini.dailyLimit} remaining`} | used=${status.gemini.used} | cooling=${Boolean(status.gemini.exhaustedUntil)} | transport=${desktopApp.recommendedTransport}` : "DISABLED"}`
  );

  const recent = sessions.listRecent(5);
  writeOut(`\nRecent Sessions (${recent.length}):`);
  if (recent.length === 0) {
    writeOut("  (none)");
  } else {
    for (const s of recent) {
      writeOut(
        `  - ${s.sessionId} | status=${s.status} | last=${s.lastPool ?? "none"} | hops=${s.history.length} | "${s.originalTask.slice(0, 60)}"`
      );
    }
  }
  return 0;
}

async function waitForEnterOrWindowClose(manager: BrowserManager): Promise<"window_closed" | "enter"> {
  if (!process.stdin.isTTY) {
    await Promise.race([
      manager.waitForWindowClosed(),
      new Promise((r) => setTimeout(r, 5000)),
    ]);
    return "enter";
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const enterPromise = new Promise<"enter">((resolve) => {
    rl.once("line", () => resolve("enter"));
  });
  const closePromise = manager.waitForWindowClosed().then(() => "window_closed" as const);

  try {
    return await Promise.race([enterPromise, closePromise]);
  } finally {
    rl.close();
  }
}

export async function runLoginCommand(args: string[]): Promise<number> {
  const rawTarget = (args[0] ?? "both").toLowerCase();
  const target: "both" | "aistudio" | "gemini" =
    rawTarget === "aistudio" || rawTarget === "gemini" ? rawTarget : "both";

  const config = loadConfig();
  if (!config.browser.executablePath) {
    writeOut(
      "错误：未检测到 Chrome / Edge / Brave 浏览器。请先安装 Chrome 或 Edge，或在 config.json 中设置 browser.executablePath。"
    );
    return 1;
  }

  const manager = new BrowserManager(config);
  writeOut(`\n正在打开专用持久化浏览器窗口 (${config.browser.userDataDir})...`);
  const urls = await manager.openLoginWindow(target);
  writeOut(`已打开页面: ${urls.join(" , ")}`);
  writeOut("\n👉 请在弹出的浏览器窗口中登录你的 Google 账号（如遇欢迎/条款弹窗请顺手点同意）。");
  writeOut("👉 登录完成后，【直接点右上角 X 关闭该浏览器窗口】或【回到这里按回车键】即可自动保存！");

  const how = await waitForEnterOrWindowClose(manager);
  if (how === "enter") {
    const openUrls = manager.getOpenPageUrls();
    if (openUrls.some((u) => isAuthGateUrl(u))) {
      writeOut(
        "\n⚠️  检测到浏览器里还有标签页停留在 Google 登录页！请先在浏览器中完成登录，完成后直接关掉浏览器（或再按一次回车强制保存）..."
      );
      await waitForEnterOrWindowClose(manager);
    }
  }

  await manager.close();
  recordLoginMarker(config.dataDir);
  writeOut("[成功] Google 登录状态已持久化保存，以后无需重复登录！");
  return 0;
}

export async function runQuickstartCommand(args: string[]): Promise<number> {
  const skipLogin = args.includes("--skip-login");
  const forceLogin = args.includes("--force-login");
  const dryRun = args.includes("--dry-run");

  writeOut("==========================================================");
  writeOut("   🚀 gemini-pool-mcp 一键傻瓜式配置向导 (Quickstart)   ");
  writeOut("==========================================================\n");

  writeOut("▶ [第 1/3 步] 检查本机运行环境...");
  const doctorCode = await runDoctorCommand();
  if (doctorCode !== 0) {
    writeOut("\n❌ 环境自检未通过，请按上方 [FAIL] 提示安装浏览器或升级 Node.js 后重试。");
    return doctorCode;
  }

  writeOut("\n▶ [第 2/3 步] 自动注册 MCP 与全局外脑优先规则（自动备份原配置）...");
  const setupArgs = [...args.filter((a) => a !== "--skip-login" && a !== "--force-login")];
  // Default to installing global rule for Antigravity beginners unless they targeted another client
  if (!setupArgs.includes("--client") && !setupArgs.includes("--global-rule")) {
    setupArgs.push("--global-rule");
  }
  const setupCode = await runSetupCommand(setupArgs);
  if (setupCode !== 0) {
    return setupCode;
  }

  const config = loadConfig();
  const alreadyLoggedIn = hasSavedLoginMarker(config.dataDir, config.browser.userDataDir);

  writeOut("\n▶ [第 3/3 步] 检查 Google 网页端登录状态（无论是否有客户端，首次部署均需完成网页登录作兜底）...");
  if (dryRun || skipLogin) {
    writeOut("[跳过] 已按参数跳过浏览器登录步骤。");
  } else if (alreadyLoggedIn && !forceLogin) {
    writeOut("[就绪] 检测到本地已保存 Google 登录态，无需重复登录！（如需换号重登可运行 npm run login）");
  } else {
    const loginTarget = config.pools.aistudio.enabled ? "both" : "gemini";
    const loginCode = await runLoginCommand([loginTarget]);
    if (loginCode !== 0) {
      return loginCode;
    }
  }

  writeOut("\n==========================================================");
  writeOut("🎉 全部配置完成！现在只需做最后一步：");
  writeOut("   👉 重启一次 Antigravity（或你的 AI 编辑器），直接正常聊天即可！");
  writeOut("   👉 系统会自动：外部池思考与写代码 -> 低额度自动接力 -> 本地落盘验证与分级评审");
  writeOut("==========================================================");
  return 0;
}

export async function runCli(argv: string[]): Promise<number> {
  const cmd = argv[0];
  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    printHelp();
    return 0;
  }
  if (cmd === "--version" || cmd === "-v") {
    const pkgPath = path.join(resolveProjectRoot(), "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    writeOut(pkg.version ?? "1.1.0");
    return 0;
  }
  if (cmd === "quickstart") {
    return await runQuickstartCommand(argv.slice(1));
  }
  if (cmd === "setup") {
    return await runSetupCommand(argv.slice(1));
  }
  if (cmd === "doctor") {
    return await runDoctorCommand();
  }
  if (cmd === "status") {
    return await runStatusCommand();
  }
  if (cmd === "login") {
    return await runLoginCommand(argv.slice(1));
  }
  printHelp();
  return 1;
}
