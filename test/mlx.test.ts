import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { scanMlxModels, variantsOfTemplate } from "../src/mlx.js"
import { applyPatch, patchFor, variantIdsWritten } from "../src/merge.js"
import type { OsaurusModelInfo } from "../src/types.js"

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "osaurus-mlx-"))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function writeModel(namespace: string, name: string, template?: string): Promise<void> {
  const dir = path.join(root, namespace, name)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, "config.json"), "{}")
  if (template !== undefined) await writeFile(path.join(dir, "chat_template.jinja"), template)
}

const THINKING_TEMPLATE = "{%- set enable_thinking = enable_thinking | default(true) %}\n{{ messages }}"
const EFFORT_TEMPLATE = [
  "{%- set enable_thinking = enable_thinking | default(true) %}",
  "{%- set resolved_reasoning_effort = reasoning_effort|default('high') %}",
  "{%- if resolved_reasoning_effort not in ('high', 'low') %}",
  "{%- elif resolved_reasoning_effort == 'low' %}",
].join("\n")

describe("variantsOfTemplate", () => {
  test("an enable_thinking switch yields thinking and no-thinking variants", () => {
    expect(variantsOfTemplate(THINKING_TEMPLATE)).toEqual([
      { id: "reasoning-default", body: { chat_template_kwargs: { enable_thinking: true } } },
      { id: "reasoning-off", body: { chat_template_kwargs: { enable_thinking: false } } },
    ])
  })

  test("reasoning_effort levels named in the template yield one variant each", () => {
    const ids = variantsOfTemplate(EFFORT_TEMPLATE).map((variant) => variant.id)
    expect(ids).toEqual(["reasoning-default", "reasoning-off", "reasoning-low", "reasoning-high"])
  })

  test("reasoning_effort levels are only read from lines naming reasoning_effort", () => {
    const template = [
      "{%- set reasoning_effort = reasoning_effort | default('high') %}",
      "{{ 'medium is an unrelated word here' }}",
    ].join("\n")
    expect(variantsOfTemplate(template).map((variant) => variant.id)).toEqual(["reasoning-high"])
  })

  test("a template with no switches yields no variants", () => {
    expect(variantsOfTemplate("{{ messages }}")).toEqual([])
  })

  test("an empty template yields no variants", () => {
    expect(variantsOfTemplate("")).toEqual([])
  })
})

describe("scanMlxModels", () => {
  test("finds models two levels deep and keys them by lowercased folder name", async () => {
    await writeModel("OsaurusAI", "Raptor-0.7-4B-JANG_6M", THINKING_TEMPLATE)
    const found = await scanMlxModels([root])
    expect([...found.keys()]).toEqual(["raptor-0.7-4b-jang_6m"])
    expect(found.get("raptor-0.7-4b-jang_6m")?.map((variant) => variant.id)).toEqual(["reasoning-default", "reasoning-off"])
  })

  test("skips folders without a config.json", async () => {
    await mkdir(path.join(root, "OsaurusAI", "image"), { recursive: true })
    await writeFile(path.join(root, "OsaurusAI", "image", "chat_template.jinja"), THINKING_TEMPLATE)
    expect((await scanMlxModels([root])).size).toBe(0)
  })

  test("omits models whose template exposes no switch", async () => {
    await writeModel("mlx-community", "plain", "{{ messages }}")
    await writeModel("mlx-community", "no-template")
    expect((await scanMlxModels([root])).size).toBe(0)
  })

  test("a missing directory is skipped rather than failing", async () => {
    await writeModel("OsaurusAI", "gemma-4-E4B-it-8bit", THINKING_TEMPLATE)
    const found = await scanMlxModels([path.join(root, "does-not-exist"), root])
    expect(found.has("gemma-4-e4b-it-8bit")).toBe(true)
  })

  test("a folder with no models yields nothing", async () => {
    const found = await scanMlxModels([path.join(root, "does-not-exist")])
    expect(found.size).toBe(0)
  })

  test("a single path, as a list of one, works", async () => {
    await writeModel("OsaurusAI", "gemma-4-E4B-it-8bit", THINKING_TEMPLATE)
    expect((await scanMlxModels([root])).size).toBe(1)
  })

  test("the same folder listed twice is read once", async () => {
    await writeModel("OsaurusAI", "gemma-4-E4B-it-8bit", THINKING_TEMPLATE)
    const found = await scanMlxModels([root, root])
    expect(found.size).toBe(1)
  })
})

describe("variants in the merge", () => {
  const info: OsaurusModelInfo = { id: "raptor-0.7-4b-jang_6m", params: {}, capabilities: [] }
  const variants = variantsOfTemplate(THINKING_TEMPLATE)

  test("patchFor carries local variants matched by lowercased id", () => {
    const localVariants = new Map([["raptor-0.7-4b-jang_6m", variants]])
    expect(patchFor(info, { localVariants }).variants).toEqual(variants)
    expect(patchFor({ ...info, id: "Other" }, { localVariants }).variants).toBeUndefined()
  })

  test("applyPatch adds each variant and records its id", () => {
    const model: Record<string, any> = { id: info.id }
    const patch = patchFor(info, { localVariants: new Map([[info.id, variants]]) })
    const changed = applyPatch(model, patch)
    expect(changed).toEqual(["variant=reasoning-default", "variant=reasoning-off"])
    expect(model.variants).toEqual(variants)
    expect(variantIdsWritten(model, patch)).toEqual(["reasoning-default", "reasoning-off"])
  })

  test("a user-declared variant with the same id is never replaced", () => {
    const userBody = { chat_template_kwargs: { enable_thinking: false, custom: "user" } }
    const model: Record<string, any> = { variants: [{ id: "reasoning-off", body: userBody }] }
    const patch = patchFor(info, { localVariants: new Map([[info.id, variants]]) })
    applyPatch(model, patch, undefined, undefined, [])
    expect(model.variants.find((variant: { id: string }) => variant.id === "reasoning-off").body).toEqual(userBody)
    expect(variantIdsWritten(model, patch)).toEqual(["reasoning-default"])
  })

  test("a discovery-written variant is refreshed on replay", () => {
    const stale = { chat_template_kwargs: { enable_thinking: true, old: true } }
    const model: Record<string, any> = { variants: [{ id: "reasoning-default", body: stale }] }
    const patch = patchFor(info, { localVariants: new Map([[info.id, variants]]) })
    applyPatch(model, patch, undefined, undefined, ["reasoning-default"])
    expect(model.variants[0].body).toEqual({ chat_template_kwargs: { enable_thinking: true } })
  })

  test("a user variant with a different body is not reported as discovery's", () => {
    const model: Record<string, any> = {
      variants: [{ id: "reasoning-default", body: { chat_template_kwargs: { enable_thinking: true, extra: 1 } } }],
    }
    const patch = patchFor(info, { localVariants: new Map([[info.id, variants]]) })
    applyPatch(model, patch, undefined, undefined, [])
    expect(variantIdsWritten(model, patch)).toEqual(["reasoning-off"])
  })

  test("patchFor adds nothing when autoDetectVariants found no folder", () => {
    expect(patchFor(info, {}).variants).toBeUndefined()
  })
})
