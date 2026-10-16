// src/config.ts
var DEFAULT_AUTO_DETECT_PORTS = [1337];
function parseOptions(raw) {
  const opts = raw ?? {};
  return {
    enabled: opts.enabled !== false,
    providers: opts.providers ?? undefined,
    modelsEndpoint: typeof opts.modelsEndpoint === "string" ? opts.modelsEndpoint : undefined,
    showEndpoint: typeof opts.showEndpoint === "string" ? opts.showEndpoint : undefined,
    timeoutMs: typeof opts.timeoutMs === "number" ? opts.timeoutMs : undefined,
    capabilities: opts.capabilities === true,
    autoDetectPorts: Array.isArray(opts.autoDetectPorts) ? opts.autoDetectPorts : DEFAULT_AUTO_DETECT_PORTS,
    preserveContext: opts.preserveContext === true
  };
}
function hostMatches(hostname, baseURL, ports) {
  if (hostname.endsWith(".local"))
    return true;
  try {
    const url = new URL(baseURL);
    if (url.port && ports.includes(Number(url.port)))
      return true;
  } catch {}
  return false;
}
function baseUrlOf(provider) {
  const baseURL = provider?.settings?.baseURL;
  return typeof baseURL === "string" && baseURL.length > 0 ? baseURL : undefined;
}
function isOsaurusProvider(name, provider, opts) {
  const settings = provider?.settings;
  if (settings?.osaurus === false)
    return false;
  if (settings?.osaurus === true)
    return true;
  const include = opts.providers?.include;
  const exclude = opts.providers?.exclude;
  if (exclude?.includes(name))
    return false;
  if (include && include.length > 0)
    return include.includes(name);
  const baseURL = baseUrlOf(provider);
  if (!baseURL)
    return false;
  try {
    const url = new URL(baseURL);
    return hostMatches(url.hostname, baseURL, opts.autoDetectPorts ?? DEFAULT_AUTO_DETECT_PORTS);
  } catch {
    return false;
  }
}

// src/auth.ts
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
function authDir() {
  const xdgData = process.env.XDG_DATA_HOME;
  const dataHome = xdgData && xdgData.length > 0 ? xdgData : path.join(os.homedir(), ".local", "share");
  return path.join(dataHome, "opencode");
}
function getAuthFilePath() {
  return path.join(authDir(), "auth.json");
}
function getCredentialDbPath() {
  return path.join(authDir(), "opencode.db");
}
function asAuthMap(value) {
  return value && typeof value === "object" ? value : {};
}
function keyOf(entry) {
  if (!entry || typeof entry !== "object")
    return;
  const { key } = entry;
  return typeof key === "string" && key.trim().length > 0 ? key.trim() : undefined;
}
async function fromJsonFile(providerName, file) {
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8"));
    const store = asAuthMap(parsed?.provider ?? parsed);
    for (const name of providerKeyCandidates(providerName)) {
      const key = Object.hasOwn(store, name) ? keyOf(store[name]) : undefined;
      if (key)
        return key;
    }
    return;
  } catch {
    return;
  }
}
async function fromSqlite(providerName) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    return;
  }
  let db;
  try {
    db = new DatabaseSync(getCredentialDbPath(), { readOnly: true });
    const names = providerKeyCandidates(providerName);
    const row = db.prepare(`select value from credential where integration_id in (${names.map(() => "?").join(",")}) limit 1`).get(...names);
    if (!row || typeof row.value !== "string")
      return;
    return keyOf(JSON.parse(row.value));
  } catch {
    return;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}
function providerKeyCandidates(providerName) {
  const normalized = providerName.replace(/\/+$/, "");
  return [...new Set([providerName, normalized, `${normalized}/`])];
}
function fromEnv() {
  const inline = process.env.OPENCODE_AUTH_CONTENT;
  if (!inline)
    return;
  try {
    return asAuthMap(JSON.parse(inline));
  } catch {
    return;
  }
}
async function getProviderApiKey(providerName) {
  const inline = fromEnv();
  if (inline) {
    for (const name of providerKeyCandidates(providerName)) {
      const key = Object.hasOwn(inline, name) ? keyOf(inline[name]) : undefined;
      if (key)
        return key;
    }
  }
  return await fromSqlite(providerName) ?? await fromJsonFile(providerName, getAuthFilePath()) ?? await fromJsonFile(providerName, path.join(authDir(), "auth.json.old"));
}

// src/osaurus.ts
var DEFAULT_TIMEOUT_MS = 1e4;
var DEFAULT_MODELS_ENDPOINT = "/models";
async function request(url, apiKey, init, timeoutMs) {
  const controller = new AbortController;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {
      Accept: "application/json",
      ...init.headers
    };
    if (apiKey)
      headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetch(url, { ...init, headers, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}
async function fetchModelIds(baseURL, apiKey, timeoutMs = DEFAULT_TIMEOUT_MS, modelsEndpoint = DEFAULT_MODELS_ENDPOINT) {
  const url = `${baseURL.replace(/\/+$/, "")}${modelsEndpoint}`;
  const data = await request(url, apiKey, { method: "GET" }, timeoutMs);
  const list = Array.isArray(data?.data) ? data.data : [];
  return list.map((m) => m?.id).filter((id) => typeof id === "string" && id.length > 0);
}
async function fetchShow(baseURL, apiKey, modelId, showEndpoint = "/show", timeoutMs = DEFAULT_TIMEOUT_MS) {
  const url = `${baseURL.replace(/\/+$/, "")}${showEndpoint}`;
  const body = JSON.stringify({ model: modelId });
  return await request(url, apiKey, { method: "POST", headers: { "Content-Type": "application/json" }, body }, timeoutMs);
}
function parseParameters(input) {
  const params = {};
  if (typeof input !== "string" || input.trim().length === 0)
    return params;
  for (const line of input.split(`
`)) {
    const match = line.trim().match(/^([A-Za-z_][\w]*)\s+(-?\d+(?:\.\d+)?)$/);
    if (!match)
      continue;
    const [, key, value] = match;
    const num = Number(value);
    if (Number.isFinite(num))
      params[key] = num;
  }
  return params;
}
function extractContext(show) {
  const info = show?.model_info;
  if (!info || typeof info !== "object")
    return;
  for (const [key, value] of Object.entries(info)) {
    if (key.endsWith(".context_length") && typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return;
}
function toModelInfo(id, show) {
  return {
    id,
    context: extractContext(show),
    params: parseParameters(show.parameters),
    capabilities: Array.isArray(show.capabilities) ? show.capabilities : [],
    family: show.details?.family ?? show.details?.families?.[0],
    parameterSize: show.details?.parameter_size,
    quantization: show.details?.quantization_level
  };
}
async function scanModels(baseURL, apiKey, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const showEndpoint = options.showEndpoint ?? "/show";
  const modelsEndpoint = options.modelsEndpoint ?? DEFAULT_MODELS_ENDPOINT;
  const ids = await fetchModelIds(baseURL, apiKey, timeoutMs, modelsEndpoint);
  const results = await Promise.all(ids.map(async (id) => {
    try {
      const show = await fetchShow(baseURL, apiKey, id, showEndpoint, timeoutMs);
      return toModelInfo(id, show);
    } catch {
      return { id, params: {}, capabilities: [] };
    }
  }));
  return results;
}

// src/enhance.ts
function isUnauthorized(error) {
  return /^HTTP 401\b/.test(error.message);
}
async function discoverProviders(providers, options, logger) {
  const summary = { discovered: new Map, scanned: [] };
  if (options.enabled === false) {
    logger.debug("Osaurus discovery disabled");
    return summary;
  }
  await Promise.all(providers.map(async (provider) => {
    const name = provider?.id;
    if (!name || !isOsaurusProvider(name, provider, options))
      return;
    const baseURL = baseUrlOf(provider);
    if (!baseURL)
      return;
    const configuredKey = provider.settings?.apiKey;
    const apiKey = (typeof configuredKey === "string" ? configuredKey : undefined) ?? await getProviderApiKey(name);
    try {
      const infos = await scanModels(baseURL, apiKey, {
        showEndpoint: options.showEndpoint,
        modelsEndpoint: options.modelsEndpoint,
        timeoutMs: options.timeoutMs
      });
      summary.discovered.set(name, infos);
      summary.scanned.push({
        provider: name,
        baseURL,
        modelCount: infos.length,
        contextsFound: infos.filter((i) => typeof i.context === "number").length
      });
      logger.info("Scanned Osaurus provider", {
        provider: name,
        models: infos.length,
        contextsFound: infos.filter((i) => typeof i.context === "number").length
      });
    } catch (error) {
      const message = error instanceof Error && isUnauthorized(error) && !apiKey ? `no credential found for provider "${name}" (${error.message})` : error instanceof Error ? error.message : String(error);
      summary.scanned.push({ provider: name, baseURL, modelCount: 0, contextsFound: 0, error: message });
      logger.warn("Failed to scan Osaurus provider", { provider: name, baseURL, error: message });
    }
  }));
  return summary;
}

// src/logger.ts
var SERVICE = "osaurus-model-discovery";
var MIN_LEVEL = process.env.OSAURUS_DISCOVERY_LOG_LEVEL ?? "info";
var ORDER = { debug: 10, info: 20, warn: 30, error: 40 };
function render(value) {
  if (value === null || value === undefined)
    return "";
  if (typeof value === "string")
    return value;
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (value instanceof Error)
    return value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
function createLogger() {
  const threshold = ORDER[MIN_LEVEL] ?? ORDER.info;
  const emit = (level, message, extra) => {
    if ((ORDER[level] ?? 0) < threshold)
      return;
    const fields = [`timestamp=${new Date().toISOString()}`, `level=${level.toUpperCase()}`, `service=${SERVICE}`];
    for (const [key, value] of Object.entries(extra ?? {})) {
      const rendered = render(value);
      if (rendered !== "")
        fields.push(`${key}=${rendered.includes(" ") ? JSON.stringify(rendered) : rendered}`);
    }
    const line = `message=${message.includes(" ") ? JSON.stringify(message) : message} ${fields.join(" ")}`;
    console.error(line);
  };
  return {
    debug: (m, e) => emit("debug", m, e),
    info: (m, e) => emit("info", m, e),
    warn: (m, e) => emit("warn", m, e),
    error: (m, e) => emit("error", m, e)
  };
}

// src/merge.ts
function capabilitiesOf(info, enabled) {
  const input = ["text"];
  let tools = true;
  if (enabled) {
    const reported = new Set(info.capabilities);
    if (reported.size > 0) {
      if (!reported.has("tools"))
        tools = false;
      if (reported.has("vision"))
        input.push("image");
    }
  }
  return { tools, input, output: ["text"] };
}
function patchFor(info, options = {}) {
  const patch = {};
  if (!options.preserveContext && typeof info.context === "number" && info.context > 0) {
    patch.limit = { context: info.context };
  }
  if (options.capabilities === true) {
    patch.capabilities = capabilitiesOf(info, true);
  }
  return patch;
}
function applyPatch(model, patch) {
  const changed = [];
  if (patch.limit && typeof patch.limit.context === "number") {
    model.limit = { ...model.limit, context: patch.limit.context };
    changed.push(`limit.context=${patch.limit.context}`);
  }
  if (patch.capabilities) {
    const current = model.capabilities ?? {};
    const next = patch.capabilities;
    const differs = current.tools !== next.tools || Array.isArray(next.input) && Array.isArray(current.input) && next.input.length !== current.input.length;
    if (differs) {
      model.capabilities = { ...current, ...next };
      changed.push("capabilities");
    }
  }
  return changed;
}
function patchesFor(infos, options = {}) {
  const patches = new Map;
  for (const info of infos)
    patches.set(info.id, patchFor(info, options));
  return patches;
}
function mergeOptionsOf(options) {
  return {
    capabilities: options.capabilities === true,
    preserveContext: options.preserveContext === true
  };
}

// src/report.ts
var MISSING = "-";
function table(headers, rows) {
  const widths = headers.map((header, column) => Math.max(header.length, ...rows.map((row) => (row[column] ?? "").length), 0));
  const render = (cells) => cells.map((cell, column) => (cell ?? "").padEnd(widths[column])).join("  ").trimEnd();
  const body = [render(headers), widths.map((width) => "-".repeat(width)).join("  "), ...rows.map(render)].join(`
`);
  return ["```", body, "```"].join(`
`);
}
function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : MISSING;
}
function when(scannedAt) {
  return scannedAt ? ` — scanned ${scannedAt.toISOString()}` : "";
}
function providerHeading(summary) {
  if (summary.error)
    return `=== ${summary.provider}  ${summary.baseURL}  FAILED: ${summary.error} ===`;
  return `=== ${summary.provider}  ${summary.baseURL}  ${summary.modelCount} models / ${summary.contextsFound} contexts ===`;
}
function renderDiscovery(state) {
  const lines = [`Osaurus model discovery${when(state.scannedAt)}`, ""];
  if (state.scanned.length === 0) {
    lines.push("No Osaurus-backed providers were found, so nothing was scanned.");
    lines.push("");
    lines.push("A provider qualifies when its baseURL host ends in .local, its port is in");
    lines.push("autoDetectPorts (default [1337]), or settings.osaurus is true.");
    return lines.join(`
`);
  }
  let totalModels = 0;
  let totalContexts = 0;
  let failed = 0;
  for (const summary of [...state.scanned].sort((a, b) => a.provider.localeCompare(b.provider))) {
    lines.push(providerHeading(summary));
    lines.push("");
    if (summary.error) {
      failed++;
      lines.push("  no models could be read from this host");
      lines.push("");
      continue;
    }
    const infos = state.discovered.get(summary.provider) ?? [];
    totalModels += infos.length;
    totalContexts += infos.filter((info) => typeof info.context === "number").length;
    lines.push(table(["model", "context", "temperature", "top_p", "top_k", "capabilities"], [...infos].sort((a, b) => a.id.localeCompare(b.id)).map((info) => [
      info.id,
      num(info.context),
      num(info.params.temperature),
      num(info.params.top_p),
      num(info.params.top_k),
      info.capabilities.join(",") || MISSING
    ])));
    lines.push("");
  }
  lines.push(`${state.scanned.length} provider(s) attempted, ${totalModels} model(s) detected, ${totalContexts} with a context.` + (failed > 0 ? ` ${failed} failed.` : ""));
  return lines.join(`
`);
}
function renderInfo(state, models) {
  const lines = [`Osaurus models in opencode${when(state.scannedAt)}`, ""];
  if (models.length === 0) {
    lines.push("opencode reports no models. Check that the provider is allowed by a `provider.use` policy.");
    return lines.join(`
`);
  }
  const osaurus = new Set;
  for (const [providerID, infos] of state.discovered)
    for (const info of infos)
      osaurus.add(`${providerID}/${info.id}`);
  const detectedContext = new Map;
  for (const [providerID, infos] of state.discovered) {
    for (const info of infos) {
      if (typeof info.context === "number")
        detectedContext.set(`${providerID}/${info.id}`, info.context);
    }
  }
  const rows = [];
  const unavailable = [];
  let added = 0;
  let configured = 0;
  const sorted = [...models].sort((a, b) => a.providerID.localeCompare(b.providerID) || a.id.localeCompare(b.id));
  for (const model of sorted) {
    const key = `${model.providerID}/${model.id}`;
    if (!osaurus.has(key))
      continue;
    const detected = detectedContext.get(key);
    const effective = model.limit?.context;
    const isAdded = state.added.has(key);
    if (isAdded)
      added++;
    else
      configured++;
    const drifted = detected != null && effective != null && detected !== effective;
    const state_ = drifted ? "MISMATCH" : isAdded ? "added by discovery" : "declared in config";
    rows.push([
      model.providerID,
      model.id,
      num(effective),
      num(model.limit?.output),
      state_
    ]);
  }
  for (const key of osaurus) {
    const [providerID, modelID] = key.split("/");
    if (rows.some((row) => row[0] === providerID && row[1] === modelID))
      continue;
    unavailable.push(`${providerID}/${modelID}`);
  }
  if (rows.length === 0) {
    lines.push("None of the detected models are currently available in opencode.");
  } else {
    lines.push(table(["provider", "model", "limit.context", "limit.output", "state"], rows));
  }
  lines.push("");
  lines.push(`${rows.length} model(s): ${added} added by discovery, ${configured} declared in config.`);
  if (unavailable.length > 0) {
    lines.push("");
    lines.push(`Detected but not available (${unavailable.length}):`);
    for (const key of unavailable.sort())
      lines.push(`  ${key}`);
  }
  const drift = rows.filter((row) => row[4] === "MISMATCH");
  if (drift.length > 0) {
    lines.push("");
    lines.push(`MISMATCH: ${drift.length} model(s) hold a context that differs from what /show reported.`);
  }
  lines.push("");
  lines.push("limit.context is read from the host's /show response.");
  lines.push("limit.output is opencode's own default (32000) and is never discovered from Osaurus.");
  return lines.join(`
`);
}

// src/plugin.ts
var plugin = {
  id: "osaurus-model-discovery",
  setup: async (ctx) => {
    const logger = createLogger();
    const options = parseOptions(ctx.options);
    logger.debug("Osaurus model discovery plugin initialized", {
      enabled: options.enabled,
      timeoutMs: options.timeoutMs,
      capabilities: options.capabilities,
      autoDetectPorts: options.autoDetectPorts
    });
    if (options.enabled === false)
      return;
    const patches = new Map;
    const attempted = new Set;
    const added = new Set;
    const discovered = new Map;
    const scanned = [];
    let scannedAt;
    const reportState = () => ({ scanned, discovered, added, scannedAt });
    const scan = async (candidates) => {
      const pending = candidates.filter((provider) => !!provider.id && !attempted.has(provider.id) && isOsaurusProvider(provider.id, provider, options));
      if (pending.length === 0)
        return 0;
      for (const provider of pending)
        attempted.add(provider.id);
      logger.debug("Scanning Osaurus providers", {
        providers: pending.map((provider) => provider.id).join(",")
      });
      const summary = await discoverProviders(pending, options, logger);
      const mergeOptions = mergeOptionsOf(options);
      scanned.push(...summary.scanned);
      scannedAt = new Date;
      for (const [providerID, infos] of summary.discovered) {
        discovered.set(providerID, infos);
        const perProvider = patchesFor(infos, mergeOptions);
        if (perProvider.size > 0)
          patches.set(providerID, perProvider);
      }
      let providers = 0;
      let models = 0;
      for (const perProvider of patches.values()) {
        providers++;
        models += perProvider.size;
      }
      logger.info("Osaurus discovery complete", { providers, models });
      return summary.discovered.size;
    };
    let inventory = [];
    try {
      inventory = (await ctx.provider.list())?.data ?? [];
    } catch (error) {
      logger.debug("Provider inventory unavailable", {
        error: error instanceof Error ? error.message : String(error)
      });
    }
    await scan(inventory.filter(isProviderLike));
    const rescan = async () => {
      let current = [];
      try {
        current = (await ctx.provider.list())?.data ?? [];
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error), found: 0 };
      }
      attempted.clear();
      patches.clear();
      added.clear();
      discovered.clear();
      scanned.length = 0;
      scannedAt = undefined;
      const found = await scan(current.filter(isProviderLike));
      if (found > 0) {
        try {
          await ctx.model.reload();
        } catch (error) {
          logger.debug("Model reload after rescan skipped", {
            error: error instanceof Error ? error.message : String(error)
          });
        }
      }
      return { ok: true, found };
    };
    await ctx.model.transform((editor) => {
      for (const [providerID, perProvider] of patches) {
        let updated = 0;
        for (const [modelID, patch] of perProvider) {
          if (!editor.get(providerID, modelID))
            added.add(`${providerID}/${modelID}`);
          editor.update(providerID, modelID, (model) => {
            if (applyPatch(model, patch).length > 0)
              updated++;
          });
        }
        logger.debug("Applied Osaurus models", { provider: providerID, models: perProvider.size, updated });
      }
      (async () => {
        const missing = editor.provider.list().map((record) => record.provider).filter((provider) => !!provider.id && !attempted.has(provider.id));
        if (missing.length === 0)
          return;
        const gained = await scan(missing);
        if (gained === 0)
          return;
        try {
          await ctx.model.reload();
        } catch (error) {
          logger.debug("Model reload skipped", {
            error: error instanceof Error ? error.message : String(error)
          });
        }
      })();
    });
    const post = async (sessionID, text, delivery) => {
      await ctx.session.synthetic({ sessionID, text, description: notice(text), delivery, resume: false });
    };
    await ctx.command.transform((editor) => {
      editor.add({
        name: "osaurus-model-discovery",
        description: "Rescan every Osaurus host and show what was detected",
        execute: async ({ sessionID, delivery }) => {
          const result = await rescan();
          await post(sessionID, result.ok ? renderDiscovery(reportState()) : `Provider inventory could not be read (${result.reason}). Showing the last successful scan.

${renderDiscovery(reportState())}`, delivery);
        }
      });
      editor.add({
        name: "osaurus-model-info",
        description: "Show the model limits opencode holds for Osaurus providers",
        execute: async ({ sessionID, delivery }) => {
          const listed = await ctx.model.list();
          await post(sessionID, renderInfo(reportState(), listed?.data ?? []), delivery);
        }
      });
    });
  }
};
function isProviderLike(value) {
  return !!value && typeof value === "object" && typeof value.id === "string";
}
function notice(report) {
  return report.replace(/^```[a-z]*$/gm, "").trim();
}
var plugin_default = plugin;
export {
  plugin as OsaurusModelDiscoveryPlugin,
  plugin_default as default,
  notice
};
