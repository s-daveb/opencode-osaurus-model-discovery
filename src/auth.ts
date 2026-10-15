import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { OsaurusAuth } from "./types.js"

/**
 * Resolve the opencode auth store path.
 *
 * Defaults to `$XDG_DATA_HOME/opencode/auth.json` (i.e.
 * `~/.local/share/opencode/auth.json`), matching opencode's own layout.
 */
export function getAuthFilePath(): string {
  const xdgData = process.env.XDG_DATA_HOME
  const dataHome = xdgData && xdgData.length > 0 ? xdgData : path.join(os.homedir(), ".local", "share")
  return path.join(dataHome, "opencode", "auth.json")
}

async function readAuthFile(): Promise<Record<string, OsaurusAuth>> {
  // opencode exposes the auth store inline for plugins invoked over RPC.
  const inline = process.env.OPENCODE_AUTH_CONTENT
  if (inline) {
    try {
      return JSON.parse(inline) as Record<string, OsaurusAuth>
    } catch {
      // fall through to the on-disk store
    }
  }

  try {
    const raw = await fs.readFile(getAuthFilePath(), "utf8")
    return JSON.parse(raw) as Record<string, OsaurusAuth>
  } catch {
    return {}
  }
}

/**
 * Look up the API key for a provider. Tries exact name, then trimmed
 * trailing slashes (opencode stores some providers with a trailing slash).
 */
export async function getProviderApiKey(providerName: string): Promise<string | undefined> {
  const store = await readAuthFile()
  const normalized = providerName.replace(/\/+$/, "")
  const entry =
    store[providerName] ??
    store[normalized] ??
    store[`${normalized}/`]
  if (entry && entry.type === "api" && typeof entry.key === "string" && entry.key.trim().length > 0) {
    return entry.key.trim()
  }
  return undefined
}
