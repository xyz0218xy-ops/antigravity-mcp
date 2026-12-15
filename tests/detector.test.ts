import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createDefaultConfig } from "../src/config.js";
import {
  detectGeminiDesktopApp,
  isBinaryMarkedCdpUnsupported,
  recordBinaryCdpProbe,
  resolveWindowsShortcut,
} from "../src/providers/gemini-app-detector.js";

describe("GeminiAppDetector", () => {
  it("records and invalidates binary CDP probe cache by executable signature", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-probe-"));
    const fakeExe = path.join(tmpDir, "Gemini.exe");
    fs.writeFileSync(fakeExe, "binary-v1", "utf8");

    assert.equal(isBinaryMarkedCdpUnsupported(tmpDir, fakeExe), false);
    recordBinaryCdpProbe(tmpDir, fakeExe, false);
    assert.equal(isBinaryMarkedCdpUnsupported(tmpDir, fakeExe), true);

    // Updating the binary invalidates the cached probe so future versions get re-probed
    fs.writeFileSync(fakeExe, "binary-v2-with-cdp-support", "utf8");
    assert.equal(isBinaryMarkedCdpUnsupported(tmpDir, fakeExe), false);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("detects desktop app cleanly across platforms and resolves Gemini.lnk when present on Windows", async () => {
    const cfg = createDefaultConfig();
    const detected = await detectGeminiDesktopApp(cfg);
    assert.equal(detected.platform, process.platform);
    assert.ok(
      detected.recommendedTransport === "gemini_app" ||
        detected.recommendedTransport === "gemini_web"
    );

    if (process.platform === "win32") {
      const desktopLnk = path.join(os.homedir(), "Desktop", "Gemini.lnk");
      if (fs.existsSync(desktopLnk)) {
        const target = await resolveWindowsShortcut(desktopLnk);
        assert.ok(target, "Expected Desktop Gemini.lnk to resolve to an executable");
        assert.match(target, /Gemini\.exe$/i);
        assert.equal(detected.installed, true);
      }
    }
  });
});
