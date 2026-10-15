import type {
  OsaurusModel,
  OsaurusModelInfo,
  OsaurusModelsResponse,
  OsaurusSamplingParams,
  OsaurusShowResult,
} from "./types.js"

export const DEFAULT_TIMEOUT_MS = 10_000

/** Appended to the provider `baseURL`, which already carries the `/v1` prefix. */
export const DEFAULT_MODELS_ENDPOINT = "/models"

/** Build the origin (scheme://host:port) with any path prefix stripped. */
export function originOf(baseURL: string): string {
  const url = new URL(baseURL)
  return `${url.protocol}//${url.host}`
}

async function request(url: string, apiKey: string | undefined, init: RequestInit, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(init.headers as Record<string, string> | undefined),
    }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`
    const res = await fetch(url, { ...init, headers, signal: controller.signal })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`)
    }
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

/** `GET {baseURL}{modelsEndpoint}` -> list of model ids. */
export async function fetchModelIds(
  baseURL: string,
  apiKey: string | undefined,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  modelsEndpoint: string = DEFAULT_MODELS_ENDPOINT,
): Promise<string[]> {
  const url = `${baseURL.replace(/\/+$/, "")}${modelsEndpoint}`
  const data = (await request(url, apiKey, { method: "GET" }, timeoutMs)) as OsaurusModelsResponse
  const list = Array.isArray(data?.data) ? data.data : []
  return list
    .map((m: OsaurusModel) => m?.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0)
}

/** `POST {baseURL}/show` for a single model. */
export async function fetchShow(
  baseURL: string,
  apiKey: string | undefined,
  modelId: string,
  showEndpoint = "/show",
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<OsaurusShowResult> {
  const url = `${baseURL.replace(/\/+$/, "")}${showEndpoint}`
  const body = JSON.stringify({ model: modelId })
  return (await request(
    url,
    apiKey,
    { method: "POST", headers: { "Content-Type": "application/json" }, body },
    timeoutMs,
  )) as OsaurusShowResult
}

/**
 * Parse the `/show` `parameters` string into numeric sampling values.
 *
 * The field is a newline-delimited `key value` string, e.g.:
 *   "temperature 0.6\ntop_p 0.95\ntop_k 20\nrepeat_penalty 1.0"
 */
export function parseParameters(input: string | undefined): OsaurusSamplingParams {
  const params: OsaurusSamplingParams = {}
  if (typeof input !== "string" || input.trim().length === 0) return params
  for (const line of input.split("\n")) {
    const match = line.trim().match(/^([A-Za-z_][\w]*)\s+(-?\d+(?:\.\d+)?)$/)
    if (!match) continue
    const [, key, value] = match
    const num = Number(value)
    if (Number.isFinite(num)) params[key] = num
  }
  return params
}

/** Extract `model_info.<arch>.context_length` from a `/show` response. */
export function extractContext(show: OsaurusShowResult | undefined): number | undefined {
  const info = show?.model_info
  if (!info || typeof info !== "object") return undefined
  for (const [key, value] of Object.entries(info)) {
    if (key.endsWith(".context_length") && typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value
    }
  }
  return undefined
}

/** Extract everything we care about from a `/show` response. */
export function toModelInfo(id: string, show: OsaurusShowResult): OsaurusModelInfo {
  return {
    id,
    context: extractContext(show),
    params: parseParameters(show.parameters),
    capabilities: Array.isArray(show.capabilities) ? show.capabilities : [],
    family: show.details?.family ?? show.details?.families?.[0],
    parameterSize: show.details?.parameter_size,
    quantization: show.details?.quantization_level,
  }
}

/** Fetch and normalize every model on an Osaurus host. */
export async function scanModels(
  baseURL: string,
  apiKey: string | undefined,
  options: { showEndpoint?: string; modelsEndpoint?: string; timeoutMs?: number } = {},
): Promise<OsaurusModelInfo[]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const showEndpoint = options.showEndpoint ?? "/show"
  const modelsEndpoint = options.modelsEndpoint ?? DEFAULT_MODELS_ENDPOINT
  const ids = await fetchModelIds(baseURL, apiKey, timeoutMs, modelsEndpoint)
  const results = await Promise.all(
    ids.map(async (id) => {
      try {
        const show = await fetchShow(baseURL, apiKey, id, showEndpoint, timeoutMs)
        return toModelInfo(id, show)
      } catch {
        // A model that fails /show is still reported (without a context).
        return { id, params: {}, capabilities: [] } satisfies OsaurusModelInfo
      }
    }),
  )
  return results
}
