import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { QuotaLedger } from "../src/quota/ledger.js";

describe("QuotaLedger", () => {
  const tempDirs: string[] = [];

  function makeLedger(nowRef: { ms: number }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-pool-ledger-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, "quota-ledger.json");
    const ledger = new QuotaLedger({
      filePath,
      aistudio: { dailyLimit: 20, resetHourLocal: 0, cooldownMinutes: 30 },
      gemini: { dailyLimit: 15, resetHourLocal: 0, cooldownMinutes: 30 },
      threshold: 10,
      nowFn: () => nowRef.ms,
    });
    return { ledger, filePath, dir };
  }

  after(() => {
    for (const d of tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("enforces threshold >= 10 for thinking while allowing summarize below 10", () => {
    const now = { ms: new Date(2026, 11, 14, 10, 0, 0).getTime() };
    const { ledger, dir } = makeLedger(now);

    // Verifies cookie-leak defense-in-depth .gitignore is created in dataDir
    assert.equal(fs.existsSync(path.join(dir, ".gitignore")), true);

    assert.equal(ledger.canAcceptThinking("aistudio"), true);
    ledger.consume("aistudio", 10);
    assert.equal(ledger.getRemaining("aistudio"), 10);
    assert.equal(ledger.canAcceptThinking("aistudio"), true);

    ledger.consume("aistudio", 1);
    assert.equal(ledger.getRemaining("aistudio"), 9);
    assert.equal(ledger.canAcceptThinking("aistudio"), false);
    assert.equal(ledger.canSummarize("aistudio"), true);
  });

  it("allows unlimited web pools without local count cap or threshold blocking", () => {
    const now = { ms: new Date(2026, 11, 14, 10, 0, 0).getTime() };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-pool-unlim-"));
    tempDirs.push(dir);
    const ledger = new QuotaLedger({
      filePath: path.join(dir, "quota-ledger.json"),
      aistudio: { dailyLimit: 100, unlimited: true, resetHourLocal: 0, cooldownMinutes: 30 },
      gemini: { dailyLimit: 50, unlimited: true, resetHourLocal: 0, cooldownMinutes: 30 },
      threshold: 10,
      nowFn: () => now.ms,
    });

    ledger.consume("gemini", 120);
    assert.equal(ledger.getStatus().gemini.used, 120);
    assert.equal(ledger.canAcceptThinking("gemini"), true);
    assert.equal(ledger.canAcceptThinking("aistudio"), true);
  });

  it("persists calibrated threshold without overwriting it on refresh or reload", () => {
    const now = { ms: new Date(2026, 11, 14, 10, 0, 0).getTime() };
    const { ledger, filePath } = makeLedger(now);

    ledger.calibrate("aistudio", { remaining: 6, threshold: 5 });
    assert.equal(ledger.getThreshold("aistudio"), 5);
    assert.equal(ledger.canAcceptThinking("aistudio"), true);

    const reloaded = new QuotaLedger({
      filePath,
      aistudio: { dailyLimit: 20, resetHourLocal: 0, cooldownMinutes: 30 },
      gemini: { dailyLimit: 15, resetHourLocal: 0, cooldownMinutes: 30 },
      threshold: 10,
      nowFn: () => now.ms,
    });

    assert.equal(reloaded.getThreshold("aistudio"), 5);
    assert.equal(reloaded.canAcceptThinking("aistudio"), true);

    reloaded.calibrate("aistudio", { resetUsage: true });
    assert.equal(reloaded.getRemaining("aistudio"), 20);
  });

  it("hot-reloads state when modified externally by another process/window", () => {
    const now = { ms: new Date(2026, 11, 14, 10, 0, 0).getTime() };
    const { ledger: windowA, filePath } = makeLedger(now);
    const windowB = new QuotaLedger({
      filePath,
      aistudio: { dailyLimit: 20, resetHourLocal: 0, cooldownMinutes: 30 },
      gemini: { dailyLimit: 15, resetHourLocal: 0, cooldownMinutes: 30 },
      threshold: 10,
      nowFn: () => now.ms,
    });

    windowB.consume("aistudio", 7);
    // Bump file mtime slightly to guarantee sub-millisecond filesystem visibility
    const bumpedTime = new Date(Date.now() + 2000);
    fs.utimesSync(filePath, bumpedTime, bumpedTime);

    assert.equal(windowA.getRemaining("aistudio"), 13);
  });

  it("handles exhaustion cooldown expiration and daily window reset", () => {
    const now = { ms: new Date(2026, 11, 14, 10, 0, 0).getTime() };
    const { ledger } = makeLedger(now);

    ledger.markExhausted("aistudio", "rate limit exceeded", 30);
    assert.equal(ledger.getRemaining("aistudio"), 0);
    assert.equal(ledger.isCoolingDown("aistudio"), true);
    assert.equal(ledger.canAcceptThinking("aistudio"), false);

    // Advance 31 minutes: cooldown expires, unused daily budget restored
    now.ms += 31 * 60_000;
    assert.equal(ledger.isCoolingDown("aistudio"), false);
    assert.equal(ledger.getRemaining("aistudio"), 20);
    assert.equal(ledger.canAcceptThinking("aistudio"), true);

    // Consume and advance past midnight reset
    ledger.consume("aistudio", 15);
    assert.equal(ledger.getRemaining("aistudio"), 5);
    now.ms = new Date(2026, 11, 15, 0, 5, 0).getTime();
    assert.equal(ledger.getRemaining("aistudio"), 20);
  });

  it("restores remaining quota on manual clearCooldown and propagates config dailyLimit changes", () => {
    const now = { ms: new Date(2026, 11, 14, 10, 0, 0).getTime() };
    const { ledger, filePath } = makeLedger(now);

    ledger.consume("gemini", 2);
    ledger.markExhausted("gemini", "rate limit", 60);
    assert.equal(ledger.getRemaining("gemini"), 0);
    assert.equal(ledger.canAcceptThinking("gemini"), false);

    // Clearing cooldown manually must restore unused remaining (15 - 2 = 13), not stay stuck at 0!
    ledger.calibrate("gemini", { clearCooldown: true });
    assert.equal(ledger.isCoolingDown("gemini"), false);
    assert.equal(ledger.getRemaining("gemini"), 13);
    assert.equal(ledger.canAcceptThinking("gemini"), true);

    // Calibrating threshold on aistudio must NOT silently break gemini's threshold
    ledger.calibrate("aistudio", { threshold: 5 });
    assert.equal(ledger.getThreshold("aistudio"), 5);
    assert.equal(ledger.getThreshold("gemini"), 10);

    // Editing config.json dailyLimit from 20 -> 50 must propagate on next startup
    const reloadedWithNewLimit = new QuotaLedger({
      filePath,
      aistudio: { dailyLimit: 50, resetHourLocal: 0, cooldownMinutes: 30 },
      gemini: { dailyLimit: 15, resetHourLocal: 0, cooldownMinutes: 30 },
      threshold: 10,
      nowFn: () => now.ms,
    });
    assert.equal(reloadedWithNewLimit.getRemaining("aistudio"), 50);
  });
});
