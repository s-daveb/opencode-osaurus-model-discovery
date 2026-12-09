#!/usr/bin/env node
/**
 * Standalone Osaurus model scanner.
 *
 * Reads the opencode config, finds every Osaurus-backed provider, and prints
 * the context limits and capabilities the server reports for each model.
 *
 * This is a read-only diagnostic: opencode v2 plugins contribute models through
 * the runtime rather than by rewriting the config, so there is no --write mode.
 * Install the plugin and let it apply what this tool reports.
 *
 * Usage:
 *   osaurus-scan [--config <path>] [--json] [--timeout <ms>]
 */
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { getCredentialDbPath, getProviderApiKey } from "./auth.js"
import { baseUrlOf, isOsaurusProvider, parseOptions, type ProviderLike } from "./config.js"
import { parseJsonc } from "./jsonc.js"
import { createLogger } from "./logger.js"
import { scanModels } from "./osaurus.js"
import type { OsaurusModelInfo } from "./types.js"

interface Args {
  configPath?: string
  json: boolean
  timeoutMs?: number
}

const CONFIG_CANDIDATES = [
  path.join(os.homedir(), ".config", "opencode", "opencode.jsonc"),
  path.join(os.homedir(), ".config", "opencode", "opencode.json"),
]

function parseArgs(argv: string[]): Args {
  const args: Args = { json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--config" || a === "-c") args.configPath = argv[++i]
    else if (a === "--json") args.json = true
    else if (a === "--timeout") args.timeoutMs = Number(argv[++i])
  }
  return args
}

async function resolveConfigPath(explicit?: string): Promise<string> {
  if (explicit) return explicit
  for (const candidate of CONFIG_CANDIDATES) {
    try {
      await fs.access(candidate)
      return candidate
    } catch {
      // continue
    }
  }
  throw new Error(`No opencode config found at: ${CONFIG_CANDIDATES.join(", ")}`)
}

/**
 * Pull the provider entries out of an opencode config, tolerating both the v2
 * `providers` map and the deprecated v1 `provider` map.
 */
function providersFromConfig(config: any): ProviderLike[] {
  const entries: ProviderLike[] = []

  const v2 = config?.providers
  if (v2 && typeof v2 === "object") {
    for (const [id, provider] of Object.entries<any>(v2)) {
      entries.push({ id, settings: (provider?.settings ?? {}) as Record<string, unknown> })
    }
  }

  const v1 = config?.provider
  if (v1 && typeof v1 === "object") {
    for (const [id, provider] of Object.entries<any>(v1)) {
      entries.push({ id, settings: (provider?.options ?? {}) as Record<string, unknown> })
    }
  }

  return entries
}

function formatRow(info: OsaurusModelInfo): string {
  const ctx = info.context != null ? String(info.context) : "-"
  const t = info.params.temperature != null ? String(info.params.temperature) : "-"
  const p = info.params.top_p != null ? String(info.params.top_p) : "-"
  const k = info.params.top_k != null ? String(info.params.top_k) : "-"
  const caps = info.capabilities.join(",") || "-"
  return [info.id.padEnd(34), ctx.padStart(9), `temp=${t}`.padEnd(10), `top_p=${p}`.padEnd(10), `top_k=${k}`.padEnd(9), caps].join(
    "  ",
  )
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const logger = createLogger()
  const configPath = await resolveConfigPath(args.configPath)
  const config = parseJsonc(await fs.readFile(configPath, "utf8"))
  const options = parseOptions(args.timeoutMs === undefined ? undefined : { timeoutMs: args.timeoutMs })

  logger.info(`Config: ${configPath}`)
  logger.info(`Auth:   ${getCredentialDbPath()}`)

  const providers = providersFromConfig(config)
  const jsonReport: Record<string, OsaurusModelInfo[]> = {}

  for (const provider of providers) {
    const name = provider.id!
    if (!isOsaurusProvider(name, provider, options)) continue
    const baseURL = baseUrlOf(provider)
    if (!baseURL) continue

    const configuredKey = provider.settings?.apiKey
    const apiKey =
      (typeof configuredKey === "string" ? configuredKey : undefined) ?? (await getProviderApiKey(name))

    process.stdout.write(`\n=== ${name} (${baseURL}) ===\n`)

    let infos: OsaurusModelInfo[]
    try {
      infos = await scanModels(baseURL, apiKey, { timeoutMs: options.timeoutMs })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      process.stdout.write(`  [skip] ${message}\n`)
      continue
    }

    jsonReport[name] = infos
    for (const info of infos) process.stdout.write(`  ${formatRow(info)}\n`)
  }

  if (args.json) process.stdout.write(`\n${JSON.stringify(jsonReport, null, 2)}\n`)
}

main().catch((error) => {
  console.error(`[osaurus-scan] error: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
