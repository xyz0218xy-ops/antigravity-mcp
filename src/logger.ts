export type LogLevel = "debug" | "info" | "warn" | "error";

function formatMeta(meta?: Record<string, unknown>): string {
  if (!meta || Object.keys(meta).length === 0) return "";
  try {
    return " " + JSON.stringify(meta);
  } catch {
    return "";
  }
}

export const logger = {
  log(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    const ts = new Date().toISOString();
    // MCP stdio uses stdout exclusively for JSON-RPC; all diagnostics go to stderr.
    console.error(`[${ts}] [${level.toUpperCase()}] ${message}${formatMeta(meta)}`);
  },
  debug(message: string, meta?: Record<string, unknown>): void {
    if (process.env.GEMINI_POOL_DEBUG === "1") {
      this.log("debug", message, meta);
    }
  },
  info(message: string, meta?: Record<string, unknown>): void {
    this.log("info", message, meta);
  },
  warn(message: string, meta?: Record<string, unknown>): void {
    this.log("warn", message, meta);
  },
  error(message: string, meta?: Record<string, unknown>): void {
    this.log("error", message, meta);
  },
};
