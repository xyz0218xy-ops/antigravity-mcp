import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { logger } from "../logger.js";
import { AppConfig } from "../types.js";

const execFileAsync = promisify(execFile);

export interface GeminiAppDetection {
  platform: NodeJS.Platform;
  installed: boolean;
  executablePath: string | null;
  shortcutPath: string | null;
  processRunning: boolean;
  cdpEndpoint: string | null;
  cdpReachable: boolean;
  cdpUnsupported?: boolean;
  recommendedTransport: "gemini_app" | "gemini_web";
  notes: string;
}

interface CdpProbeCache {
  executablePath: string;
  size: number;
  mtimeMs: number;
  cdpSupported: boolean;
  checkedAt: string;
}

function getProbeCachePath(dataDir: string): string {
  return path.join(dataDir, "desktop-cdp-probe.json");
}

function readBinarySignature(exePath: string): { size: number; mtimeMs: number } | null {
  try {
    const st = fs.statSync(exePath);
    return { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
  } catch {
    return null;
  }
}

export function isBinaryMarkedCdpUnsupported(dataDir: string, exePath: string): boolean {
  const sig = readBinarySignature(exePath);
  if (!sig) return false;
  const cachePath = getProbeCachePath(dataDir);
  if (!fs.existsSync(cachePath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8")) as CdpProbeCache;
    return (
      parsed.executablePath === exePath &&
      parsed.size === sig.size &&
      parsed.mtimeMs === sig.mtimeMs &&
      parsed.cdpSupported === false
    );
  } catch {
    return false;
  }
}

export function recordBinaryCdpProbe(dataDir: string, exePath: string, cdpSupported: boolean): void {
  const sig = readBinarySignature(exePath);
  if (!sig) return;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const payload: CdpProbeCache = {
      executablePath: exePath,
      size: sig.size,
      mtimeMs: sig.mtimeMs,
      cdpSupported,
      checkedAt: new Date().toISOString(),
    };
    fs.writeFileSync(getProbeCachePath(dataDir), JSON.stringify(payload, null, 2), "utf8");
  } catch {
    // non-fatal
  }
}

export async function resolveWindowsShortcut(lnkPath: string): Promise<string | null> {
  if (process.platform !== "win32" || !lnkPath || !fs.existsSync(lnkPath)) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$sh = New-Object -ComObject WScript.Shell; $sc = $sh.CreateShortcut($env:GEMINI_LNK_PATH); Write-Output $sc.TargetPath",
      ],
      {
        env: { ...process.env, GEMINI_LNK_PATH: lnkPath },
        timeout: 12000,
      }
    );
    const target = stdout.trim();
    if (target && fs.existsSync(target)) {
      return target;
    }
  } catch (err) {
    logger.debug("Failed to resolve Windows shortcut", {
      lnkPath,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return null;
}

export async function isGeminiProcessRunning(): Promise<boolean> {
  try {
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync(
        "tasklist.exe",
        ["/FI", "IMAGENAME eq Gemini.exe", "/FO", "CSV", "/NH"],
        { timeout: 4000 }
      );
      return stdout.toLowerCase().includes("gemini.exe");
    }
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("pgrep", ["-x", "Gemini"], { timeout: 3000 });
      return stdout.trim().length > 0;
    }
    const { stdout } = await execFileAsync("pgrep", ["-f", "gemini-desktop"], { timeout: 3000 });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

export async function probeCdpEndpoint(port: number): Promise<string | null> {
  const endpoint = `http://127.0.0.1:${port}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`${endpoint}/json/version`, { signal: controller.signal });
    if (res.ok) {
      return endpoint;
    }
  } catch {
    // CDP not listening on this port
  } finally {
    clearTimeout(timer);
  }
  return null;
}

export async function detectGeminiDesktopApp(config: AppConfig): Promise<GeminiAppDetection> {
  const geminiCfg = config.pools.gemini;
  let executablePath: string | null = null;
  let shortcutPath: string | null = null;

  if (geminiCfg.appExecutablePath && fs.existsSync(geminiCfg.appExecutablePath)) {
    executablePath = geminiCfg.appExecutablePath;
  }

  if (process.platform === "win32") {
    const userProfile = process.env.USERPROFILE ?? os.homedir();
    const publicDir = process.env.PUBLIC ?? "C:\\Users\\Public";
    const appData = process.env.APPDATA ?? "";
    const programData = process.env.ProgramData ?? "C:\\ProgramData";

    const shortcutCandidates = [
      geminiCfg.appShortcutPath,
      path.join(userProfile, "Desktop", "Gemini.lnk"),
      path.join(publicDir, "Desktop", "Gemini.lnk"),
      appData ? path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Gemini.lnk") : "",
      path.join(programData, "Microsoft", "Windows", "Start Menu", "Programs", "Gemini.lnk"),
    ].filter(Boolean);

    for (const sc of shortcutCandidates) {
      if (fs.existsSync(sc)) {
        shortcutPath = shortcutPath ?? sc;
        if (!executablePath) {
          executablePath = await resolveWindowsShortcut(sc);
        }
      }
    }

    if (!executablePath) {
      const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
      const defaultExe = path.join(localAppData, "Google", "Gemini", "Gemini.exe");
      if (fs.existsSync(defaultExe)) {
        executablePath = defaultExe;
      }
    }
  } else if (process.platform === "darwin") {
    const macCandidates = [
      "/Applications/Gemini.app/Contents/MacOS/Gemini",
      path.join(os.homedir(), "Applications", "Gemini.app", "Contents", "MacOS", "Gemini"),
    ];
    for (const c of macCandidates) {
      if (fs.existsSync(c)) {
        executablePath = executablePath ?? c;
      }
    }
  } else {
    const linuxCandidates = [
      "/opt/google/gemini/gemini",
      "/usr/bin/gemini-desktop",
      path.join(os.homedir(), ".local", "bin", "gemini-desktop"),
    ];
    for (const c of linuxCandidates) {
      if (fs.existsSync(c)) {
        executablePath = executablePath ?? c;
      }
    }
  }

  const installed = Boolean(executablePath);
  const processRunning = installed ? await isGeminiProcessRunning() : false;
  const cdpEndpoint = await probeCdpEndpoint(geminiCfg.appCdpPort);
  const cdpReachable = Boolean(cdpEndpoint);
  const cdpUnsupported =
    installed && executablePath && !cdpReachable
      ? isBinaryMarkedCdpUnsupported(config.dataDir, executablePath)
      : false;

  let recommendedTransport: "gemini_app" | "gemini_web" = "gemini_web";
  let notes = "未检测到本机 Gemini 桌面应用端，将使用持久化浏览器中的 Gemini 网页端。";

  if (cdpReachable) {
    recommendedTransport = "gemini_app";
    notes = `CDP 端口 ${geminiCfg.appCdpPort} 已就绪，将直连 Gemini 桌面应用端。`;
  } else if (installed && !geminiCfg.preferDesktopApp) {
    recommendedTransport = "gemini_web";
    notes = `已检测到 Gemini 应用端 (${executablePath})，但配置 preferDesktopApp=false，使用 Gemini 网页端。`;
  } else if (installed && cdpUnsupported) {
    recommendedTransport = "gemini_web";
    notes = `已检测到 Gemini 应用端 (${executablePath})，但官方客户端二进制禁用了远程调试端口 (Electron Fuses)，已自动无缝使用已登录的 Gemini 网页端（共用同一配额池）。`;
  } else if (installed && processRunning && !cdpReachable) {
    recommendedTransport = "gemini_web";
    notes = `已检测到 Gemini 应用端正在后台运行，但未开启 --remote-debugging-port=${geminiCfg.appCdpPort}；为避免关闭或打断你当前窗口，已自动无缝回退到 Gemini 网页端（共用同一配额池）。`;
  } else if (installed) {
    recommendedTransport = "gemini_app";
    notes = `已检测到 Gemini 应用端 (${executablePath}) 且当前未运行，调用时将自动拉起客户端并尝试以调试端口 ${geminiCfg.appCdpPort} 接入；若客户端本身禁用了调试端口，会自动回退到已登录的 Gemini 网页端。`;
  }

  return {
    platform: process.platform,
    installed,
    executablePath,
    shortcutPath,
    processRunning,
    cdpEndpoint,
    cdpReachable,
    cdpUnsupported,
    recommendedTransport,
    notes,
  };
}

export async function ensureGeminiAppCdp(config: AppConfig): Promise<string | null> {
  if (!config.pools.gemini.preferDesktopApp) {
    return null;
  }

  const port = config.pools.gemini.appCdpPort;
  const existing = await probeCdpEndpoint(port);
  if (existing) {
    return existing;
  }

  const info = await detectGeminiDesktopApp(config);
  if (!info.installed || !info.executablePath) {
    return null;
  }

  if (info.cdpUnsupported) {
    logger.debug("Skipping desktop app CDP launch (binary previously probed as CDP-disabled); using web transport", {
      executablePath: info.executablePath,
    });
    return null;
  }

  // Never kill or restart a user's running Gemini desktop window just to inject a debug flag.
  if (info.processRunning) {
    logger.info("Gemini desktop app is already running without CDP; falling back to web transport", {
      port,
    });
    return null;
  }

  try {
    logger.info("Auto-launching Gemini desktop app with remote debugging port", {
      executablePath: info.executablePath,
      port,
    });
    const child = spawn(info.executablePath, [`--remote-debugging-port=${port}`], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.unref();

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 400));
      const ep = await probeCdpEndpoint(port);
      if (ep) {
        recordBinaryCdpProbe(config.dataDir, info.executablePath, true);
        logger.info("Gemini desktop app CDP endpoint ready", { ep });
        return ep;
      }
    }

    if (await isGeminiProcessRunning()) {
      recordBinaryCdpProbe(config.dataDir, info.executablePath, false);
      logger.info(
        "Gemini desktop app launched but refused CDP port (Electron Fuses); cached probe and falling back to web"
      );
    } else {
      logger.info("Gemini desktop app launched but CDP port did not open; falling back to web");
    }
  } catch (err) {
    logger.warn("Failed to launch Gemini desktop app for CDP", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return null;
}
