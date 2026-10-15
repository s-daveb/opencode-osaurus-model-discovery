import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { OsaurusModelDiscoveryPlugin as plugin } from "../src/plugin.js"
import { fetchModelIds, scanModels } from "../src/osaurus.js"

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

/** Mirrors opencode's `Model.Info.default`, which `editor.update` falls back to. */
function defaultModel(providerID: string, modelID: string) {
  return {
    id: modelID,
    modelID,
    providerID,
    name: modelID,
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: [],
    time: { released: 0 },
    cost: [],
    status: "active" as const,
    enabled: true,
    limit: { context: 200_000, output: 32_000 },
  }
}

/** A model as opencode would already have resolved it from the config. */
function resolvedModel(providerID: string, id: string, context: number) {
  return {
    ...defaultModel(providerID, id),
    variants: [{ id: "high", settings: { reasoningEffort: "high" } }],
    limit: { context, output: 32_000 },
  }
}

/**
 * Drive the plugin through the opencode v2 lifecycle.
 *
 * `inventory` is what `ctx.provider.list()` reports during setup; `templates`
 * is what the model editor's `editor.provider` carries, which includes inactive
 * providers. They differ in practice, and modelling that is the point here.
 */
function harness(options: {
  inventory?: Array<Record<string, unknown>>
  templates?: Array<Record<string, unknown>>
  models?: Map<string, any>
  options?: Record<string, unknown>
}) {
  const inventory = options.inventory ?? []
  const templates = options.templates ?? inventory
  const seeded = options.models ?? new Map<string, any>()

  // providerID -> modelID -> model, owned by the editor exactly as opencode owns it.
  const state = new Map<string, Map<string, any>>()
  for (const [modelID, model] of seeded) {
    const per = state.get(model.providerID) ?? new Map<string, any>()
    per.set(modelID, structuredClone(model))
    state.set(model.providerID, per)
  }

  const transforms: Array<(editor: unknown) => void> = []
  let reloads = 0
  let writes = 0

  const draft = (providerID: string, modelID: string): any =>
    structuredClone(state.get(providerID)?.get(modelID) ?? defaultModel(providerID, modelID))

  const editor = {
    list: (providerID?: string) => {
      const ids = providerID === undefined ? [...state.keys()] : [providerID]
      return ids.flatMap((id) => [...(state.get(id)?.keys() ?? [])].map((modelID) => draft(id, modelID)))
    },
    get: (providerID: string, modelID: string) => {
      const current = state.get(providerID)?.get(modelID)
      return current ? draft(providerID, modelID) : undefined
    },
    // Materialises the model when it does not exist yet, as opencode does for
    // an available provider.
    update: (providerID: string, modelID: string, update: (model: any) => void) => {
      writes++
      const per = state.get(providerID) ?? new Map<string, any>()
      const model = draft(providerID, modelID)
      update(model)
      per.set(modelID, model)
      state.set(providerID, per)
    },
    remove: (providerID: string, modelID: string) => {
      state.get(providerID)?.delete(modelID)
    },
    default: { get: () => undefined, set: () => {} },
    provider: {
      list: () =>
        templates.map((provider) => ({
          provider,
          models: new Map(
            [...(state.get(String(provider.id)) ?? new Map())].map(([modelID, model]) => [
              modelID,
              structuredClone(model),
            ]),
          ),
        })),
      get: (providerID: string) => {
        const provider = templates.find((candidate) => candidate.id === providerID)
        return provider ? { provider, models: new Map() } : undefined
      },
    },
  }

  const runTransforms = () => {
    for (const transform of transforms) transform(editor)
  }

  const ctx = {
    options: { timeoutMs: 5000, autoDetectPorts: [host.port], ...options.options },
    provider: {
      list: async () => ({ data: inventory }),
    },
    model: {
      transform: async (fn: (editor: unknown) => void) => {
        transforms.push(fn)
      },
      reload: async () => {
        reloads++
        runTransforms()
      },
    },
  }

  return {
    ctx,
    state,
    get reloads() {
      return reloads
    },
    models(providerID: string) {
      return state.get(providerID) ?? new Map<string, any>()
    },
    /**
     * What opencode does: load plugins, then replay the model transforms.
     * The plugin may kick off a second scan and reload, so wait for the
     * editor to stop changing rather than assuming one pass is enough.
     */
    async run() {
      await plugin.setup(ctx as never)
      runTransforms()
      await settle()
      return state
    },
  }

  async function settle(timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs
    let stableFor = 0
    let seen = writes
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (writes === seen) {
        stableFor += 10
        if (stableFor >= 60) return
      } else {
        seen = writes
        stableFor = 0
      }
    }
    throw new Error("editor never settled")
  }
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

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe("endpoints", () => {
  test("fetchModelIds honours a custom modelsEndpoint", async () => {
    const seen: string[] = []
    const server = createServer((req, res) => {
      seen.push(req.url ?? "")
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ data: [{ id: "alpha" }, { id: "beta" }] }))
    })
    const { port } = (await new Promise<AddressInfo>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve(server.address() as AddressInfo)),
    )) as { port: number }

    const baseURL = `http://127.0.0.1:${port}/v1`

    // Default appends "/models" to the baseURL, which already carries /v1.
    await expect(fetchModelIds(baseURL, undefined)).resolves.toEqual(["alpha", "beta"])
    expect(seen.at(-1)).toBe("/v1/models")

    // An explicit endpoint is used verbatim instead.
    await expect(fetchModelIds(baseURL, undefined, 5000, "/openai/models")).resolves.toEqual(["alpha", "beta"])
    expect(seen.at(-1)).toBe("/v1/openai/models")

    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  test("scanModels threads modelsEndpoint through", async () => {
    const seen: string[] = []
    const server = createServer((req, res) => {
      seen.push(req.url ?? "")
      const json = (body: unknown) => {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify(body))
      }
      if (req.url?.endsWith("/custom/models")) return json({ data: [{ id: "alpha" }] })
      if (req.url?.endsWith("/show")) return json({ model_info: { "x.context_length": 4096 }, capabilities: [] })
      res.writeHead(404).end()
    })
    const { port } = (await new Promise<AddressInfo>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve(server.address() as AddressInfo)),
    )) as { port: number }

    const infos = await scanModels(`http://127.0.0.1:${port}/v1`, undefined, { modelsEndpoint: "/custom/models" })

    expect(seen).toContain("/v1/custom/models")
    expect(infos.map((info) => info.id)).toEqual(["alpha"])
    expect(infos[0].context).toBe(4096)

    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
})

describe("osaurus model discovery (opencode v2 plugin)", () => {
  test("adds undeclared models and refreshes declared context limits", async () => {
    const h = harness({
      inventory: [osaurusProvider("host1", host.baseURL)],
      models: new Map([["ornith-1.5-9b-mxfp8", resolvedModel("host1", "ornith-1.5-9b-mxfp8", 200_000)]]),
    })

    await h.run()
    const models = h.models("host1")

    // Refreshed from the server, not opencode's 200k default.
    expect(models.get("ornith-1.5-9b-mxfp8")!.limit.context).toBe(524_288)
    // Config-declared data survives.
    expect(models.get("ornith-1.5-9b-mxfp8")!.variants).toEqual([{ id: "high", settings: { reasoningEffort: "high" } }])

    // Models the config never declared are materialised by editor.update.
    expect(models.get("raptor-0.6-4b-jang_6m")!.limit.context).toBe(32_768)
    expect(models.get("raptor-0.6-4b-jang_6m")!.providerID).toBe("host1")
    expect(models.get("raptor-0.6-4b-jang_6m")!.enabled).toBe(true)
    expect(models.get("foundation")!.limit.context).toBe(16_384)

    // No reported context -> opencode's own default is left in place.
    expect(models.get("broken-model")!.limit.context).toBe(200_000)

    expect(models.size).toBe(4)
  })

  test("preserveContext leaves limits untouched", async () => {
    const h = harness({
      inventory: [osaurusProvider("host1", host.baseURL)],
      models: new Map([["ornith-1.5-9b-mxfp8", resolvedModel("host1", "ornith-1.5-9b-mxfp8", 4096)]]),
      options: { preserveContext: true },
    })

    await h.run()
    const models = h.models("host1")
    expect(models.get("ornith-1.5-9b-mxfp8")!.limit.context).toBe(4096)
  })

  test("capabilities option narrows tools and adds image input", async () => {
    const h = harness({
      inventory: [osaurusProvider("host1", host.baseURL)],
      options: { capabilities: true },
    })

    await h.run()
    const models = h.models("host1")
    expect(models.get("ornith-1.5-9b-mxfp8")!.capabilities).toEqual({
      tools: true,
      input: ["text", "image"],
      output: ["text"],
    })
    expect(models.get("raptor-0.6-4b-jang_6m")!.capabilities.tools).toBe(true)
  })

  test("discovers providers the setup inventory did not include", async () => {
    // Cold start: ctx.provider.list() only carries the catalog, and the
    // config-defined host shows up in the model editor's templates instead.
    const catalog = {
      id: "atomic-chat",
      name: "Atomic",
      package: "aisdk:@ai-sdk/openai-compatible",
      activation: "auto",
      settings: { baseURL: "https://example.invalid/v1" },
    }
    const h = harness({ inventory: [catalog], templates: [catalog, osaurusProvider("host2", host.baseURL)] })

    await h.run()
    expect(h.reloads).toBe(1)
    expect(h.models("host2").get("ornith-1.5-9b-mxfp8")!.limit.context).toBe(524_288)
    expect(h.state.has("atomic-chat")).toBe(false)
  })

  test("skips providers that are not Osaurus-backed", async () => {
    const h = harness({
      inventory: [
        osaurusProvider("host1", host.baseURL),
        { id: "anthropic", name: "Anthropic", package: "aisdk:@ai-sdk/anthropic", activation: "auto", settings: {} },
      ],
    })

    await h.run()
    expect(h.state.has("anthropic")).toBe(false)
    expect(h.models("host1").size).toBe(4)
  })

  test("enabled:false registers no transform and writes nothing", async () => {
    const h = harness({
      inventory: [osaurusProvider("host1", host.baseURL)],
      options: { enabled: false },
    })

    await plugin.setup(h.ctx as never)
    expect(h.reloads).toBe(0)
    expect(h.state.size).toBe(0)
  })
})
