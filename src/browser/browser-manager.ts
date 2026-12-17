import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { Browser, BrowserContext, Page, chromium } from "playwright-core";
import { logger } from "../logger.js";
import { probeCdpEndpoint } from "../providers/gemini-app-detector.js";
import { AppConfig } from "../types.js";
import { acquireFileLock, isProcessAlive } from "./file-lock.js";

export type ManagedPageKey = "aistudio" | "gemini";

interface BrowserEndpointRecord {
  pid: number;
  cdpPort: number;
  endpoint: string;
  headless: boolean;
  startedAt: string;
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("Could not allocate local TCP port")));
      }
    });
  });
}

export class BrowserManager {
  private readonly config: AppConfig;
  private context: BrowserContext | null = null;
  private sharedBrowser: Browser | null = null;
  private ownsPersistentContext = false;
  private contextOpening: Promise<BrowserContext> | null = null;

  private desktopAppBrowser: Browser | null = null;
  private desktopAppEndpoint: string | null = null;

  private readonly pages = new Map<ManagedPageKey, Page>();
  private mutexTail: Promise<void> = Promise.resolve();

  constructor(config: AppConfig) {
    this.config = config;
    const shutdown = () => {
      void this.close();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }

  private get endpointRecordPath(): string {
    return path.join(this.config.dataDir, "browser-endpoint.json");
  }

  private get lockFilePath(): string {
    return path.join(this.config.dataDir, "browser.lock");
  }

  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    let releaseInProc!: () => void;
    const next = new Promise<void>((resolve) => {
      releaseInProc = resolve;
    });
    const prev = this.mutexTail;
    this.mutexTail = prev.then(() => next, () => next);
    await prev;

    let releaseCrossProc: (() => void) | undefined;
    try {
      releaseCrossProc = await acquireFileLock(this.lockFilePath, {
        timeoutMs: Math.max(this.config.browser.responseTimeoutMs + 30_000, 120_000),
      });
      return await fn();
    } finally {
      try {
        releaseCrossProc?.();
      } finally {
        releaseInProc();
      }
    }
  }

  private cleanStaleChromeLocksIfOwnerDead(): void {
    try {
      if (fs.existsSync(this.endpointRecordPath)) {
        const rec = JSON.parse(
          fs.readFileSync(this.endpointRecordPath, "utf8")
        ) as Partial<BrowserEndpointRecord>;
        if (typeof rec.pid === "number" && isProcessAlive(rec.pid)) {
          return;
        }
      }
      for (const lockName of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
        const p = path.join(this.config.browser.userDataDir, lockName);
        if (fs.existsSync(p)) {
          fs.rmSync(p, { force: true });
        }
      }
    } catch {
      // Non-fatal; Chrome manages normal locks itself
    }
  }

  private async tryAttachExistingPersistentBrowser(
    requireHeaded: boolean
  ): Promise<BrowserContext | null> {
    if (!fs.existsSync(this.endpointRecordPath)) return null;
    try {
      const rec = JSON.parse(
        fs.readFileSync(this.endpointRecordPath, "utf8")
      ) as Partial<BrowserEndpointRecord>;
      if (!rec.cdpPort) return null;
      if (requireHeaded && rec.headless) {
        return null;
      }
      const aliveEndpoint = await probeCdpEndpoint(rec.cdpPort);
      if (!aliveEndpoint) return null;

      const browser = await chromium.connectOverCDP(aliveEndpoint);
      const ctx = browser.contexts()[0];
      if (!ctx) {
        return null;
      }
      this.sharedBrowser = browser;
      this.ownsPersistentContext = false;
      browser.on("disconnected", () => {
        if (this.sharedBrowser === browser) {
          this.sharedBrowser = null;
          this.context = null;
          this.pages.clear();
        }
      });
      logger.info("Attached to already-running shared persistent browser over CDP", {
        endpoint: aliveEndpoint,
      });
      return ctx;
    } catch {
      return null;
    }
  }

  private async ensureContext(headlessOverride?: boolean, useAppWindow = true): Promise<BrowserContext> {
    if (this.context) {
      try {
        this.context.pages();
        return this.context;
      } catch {
        this.context = null;
        this.pages.clear();
      }
    }
    if (this.contextOpening) {
      return this.contextOpening;
    }

    const desiredHeadless = headlessOverride ?? this.config.browser.headless;

    this.contextOpening = (async () => {
      const attached = await this.tryAttachExistingPersistentBrowser(!desiredHeadless);
      if (attached) {
        this.context = attached;
        return attached;
      }

      fs.mkdirSync(this.config.browser.userDataDir, { recursive: true });
      this.cleanStaleChromeLocksIfOwnerDead();

      const cdpPort = await allocateFreePort();
      const executablePath = this.config.browser.executablePath || undefined;
      logger.info("Launching persistent browser context", {
        userDataDir: this.config.browser.userDataDir,
        executablePath: executablePath ?? "playwright-default",
        headless: desiredHeadless,
        cdpPort,
      });

      const useStandaloneApp =
        useAppWindow &&
        !desiredHeadless &&
        this.config.pools.gemini.enabled &&
        this.config.pools.gemini.appWindowMode;

      const args = [
        "--disable-blink-features=AutomationControlled",
        `--remote-debugging-port=${cdpPort}`,
        "--remote-debugging-address=127.0.0.1",
      ];
      if (useStandaloneApp) {
        args.push(`--app=${this.config.pools.gemini.url}`);
      }

      const ctx = await chromium.launchPersistentContext(this.config.browser.userDataDir, {
        executablePath,
        headless: desiredHeadless,
        viewport: null,
        args,
      });

      this.ownsPersistentContext = true;
      const rec: BrowserEndpointRecord = {
        pid: process.pid,
        cdpPort,
        endpoint: `http://127.0.0.1:${cdpPort}`,
        headless: desiredHeadless,
        startedAt: new Date().toISOString(),
      };
      try {
        fs.mkdirSync(this.config.dataDir, { recursive: true });
        fs.writeFileSync(this.endpointRecordPath, JSON.stringify(rec, null, 2), "utf8");
      } catch {
        // non-fatal
      }

      ctx.on("close", () => {
        this.context = null;
        this.ownsPersistentContext = false;
        this.pages.clear();
      });

      this.context = ctx;
      return ctx;
    })();

    try {
      return await this.contextOpening;
    } finally {
      this.contextOpening = null;
    }
  }

  async getPage(key: ManagedPageKey, targetUrl: string): Promise<Page> {
    const ctx = await this.ensureContext();
    let page = this.pages.get(key);
    if (page && !page.isClosed()) {
      return page;
    }

    const targetHost = new URL(targetUrl).host;
    for (const existing of ctx.pages()) {
      if (!existing.isClosed()) {
        try {
          if (new URL(existing.url()).host === targetHost) {
            page = existing;
            break;
          }
        } catch {
          // ignore about:blank
        }
      }
    }

    if (!page) {
      const blank = ctx.pages().find((p) => !p.isClosed() && p.url() === "about:blank");
      page = blank ?? (await ctx.newPage());
    }

    this.pages.set(key, page);
    page.on("close", () => {
      if (this.pages.get(key) === page) {
        this.pages.delete(key);
      }
    });
    return page;
  }

  /**
   * Connects to the external Gemini Desktop App over CDP and caches the handle.
   * IMPORTANT: Never call browser.close() on the returned browser, because CDP Browser.close
   * terminates the user's running Electron desktop app!
   */
  async getDesktopAppPage(endpoint: string): Promise<Page> {
    if (
      !this.desktopAppBrowser ||
      !this.desktopAppBrowser.isConnected() ||
      this.desktopAppEndpoint !== endpoint
    ) {
      const browser = await chromium.connectOverCDP(endpoint);
      this.desktopAppBrowser = browser;
      this.desktopAppEndpoint = endpoint;
      browser.on("disconnected", () => {
        if (this.desktopAppBrowser === browser) {
          this.desktopAppBrowser = null;
          this.desktopAppEndpoint = null;
        }
      });
    }

    const browser = this.desktopAppBrowser;
    const contexts = browser.contexts();
    const pages = contexts.flatMap((c) => c.pages());
    const preferred =
      pages.find((p) => !p.isClosed() && p.url().includes("gemini.google.com")) ??
      pages.find((p) => !p.isClosed() && !p.url().startsWith("devtools://"));

    if (!preferred) {
      const ctx = contexts[0] ?? (await browser.newContext());
      return await ctx.newPage();
    }
    return preferred;
  }

  async openLoginWindow(target: "both" | "aistudio" | "gemini"): Promise<string[]> {
    // If currently running headless and owned by us, relaunch headed for interactive human login
    if (this.context && this.config.browser.headless && this.ownsPersistentContext) {
      await this.close();
    }
    await this.ensureContext(false, false);
    const opened: string[] = [];

    if (target === "both" || target === "aistudio") {
      const p = await this.getPage("aistudio", this.config.pools.aistudio.url);
      await p.goto(this.config.pools.aistudio.url, { waitUntil: "domcontentloaded" });
      await p.bringToFront().catch(() => {});
      opened.push(this.config.pools.aistudio.url);
    }

    if (target === "both" || target === "gemini") {
      const p = await this.getPage("gemini", this.config.pools.gemini.url);
      await p.goto(this.config.pools.gemini.url, { waitUntil: "domcontentloaded" });
      await p.bringToFront().catch(() => {});
      opened.push(this.config.pools.gemini.url);
    }

    return opened;
  }

  getOpenPageUrls(): string[] {
    if (!this.context) return [];
    try {
      return this.context
        .pages()
        .filter((p) => !p.isClosed())
        .map((p) => p.url())
        .filter((u) => u && u !== "about:blank");
    } catch {
      return [];
    }
  }

  async waitForWindowClosed(): Promise<void> {
    if (!this.context) return;
    const ctx = this.context;
    await new Promise<void>((resolve) => {
      const checkEmpty = () => {
        try {
          const openPages = ctx.pages().filter((p) => !p.isClosed());
          if (openPages.length === 0) {
            cleanup();
            resolve();
          }
        } catch {
          cleanup();
          resolve();
        }
      };

      const onCtxClose = () => {
        cleanup();
        resolve();
      };

      const attachPageClose = (p: Page) => {
        p.once("close", checkEmpty);
      };

      const interval = setInterval(checkEmpty, 600);
      ctx.once("close", onCtxClose);
      ctx.on("page", attachPageClose);
      try {
        ctx.pages().forEach(attachPageClose);
      } catch {
        // ignore
      }

      const cleanup = () => {
        clearInterval(interval);
        ctx.off("close", onCtxClose);
        ctx.off("page", attachPageClose);
      };
    });
  }

  async close(): Promise<void> {
    this.pages.clear();
    // Do NOT call desktopAppBrowser.close() — that would quit the user's Gemini Desktop App!
    this.desktopAppBrowser = null;
    this.desktopAppEndpoint = null;
    this.sharedBrowser = null;

    if (this.context && this.ownsPersistentContext) {
      const ctx = this.context;
      this.context = null;
      this.ownsPersistentContext = false;
      try {
        if (fs.existsSync(this.endpointRecordPath)) {
          const rec = JSON.parse(
            fs.readFileSync(this.endpointRecordPath, "utf8")
          ) as Partial<BrowserEndpointRecord>;
          if (rec.pid === process.pid) {
            fs.unlinkSync(this.endpointRecordPath);
          }
        }
      } catch {
        // ignore
      }
      try {
        await ctx.close();
      } catch {
        // ignore close errors during shutdown
      }
    } else {
      this.context = null;
    }
  }
}
