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
      const payload: LockPayload = { pid: process.pid, acquiredAt: Date.now() };
      fs.writeFileSync(fd, JSON.stringify(payload), "utf8");
      fs.closeSync(fd);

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

      // Check whether the lock holder died or lock expired
      try {
        const raw = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<LockPayload>;
        const deadHolder = typeof raw.pid === "number" && !isProcessAlive(raw.pid);
        const expired =
          typeof raw.acquiredAt === "number" && Date.now() - raw.acquiredAt > staleMs;
        if (deadHolder || expired) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // File may have been released mid-read; retry immediately
        continue;
      }

      await sleep(pollMs);
    }
  }

  throw new Error(`Timed out after ${timeoutMs}ms waiting for browser lock at ${lockPath}`);
}
