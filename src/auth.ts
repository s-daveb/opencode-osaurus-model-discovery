import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { OsaurusAuth } from "./types.js"

/**
 * Credential lookup for the opencode auth store.
 *
 * opencode has moved this store twice, and the plugin has to follow it because
 * a missing key is not a soft failure: Osaurus hosts reject an unauthenticated
 * `/models` with 401, so a lookup that silently returns nothing looks exactly
 * like a broken host.
 *
 * Sources are tried in order, first hit wins:
 *
 *   1. `OPENCODE_AUTH_CONTENT`   — inlined by opencode for RPC-invoked plugins.
 *   2. `opencode.db`             — current store; a SQLite `credential` table.
 *   3. `auth.json`               — opencode v1 layout.
 *   4. `auth.json.old`           — left behind when v2 migrated to SQLite.
 *
 * The order is deliberate and data-driven rather than format-sniffing: it is
 * the next migration that should cost one added line, not a rewrite.
 */

/** Directory holding opencode's auth material, as per the XDG data home. */
function authDir(): string {
  const xdgData = process.env.XDG_DATA_HOME
  const dataHome = xdgData && xdgData.length > 0 ? xdgData : path.join(os.homedir(), ".local", "share")
  return path.join(dataHome, "opencode")
}

/**
 * Resolve the opencode auth store path.
 *
 * Defaults to `$XDG_DATA_HOME/opencode/auth.json` (i.e.
 * `~/.local/share/opencode/auth.json`), matching opencode's own layout.
 *
 * Kept for compatibility: `auth.json` is still the v1 path, and the SQLite
 * store below lives in the same directory.
 */
export function getAuthFilePath(): string {
  return path.join(authDir(), "auth.json")
}

/** opencode v2's SQLite store, same directory as the v1 `auth.json`. */
export function getCredentialDbPath(): string {
  return path.join(authDir(), "opencode.db")
}

type AuthMap = Record<string, OsaurusAuth>

function asAuthMap(value: unknown): AuthMap {
  return value && typeof value === "object" ? (value as AuthMap) : {}
}

/**
 * Pull a usable key out of a store entry.
 *
 * The discriminant differs between stores: the v1 JSON wrote `type: "api"`,
 * the SQLite table writes `type: "key"`. Both carry the secret in `key`, so
 * that is what is actually checked — accepting only `"api"` reproduces the
 * 401 that this module was written to fix.
 */
function keyOf(entry: unknown): string | undefined {
  if (!entry || typeof entry !== "object") return undefined
  const { key } = entry as OsaurusAuth
  return typeof key === "string" && key.trim().length > 0 ? key.trim() : undefined
}

/** Read a provider's entry out of a JSON store file, if one exists. */
async function fromJsonFile(providerName: string, file: string): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as unknown
    // v1 nested everything under a `provider` key; v2 wrote a flat map.
    const store = asAuthMap((parsed as { provider?: unknown })?.provider ?? parsed)
    for (const name of providerKeyCandidates(providerName)) {
      const key = Object.hasOwn(store, name) ? keyOf(store[name]) : undefined
      if (key) return key
    }
    return undefined
  } catch {
    // Absent, unreadable or malformed: try the next source.
    return undefined
  }
}

/** Read one provider's credential from opencode's SQLite `credential` table. */
async function fromSqlite(providerName: string): Promise<string | undefined> {
  let DatabaseSync: typeof import("node:sqlite").DatabaseSync
  try {
    // Bun implements node:sqlite, so one import covers both runtimes. Kept
    // dynamic because the bundle targets node but opencode itself runs Bun.
    ;({ DatabaseSync } = await import("node:sqlite"))
  } catch {
    return undefined
  }

  let db: import("node:sqlite").DatabaseSync | undefined
  try {
    // Strictly read-only: this is opencode's live database, several hundred MB
    // and under concurrent WAL writes. The plugin only ever selects one row.
    db = new DatabaseSync(getCredentialDbPath(), { readOnly: true })
    // Bound parameters, including the trailing-slash variants, so the exact
    // name opencode filed the credential under is matched however it was spelled.
    const names = providerKeyCandidates(providerName)
    const row = db
      .prepare(`select value from credential where integration_id in (${names.map(() => "?").join(",")}) limit 1`)
      .get(...names) as { value?: unknown } | undefined
    if (!row || typeof row.value !== "string") return undefined
    return keyOf(JSON.parse(row.value))
  } catch {
    // No node:sqlite, missing db, locked db, or unparseable row.
    return undefined
  } finally {
    try {
      db?.close()
    } catch {
      // Closing a read-only handle cannot lose data.
    }
  }
}

/**
 * Store keys a provider may be filed under.
 *
 * opencode has written some providers with a trailing slash, so the exact name
 * plus the trimmed variants are all worth a look. Deduped, because the three
 * collapse to one whenever there is no slash to trim.
 */
export function providerKeyCandidates(providerName: string): string[] {
  const normalized = providerName.replace(/\/+$/, "")
  return [...new Set([providerName, normalized, `${normalized}/`])]
}

/** Store entries from the inlined env var, when opencode supplies one. */
function fromEnv(): AuthMap | undefined {
  const inline = process.env.OPENCODE_AUTH_CONTENT
  if (!inline) return undefined
  try {
    return asAuthMap(JSON.parse(inline))
  } catch {
    return undefined
  }
}

/**
 * Look up the API key for a provider.
 *
 * Returns `undefined` rather than throwing when no source yields a key: a host
 * that needs no auth scans fine, and a genuinely missing credential surfaces as
 * a 401 the caller reports.
 */
export async function getProviderApiKey(providerName: string): Promise<string | undefined> {
  const inline = fromEnv()
  if (inline) {
    for (const name of providerKeyCandidates(providerName)) {
      const key = Object.hasOwn(inline, name) ? keyOf(inline[name]) : undefined
      if (key) return key
    }
  }

  return (
    (await fromSqlite(providerName)) ??
    (await fromJsonFile(providerName, getAuthFilePath())) ??
    (await fromJsonFile(providerName, path.join(authDir(), "auth.json.old")))
  )
}