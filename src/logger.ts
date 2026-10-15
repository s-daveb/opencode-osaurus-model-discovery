/**
 * Structured console logger.
 *
 * opencode v2 removed the `app.log` client API that v1 plugins used, so log
 * lines go to the plugin's own stdout/stderr, which opencode captures in its
 * log. The format mirrors opencode's own so the lines stay greppable:
 *
 *   timestamp=<iso> level=INFO service=<name> message=<text> <extra…>
 */

export interface PluginLogger {
  debug(message: string, extra?: Record<string, unknown>): void
  info(message: string, extra?: Record<string, unknown>): void
  warn(message: string, extra?: Record<string, unknown>): void
  error(message: string, extra?: Record<string, unknown>): void
}

export const SERVICE = "osaurus-model-discovery"

/** Errors/warnings go to stderr so they are not confused with scan output. */
const MIN_LEVEL = process.env.OSAURUS_DISCOVERY_LOG_LEVEL ?? "info"

const ORDER: Record<string, number> = { debug: 10, info: 20, warn: 30, error: 40 }

function render(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  if (value instanceof Error) return value.message
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

export function createLogger(): PluginLogger {
  const threshold = ORDER[MIN_LEVEL] ?? ORDER.info

  const emit = (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    extra?: Record<string, unknown>,
  ): void => {
    if ((ORDER[level] ?? 0) < threshold) return
    const fields = [`timestamp=${new Date().toISOString()}`, `level=${level.toUpperCase()}`, `service=${SERVICE}`]
    for (const [key, value] of Object.entries(extra ?? {})) {
      const rendered = render(value)
      if (rendered !== "") fields.push(`${key}=${rendered.includes(" ") ? JSON.stringify(rendered) : rendered}`)
    }
    const line = `message=${message.includes(" ") ? JSON.stringify(message) : message} ${fields.join(" ")}`
    // Everything goes to stderr: opencode captures the plugin's stderr into its
    // log, while stdout is reserved for the CLI's own output.
    console.error(line)
  }

  return {
    debug: (m, e) => emit("debug", m, e),
    info: (m, e) => emit("info", m, e),
    warn: (m, e) => emit("warn", m, e),
    error: (m, e) => emit("error", m, e),
  }
}
