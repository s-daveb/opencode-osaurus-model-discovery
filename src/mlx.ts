import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

/**
 * Local MLX model folders, read for the chat-template switches they expose.
 *
 * Models live two levels deep, `<root>/<namespace>/<model>/`, e.g.
 * `~/.MLXModels/OsaurusAI/Raptor-0.7-4B-JANG_6M/`. Osaurus serves each model
 * under its lowercased folder name, so folders are keyed the same way.
 *
 * A template that reads `enable_thinking` or `reasoning_effort` takes them from
 * `chat_template_kwargs`. Each switch becomes an opencode variant whose `body`
 * sets those kwargs. Osaurus is confirmed to honour `enable_thinking` per
 * request; `reasoning_effort` is emitted on the same path but not yet verified.
 */

/** A variant derived from a local chat template. */
export interface VariantSpec {
  id: string
  body: { chat_template_kwargs: Record<string, unknown> }
}

const EFFORT_LEVELS = ["low", "medium", "high"] as const

/** Folders searched when `mlxModelsDir` is not set. Often the same folder on case-insensitive disks. */
export function defaultMlxModelsDirs(home: string = os.homedir()): string[] {
  return [path.join(home, ".MLXModels"), path.join(home, "MLXModels")]
}

/**
 * Variants a chat template exposes, in a fixed order.
 *
 * `enable_thinking` gives a `reasoning-default` and a `reasoning-off` variant. Each
 * `reasoning_effort` level the template quotes gives a `reasoning-<level>`
 * variant. Only the lines naming `reasoning_effort` are searched for levels, so
 * unrelated quoted words elsewhere in a template are ignored.
 */
export function variantsOfTemplate(template: string): VariantSpec[] {
  const variants: VariantSpec[] = []

  if (/\benable_thinking\b/.test(template)) {
    variants.push({ id: "reasoning-default", body: { chat_template_kwargs: { enable_thinking: true } } })
    variants.push({ id: "reasoning-off", body: { chat_template_kwargs: { enable_thinking: false } } })
  }

  const effortLines = template.split("\n").filter((line) => line.includes("reasoning_effort")).join("\n")
  for (const level of EFFORT_LEVELS) {
    if (new RegExp(`['"]${level}['"]`).test(effortLines)) {
      variants.push({ id: `reasoning-${level}`, body: { chat_template_kwargs: { reasoning_effort: level } } })
    }
  }

  return variants
}

async function childDirs(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => path.join(dir, entry.name))
  } catch {
    return []
  }
}

async function isModelFolder(dir: string): Promise<boolean> {
  try {
    await fs.access(path.join(dir, "config.json"))
    return true
  } catch {
    return false
  }
}

/**
 * Scan local MLX folders for models that expose variants.
 *
 * Returns variants keyed by lowercased model folder name. A model folder needs
 * a `config.json` to count, so stray directories are skipped. Folders that
 * resolve to the same place are read once, and the first folder that exposes
 * variants for a name wins. Missing or unreadable folders are skipped rather
 * than failing.
 */
export async function scanMlxModels(dirs: readonly string[]): Promise<Map<string, VariantSpec[]>> {
  const roots = new Set<string>()
  for (const dir of dirs) {
    try {
      roots.add(await fs.realpath(dir))
    } catch {
      // Absent folder: nothing to read.
    }
  }

  const found = new Map<string, VariantSpec[]>()
  for (const root of roots) {
    for (const namespace of await childDirs(root)) {
      for (const model of await childDirs(namespace)) {
        const name = path.basename(model).toLowerCase()
        if (found.has(name) || !(await isModelFolder(model))) continue

        let template = ""
        try {
          template = await fs.readFile(path.join(model, "chat_template.jinja"), "utf8")
        } catch {
          // No template, so no switches to expose.
        }
        const variants = variantsOfTemplate(template)
        if (variants.length > 0) found.set(name, variants)
      }
    }
  }
  return found
}
