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

/**
 * The sampling keys discovery pushes into a model's request `body`.
 *
 * These are the three the OpenAI-compatible request shape accepts on every
 * Osaurus host; other parsed keys (`repeat_penalty`, ...) stay report-only.
 */
export const SAMPLING_KEYS = ["temperature", "top_p", "top_k"] as const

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
   * providers are auto-detected by baseURL (port 1337, or an `*.local` or
   * `agent.osaurus.ai` host).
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
   * from the server. Default: false — that is the point of discovery, and
   * opencode's built-in default is a 200k guess.
   *
   * A `limit.context` the user wrote in an opencode config file is always
   * preserved regardless of this option; this flag additionally stops
   * discovery from refreshing anything else.
   */
  preserveContext?: boolean
  /**
   * Push the `/show` sampling parameters (temperature, top_p, top_k) into the
   * model's request `body`, so every request carries them explicitly instead
   * of trusting either side's defaults. Default: true.
   *
   * Values already set by the user — on the model or on the provider — always
   * win; discovery only fills the keys the config left empty.
   */
  sampling?: boolean
  /**
   * Turn the chat-template switches of local MLX models (`enable_thinking`,
   * `reasoning_effort`) into opencode variants. Default: true.
   *
   * Variants are added only where a model's template exposes the switch. A
   * variant whose id the user already declared is left alone.
   */
  autoDetectVariants?: boolean
  /**
   * MLX model folder(s) read for chat templates. A single path or a list.
   * Default: `~/.MLXModels`, then `~/MLXModels`.
   */
  mlxModelsDir?: string | string[]
  /**
   * Directory holding the global opencode config. Default:
   * `$XDG_CONFIG_HOME/opencode` or `~/.config/opencode`.
   *
   * Advanced/testing seam; normally not set.
   */
  configHome?: string
  /**
   * Project directory the config-file walk-up starts from. Default: the
   * runtime location opencode reports.
   *
   * Advanced/testing seam; normally not set.
   */
  projectDir?: string
}
