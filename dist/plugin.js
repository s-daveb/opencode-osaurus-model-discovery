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
    autoDetectPorts: Array.isArray(opts.autoDetectPorts) ? opts.autoDetectPorts : DEFAULT_AUTO_DETECT_PORTS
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
function isOsaurusProvider(name, provider, opts) {
  if (provider?.options?.osaurus === false)
    return false;
  if (provider?.options?.osaurus === true)
    return true;
  const include = opts.providers?.include;
  const exclude = opts.providers?.exclude;
  if (exclude?.includes(name))
    return false;
  if (include && include.length > 0)
    return include.includes(name);
  const baseURL = provider?.options?.baseURL;
  if (typeof baseURL !== "string" || baseURL.length === 0)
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
async function readAuthFile() {
  const inline = process.env.OPENCODE_AUTH_CONTENT;
  if (inline) {
    try {
      return JSON.parse(inline);
    } catch {}
  }
  try {
    const raw = await fs.readFile(getAuthFilePath(), "utf8");
    return JSON.parse(raw);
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

// src/merge.ts
function mergeModelInfo(models, info, options = {}) {
  const entry = models[info.id] ?? {};
  const changed = [];
  if (typeof info.context === "number" && info.context > 0 && entry.limit?.context == null) {
    entry.limit = { context: info.context, output: entry.limit?.output ?? 0 };
    changed.push(`limit.context=${info.context}`);
  }
  if (info.params.temperature != null && entry.temperature == null) {
    entry.temperature = true;
    changed.push("temperature");
  }
  if (options.capabilities) {
    if (info.capabilities.includes("tools") && entry.tool_call == null) {
      entry.tool_call = true;
      changed.push("tool_call");
    }
    if (info.capabilities.includes("thinking") && entry.reasoning == null) {
      entry.reasoning = true;
      changed.push("reasoning");
    }
    if (info.capabilities.includes("vision")) {
      const input = new Set(Array.isArray(entry.modalities?.input) ? entry.modalities.input : ["text"]);
      if (!input.has("image")) {
        input.add("image");
        entry.modalities = { ...entry.modalities ?? {}, input: [...input] };
        changed.push("modalities.input+=image");
      }
    }
  }
  models[info.id] = entry;
  return { id: info.id, changed, context: info.context };
}
function mergeModels(models, infos, options = {}) {
  return infos.map((info) => mergeModelInfo(models, info, options));
}

// src/osaurus.ts
var DEFAULT_TIMEOUT_MS = 1e4;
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
async function fetchModelIds(baseURL, apiKey, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const url = `${baseURL.replace(/\/+$/, "")}/models`;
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
  const ids = await fetchModelIds(baseURL, apiKey, timeoutMs);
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
async function enhanceConfig(config, options, logger) {
  const summary = { scanned: [] };
  if (options.enabled === false) {
    logger.debug("Osaurus discovery disabled");
    return summary;
  }
  const providers = config?.provider ?? {};
  for (const [name, providerConfig] of Object.entries(providers)) {
    if (!isOsaurusProvider(name, providerConfig, options))
      continue;
    const baseURL = providerConfig.options?.baseURL;
    if (typeof baseURL !== "string" || baseURL.length === 0)
      continue;
    const apiKey = providerConfig.options?.apiKey ?? await getProviderApiKey(name);
    try {
      const infos = await scanModels(baseURL, apiKey, {
        showEndpoint: options.showEndpoint,
        timeoutMs: options.timeoutMs
      });
      providerConfig.models = providerConfig.models ?? {};
      const outcomes = mergeModels(providerConfig.models, infos, { capabilities: options.capabilities });
      const contextsFound = outcomes.filter((o) => typeof o.context === "number").length;
      summary.scanned.push({
        provider: name,
        baseURL,
        modelCount: infos.length,
        contextsFound,
        outcomes
      });
      logger.info("Scanned Osaurus provider", {
        provider: name,
        models: infos.length,
        contextsFound,
        updated: outcomes.filter((o) => o.changed.length > 0).length
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      summary.scanned.push({
        provider: name,
        baseURL,
        modelCount: 0,
        contextsFound: 0,
        outcomes: [],
        error: message
      });
      logger.warn("Failed to scan Osaurus provider", { provider: name, baseURL, error: message });
    }
  }
  return summary;
}

// src/logger.ts
var SERVICE = "osaurus-model-discovery";
function createLogger(client) {
  const emit = (level, message, extra) => {
    const body = { service: SERVICE, level, message, ...extra ? { extra } : {} };
    const app = client?.app;
    if (app && typeof app.log === "function") {
      Promise.resolve(app.log({ body })).catch(() => {});
      return;
    }
    const line = `[${SERVICE}] ${level}: ${message}`;
    if (level === "error")
      console.error(line, extra ?? "");
    else if (level === "warn")
      console.warn(line, extra ?? "");
    else
      console.log(line, extra ?? "");
  };
  return {
    debug: (m, e) => emit("debug", m, e),
    info: (m, e) => emit("info", m, e),
    warn: (m, e) => emit("warn", m, e),
    error: (m, e) => emit("error", m, e)
  };
}

// src/plugin.ts
var OsaurusModelDiscoveryPlugin = async (input, options) => {
  const logger = createLogger(input?.client);
  const opts = parseOptions(options);
  logger.debug("Osaurus model discovery plugin initialized", { options: opts });
  return {
    config: async (config) => {
      try {
        await enhanceConfig(config, opts, logger);
      } catch (error) {
        logger.error("Osaurus model discovery failed", {
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
  };
};
var plugin_default = OsaurusModelDiscoveryPlugin;
export {
  OsaurusModelDiscoveryPlugin,
  plugin_default as default
};
