import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  "dist-test",
  "data",
  "browser-profile",
  ".git",
]);

const IGNORED_FILES = new Set(["config.json", "package-lock.json"]);

function walkPublishableFiles(root: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) {
        results.push(...walkPublishableFiles(path.join(root, entry.name)));
      }
    } else if (!IGNORED_FILES.has(entry.name) && !entry.name.includes(".bak")) {
      results.push(path.join(root, entry.name));
    }
  }
  return results;
}

describe("Open-Source Repository Hygiene & Privacy Gatekeeper", () => {
  const projectRoot = path.resolve(import.meta.dirname, "..", "..");

  it("includes all required open-source release documents and CI workflow", () => {
    const requiredFiles = [
      "LICENSE",
      "README.md",
      "README.en.md",
      "CONTRIBUTING.md",
      "SECURITY.md",
      "CODE_OF_CONDUCT.md",
      "config.example.json",
      "mcp_config.snippet.json",
      "一键安装配置.bat",
      "quickstart.sh",
      ".gitattributes",
      ".gitignore",
      path.join("docs", "ARCHITECTURE.md"),
      path.join(".github", "workflows", "ci.yml"),
      path.join(".github", "pull_request_template.md"),
    ];

    for (const rel of requiredFiles) {
      assert.equal(
        fs.existsSync(path.join(projectRoot, rel)),
        true,
        `Missing required open-source file: ${rel}`
      );
    }
  });

  it("contains zero hardcoded machine-specific user directory paths in publishable files", () => {
    const files = walkPublishableFiles(projectRoot);
    // Matches concrete Windows user home paths like C:\Users\Alice\... or C:\\Users\\Bob\\...
    // while allowing public/system defaults like C:\Users\Public and doc placeholders like C:\Users\<name>
    const hardcodedWinUserRe = /[A-Za-z]:\\\\?Users\\\\?(?!Public\b|<)[A-Za-z0-9_-]+\\\\?/i;

    for (const file of files) {
      if (file.endsWith("repo-hygiene.test.ts")) continue;
      const content = fs.readFileSync(file, "utf8");
      const match = content.match(hardcodedWinUserRe);
      assert.equal(
        match,
        null,
        `Found hardcoded personal Windows user path "${match?.[0]}" in ${path.relative(projectRoot, file)}`
      );
    }
  });

  it("never calls console.log in MCP stdio runtime modules (protects JSON-RPC stdout)", () => {
    const srcDir = path.join(projectRoot, "src");
    const srcFiles = walkPublishableFiles(srcDir);

    for (const file of srcFiles) {
      const content = fs.readFileSync(file, "utf8");
      assert.equal(
        /\bconsole\.log\s*\(/.test(content),
        false,
        `Forbidden console.log() found in ${path.relative(projectRoot, file)} — use logger (stderr) or cli writeOut`
      );
    }
  });

  it("enforces pure 7-bit ASCII and strict CRLF on Windows .bat/.ps1 scripts to prevent cmd.exe CP936/UTF-8 corruption", () => {
    const files = walkPublishableFiles(projectRoot);
    const winScripts = files.filter((f) => /\.(bat|cmd|ps1)$/i.test(f));
    assert.ok(winScripts.length >= 3, "Expected .bat and .ps1 scripts to be checked");

    for (const file of winScripts) {
      const rel = path.relative(projectRoot, file);
      const buf = fs.readFileSync(file);
      for (let i = 0; i < buf.length; i++) {
        const b = buf[i];
        const isAllowedAscii = b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e);
        assert.equal(
          isAllowedAscii,
          true,
          `Non-ASCII byte 0x${b.toString(16)} at offset ${i} in ${rel} — Windows cmd.exe/PS5.1 breaks on UTF-8 without BOM / chcp byte-offset shifts`
        );
      }

      if (/\.(bat|cmd)$/i.test(file)) {
        const str = buf.toString("ascii");
        const bareLf = /(^|[^\r])\n/.test(str);
        assert.equal(
          bareLf,
          false,
          `${rel} contains LF without CR — Windows cmd.exe requires strict CRLF (\\r\\n)`
        );
      }
    }

    const shScripts = files.filter((f) => /\.sh$/i.test(f));
    for (const sh of shScripts) {
      const buf = fs.readFileSync(sh);
      assert.equal(
        buf.includes(0x0d),
        false,
        `${path.relative(projectRoot, sh)} contains CR (\\r) — Unix bash scripts require strict LF (\\n)`
      );
    }
  });
});
