import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const execFileAsync = promisify(execFile);

describe("MCP Server Stdio & CLI Smoke Test", () => {
  const tempDirs: string[] = [];
  const projectRoot = path.resolve(import.meta.dirname, "..", "..");
  const entry = path.join(projectRoot, "dist", "index.js");

  after(() => {
    for (const d of tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("lists all 7 tools and responds cleanly to pool_quota_status and pool_detect_env over stdio", async () => {
    const tempData = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-pool-smoke-"));
    tempDirs.push(tempData);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      cwd: projectRoot,
      env: {
        ...(process.env as Record<string, string>),
        GEMINI_POOL_DATA_DIR: tempData,
      },
      stderr: "pipe",
    });

    const client = new Client({ name: "smoke-test-client", version: "1.1.0" });
    await client.connect(transport);

    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        "pool_browser_login",
        "pool_detect_env",
        "pool_handoff_inspect",
        "pool_pull_latest",
        "pool_quota_calibrate",
        "pool_quota_status",
        "pool_think",
      ]);

      const quotaRes = await client.callTool({ name: "pool_quota_status", arguments: {} });
      assert.equal(Boolean(quotaRes.isError), false);
      const quotaText = (quotaRes.content as Array<{ type: string; text: string }>)[0].text;
      const quotaJson = JSON.parse(quotaText);
      assert.equal(quotaJson.quota.threshold, 10);
      assert.ok(quotaJson.quota.aistudio);
      assert.ok(quotaJson.quota.gemini);

      const envRes = await client.callTool({ name: "pool_detect_env", arguments: {} });
      assert.equal(Boolean(envRes.isError), false);
      const envText = (envRes.content as Array<{ type: string; text: string }>)[0].text;
      const envJson = JSON.parse(envText);
      assert.ok(envJson.projectRoot);
      assert.ok(envJson.desktopApp);
    } finally {
      await client.close();
    }
  });

  it("runs CLI subcommands (--version, status, setup --client print, setup --config-path)", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-pool-cli-"));
    tempDirs.push(tempDir);
    const env = { ...process.env, GEMINI_POOL_DATA_DIR: tempDir };

    const ver = await execFileAsync(process.execPath, [entry, "--version"], { env });
    assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+$/);

    const status = await execFileAsync(process.execPath, [entry, "status"], { env });
    assert.match(status.stdout, /Gemini Pool Quota Status/);

    const printed = await execFileAsync(
      process.execPath,
      [entry, "setup", "--client", "print"],
      { env }
    );
    const snippet = JSON.parse(printed.stdout);
    assert.equal(snippet.mcpServers["gemini-pool"].command, "node");

    // Verify real backup + merge on temporary MCP config and global GEMINI.md rule
    const mockMcpConfig = path.join(tempDir, "mcp_config.json");
    const mockGlobalRule = path.join(tempDir, "GEMINI.md");
    fs.writeFileSync(
      mockMcpConfig,
      JSON.stringify({ mcpServers: { existing: { command: "npx", args: ["foo"] } } }, null, 2),
      "utf8"
    );
    fs.writeFileSync(
      mockGlobalRule,
      "---\ntrigger: always_on\n---\n\n# Existing User Rule\nKeep me intact.\n",
      "utf8"
    );

    await execFileAsync(
      process.execPath,
      [
        entry,
        "setup",
        "--client",
        "antigravity",
        "--config-path",
        mockMcpConfig,
        "--global-rule",
        "--rule-path",
        mockGlobalRule,
      ],
      { env }
    );

    const merged = JSON.parse(fs.readFileSync(mockMcpConfig, "utf8"));
    assert.ok(merged.mcpServers.existing, "Must preserve existing MCP servers");
    assert.ok(merged.mcpServers["gemini-pool"], "Must register gemini-pool");
    const backups = fs.readdirSync(tempDir).filter((f) => f.startsWith("mcp_config.json.bak-"));
    assert.equal(backups.length, 1, "Must create timestamped backup before editing MCP config");

    const mergedRuleText = fs.readFileSync(mockGlobalRule, "utf8");
    assert.match(mergedRuleText, /Keep me intact\./, "Must preserve user's existing GEMINI.md rules");
    assert.match(mergedRuleText, /pool_think/, "Must append gemini-pool rule block");

    // Verify 1-click beginner quickstart command end-to-end (with --skip-login)
    const qsConfig = path.join(tempDir, "qs_mcp.json");
    const qsRule = path.join(tempDir, "qs_GEMINI.md");
    const qsOut = await execFileAsync(
      process.execPath,
      [
        entry,
        "quickstart",
        "--skip-login",
        "--config-path",
        qsConfig,
        "--rule-path",
        qsRule,
      ],
      { env }
    );
    assert.match(qsOut.stdout, /全部配置完成/);
    assert.equal(fs.existsSync(qsConfig), true);
    assert.equal(fs.existsSync(qsRule), true);

    // On Windows, test executing the actual .bat launcher via cmd.exe (even inside Chinese directory paths!)
    if (process.platform === "win32") {
      const batPath = path.join(projectRoot, "一键安装配置.bat");
      const batRes = await execFileAsync(
        "cmd.exe",
        ["/d", "/c", batPath, "--no-pause", "--skip-login", "--dry-run"],
        { cwd: os.tmpdir(), env }
      );
      assert.equal(batRes.stderr.trim(), "", `Unexpected cmd.exe stderr: ${batRes.stderr}`);
      assert.match(batRes.stdout, /全部配置完成/);
    }
  });
});
