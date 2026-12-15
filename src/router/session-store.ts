import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureDataDirProtected } from "../config.js";
import { atomicWriteJson } from "../quota/ledger.js";
import { HandoffEntry, HandoffPacket, PoolId, SessionRecord, TransportId } from "../types.js";

export function sanitizeSessionId(raw?: string): string {
  if (!raw || !raw.trim()) {
    return `sess_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  }
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
  return cleaned || `sess_${Date.now()}`;
}

export function normalizeWorkspaceKey(raw?: string): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  return raw.trim().replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
}

export class SessionStore {
  private readonly sessionsDir: string;

  constructor(dataDir: string) {
    ensureDataDirProtected(dataDir);
    this.sessionsDir = path.join(dataDir, "sessions");
    fs.mkdirSync(this.sessionsDir, { recursive: true });
  }

  private getFilePath(sessionId: string): string {
    return path.join(this.sessionsDir, `${sanitizeSessionId(sessionId)}.json`);
  }

  getOrCreate(sessionIdRaw: string | undefined, originalTask: string, workspace?: string): SessionRecord {
    const normWs = normalizeWorkspaceKey(workspace);
    const sessionId = sanitizeSessionId(sessionIdRaw);
    const filePath = this.getFilePath(sessionId);
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as SessionRecord;
        if (parsed && parsed.sessionId) {
          parsed.turns = Array.isArray(parsed.turns) ? parsed.turns : [];
          parsed.history = Array.isArray(parsed.history) ? parsed.history : [];
          if (normWs && !parsed.workspace) {
            parsed.workspace = normWs;
            this.save(parsed);
          }
          return parsed;
        }
      } catch {
        // Re-create if damaged
      }
    }
    const now = new Date().toISOString();
    const record: SessionRecord = {
      sessionId,
      ...(normWs ? { workspace: normWs } : {}),
      originalTask,
      createdAt: now,
      updatedAt: now,
      lastPool: null,
      lastTransport: null,
      status: "active",
      accumulatedThinking: "",
      handoffPacket: null,
      history: [],
      turns: [],
    };
    this.save(record);
    return record;
  }

  get(sessionId: string): SessionRecord | null {
    const filePath = this.getFilePath(sessionId);
    if (!fs.existsSync(filePath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as SessionRecord;
      parsed.turns = Array.isArray(parsed.turns) ? parsed.turns : [];
      return parsed;
    } catch {
      return null;
    }
  }

  save(record: SessionRecord): void {
    record.updatedAt = new Date().toISOString();
    atomicWriteJson(this.getFilePath(record.sessionId), record);
  }

  appendTurn(
    record: SessionRecord,
    entry: HandoffEntry,
    outputText: string,
    pool: PoolId,
    transport: TransportId,
    task = record.originalTask
  ): void {
    record.history.push(entry);
    record.lastPool = pool;
    record.lastTransport = transport;
    record.turns = Array.isArray(record.turns) ? record.turns : [];

    const cleaned = outputText.trim();
    if (cleaned) {
      record.turns.push({
        turnIndex: record.turns.length + 1,
        timestamp: entry.timestamp,
        task,
        pool,
        transport,
        response: cleaned,
      });
      record.accumulatedThinking = record.accumulatedThinking
        ? `${record.accumulatedThinking}\n\n---\n[${pool}/${transport}]\n${cleaned}`
        : cleaned;
    }
    this.save(record);
  }

  setHandoffPacket(record: SessionRecord, packet: HandoffPacket): void {
    record.handoffPacket = packet;
    this.save(record);
  }

  setPoolUrl(record: SessionRecord, pool: PoolId, chatUrl: string): void {
    if (!chatUrl || !chatUrl.trim()) return;
    record.poolUrls = record.poolUrls ?? {};
    record.poolUrls[pool] = chatUrl.trim();
    this.save(record);
  }

  findLatestByWorkspace(workspace?: string): SessionRecord | null {
    const normWs = normalizeWorkspaceKey(workspace);
    if (!normWs) return null;
    const recent = this.listRecent(50);
    // Prefer sessions that already have a persisted web chatUrl
    const withUrl = recent.find(
      (s) => normalizeWorkspaceKey(s.workspace) === normWs && s.poolUrls && Object.keys(s.poolUrls).length > 0
    );
    if (withUrl) return withUrl;
    return recent.find((s) => normalizeWorkspaceKey(s.workspace) === normWs) ?? null;
  }

  listRecent(limit = 10): SessionRecord[] {
    if (!fs.existsSync(this.sessionsDir)) return [];
    const files = fs
      .readdirSync(this.sessionsDir)
      .filter((f) => f.endsWith(".json") && !f.includes(".tmp."));
    const records: SessionRecord[] = [];
    for (const file of files) {
      try {
        const data = JSON.parse(
          fs.readFileSync(path.join(this.sessionsDir, file), "utf8")
        ) as SessionRecord;
        records.push(data);
      } catch {
        // skip unreadable files
      }
    }
    records.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return records.slice(0, limit);
  }
}
