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
function getAuthFilePath() {
  const xdgData = process.env.XDG_DATA_HOME;
  const dataHome = xdgData && xdgData.length > 0 ? xdgData : path.join(os.homedir(), ".local", "share");
  return path.join(dataHome, "opencode", "auth.json");
}
function asAuthMap(value) {
  return value && typeof value === "object" ? value : {};
}
async function readAuthFile() {
  const inline = process.env.OPENCODE_AUTH_CONTENT;
  if (inline) {
    try {
      return asAuthMap(JSON.parse(inline));
    } catch {}
  }
  try {
    const raw = await fs.readFile(getAuthFilePath(), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed.provider && typeof parsed.provider === "object")
      return asAuthMap(parsed.provider);
    return asAuthMap(parsed);
  } catch {
    return {};
  }
}
async function getProviderApiKey(providerName) {
  const store = await readAuthFile();
  const normalized = providerName.replace(/\/+$/, "");
  const entry = store[providerName] ?? store[normalized] ?? store[`${normalized}/`];
  if (entry && entry.type === "api" && typeof entry.key === "string" && entry.key.trim().length > 0) {
    return entry.key.trim();
  }
  return;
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
      const message = error instanceof Error ? error.message : String(error);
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
      for (const [providerID, infos] of summary.discovered) {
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
    await ctx.model.transform((editor) => {
      for (const [providerID, perProvider] of patches) {
        let updated = 0;
        for (const [modelID, patch] of perProvider) {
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
  }
};
function isProviderLike(value) {
  return !!value && typeof value === "object" && typeof value.id === "string";
}
var plugin_default = plugin;
export {
  plugin as OsaurusModelDiscoveryPlugin,
  plugin_default as default
};
