import type { Plugin } from "@opencode-ai/plugin"
import { parseOptions } from "./config.js"
import { enhanceConfig } from "./enhance.js"
import { createLogger } from "./logger.js"

/**
 * OpenCode plugin entry point.
 *
 * Usage in `opencode.jsonc`:
 *   {
 *     "plugin": [["opencode-osaurus-model-discovery", { "enabled": true }]]
 *   }
 *
 * The plugin hooks into config loading and fills in `limit.context` (and
 * capability flags) for every Osaurus-backed provider by querying
 * `GET /v1/models` and `POST /show`.
 */
export const OsaurusModelDiscoveryPlugin: Plugin = async (input, options) => {
  const logger = createLogger(input?.client as any)
  const opts = parseOptions(options)

  logger.debug("Osaurus model discovery plugin initialized", { options: opts })

  return {
    config: async (config: any) => {
      try {
        await enhanceConfig(config, opts, logger)
      } catch (error) {
        logger.error("Osaurus model discovery failed", {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    },
  }
}

export default OsaurusModelDiscoveryPlugin
