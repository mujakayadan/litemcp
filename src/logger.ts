export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

const REDACTED_KEYS = /(token|secret|password|authorization|api[-_]?key|credential)/i;

function sanitizeMeta(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    out[key] = REDACTED_KEYS.test(key) ? "[REDACTED]" : value;
  }
  return out;
}

/** Create a structured stderr logger so stdout remains reserved for command/hook results. */
export function createLogger(component: string, minLevel: LogLevel = "info"): Logger {
  const rank: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

  const write = (level: LogLevel, message: string, meta?: Record<string, unknown>): void => {
    if (rank[level] < rank[minLevel]) return;
    const timestamp = new Date().toISOString();
    const suffix = meta ? ` ${JSON.stringify(sanitizeMeta(meta))}` : "";
    process.stderr.write(
      `${timestamp} [${level.toUpperCase()}] [${component}] ${message}${suffix}\n`,
    );
  };

  return {
    debug: (msg, meta) => write("debug", msg, meta),
    info: (msg, meta) => write("info", msg, meta),
    warn: (msg, meta) => write("warn", msg, meta),
    error: (msg, meta) => write("error", msg, meta),
  };
}
