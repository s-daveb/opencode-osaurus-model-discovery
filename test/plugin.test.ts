import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { OsaurusModelDiscoveryPlugin as plugin } from "../src/plugin.js"

/**
 * Minimal stand-in for an Osaurus host: serves `/v1/models` and `/show` so the
 * plugin's network path is exercised deterministically.
 */
function startFakeOsaurus(models: Record<string, { context?: number; capabilities?: string[] }>) {
  const server: Server = createServer((req, res) => {
    const send = (body: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify(body))
    }
    if (req.url?.endsWith("/models")) {
      send({ object: "list", data: Object.keys(models).map((id) => ({ id, object: "model" })) })
      return
    }
    if (req.url?.endsWith("/show")) {
      let body = ""
      req.on("data", (chunk) => (body += chunk))
      req.on("end", () => {
        const id = (JSON.parse(body || "{}") as { model?: string }).model ?? ""
        const entry = models[id] ?? {}
        send({
          model_info: entry.context ? { "llama.context_length": entry.context } : {},
          capabilities: entry.capabilities ?? ["completion", "tools"],
          parameters: "temperature 0.7\ntop_p 0.95",
        })
      })
      return
    }
    res.writeHead(404).end()
  })
  return new Promise<{ baseURL: string; port: number; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo
      resolve({
        baseURL: `http://127.0.0.1:${port}/v1`,
        port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      })
    })
  })
}

/** A model as opencode would already have resolved it before the plugin runs. */
function resolvedModel(providerID: string, id: string, context: number) {
  return {
    id,
    modelID: id,
    providerID,
    name: id,
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: [{ id: "high", settings: { reasoningEffort: "high" } }],
    time: { released: 0 },
    cost: [],
    status: "active" as const,
    enabled: true,
    limit: { context, output: 32_000 },
  }
}

/**
 * Drive the plugin through the real opencode v2 lifecycle: setup registers a
 * transform, the first run snapshots providers and kicks off the scan, and the
 * resulting `ctx.provider.reload()` re-runs the transform with the results.
 */
function harness(
  providers: Array<Record<string, unknown>>,
  models: Map<string, any>,
  extraOptions: Record<string, unknown> = {},
) {
  const transforms: Array<(editor: unknown) => void> = []
  const applied = new Map<string, any[]>()

  const editor = {
    list: () =>
      providers.map((provider) => ({
        provider,
        models: new Map([...models].filter(([, model]) => model.providerID === provider.id)),
      })),
    get: (providerID: string) => {
      const provider = providers.find((candidate) => candidate.id === providerID)
      if (!provider) return undefined
      return {
        provider,
        models: new Map([...models].filter(([, model]) => model.providerID === providerID)),
      }
    },
    models: {
      set: (providerID: string, list: any[]) => applied.set(providerID, list),
      update: () => {},
      remove: () => {},
    },
  }

  const modelTransforms: Array<(editor: unknown) => void> = []

  // The model domain's editor exposes provider templates (including inactive
  // ones) — this is where the config-defined hosts show up.
  const modelEditor = {
    list: () => [],
    get: () => undefined,
    update: () => {},
    remove: () => {},
    provider: {
      list: () =>
        providers.map((provider) => ({
          provider,
          models: new Map([...models].filter(([, model]) => model.providerID === provider.id)),
        })),
      get: (providerID: string) => editor.get(providerID),
    },
  }

  const ctx = {
    options: { timeoutMs: 5000, autoDetectPorts: [host.port], ...extraOptions },
    provider: {
      transform: async (fn: (editor: unknown) => void) => {
        transforms.push(fn)
      },
      reload: async () => {
        for (const transform of transforms) transform(editor)
      },
    },
    model: {
      transform: async (fn: (editor: unknown) => void) => {
        modelTransforms.push(fn)
      },
      reload: async () => {
        for (const transform of modelTransforms) transform(modelEditor)
      },
    },
  }

  return { ctx, editor, modelEditor, transforms, applied }
}

let host: { baseURL: string; port: number; close: () => Promise<void> }

beforeAll(async () => {
  host = await startFakeOsaurus({
    "ornith-1.5-9b-mxfp8": { context: 524_288, capabilities: ["completion", "tools", "vision"] },
    "raptor-0.6-4b-jang_6m": { context: 32_768 },
    foundation: { context: 16_384 },
    "broken-model": {},
  })
})

afterAll(async () => {
  await host.close()
})

function osaurusProvider(id: string, baseURL: string) {
  return {
    id,
    name: `Osaurus (${id})`,
    package: "aisdk:@ai-sdk/openai-compatible",
    activation: "auto",
    settings: { baseURL },
  }
}

describe("osaurus model discovery (opencode v2 plugin)", () => {
  test("adds unknown models and refreshes known context limits", async () => {
    const providers = [osaurusProvider("host1", host.baseURL)]
    const models = new Map<string, any>([["ornith-1.5-9b-mxfp8", resolvedModel("host1", "ornith-1.5-9b-mxfp8", 200_000)]])
    const { ctx, editor, transforms, applied } = harness(providers, models)

    await plugin.setup(ctx as never)
    transforms[0](editor) // first run: snapshot providers, kick off the scan
    await waitFor(() => applied.has("host1"))

    const result = applied.get("host1")!
    const byId = new Map(result.map((model) => [model.id, model]))

    // Refreshed from the server, not opencode's 200k default.
    expect(byId.get("ornith-1.5-9b-mxfp8")!.limit.context).toBe(524_288)
    // Existing config-declared data survives.
    expect(byId.get("ornith-1.5-9b-mxfp8")!.variants).toEqual([{ id: "high", settings: { reasoningEffort: "high" } }])

    // Discovered models the config never declared.
    expect(byId.has("raptor-0.6-4b-jang_6m")).toBe(true)
    expect(byId.get("raptor-0.6-4b-jang_6m")!.limit).toEqual({ context: 32_768, output: 32_000 })
    expect(byId.get("raptor-0.6-4b-jang_6m")!.providerID).toBe("host1")
    expect(byId.get("raptor-0.6-4b-jang_6m")!.enabled).toBe(true)

    // A model with no reported context falls back to the default, not zero.
    expect(byId.get("broken-model")!.limit.context).toBe(200_000)

    expect(result).toHaveLength(4)
  })

  test("preserveContext keeps a limit the config already set", async () => {
    const providers = [osaurusProvider("host1", host.baseURL)]
    const models = new Map<string, any>([["ornith-1.5-9b-mxfp8", resolvedModel("host1", "ornith-1.5-9b-mxfp8", 4096)]])
    const { ctx, editor, transforms, applied } = harness(providers, models, { preserveContext: true })
    await plugin.setup(ctx as never)
    transforms[0](editor)
    await waitFor(() => applied.has("host1"))

    const byId = new Map(applied.get("host1")!.map((model) => [model.id, model]))
    expect(byId.get("ornith-1.5-9b-mxfp8")!.limit.context).toBe(4096)
  })

  test("capabilities option narrows tools and adds image input", async () => {
    const providers = [osaurusProvider("host1", host.baseURL)]
    const { ctx, editor, transforms, applied } = harness(providers, new Map(), { capabilities: true })
    await plugin.setup(ctx as never)
    transforms[0](editor)
    await waitFor(() => applied.has("host1"))

    const byId = new Map(applied.get("host1")!.map((model) => [model.id, model]))
    expect(byId.get("ornith-1.5-9b-mxfp8")!.capabilities).toEqual({ tools: true, input: ["text", "image"], output: ["text"] })
    // This fake host reports tools for every model, so nothing is narrowed.
    expect(byId.get("raptor-0.6-4b-jang_6m")!.capabilities.tools).toBe(true)
  })

  test("picks up Osaurus providers that only appear on a later pass", async () => {
    // opencode fills the provider list in progressively: an early transform pass
    // can see catalog providers while the config-defined ones show up later.
    const late = osaurusProvider("host2", host.baseURL)
    let revealed = false

    const { ctx, editor, modelEditor, transforms, applied } = harness([late], new Map())
    const originalList = editor.list.bind(editor)
    const originalGet = editor.get.bind(editor)
    const originalProviderList = modelEditor.provider.list.bind(modelEditor.provider)
    editor.list = () => (revealed ? originalList() : [])
    editor.get = (providerID: string) => (revealed ? originalGet(providerID) : undefined)
    modelEditor.provider.list = () => (revealed ? originalProviderList() : [])

    const register = ctx.provider.transform
    ctx.provider.transform = async (fn: (editor: unknown) => void) => {
      await register(fn)
      // The config-defined provider only lands after the first pass.
      revealed = true
      transforms[0](editor)
    }

    await plugin.setup(ctx as never)
    await waitFor(() => applied.has("host2"))

    expect(applied.has("host1")).toBe(false)
    const byId = new Map(applied.get("host2")!.map((model) => [model.id, model]))
    expect(byId.get("ornith-1.5-9b-mxfp8")!.limit.context).toBe(524_288)
  })

  test("skips providers that are not Osaurus-backed", async () => {
    const providers = [
      osaurusProvider("host1", host.baseURL),
      { id: "anthropic", name: "Anthropic", package: "aisdk:@ai-sdk/anthropic", activation: "auto", settings: {} },
    ]
    const { ctx, editor, transforms, applied } = harness(providers, new Map())

    await plugin.setup(ctx as never)
    transforms[0](editor)
    await waitFor(() => applied.size > 0)

    expect([...applied.keys()]).toEqual(["host1"])
  })

  test("enabled:false does no work at all", async () => {
    const { ctx, transforms } = harness([osaurusProvider("host1", host.baseURL)], new Map(), { enabled: false })
        await plugin.setup(ctx as never)
    expect(transforms).toHaveLength(0)
  })
})

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the plugin to apply models")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
