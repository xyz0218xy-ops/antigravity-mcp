import fs from "node:fs";
import path from "node:path";

interface LockPayload {
  pid: number;
  acquiredAt: number;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM means the process exists under another user/privilege level
    return err?.code === "EPERM";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function acquireFileLock(
  lockPath: string,
  opts?: { timeoutMs?: number; staleMs?: number; pollMs?: number }
): Promise<() => void> {
  const timeoutMs = opts?.timeoutMs ?? 180_000;
  const staleMs = opts?.staleMs ?? 300_000;
  const pollMs = opts?.pollMs ?? 150;

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        const payload: LockPayload = { pid: process.pid, acquiredAt: Date.now() };
        fs.writeFileSync(fd, JSON.stringify(payload), "utf8");
      } catch (err) {
        try {
          fs.closeSync(fd);
        } catch {
          // Preserve the original write error.
        }
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Preserve the original write error.
        }
        throw err;
      }
      try {
        fs.closeSync(fd);
      } catch (err) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Preserve the original close error.
        }
        throw err;
      }

      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          if (fs.existsSync(lockPath)) {
            const raw = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<LockPayload>;
            if (!raw.pid || raw.pid === process.pid) {
              fs.unlinkSync(lockPath);
            }
          }
        } catch {
          // Ignore cleanup race
        }
      };
    } catch (err: any) {
      if (err?.code !== "EEXIST") {
        throw err;
      }

      // A live owner keeps the lock regardless of request duration.
      try {
        const raw = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<LockPayload>;
        const stat = fs.statSync(lockPath);
        const validPid = typeof raw.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 0;
        const deadHolder = validPid && !isProcessAlive(raw.pid as number);
        const expired = Date.now() - stat.mtimeMs > staleMs;
        const malformedOwner = !validPid;
        if (deadHolder || (malformedOwner && expired)) {
          const latestStat = fs.statSync(lockPath);
          const latestRaw = fs.readFileSync(lockPath, "utf8");
          if (latestStat.ino === stat.ino && latestStat.mtimeMs === stat.mtimeMs && latestRaw === JSON.stringify(raw)) {
            fs.unlinkSync(lockPath);
            continue;
          }
        }
      } catch (err: any) {
        if (err?.code === "ENOENT") continue;
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > staleMs) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch (statErr: any) {
          if (statErr?.code === "ENOENT") continue;
        }
      }

      await sleep(pollMs);
    }
  }

  throw new Error(`Timed out after ${timeoutMs}ms waiting for browser lock at ${lockPath}`);
}
