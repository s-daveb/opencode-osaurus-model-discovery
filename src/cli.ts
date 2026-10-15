#!/usr/bin/env node
/**
 * Standalone Osaurus model scanner.
 *
 * Reads the opencode auth store, scans every Osaurus provider found in the
 * opencode config, prints detected context limits, and (with --write) merges
 * them back into the config file.
 *
 * Usage:
 *   osaurus-scan [--config <path>] [--write] [--json]
 */
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { getAuthFilePath, getProviderApiKey } from "./auth.js"
import { isOsaurusProvider, parseOptions, type ProviderConfig } from "./config.js"
import { parseJsonc } from "./jsonc.js"
import { createLogger } from "./logger.js"
import { mergeModels } from "./merge.js"
import { scanModels } from "./osaurus.js"
import type { OsaurusModelInfo } from "./types.js"

interface Args {
  configPath?: string
  write: boolean
  json: boolean
  capabilities: boolean
}

const CONFIG_CANDIDATES = [
  path.join(os.homedir(), ".config", "opencode", "opencode.jsonc"),
  path.join(os.homedir(), ".config", "opencode", "opencode.json"),
]

function parseArgs(argv: string[]): Args {
  const args: Args = { write: false, json: false, capabilities: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--config" || a === "-c") args.configPath = argv[++i]
    else if (a === "--write" || a === "-w") args.write = true
    else if (a === "--json") args.json = true
    else if (a === "--capabilities") args.capabilities = true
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

async function loadConfig(configPath: string): Promise<any> {
  const raw = await fs.readFile(configPath, "utf8")
  return parseJsonc(raw)
}

function formatRow(info: OsaurusModelInfo): string {
  const ctx = info.context != null ? String(info.context) : "-"
  const t = info.params.temperature != null ? String(info.params.temperature) : "-"
  const p = info.params.top_p != null ? String(info.params.top_p) : "-"
  const k = info.params.top_k != null ? String(info.params.top_k) : "-"
  const caps = info.capabilities.join(",") || "-"
  return [
    info.id.padEnd(34),
    ctx.padStart(9),
    `temp=${t}`.padEnd(10),
    `top_p=${p}`.padEnd(10),
    `top_k=${k}`.padEnd(9),
    caps,
  ].join("  ")
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const logger = createLogger(undefined)
  const configPath = await resolveConfigPath(args.configPath)
  const config = await loadConfig(configPath)
  const options = parseOptions(undefined)

  logger.info(`Config: ${configPath}`)
  logger.info(`Auth:   ${getAuthFilePath()}`)

  const providers = (config?.provider ?? {}) as Record<string, ProviderConfig>
  const jsonReport: Record<string, OsaurusModelInfo[]> = {}
  let totalUpdated = 0

  for (const [name, providerConfig] of Object.entries(providers)) {
    if (!isOsaurusProvider(name, providerConfig, options)) continue
    const baseURL = providerConfig.options?.baseURL
    if (typeof baseURL !== "string") continue

    const apiKey = providerConfig.options?.apiKey ?? (await getProviderApiKey(name))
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

    providerConfig.models = providerConfig.models ?? {}
    const outcomes = mergeModels(providerConfig.models, infos, { capabilities: args.capabilities })
    const updates = outcomes.filter((o) => o.changed.length > 0)
    totalUpdated += updates.length
    for (const u of updates) {
      process.stdout.write(`  -> ${name}/${u.id}: ${u.changed.join(", ")}\n`)
    }
  }

  if (args.json) {
    process.stdout.write(`\n${JSON.stringify(jsonReport, null, 2)}\n`)
  }

  if (args.write) {
    if (totalUpdated === 0) {
      logger.info("No changes to write")
    } else {
      if (configPath.endsWith(".jsonc")) {
        logger.warn(
          "Rewriting a .jsonc file drops comments and trailing commas. Back it up first or use the runtime plugin instead.",
          { configPath },
        )
      }
      await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8")
      logger.info(`Wrote ${totalUpdated} model update(s) to ${configPath}`)
    }
  } else if (totalUpdated > 0) {
    logger.info(`${totalUpdated} model update(s) detected. Re-run with --write to apply.`)
  }
}

main().catch((error) => {
  console.error(`[osaurus-scan] error: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
