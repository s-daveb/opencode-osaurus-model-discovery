import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { DatabaseSync } from "node:sqlite"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { getAuthFilePath, getCredentialDbPath, getProviderApiKey } from "../src/auth.js"

/**
 * Credential lookup, tested against a real opencode-shaped auth directory.
 *
 * `XDG_DATA_HOME` is redirected into a temp directory so the tests neither read
 * nor touch the developer's actual auth store.
 */

let home: string
const ENV = ["XDG_DATA_HOME", "OPENCODE_AUTH_CONTENT"] as const
let saved: Record<string, string | undefined>

beforeEach(async () => {
  saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]))
  home = await mkdtemp(path.join(os.tmpdir(), "osaurus-auth-"))
  process.env.XDG_DATA_HOME = home
  delete process.env.OPENCODE_AUTH_CONTENT
  await mkdir(path.dirname(getAuthFilePath()), { recursive: true })
})

afterEach(async () => {
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  await rm(home, { recursive: true, force: true })
})

/** Build an `opencode.db` holding the current `credential` table shape. */
async function seedSqlite(rows: Array<{ integration_id: string; type?: string; key: string }>) {
  const db = new DatabaseSync(getCredentialDbPath())
  db.exec(`create table credential (
    id text primary key,
    integration_id text,
    label text not null,
    value text not null,
    connector_id text,
    method_id text,
    active integer,
    time_created integer not null,
    time_updated integer not null
  )`)
  const insert = db.prepare("insert into credential (id, integration_id, label, value, time_created, time_updated) values (?, ?, ?, ?, 0, 0)")
  for (const [i, row] of rows.entries()) {
    insert.run(
      `cred_${i}`,
      row.integration_id,
      row.integration_id,
      JSON.stringify({ type: row.type ?? "key", key: row.key }),
    )
  }
  db.close()
}

describe("provider api keys", () => {
  test("reads the current SQLite credential store", async () => {
    await seedSqlite([{ integration_id: "bryyo", key: "osk-v1.bryyo" }])
    await expect(getProviderApiKey("bryyo")).resolves.toBe("osk-v1.bryyo")
  })

  test("accepts the current store's type:key discriminant", async () => {
    // Regression guard. The v1 JSON wrote type "api"; the SQLite table writes
    // "key". Checking only for "api" returns undefined here and reproduces the
    // 401 that broke discovery.
    await seedSqlite([{ integration_id: "bryyo", type: "key", key: "osk-v1.bryyo" }])
    await expect(getProviderApiKey("bryyo")).resolves.toBe("osk-v1.bryyo")
  })

  test("does not match a key belonging to a different provider", async () => {
    await seedSqlite([
      { integration_id: "duna", key: "osk-v1.duna" },
      { integration_id: "bryyo", key: "osk-v1.bryyo" },
    ])
    await expect(getProviderApiKey("bryyo")).resolves.toBe("osk-v1.bryyo")
    await expect(getProviderApiKey("duna")).resolves.toBe("osk-v1.duna")
    await expect(getProviderApiKey("nope")).resolves.toBeUndefined()
  })

  test("falls back to auth.json, then to auth.json.old", async () => {
    // Only the v1 file present.
    await writeFile(getAuthFilePath(), JSON.stringify({ bryyo: { type: "api", key: "from-auth-json" } }))
    await expect(getProviderApiKey("bryyo")).resolves.toBe("from-auth-json")

    // The SQLite store wins when both exist.
    await seedSqlite([{ integration_id: "bryyo", key: "from-sqlite" }])
    await expect(getProviderApiKey("bryyo")).resolves.toBe("from-sqlite")
  })

  test("reads the auth.json.old left behind by the v2 migration", async () => {
    await writeFile(
      path.join(path.dirname(getAuthFilePath()), "auth.json.old"),
      JSON.stringify({ bryyo: { type: "api", key: "from-auth-json-old" } }),
    )
    await expect(getProviderApiKey("bryyo")).resolves.toBe("from-auth-json-old")
  })

  test("reads the v1 nested `provider` layout", async () => {
    await writeFile(getAuthFilePath(), JSON.stringify({ provider: { bryyo: { type: "api", key: "nested" } } }))
    await expect(getProviderApiKey("bryyo")).resolves.toBe("nested")
  })

  test("OPENCODE_AUTH_CONTENT takes priority over the files", async () => {
    await seedSqlite([{ integration_id: "bryyo", key: "from-sqlite" }])
    process.env.OPENCODE_AUTH_CONTENT = JSON.stringify({ bryyo: { type: "key", key: "from-env" } })
    await expect(getProviderApiKey("bryyo")).resolves.toBe("from-env")
  })

  test("matches providers stored with a trailing slash", async () => {
    await seedSqlite([{ integration_id: "bryyo/", key: "trailing" }])
    await expect(getProviderApiKey("bryyo")).resolves.toBe("trailing")
  })

  test("returns undefined instead of throwing when no store exists", async () => {
    await expect(getProviderApiKey("bryyo")).resolves.toBeUndefined()
  })

  test("survives a malformed store at every layer", async () => {
    // None of these may throw: a broken store must degrade to "no key", which
    // the caller reports as a 401, not crash the plugin during setup.
    await writeFile(getAuthFilePath(), "{ this is not json")
    await expect(getProviderApiKey("bryyo")).resolves.toBeUndefined()

    await seedSqlite([{ integration_id: "bryyo", key: "" }])
    await expect(getProviderApiKey("bryyo")).resolves.toBeUndefined()

    process.env.OPENCODE_AUTH_CONTENT = "}}}not json{{{"
    await writeFile(getAuthFilePath(), JSON.stringify({ bryyo: { type: "api", key: "still-here" } }))
    await expect(getProviderApiKey("bryyo")).resolves.toBe("still-here")
  })

  test("ignores a credential row whose value is not parseable", async () => {
    const db = new DatabaseSync(getCredentialDbPath())
    db.exec("create table credential (id text primary key, integration_id text, label text, value text, time_created integer, time_updated integer)")
    db.prepare("insert into credential values (?, ?, ?, ?, 0, 0)").run("c1", "bryyo", "bryyo", "not-json")
    db.close()
    await expect(getProviderApiKey("bryyo")).resolves.toBeUndefined()
  })
})