import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { createServer, type Server } from "node:http"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { AddressInfo } from "node:net"
import { DatabaseSync } from "node:sqlite"
import { OsaurusModelDiscoveryPlugin as plugin } from "../src/plugin.js"
import { isOsaurusProvider, parseOptions } from "../src/config.js"
import { applyPatch } from "../src/merge.js"
import { fetchModelIds, scanModels } from "../src/osaurus.js"

/**
 * Minimal stand-in for an Osaurus host: serves `/v1/models` and `/show` so the
 * plugin's network path is exercised deterministically.
 */
function startFakeOsaurus(initial: Record<string, { context?: number; capabilities?: string[] }>) {
  // Mutable so a test can add a model and prove a rescan sees it.
  const models: Record<string, { context?: number; capabilities?: string[] }> = { ...initial }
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
  return new Promise<{
    baseURL: string
    port: number
    serve: (next: Record<string, { context?: number; capabilities?: string[] }>) => void
    close: () => Promise<void>
  }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo
      resolve({
        baseURL: `http://127.0.0.1:${port}/v1`,
        port,
        serve: (next) => {
          for (const key of Object.keys(models)) delete models[key]
          Object.assign(models, next)
        },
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
  const commandTransforms: Array<(editor: unknown) => void> = []
  const commands = new Map<string, any>()
  /** Reports emitted over the RPC, in order: what the TUI would receive. */
  const emitted: Array<{ event: string; data: unknown }> = []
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
    options: {
      timeoutMs: 5000,
      autoDetectPorts: [host.port],
      // Keep config discovery hermetic: never read the developer's real
      // `~/.config/opencode` or any project file above the temp dir.
      configHome: path.join(tempHome, "config-home"),
      projectDir: tempHome,
      // Likewise for MLX folders: never read the developer's real `~/.MLXModels`.
      mlxModelsDir: path.join(tempHome, "mlx"),
      ...options.options,
    },
    provider: {
      list: async () => ({ data: inventory }),
    },
    model: {
      transform: async (fn: (editor: unknown) => void) => {
        transforms.push(fn)
      },
      list: async () => ({
        data: [...state].flatMap(([providerID, per]) =>
          [...per].map(([modelID, model]) => ({
            id: modelID,
            providerID,
            limit: model.limit,
            body: model.body,
          })),
        ),
      }),
      reload: async () => {
        reloads++
        runTransforms()
      },
    },
    command: {
      transform: async (fn: (editor: unknown) => void) => {
        commandTransforms.push(fn)
      },
    },
    session: {
      hook: async () => ({ dispose: async () => {} }),
      // Deliberately fatal: these commands must never request a model turn.
      prompt: async () => {
        throw new Error("commands must not use session.prompt; that starts a model turn")
      },
      // Commands must not post a synthetic notice either: the report is handed
      // to the TUI over the plugin RPC so it can be rendered as a shell row that
      // interleaves in transcript order. Reaching this is a regression.
      synthetic: async () => {
        throw new Error("commands must not use session.synthetic; reports go through the TUI channel")
      },
    },
    rpc: {
      register: async () => ({
        events: {
          emit: async (event: string, data: unknown) => {
            emitted.push({ event, data })
          },
        },
      }),
    },
  }

  const runCommandTransforms = () => {
    const editor = { add: (definition: any) => commands.set(definition.name, definition) }
    for (const transform of commandTransforms) transform(editor)
  }

  return {
    ctx,
    state,
    commands,
    emitted,
    get reloads() {
      return reloads
    },
    models(providerID: string) {
      return state.get(providerID) ?? new Map<string, any>()
    },
    /** The report the command emitted for a session, as the TUI would receive it. */
    published(sessionID = "ses_test") {
      const last = [...emitted].reverse().find((item) => {
        const data = item.data as { sessionID?: string } | undefined
        return data?.sessionID === sessionID
      })
      return last?.data as { sessionID: string; title: string; text: string; seq: number } | undefined
    },
    /** Run a registered command and return the report it emitted. */
    async runCommand(name: string): Promise<string> {
      const definition = commands.get(name)
      if (!definition) throw new Error(`command not registered: ${name}`)
      emitted.length = 0
      await definition.execute({ sessionID: "ses_test", delivery: "steer" } as never)
      return this.published()?.text ?? ""
    },
    /**
     * What opencode does: load plugins, then replay the model transforms.
     * The plugin may kick off a second scan and reload, so wait for the
     * editor to stop changing rather than assuming one pass is enough.
     */
    async setup() {
      await plugin.setup(ctx as never)
      runCommandTransforms()
    },
    async run() {
      await plugin.setup(ctx as never)
      runTransforms()
      runCommandTransforms()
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

let host: {
  baseURL: string
  port: number
  serve: (next: Record<string, { context?: number; capabilities?: string[] }>) => void
  close: () => Promise<void>
}
let host1BaseURL: string

/**
 * Redirect the auth store away from the developer's machine.
 *
 * Credential lookup now falls back to opencode's SQLite store, which lives at
 * `$XDG_DATA_HOME/opencode`. Without this the suite would read the real
 * (several hundred MB) database and pass or fail depending on what credentials
 * happen to be configured locally.
 */
let tempHome: string
let savedXdg: string | undefined

beforeAll(async () => {
  savedXdg = process.env.XDG_DATA_HOME
  tempHome = await mkdtemp(path.join(os.tmpdir(), "osaurus-plugin-test-"))
  process.env.XDG_DATA_HOME = tempHome
  await mkdir(path.join(tempHome, "opencode"), { recursive: true })

  host = await startFakeOsaurus({
    "ornith-1.5-9b-mxfp8": { context: 524_288, capabilities: ["completion", "tools", "vision"] },
    "raptor-0.6-4b-jang_6m": { context: 32_768 },
    foundation: { context: 16_384 },
    "broken-model": {},
  })
  host1BaseURL = host.baseURL
})

afterAll(async () => {
  await host.close()
  await rm(tempHome, { recursive: true, force: true })
  if (savedXdg === undefined) delete process.env.XDG_DATA_HOME
  else process.env.XDG_DATA_HOME = savedXdg
})

/** The default fake-host inventory, restored between rescan tests. */
const DEFAULT_HOST_MODELS = {
  "ornith-1.5-9b-mxfp8": { context: 524_288, capabilities: ["completion", "tools", "vision"] },
  "raptor-0.6-4b-jang_6m": { context: 32_768 },
  foundation: { context: 16_384 },
  "broken-model": {},
} as Record<string, { context?: number; capabilities?: string[] }>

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

describe("report commands", () => {
  beforeEach(() => {
    host.serve(DEFAULT_HOST_MODELS)
  })

  test("/osaurus-model-discovery rescans and picks up a model added since startup", async () => {
    const h = harness({ inventory: [osaurusProvider("host1", host.baseURL)] })
    await h.run()

    // The startup scan cannot know about this one.
    expect(await h.runCommand("osaurus-model-info")).not.toContain("brand-new-model")

    host.serve({
      "ornith-1.5-9b-mxfp8": { context: 524_288, capabilities: ["completion", "tools", "vision"] },
      "raptor-0.6-4b-jang_6m": { context: 32_768 },
      foundation: { context: 16_384 },
      "broken-model": {},
      "brand-new-model": { context: 65_536 },
    })

    const rescan = await h.runCommand("osaurus-model-discovery")
    expect(rescan).toContain("brand-new-model")
    expect(rescan).toContain("65536")

    // And the model reaches opencode, not just the report.
    expect(h.models("host1").get("brand-new-model")!.limit.context).toBe(65_536)
    expect(await h.runCommand("osaurus-model-info")).toContain("brand-new-model")
  })

  test("a rescan drops models the host no longer serves", async () => {
    const h = harness({ inventory: [osaurusProvider("host1", host.baseURL)] })
    await h.run()
    expect(await h.runCommand("osaurus-model-info")).toContain("raptor-0.6-4b-jang_6m")

    host.serve({ "ornith-1.5-9b-mxfp8": { context: 524_288, capabilities: ["completion", "tools", "vision"] } })

    const rescan = await h.runCommand("osaurus-model-discovery")
    expect(rescan).not.toContain("raptor-0.6-4b-jang_6m")
  })

  test("a failed inventory keeps the previous scan rather than blanking it", async () => {
    const h = harness({ inventory: [osaurusProvider("host1", host.baseURL)] })
    await h.run()

    h.ctx.provider.list = async () => {
      throw new Error("inventory unavailable")
    }

    const out = await h.runCommand("osaurus-model-discovery")
    expect(out).toContain("Provider inventory could not be read")
    expect(out).toContain("inventory unavailable")
    // The earlier scan is still reported underneath the warning.
    expect(out).toContain("raptor-0.6-4b-jang_6m")
  })

  test("/osaurus-model-discovery reports each host, its ids and contexts", async () => {
    const h = harness({ inventory: [osaurusProvider("host1", host.baseURL)] })
    await h.run()

    const out = await h.runCommand("osaurus-model-discovery")

    expect(out).toContain("Osaurus model discovery")
    expect(out).toContain(host1BaseURL)
    expect(out).toContain("raptor-0.6-4b-jang_6m")
    expect(out).toContain("524288")
    expect(out).toContain("provider(s) attempted")
    expect(out).toContain("4 model(s) detected")
    // foundation reports no context on the fake host.
    expect(out).toContain("foundation")
  })

  test("/osaurus-model-discovery names a failing host and keeps scanning the rest", async () => {
    const h = harness({
      inventory: [
        osaurusProvider("host1", host.baseURL),
        // Forced via settings.osaurus so it is detected, then nothing is
        // listening on port 1, so the scan fails.
        { ...osaurusProvider("host2", "http://127.0.0.1:1/v1"), settings: { baseURL: "http://127.0.0.1:1/v1", osaurus: true } },
      ],
    })
    await h.run()

    const out = await h.runCommand("osaurus-model-discovery")
    expect(out).toContain("host2")
    expect(out).toContain("FAILED")
    expect(out).toMatch(/\d+ failed\./)
    // host1 still reported despite host2 failing.
    expect(out).toContain("raptor-0.6-4b-jang_6m")
  })

  test("/osaurus-model-info shows context, output and where each came from", async () => {
    const h = harness({
      inventory: [osaurusProvider("host1", host.baseURL)],
      // Only this one is declared in config; the rest are created by discovery.
      models: new Map([["ornith-1.5-9b-mxfp8", resolvedModel("host1", "ornith-1.5-9b-mxfp8", 200_000)]]),
    })
    await h.run()

    const out = await h.runCommand("osaurus-model-info")

    expect(out).toContain("Osaurus models in opencode")
    expect(out).toContain("limit.context")
    expect(out).toContain("limit.output")
    expect(out).toContain("524288") // effective context, refreshed from /show
    expect(out).toContain("32768") // raptor, added by discovery
    expect(out).toContain("32000") // opencode's default output
    expect(out).toContain("declared in config")
    expect(out).toContain("added by discovery")
    expect(out).toContain("never discovered from Osaurus")
  })

  test("/osaurus-model-info reports detected models that are not available", async () => {
    const h = harness({ inventory: [osaurusProvider("host1", host.baseURL)] })
    await h.run()

    // Simulate a model the config disables: opencode omits it entirely.
    h.state.get("host1")?.delete("foundation")

    const out = await h.runCommand("osaurus-model-info")
    expect(out).toContain("Detected but not available")
    expect(out).toContain("host1/foundation")
  })

  test("/osaurus-model-info flags a context that drifted from what /show reported", async () => {
    const h = harness({ inventory: [osaurusProvider("host1", host.baseURL)] })
    await h.run()

    const per = h.state.get("host1")!
    const raptor = per.get("raptor-0.6-4b-jang_6m")!
    per.set("raptor-0.6-4b-jang_6m", { ...raptor, limit: { ...raptor.limit, context: 4096 } })

    const out = await h.runCommand("osaurus-model-info")
    expect(out).toContain("MISMATCH")
    expect(out).toContain("differs from what /show reported")
  })

  test("the report commands never request a model reply", async () => {
    // session.prompt and session.synthetic both throw in the harness: commands
    // must not run a model turn, and must not post the grey notice the shell-row
    // channel exists to replace. Reaching either is the assertion.
    const h = harness({ inventory: [osaurusProvider("host1", host.baseURL)] })
    await h.run()

    // runCommand clears the captured emissions each call, so read what it returns.
    const discovery = await h.runCommand("osaurus-model-discovery")
    const info = await h.runCommand("osaurus-model-info")

    expect(discovery).toContain("Osaurus model discovery")
    expect(info).toContain("Osaurus models in opencode")
    // The last command published exactly one entry, for the invoking session.
    expect(h.published()?.text).toBe(info)
  })

  test("the report is published for the TUI to render as a shell row", async () => {
    // The server cannot post a shell row (its session API excludes `shell`) and
    // a synthetic notice is drawn as a detached grey block. So the report is
    // emitted over the RPC, carrying the target session and a monotonic
    // sequence the TUI uses to avoid duplicate rows.
    const h = harness({ inventory: [osaurusProvider("host1", host.baseURL)] })
    await h.run()

    const out = await h.runCommand("osaurus-model-info")
    const entry = h.published()

    expect(entry).toBeDefined()
    expect(entry?.sessionID).toBe("ses_test")
    expect(entry?.title).toBe("osaurus-model-info")
    expect(entry?.seq).toBe(1)
    expect(entry?.text).toBe(out)
    expect(entry?.text).toContain("host1")
  })

  test("a second report for a session advances the sequence", async () => {
    const h = harness({ inventory: [osaurusProvider("host1", host.baseURL)] })
    await h.run()

    // Two invocations in the same session: the TUI keeps only the newer one and
    // relies on the sequence rising to tell them apart.
    const first = await h.runCommand("osaurus-model-discovery")
    const firstEntry = h.published()
    const second = await h.runCommand("osaurus-model-info")
    const secondEntry = h.published()

    expect(firstEntry?.text).toBe(first)
    expect(secondEntry?.text).toBe(second)
    expect(secondEntry!.seq).toBeGreaterThan(firstEntry!.seq)
  })

  test("the published report has no markdown fences, which a shell row would print literally", async () => {
    // The report is authored as fenced markdown so a renderer keeps the table
    // monospaced. A shell row prints raw terminal output instead, so the fences
    // must be stripped before publishing or they show up as literal backticks.
    const h = harness({ inventory: [osaurusProvider("host1", host.baseURL)] })
    await h.run()

    for (const name of ["osaurus-model-discovery", "osaurus-model-info"]) {
      const out = await h.runCommand(name)
      expect(out).not.toMatch(/^```[a-z]*$/m)
      // The table itself survives; only the surrounding fence markers are gone.
      expect(out).toContain("model")
    }
  })

  test("reports are safe when nothing was scanned", async () => {
    const h = harness({ inventory: [] })
    await h.setup()

    expect(await h.runCommand("osaurus-model-discovery")).toContain("No Osaurus-backed providers were found")
  })
})

/** An Osaurus host that rejects anything without a Bearer token. */
function startAuthedOsaurus(key: string, models: Record<string, number>) {
  const server: Server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${key}`) {
      res.writeHead(401, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: { message: "Invalid access key" } }))
      return
    }
    const json = (body: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify(body))
    }
    if (req.url?.endsWith("/models")) {
      json({ data: Object.keys(models).map((id) => ({ id, object: "model" })) })
      return
    }
    if (req.url?.endsWith("/show")) {
      let body = ""
      req.on("data", (chunk) => (body += chunk))
      req.on("end", () => {
        const id = (JSON.parse(body || "{}") as { model?: string }).model ?? ""
        json({
          model_info: { "arch.context_length": models[id] ?? 0 },
          capabilities: ["completion", "tools"],
          parameters: "temperature 0.6",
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

/** Seed the SQLite credential store the plugin reads under the temp XDG home. */
function seedCredentialStore(providerID: string, key: string) {
  const file = path.join(tempHome, "opencode", "opencode.db")
  const db = new DatabaseSync(file)
  db.exec(`create table if not exists credential (
    id text primary key, integration_id text, label text not null, value text not null,
    connector_id text, method_id text, active integer, time_created integer not null, time_updated integer not null)`)
  db.prepare("delete from credential where integration_id = ?").run(providerID)
  db.prepare(
    "insert into credential (id, integration_id, label, value, time_created, time_updated) values (?, ?, ?, ?, 0, 0)",
  ).run(`cred_${providerID}`, providerID, providerID, JSON.stringify({ type: "key", key }))
  db.close()
}

describe("authenticated hosts", () => {
  let authed: { baseURL: string; port: number; close: () => Promise<void> }

  beforeAll(async () => {
    authed = await startAuthedOsaurus("osk-v1.secret", { "ornith-1.5-9b-mxfp8": 262_144, raptor: 1_048_576 })
  })

  afterAll(async () => {
    await authed.close()
  })

  test("scans a host that requires auth, using the SQLite credential store", async () => {
    // This is the regression that made every host report 401: the key lives in
    // opencode's SQLite store under type "key", which the old lookup missed.
    seedCredentialStore("host1", "osk-v1.secret")
    const h = harness({
      inventory: [osaurusProvider("host1", authed.baseURL)],
      // The harness defaults to the unauthenticated fake host's port.
      options: { autoDetectPorts: [authed.port] },
    })
    await h.run()

    const out = await h.runCommand("osaurus-model-discovery")
    expect(out).not.toContain("FAILED")
    expect(out).toContain("2 model(s) detected")
    expect(out).toContain("262144")
    expect(h.models("host1").get("raptor")!.limit.context).toBe(1_048_576)
  })

  test("names a missing credential rather than reporting a bare 401", async () => {
    // No seeded key, so the request goes out unauthenticated.
    const db = new DatabaseSync(path.join(tempHome, "opencode", "opencode.db"))
    db.prepare("delete from credential where integration_id = ?").run("host2")
    db.close()

    const h = harness({
      inventory: [osaurusProvider("host2", authed.baseURL)],
      options: { autoDetectPorts: [authed.port] },
    })
    await h.run()

    const out = await h.runCommand("osaurus-model-discovery")
    expect(out).toContain('no credential found for provider "host2"')
    // Still reports the underlying status so the cause is not hidden.
    expect(out).toContain("401")
  })

  test("reports a plain 401 when a key was sent and rejected", async () => {
    seedCredentialStore("host3", "the-wrong-key")
    const h = harness({
      inventory: [osaurusProvider("host3", authed.baseURL)],
      options: { autoDetectPorts: [authed.port] },
    })
    await h.run()

    const out = await h.runCommand("osaurus-model-discovery")
    expect(out).toContain("401")
    // A rejected key is not a lookup failure and must not be described as one.
    expect(out).not.toContain("no credential found")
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

describe("sampling overrides", () => {
  test("discovered temperature and top_p are written into the model body", async () => {
    // The fake host reports `temperature 0.7\ntop_p 0.95` for every model.
    const h = harness({ inventory: [osaurusProvider("host1", host.baseURL)] })
    await h.run()

    const raptor = h.models("host1").get("raptor-0.6-4b-jang_6m")!
    expect(raptor.body).toEqual({ temperature: 0.7, top_p: 0.95 })

    // Every discovered model gets them, declared or not.
    expect(h.models("host1").get("ornith-1.5-9b-mxfp8")!.body).toEqual({ temperature: 0.7, top_p: 0.95 })
  })

  test("a body value the user set on the model wins over the discovered one", async () => {
    const h = harness({
      inventory: [osaurusProvider("host1", host.baseURL)],
      models: new Map([
        [
          "ornith-1.5-9b-mxfp8",
          { ...resolvedModel("host1", "ornith-1.5-9b-mxfp8", 200_000), body: { temperature: 0.1 } },
        ],
      ]),
    })
    await h.run()

    const ornith = h.models("host1").get("ornith-1.5-9b-mxfp8")!
    // The user's temperature survives; discovery only fills what was absent.
    expect(ornith.body).toEqual({ temperature: 0.1, top_p: 0.95 })
  })

  test("a body value the user set on the provider wins over the discovered one", async () => {
    const provider = osaurusProvider("host1", host.baseURL)
    const h = harness({
      inventory: [provider],
      templates: [{ ...provider, body: { top_p: 0.5 } }],
    })
    await h.run()

    const raptor = h.models("host1").get("raptor-0.6-4b-jang_6m")!
    // Provider body is inherited at request time; discovery must not shadow it.
    expect(raptor.body).toEqual({ temperature: 0.7 })
  })

  test("sampling:false leaves the model body untouched", async () => {
    const h = harness({
      inventory: [osaurusProvider("host1", host.baseURL)],
      options: { sampling: false },
    })
    await h.run()

    expect(h.models("host1").get("raptor-0.6-4b-jang_6m")!.body).toBeUndefined()
  })

  test("/osaurus-model-info reports the sampling pushed into each body", async () => {
    const h = harness({ inventory: [osaurusProvider("host1", host.baseURL)] })
    await h.run()

    const out = await h.runCommand("osaurus-model-info")
    expect(out).toContain("sampling")
    expect(out).toContain("temp=0.7 top_p=0.95")
  })
})

describe("user-configured limits", () => {
  test("a limit.context written in the config is never overwritten by discovery", async () => {
    const home = await mkdtemp(path.join(tempHome, "config-"))
    const configHome = path.join(home, "opencode")
    await mkdir(configHome, { recursive: true })
    await writeFile(
      path.join(configHome, "opencode.jsonc"),
      `{
        // Raptor wanders off well before its real window, so compact earlier.
        "providers": {
          "host1": {
            "models": {
              "raptor-0.6-4b-jang_6m": { "limit": { "context": 16384 } },
              "ornith-1.5-9b-mxfp8": { "limit": { "context": 65536 } },
            },
          },
        },
      }`,
    )

    try {
      const h = harness({
        inventory: [osaurusProvider("host1", host.baseURL)],
        // opencode resolves the config before the transform, so these arrive
        // already carrying the hand-written limits.
        models: new Map([
          ["raptor-0.6-4b-jang_6m", resolvedModel("host1", "raptor-0.6-4b-jang_6m", 16_384)],
          ["ornith-1.5-9b-mxfp8", resolvedModel("host1", "ornith-1.5-9b-mxfp8", 65_536)],
        ]),
        options: { configHome, projectDir: home },
      })
      await h.run()
      const models = h.models("host1")

      // Hand-written values survive even though /show reports much larger ones.
      expect(models.get("raptor-0.6-4b-jang_6m")!.limit.context).toBe(16_384)
      expect(models.get("ornith-1.5-9b-mxfp8")!.limit.context).toBe(65_536)

      // Models the user did not constrain still get the server value.
      expect(models.get("foundation")!.limit.context).toBe(16_384)

      const out = await h.runCommand("osaurus-model-info")
      expect(out).toContain("16384")
      // A user limit is intentional, not drift from /show.
      expect(out).not.toContain("MISMATCH")
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  test("removing the user limit lets discovery take over again", async () => {    const home = await mkdtemp(path.join(tempHome, "config-"))
    const configHome = path.join(home, "opencode")
    await mkdir(configHome, { recursive: true })
    const file = path.join(configHome, "opencode.jsonc")
    const config = (context?: number) =>
      JSON.stringify({
        providers: {
          host1: { models: { "raptor-0.6-4b-jang_6m": context ? { limit: { context } } : {} } },
        },
      })
    await writeFile(file, config(16_384))

    try {
      const h = harness({
        inventory: [osaurusProvider("host1", host.baseURL)],
        // opencode resolves the config before the transform.
        models: new Map([["raptor-0.6-4b-jang_6m", resolvedModel("host1", "raptor-0.6-4b-jang_6m", 16_384)]]),
        options: { configHome, projectDir: home },
      })
      await h.run()
      expect(h.models("host1").get("raptor-0.6-4b-jang_6m")!.limit.context).toBe(16_384)

      // Editing the config and running the rescan command re-reads the files.
      await writeFile(file, config())
      await h.runCommand("osaurus-model-discovery")
      expect(h.models("host1").get("raptor-0.6-4b-jang_6m")!.limit.context).toBe(32_768)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})

describe("applyPatch sampling replay", () => {
  test("refreshes a value discovery wrote on an earlier pass", () => {
    const model: Record<string, any> = { body: { temperature: 0.7 } }

    const changed = applyPatch(model, { sampling: { temperature: 0.8 } }, undefined, { temperature: 0.7 })

    expect(changed).toContain("body.temperature=0.8")
    expect(model.body).toEqual({ temperature: 0.8 })
  })

  test("never overwrites a value the user changed", () => {
    // 0.1 differs from both the previously written 0.7 and the new 0.8, so it
    // is the user's edit and must survive the replay.
    const model: Record<string, any> = { body: { temperature: 0.1 } }

    const changed = applyPatch(model, { sampling: { temperature: 0.8 } }, undefined, { temperature: 0.7 })

    expect(changed).toEqual([])
    expect(model.body).toEqual({ temperature: 0.1 })
  })

  test("leaves a provider-scope value alone", () => {
    const model: Record<string, any> = {}

    const changed = applyPatch(model, { sampling: { top_p: 0.95 } }, { top_p: 0.5 })

    expect(changed).toEqual([])
    expect(model.body).toBeUndefined()
  })
})

describe("provider detection", () => {
  const opts = parseOptions(undefined)
  const detected = (baseURL: string) =>
    isOsaurusProvider("host", { id: "host", settings: { baseURL } }, opts)

  test("the hosted agent endpoint and its per-address subdomains are Osaurus", () => {
    expect(detected("https://agent.osaurus.ai/v1")).toBe(true)
    // Anonymized per-address subdomain; real ones look like an EVM address.
    expect(detected("https://0xdeadbeefcafebabe000000000000000000000000.agent.osaurus.ai/v1")).toBe(true)
    expect(detected("https://eu.agent.osaurus.ai:8080/v1")).toBe(true)
  })

  test("lookalike hostnames are not", () => {
    expect(detected("https://not-agent.osaurus.ai/v1")).toBe(false)
    expect(detected("https://fake.agentosaurus.ai/v1")).toBe(false)
    expect(detected("https://osaurus.ai.fake.dev/v1")).toBe(false)
    expect(detected("https://example.com/v1")).toBe(false)
  })
})

describe("local MLX variants", () => {
  const RAPTOR = "raptor-0.6-4b-jang_6m"
  const TEMPLATE = "{%- set enable_thinking = enable_thinking | default(true) %}\n{{ messages }}"

  async function seedMlx(): Promise<void> {
    const dir = path.join(tempHome, "mlx", "OsaurusAI", "Raptor-0.6-4B-JANG_6M")
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, "config.json"), "{}")
    await writeFile(path.join(dir, "chat_template.jinja"), TEMPLATE)
  }

  beforeEach(async () => {
    host.serve(DEFAULT_HOST_MODELS)
    await rm(path.join(tempHome, "mlx"), { recursive: true, force: true })
  })

  test("a chat-template switch becomes variants on the served model", async () => {
    await seedMlx()
    const h = harness({ inventory: [osaurusProvider("host1", host.baseURL)] })
    await h.run()

    const model = h.models("host1").get(RAPTOR)
    expect(model.variants.map((variant: { id: string }) => variant.id)).toEqual(["reasoning-default", "reasoning-off"])
    expect(model.variants[1].body).toEqual({ chat_template_kwargs: { enable_thinking: false } })
  })

  test("autoDetectVariants: false leaves variants alone", async () => {
    await seedMlx()
    const h = harness({
      inventory: [osaurusProvider("host1", host.baseURL)],
      options: { autoDetectVariants: false },
    })
    await h.run()

    expect(h.models("host1").get(RAPTOR).variants).toEqual([])
  })

  test("a user-declared variant with the same id keeps its body", async () => {
    await seedMlx()
    const userBody = { chat_template_kwargs: { enable_thinking: true, mine: 1 } }
    const h = harness({
      inventory: [osaurusProvider("host1", host.baseURL)],
      models: new Map([
        [RAPTOR, { ...defaultModel("host1", RAPTOR), variants: [{ id: "reasoning-default", body: userBody }] }],
      ]),
    })
    await h.run()

    const variants = h.models("host1").get(RAPTOR).variants as Array<{ id: string; body: unknown }>
    expect(variants.find((variant) => variant.id === "reasoning-default")?.body).toEqual(userBody)
    expect(variants.find((variant) => variant.id === "reasoning-off")?.body).toEqual({
      chat_template_kwargs: { enable_thinking: false },
    })
  })
})
