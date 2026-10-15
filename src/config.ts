import type { OsaurusDiscoveryOptions } from "./types.js"

export const DEFAULT_AUTO_DETECT_PORTS = [1337]

/** A minimal view of an opencode provider config entry. */
export interface ProviderConfig {
  name?: string
  npm?: string
  options?: {
    baseURL?: string
    apiKey?: string
    osaurus?: boolean
    [key: string]: unknown
  }
  models?: Record<string, any>
  [key: string]: unknown
}

/** Normalize plugin options coming from `plugin: [["pkg", { ... }]]`. */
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
  }
}

function hostMatches(hostname: string, baseURL: string, ports: number[]): boolean {
  if (hostname.endsWith(".local")) return true
  try {
    const url = new URL(baseURL)
    if (url.port && ports.includes(Number(url.port))) return true
  } catch {
    // ignore
  }
  return false
}

/**
 * Decide whether a provider should be scanned for Osaurus model info.
 *
 * Precedence:
 *   1. `options.osaurus === false` -> never
 *   2. `options.osaurus === true`  -> always
 *   3. plugin `providers.include` / `providers.exclude`
 *   4. auto-detect by baseURL (port in `autoDetectPorts`, or `*.local` host)
 */
export function isOsaurusProvider(name: string, provider: ProviderConfig, opts: OsaurusDiscoveryOptions): boolean {
  if (provider?.options?.osaurus === false) return false
  if (provider?.options?.osaurus === true) return true

  const include = opts.providers?.include
  const exclude = opts.providers?.exclude
  if (exclude?.includes(name)) return false
  if (include && include.length > 0) return include.includes(name)

  const baseURL = provider?.options?.baseURL
  if (typeof baseURL !== "string" || baseURL.length === 0) return false
  try {
    const url = new URL(baseURL)
    return hostMatches(url.hostname, baseURL, opts.autoDetectPorts ?? DEFAULT_AUTO_DETECT_PORTS)
  } catch {
    return false
  }
}
