/** Minimal structured logger that works with or without the opencode client. */

export interface PluginLogger {
  debug(message: string, extra?: Record<string, unknown>): void
  info(message: string, extra?: Record<string, unknown>): void
  warn(message: string, extra?: Record<string, unknown>): void
  error(message: string, extra?: Record<string, unknown>): void
}

type ClientLike = { app?: { log?: (input: { body: LogBody }) => Promise<unknown> } }

interface LogBody {
  service: string
  level: "debug" | "info" | "warn" | "error"
  message: string
  extra?: Record<string, unknown>
}

export const SERVICE = "osaurus-model-discovery"

export function createLogger(client: ClientLike | undefined): PluginLogger {
  const emit = (level: LogBody["level"], message: string, extra?: Record<string, unknown>): void => {
    const body: LogBody = { service: SERVICE, level, message, ...(extra ? { extra } : {}) }
    const app = client?.app
    // Invoke on the owner (`app`) so the SDK method keeps its `this` binding,
    // which is required because the client methods read `this._client`.
    if (app && typeof app.log === "function") {
      Promise.resolve(app.log({ body })).catch(() => {})
      return
    }
    // Fallback to console for CLI / direct usage.
    const line = `[${SERVICE}] ${level}: ${message}`
    if (level === "error") console.error(line, extra ?? "")
    else if (level === "warn") console.warn(line, extra ?? "")
    else console.log(line, extra ?? "")
  }

  return {
    debug: (m, e) => emit("debug", m, e),
    info: (m, e) => emit("info", m, e),
    warn: (m, e) => emit("warn", m, e),
    error: (m, e) => emit("error", m, e),
  }
}
