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

type AuthFile = Record<string, unknown>

function asAuthMap(value: unknown): Record<string, OsaurusAuth> {
  return value && typeof value === "object" ? (value as Record<string, OsaurusAuth>) : {}
}

async function readAuthFile(): Promise<Record<string, OsaurusAuth>> {
  // opencode exposes the auth store inline for plugins invoked over RPC.
  const inline = process.env.OPENCODE_AUTH_CONTENT
  if (inline) {
    try {
      return asAuthMap(JSON.parse(inline))
    } catch {
      // fall through to the on-disk store
    }
  }

  try {
    const raw = await fs.readFile(getAuthFilePath(), "utf8")
    const parsed = JSON.parse(raw) as AuthFile
    // opencode v2 writes a flat `{ <providerID>: { type, key } }` map; v1 nested
    // everything under a `provider` key. Accept both.
    if (parsed.provider && typeof parsed.provider === "object") return asAuthMap(parsed.provider)
    return asAuthMap(parsed)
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
