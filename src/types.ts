/**
 * Shared types for the Osaurus model discovery plugin.
 */

/** A single entry from `GET {baseURL}/models`. */
export interface OsaurusModel {
  id: string
  object?: string
  created?: number
  owned_by?: string
}

/** Response shape of `GET {baseURL}/models`. */
export interface OsaurusModelsResponse {
  object?: string
  data?: OsaurusModel[]
}

/** Response shape of `POST {baseURL}/show`. */
export interface OsaurusShowResult {
  model_info?: Record<string, unknown>
  parameters?: string
  capabilities?: string[]
  details?: {
    family?: string
    families?: string[]
    parameter_size?: string
    quantization_level?: string
    format?: string
  }
  template?: string
  modelfile?: string
  error?: string
  [key: string]: unknown
}

/** Numeric sampling parameters parsed from the `/show` `parameters` string. */
export interface OsaurusSamplingParams {
  temperature?: number
  top_p?: number
  top_k?: number
  repeat_penalty?: number
  [key: string]: number | undefined
}

/** Everything we extract from a single model's `/show` response. */
export interface OsaurusModelInfo {
  id: string
  /** Maximum context window (tokens), from `model_info.<arch>.context_length`. */
  context?: number
  /** Sampling parameters advertised by the model runtime. */
  params: OsaurusSamplingParams
  /** Raw capability strings, e.g. ["completion", "tools", "vision", "thinking"]. */
  capabilities: string[]
  /** Family / architecture name. */
  family?: string
  /** Parameter size label, e.g. "4B". */
  parameterSize?: string
  /** Quantization label, e.g. "MXFP8". */
  quantization?: string
}

/** Resolved provider credentials from the opencode auth store. */
export interface OsaurusAuth {
  type?: string
  key?: string
}

/*
 * Defaults applied to models the plugin discovers.
 *
 * These mirror opencode's own built-in defaults for a model that has no
 * catalog entry.
 */

/** `limit.context` used when the Osaurus server reports none. */
export const DEFAULT_CONTEXT_LIMIT = 200_000

/** `limit.output` used for newly discovered models. */
export const DEFAULT_OUTPUT_LIMIT = 32_000

/** Plugin configuration options (see README). */
export interface OsaurusDiscoveryOptions {
  /** Master switch. Default: true. */
  enabled?: boolean
  /**
   * Explicitly force/deny scanning of a provider. When omitted, Osaurus
   * providers are auto-detected by baseURL (port 1337 or *.local host).
   */
  providers?: {
    include?: string[]
    exclude?: string[]
  }
  /** Override the models endpoint path (default `/v1/models`). */
  modelsEndpoint?: string
  /** Override the show endpoint path (default `/show` appended to baseURL). */
  showEndpoint?: string
  /** Per-request timeout in milliseconds (default 10000). */
  timeoutMs?: number
  /**
   * Also derive capability flags from the `/show` capabilities list so that
   * newly discovered models advertise tools / image input correctly.
   * Default: false.
   */
  capabilities?: boolean
  /** Only scan these providers if their baseURL cannot be inspected. */
  autoDetectPorts?: number[]
  /**
   * Keep `limit.context` already present on a model instead of refreshing it
   * from the server. Default: false, i.e. the server value wins — that is the
   * point of discovery, and opencode's built-in default is a 200k guess.
   */
  preserveContext?: boolean
}
