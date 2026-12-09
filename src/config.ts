import type { Provider } from "@opencode/plugin"
import type { OsaurusDiscoveryOptions } from "./types.js"

export const DEFAULT_AUTO_DETECT_PORTS = [1337]

/**
 * Hostnames that mark a provider as Osaurus without relying on a port hint.
 *
 * The hosted agent endpoint sits on `agent.osaurus.ai`; a subdomain of it (e.g.
 * `eu.agent.osaurus.ai`) is detected too.
 */
export const OSAURUS_HOSTS = ["agent.osaurus.ai"]

/**
 * Minimal structural view of a provider.
 *
 * Accepts both a resolved `Provider.Info` (what the runtime hands plugins) and
 * the sparse `providers.<id>` entries found in an opencode v2 config file,
 * which only carry the fields the user actually wrote.
 */
export interface ProviderLike {
  id?: string
  settings?: Record<string, unknown>
}

/** A single path or a list of paths; anything else falls back to the defaults. */
function mlxDirsOf(raw: unknown): string[] | undefined {
  const list = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : []
  const dirs = list.filter((dir): dir is string => typeof dir === "string" && dir.trim().length > 0)
  return dirs.length > 0 ? dirs : undefined
}

/**
 * Normalize plugin options coming from
 * `plugins: [{ "package": "opencode-osaurus-model-discovery", "options": { ... } }]`.
 */
export function parseOptions(raw: Record<string, unknown> | undefined): OsaurusDiscoveryOptions {
  const opts = raw ?? {}
  return {
    enabled: opts.enabled !== false,
    providers: (opts.providers as OsaurusDiscoveryOptions["providers"]) ?? undefined,
    modelsEndpoint: typeof opts.modelsEndpoint === "string" ? opts.modelsEndpoint : undefined,
    showEndpoint: typeof opts.showEndpoint === "string" ? opts.showEndpoint : undefined,
    timeoutMs: typeof opts.timeoutMs === "number" ? opts.timeoutMs : undefined,
    capabilities: opts.capabilities === true,
    autoDetectPorts: Array.isArray(opts.autoDetectPorts)
      ? (opts.autoDetectPorts as number[])
      : DEFAULT_AUTO_DETECT_PORTS,
    preserveContext: opts.preserveContext === true,
    sampling: opts.sampling !== false,
    autoDetectVariants: opts.autoDetectVariants !== false,
    mlxModelsDir: mlxDirsOf(opts.mlxModelsDir),
    configHome: typeof opts.configHome === "string" ? opts.configHome : undefined,
    projectDir: typeof opts.projectDir === "string" ? opts.projectDir : undefined,
  }
}

function hostMatches(hostname: string, baseURL: string, ports: number[]): boolean {
  if (hostname.endsWith(".local")) return true
  for (const host of OSAURUS_HOSTS) {
    if (hostname === host || hostname.endsWith(`.${host}`)) return true
  }
  try {
    const url = new URL(baseURL)
    if (url.port && ports.includes(Number(url.port))) return true
  } catch {
    // ignore
  }
  return false
}

/**
 * Read the base URL from an opencode v2 provider entry.
 *
 * v2 moved provider options from `provider.<id>.options.baseURL` to
 * `providers.<id>.settings.baseURL`.
 */
export function baseUrlOf(provider: ProviderLike | undefined): string | undefined {
  const baseURL = provider?.settings?.baseURL
  return typeof baseURL === "string" && baseURL.length > 0 ? baseURL : undefined
}

/**
 * Decide whether a provider should be scanned for Osaurus model info.
 *
 * Precedence:
 *   1. `settings.osaurus === false` -> never
 *   2. `settings.osaurus === true`  -> always
 *   3. plugin `providers.include` / `providers.exclude`
 *   4. auto-detect by baseURL (port in `autoDetectPorts`, or an `*.local` or
 *      `agent.osaurus.ai` host)
 */
export function isOsaurusProvider(
  name: string,
  provider: ProviderLike | undefined,
  opts: OsaurusDiscoveryOptions,
): boolean {
  const settings = provider?.settings
  if (settings?.osaurus === false) return false
  if (settings?.osaurus === true) return true

  const include = opts.providers?.include
  const exclude = opts.providers?.exclude
  if (exclude?.includes(name)) return false
  if (include && include.length > 0) return include.includes(name)

  const baseURL = baseUrlOf(provider)
  if (!baseURL) return false
  try {
    const url = new URL(baseURL)
    return hostMatches(url.hostname, baseURL, opts.autoDetectPorts ?? DEFAULT_AUTO_DETECT_PORTS)
  } catch {
    return false
  }
}
