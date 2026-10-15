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
 * Drive the plugin through the opencode v2 lifecycle.
 *
 * `inventory` is what `ctx.provider.list()` reports during setup; `resolved` is
 * what the model domain's editor carries once provider availability has been
 * resolved. They are not the same set, and modelling that difference is the
 * whole point of these tests.
 */
function harness(options: {
  inventory?: Array<Record<string, unknown>>
  resolved?: Array<Record<string, unknown>>
  models?: Map<string, any>
  options?: Record<string, unknown>
}) {
  const inventory = options.inventory ?? []
  const resolved = options.resolved ?? inventory
  const models = options.models ?? new Map<string, any>()

  const providerTransforms: Array<(editor: unknown) => void> = []
  const modelTransforms: Array<(editor: unknown) => void> = []
  const applied = new Map<string, any[]>()
  let reloads = 0

  const record = (provider: Record<string, unknown>) => ({
    provider,
    models: new Map([...models].filter(([, model]) => model.providerID === provider.id)),
  })

  const providerEditor = {
    list: () => resolved.map(record),
    get: (providerID: string) => {
      const provider = resolved.find((candidate) => candidate.id === providerID)
      return provider ? record(provider) : undefined
    },
    models: {
      set: (providerID: string, list: any[]) => applied.set(providerID, list),
      update: () => {},
      remove: () => {},
    },
  }

  const modelEditor = {
    list: () => [],
    get: () => undefined,
    update: () => {},
    remove: () => {},
    provider: {
      list: () => resolved.map(record),
      get: (providerID: string) => {
        const provider = resolved.find((candidate) => candidate.id === providerID)
        return provider ? record(provider) : undefined
      },
    },
  }

  const runProviderTransforms = () => {
    for (const transform of providerTransforms) transform(providerEditor)
  }

  const ctx = {
    options: { timeoutMs: 5000, autoDetectPorts: [host.port], ...options.options },
    provider: {
      list: async () => ({ data: inventory }),
      transform: async (fn: (editor: unknown) => void) => {
        providerTransforms.push(fn)
      },
      reload: async () => {
        reloads++
        runProviderTransforms()
      },
    },
    model: {
      transform: async (fn: (editor: unknown) => void) => {
        modelTransforms.push(fn)
      },
      reload: async () => {},
    },
  }

  return {
    ctx,
    applied,
    get reloads() {
      return reloads
    },
    /** What opencode does: resolve the provider domain, then the model domain. */
    async run() {
      await plugin.setup(ctx as never)
      runProviderTransforms()
      for (const transform of modelTransforms) transform(modelEditor)
      await waitFor(() => applied.size > 0, 2000).catch(() => {})
      return applied
    },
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

describe("osaurus model discovery (opencode v2 plugin)", () => {
  test("adds unknown models and refreshes known context limits", async () => {
    const providers = [osaurusProvider("host1", host.baseURL)]
    const h = harness({
      inventory: providers,
      models: new Map([["ornith-1.5-9b-mxfp8", resolvedModel("host1", "ornith-1.5-9b-mxfp8", 200_000)]]),
    })

    const applied = await h.run()
    const byId = new Map(applied.get("host1")!.map((model) => [model.id, model]))

    // Refreshed from the server, not opencode's 200k default.
    expect(byId.get("ornith-1.5-9b-mxfp8")!.limit.context).toBe(524_288)
    // Existing config-declared data survives.
    expect(byId.get("ornith-1.5-9b-mxfp8")!.variants).toEqual([{ id: "high", settings: { reasoningEffort: "high" } }])

    // Discovered models the config never declared.
    expect(byId.get("raptor-0.6-4b-jang_6m")!.limit).toEqual({ context: 32_768, output: 32_000 })
    expect(byId.get("raptor-0.6-4b-jang_6m")!.providerID).toBe("host1")
    expect(byId.get("raptor-0.6-4b-jang_6m")!.enabled).toBe(true)
    expect(byId.get("foundation")!.enabled).toBe(true)

    // A model with no reported context falls back to the default, not zero.
    expect(byId.get("broken-model")!.limit.context).toBe(200_000)
    expect(applied.get("host1")).toHaveLength(4)
  })

  test("finds providers that only appear after provider availability resolves", async () => {
    // The cold-start inventory has only the catalog; the config-defined host
    // shows up in the model domain instead.
    const catalog = { id: "atomic-chat", name: "Atomic", package: "aisdk:@ai-sdk/openai-compatible", activation: "auto", settings: { baseURL: "https://example.invalid/v1" } }
    const h = harness({ inventory: [catalog], resolved: [catalog, osaurusProvider("host2", host.baseURL)] })

    const applied = await h.run()

    expect([...applied.keys()]).toEqual(["host2"])
    expect(h.reloads).toBe(1)
    const byId = new Map(applied.get("host2")!.map((model) => [model.id, model]))
    expect(byId.get("ornith-1.5-9b-mxfp8")!.limit.context).toBe(524_288)
  })

  test("preserveContext keeps a limit the config already set", async () => {
    const providers = [osaurusProvider("host1", host.baseURL)]
    const h = harness({
      inventory: providers,
      models: new Map([["ornith-1.5-9b-mxfp8", resolvedModel("host1", "ornith-1.5-9b-mxfp8", 4096)]]),
      options: { preserveContext: true },
    })

    const byId = new Map((await h.run()).get("host1")!.map((model) => [model.id, model]))
    expect(byId.get("ornith-1.5-9b-mxfp8")!.limit.context).toBe(4096)
  })

  test("capabilities option narrows tools and adds image input", async () => {
    const providers = [osaurusProvider("host1", host.baseURL)]
    const h = harness({ inventory: providers, options: { capabilities: true } })

    const byId = new Map((await h.run()).get("host1")!.map((model) => [model.id, model]))
    expect(byId.get("ornith-1.5-9b-mxfp8")!.capabilities).toEqual({
      tools: true,
      input: ["text", "image"],
      output: ["text"],
    })
    expect(byId.get("raptor-0.6-4b-jang_6m")!.capabilities.tools).toBe(true)
  })

  test("skips providers that are not Osaurus-backed", async () => {
    const providers = [
      osaurusProvider("host1", host.baseURL),
      { id: "anthropic", name: "Anthropic", package: "aisdk:@ai-sdk/anthropic", activation: "auto", settings: {} },
    ]
    const h = harness({ inventory: providers })

    expect([...(await h.run()).keys()]).toEqual(["host1"])
  })

  test("enabled:false registers no transform at all", async () => {
    const h = harness({ inventory: [osaurusProvider("host1", host.baseURL)], options: { enabled: false } })
    await plugin.setup(h.ctx as never)
    expect(h.reloads).toBe(0)
    expect((await h.run()).size).toBe(0)
  })
})
