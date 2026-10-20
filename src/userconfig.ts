/**
 * Read what the user actually wrote in their opencode config files.
 *
 * Inside the model transform a hand-written `limit.context` is
 * indistinguishable from opencode's materialised default (200k): the editor
 * only ever sees the merged result. Since discovery must never clobber a
 * user-configured value, the config files themselves are the only reliable
 * source for "the user set this on purpose".
 *
 * Everything here is best-effort: a missing, unreadable, or unparsable config
 * simply contributes no overrides, and discovery falls back to the server
 * values.
 */
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseJsonc } from "./jsonc.js"

/** `"<providerID>/<modelID>"` -> user-written `limit.context`. */
export type UserLimits = Map<string, number>

export interface UserConfigOptions {
  /**
   * Directory holding the global opencode config. Default:
   * `$XDG_CONFIG_HOME/opencode` or `~/.config/opencode`.
   */
  configHome?: string
  /** Project directory the walk-up starts from. Default: `process.cwd()`. */
  projectDir?: string
  /**
   * Highest directory the walk-up reaches. Default: the filesystem root.
   * opencode itself stops at the project root, so pass it when known.
   */
  projectRoot?: string
}

const CONFIG_NAMES = ["opencode.json", "opencode.jsonc"] as const

export function defaultConfigHome(): string {
  const xdg = process.env.XDG_CONFIG_HOME
  const base = xdg && xdg.length > 0 ? xdg : path.join(os.homedir(), ".config")
  return path.join(base, "opencode")
}

async function existingConfigs(dir: string): Promise<string[]> {
  const found: string[] = []
  for (const name of CONFIG_NAMES) {
    const file = path.join(dir, name)
    try {
      await fs.access(file)
      found.push(file)
    } catch {
      // not present
    }
  }
  return found
}

/**
 * Every opencode config file that applies, ordered lowest -> highest
 * precedence, mirroring opencode's own merge order:
 *
 *   1. the global config,
 *   2. direct `opencode.json(c)` files, project root toward the cwd,
 *   3. `.opencode/` files, which override every direct config at any distance.
 */
export async function configFiles(opts: UserConfigOptions = {}): Promise<string[]> {
  const files: string[] = []
  files.push(...(await existingConfigs(opts.configHome ?? defaultConfigHome())))

  const levels: string[] = []
  const root = opts.projectRoot ? path.resolve(opts.projectRoot) : undefined
  let dir = path.resolve(opts.projectDir ?? process.cwd())
  for (;;) {
    levels.push(dir)
    if (root && dir === root) break
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  levels.reverse()

  for (const level of levels) files.push(...(await existingConfigs(level)))
  for (const level of levels) files.push(...(await existingConfigs(path.join(level, ".opencode"))))
  return files
}

/**
 * Collect every `limit.context` the user wrote for a provider model, from both
 * the v2 `providers` and the deprecated v1 `provider` config shapes.
 *
 * Later (higher-precedence) files win, so the value matches what opencode
 * itself resolves.
 */
export async function readUserLimits(opts: UserConfigOptions = {}): Promise<UserLimits> {
  const limits: UserLimits = new Map()
  for (const file of await configFiles(opts)) {
    let config: any
    try {
      config = parseJsonc(await fs.readFile(file, "utf8"))
    } catch {
      continue
    }
    for (const rootKey of ["providers", "provider"]) {
      const providers = config?.[rootKey]
      if (!providers || typeof providers !== "object") continue
      for (const [providerID, provider] of Object.entries<Record<string, any>>(providers)) {
        const models = (provider as Record<string, any> | undefined)?.models
        if (!models || typeof models !== "object") continue
        for (const [modelID, model] of Object.entries<Record<string, any>>(models)) {
          const context = (model as Record<string, any> | undefined)?.limit?.context
          if (typeof context === "number" && Number.isFinite(context) && context > 0) {
            limits.set(`${providerID}/${modelID}`, context)
          }
        }
      }
    }
  }
  return limits
}
