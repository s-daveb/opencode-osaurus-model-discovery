// src/config.ts
var DEFAULT_AUTO_DETECT_PORTS = [1337];
var OSAURUS_HOSTS = ["agent.osaurus.ai"];
function mlxDirsOf(raw) {
  const list = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
  const dirs = list.filter((dir) => typeof dir === "string" && dir.trim().length > 0);
  return dirs.length > 0 ? dirs : undefined;
}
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
    preserveContext: opts.preserveContext === true,
    sampling: opts.sampling !== false,
    autoDetectVariants: opts.autoDetectVariants !== false,
    mlxModelsDir: mlxDirsOf(opts.mlxModelsDir),
    configHome: typeof opts.configHome === "string" ? opts.configHome : undefined,
    projectDir: typeof opts.projectDir === "string" ? opts.projectDir : undefined
  };
}
function hostMatches(hostname, baseURL, ports) {
  if (hostname.endsWith(".local"))
    return true;
  for (const host of OSAURUS_HOSTS) {
    if (hostname === host || hostname.endsWith(`.${host}`))
      return true;
  }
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

// src/rpc.ts
import { Rpc } from "@opencode/plugin/rpc";
var OsaurusReport = Rpc.define({
  id: "osaurus-model-discovery",
  methods: {},
  events: {
    report: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          seq: { type: "number" },
          text: { type: "string" },
          title: { type: "string" },
          at: { type: "string" }
        },
        required: ["sessionID", "seq", "text", "title", "at"],
        additionalProperties: false
      }
    }
  }
});

// src/auth.ts
import os from "node:os";
import path from "node:path";
function authDir() {
  const xdgData = process.env.XDG_DATA_HOME;
  const dataHome = xdgData && xdgData.length > 0 ? xdgData : path.join(os.homedir(), ".local", "share");
  return path.join(dataHome, "opencode");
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
  return fromSqlite(providerName);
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

// src/types.ts
var SAMPLING_KEYS = ["temperature", "top_p", "top_k"];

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
function patchFor(info, options = {}, providerID) {
  const patch = {};
  const userLimit = providerID !== undefined ? options.userLimits?.get(`${providerID}/${info.id}`) : undefined;
  if (!options.preserveContext && userLimit === undefined && typeof info.context === "number" && info.context > 0) {
    patch.limit = { context: info.context };
  }
  if (options.capabilities === true) {
    patch.capabilities = capabilitiesOf(info, true);
  }
  if (options.sampling === true) {
    const sampling = {};
    for (const key of SAMPLING_KEYS) {
      const value = info.params[key];
      if (typeof value === "number" && Number.isFinite(value))
        sampling[key] = value;
    }
    if (Object.keys(sampling).length > 0)
      patch.sampling = sampling;
  }
  const variants = options.localVariants?.get(info.id.toLowerCase());
  if (variants && variants.length > 0)
    patch.variants = variants;
  return patch;
}
function sameBody(left, right) {
  return JSON.stringify(left?.body) === JSON.stringify(right.body);
}
function applyPatch(model, patch, providerBody, written, writtenVariants) {
  const changed = [];
  if (patch.limit && typeof patch.limit.context === "number") {
    model.limit = { ...model.limit, context: patch.limit.context };
    changed.push(`limit.context=${patch.limit.context}`);
  }
  if (patch.variants && patch.variants.length > 0) {
    const next = Array.isArray(model.variants) ? [...model.variants] : [];
    let touched = false;
    for (const variant of patch.variants) {
      const index = next.findIndex((existing) => existing?.id === variant.id);
      if (index === -1) {
        next.push({ id: variant.id, body: variant.body });
        touched = true;
        changed.push(`variant=${variant.id}`);
      } else if (writtenVariants?.includes(variant.id) && !sameBody(next[index], variant)) {
        next[index] = { id: variant.id, body: variant.body };
        touched = true;
        changed.push(`variant=${variant.id}`);
      }
    }
    if (touched)
      model.variants = next;
  }
  if (patch.sampling) {
    const body = model.body ?? {};
    const write = {};
    for (const [key, value] of Object.entries(patch.sampling)) {
      if (typeof value !== "number")
        continue;
      if (body[key] === value)
        continue;
      if (providerBody?.[key] !== undefined)
        continue;
      if (body[key] !== undefined && written?.[key] !== body[key])
        continue;
      write[key] = value;
    }
    if (Object.keys(write).length > 0) {
      model.body = { ...body, ...write };
      for (const [key, value] of Object.entries(write))
        changed.push(`body.${key}=${value}`);
    }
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
function variantIdsWritten(model, patch) {
  const held = Array.isArray(model.variants) ? model.variants : [];
  return (patch.variants ?? []).filter((variant) => held.some((existing) => existing?.id === variant.id && sameBody(existing, variant))).map((variant) => variant.id);
}
function patchesFor(infos, options = {}, providerID) {
  const patches = new Map;
  for (const info of infos)
    patches.set(info.id, patchFor(info, options, providerID));
  return patches;
}
function mergeOptionsOf(options) {
  return {
    capabilities: options.capabilities === true,
    preserveContext: options.preserveContext === true,
    sampling: options.sampling !== false
  };
}

// src/mlx.ts
import { promises as fs } from "node:fs";
import os2 from "node:os";
import path2 from "node:path";
var EFFORT_LEVELS = ["low", "medium", "high"];
function defaultMlxModelsDirs(home = os2.homedir()) {
  return [path2.join(home, ".MLXModels"), path2.join(home, "MLXModels")];
}
function variantsOfTemplate(template) {
  const variants = [];
  if (/\benable_thinking\b/.test(template)) {
    variants.push({ id: "thinking", body: { chat_template_kwargs: { enable_thinking: true } } });
    variants.push({ id: "no-thinking", body: { chat_template_kwargs: { enable_thinking: false } } });
  }
  const effortLines = template.split(`
`).filter((line) => line.includes("reasoning_effort")).join(`
`);
  for (const level of EFFORT_LEVELS) {
    if (new RegExp(`['"]${level}['"]`).test(effortLines)) {
      variants.push({ id: `reasoning-${level}`, body: { chat_template_kwargs: { reasoning_effort: level } } });
    }
  }
  return variants;
}
async function childDirs(dir) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).map((entry) => path2.join(dir, entry.name));
  } catch {
    return [];
  }
}
async function isModelFolder(dir) {
  try {
    await fs.access(path2.join(dir, "config.json"));
    return true;
  } catch {
    return false;
  }
}
async function scanMlxModels(dirs) {
  const roots = new Set;
  for (const dir of dirs) {
    try {
      roots.add(await fs.realpath(dir));
    } catch {}
  }
  const found = new Map;
  for (const root of roots) {
    for (const namespace of await childDirs(root)) {
      for (const model of await childDirs(namespace)) {
        const name = path2.basename(model).toLowerCase();
        if (found.has(name) || !await isModelFolder(model))
          continue;
        let template = "";
        try {
          template = await fs.readFile(path2.join(model, "chat_template.jinja"), "utf8");
        } catch {}
        const variants = variantsOfTemplate(template);
        if (variants.length > 0)
          found.set(name, variants);
      }
    }
  }
  return found;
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
function sampling(body) {
  if (!body)
    return MISSING;
  const parts = [];
  for (const key of SAMPLING_KEYS) {
    const value = body[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      parts.push(`${key === "temperature" ? "temp" : key}=${value}`);
    }
  }
  return parts.join(" ") || MISSING;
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
    lines.push("A provider qualifies when its baseURL host ends in .local or .agent.osaurus.ai, its");
    lines.push("port is in autoDetectPorts (default [1337]), or settings.osaurus is true.");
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
    const intended = state.appliedContext ? state.appliedContext.get(key) : detected;
    const drifted = intended != null && effective != null && intended !== effective;
    const state_ = drifted ? "MISMATCH" : isAdded ? "added by discovery" : "declared in config";
    rows.push([
      model.providerID,
      model.id,
      num(effective),
      num(model.limit?.output),
      sampling(model.body),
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
    lines.push(table(["provider", "model", "limit.context", "limit.output", "sampling", "state"], rows));
  }
  lines.push("");
  lines.push(`${rows.length} model(s): ${added} added by discovery, ${configured} declared in config.`);
  if (unavailable.length > 0) {
    lines.push("");
    lines.push(`Detected but not available (${unavailable.length}):`);
    for (const key of unavailable.sort())
      lines.push(`  ${key}`);
  }
  const drift = rows.filter((row) => row[5] === "MISMATCH");
  if (drift.length > 0) {
    lines.push("");
    lines.push(`MISMATCH: ${drift.length} model(s) hold a context that differs from what /show reported.`);
  }
  lines.push("");
  lines.push("limit.context comes from the host's /show response unless the config sets one.");
  lines.push("limit.output is opencode's own default (32000) and is never discovered from Osaurus.");
  lines.push("sampling holds the temperature/top_p/top_k pushed into each model body from /show.");
  lines.push("A value already set in the config is never overwritten.");
  return lines.join(`
`);
}

// src/userconfig.ts
import { promises as fs2 } from "node:fs";
import os3 from "node:os";
import path3 from "node:path";

// src/jsonc.ts
function parseJsonc(input) {
  return JSON.parse(stripJsonc(input));
}
function stripJsonc(input) {
  let out = "";
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  for (let i = 0;i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];
    if (inLineComment) {
      if (ch === `
`) {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (escaped)
        escaped = false;
      else if (ch === "\\")
        escaped = true;
      else if (ch === '"')
        inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    out += ch;
  }
  return removeTrailingCommas(out);
}
function removeTrailingCommas(input) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0;i < input.length; i++) {
    const ch = input[i];
    if (inString) {
      out += ch;
      if (escaped)
        escaped = false;
      else if (ch === "\\")
        escaped = true;
      else if (ch === '"')
        inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j]))
        j++;
      if (input[j] === "}" || input[j] === "]") {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

// src/userconfig.ts
var CONFIG_NAMES = ["opencode.json", "opencode.jsonc"];
function defaultConfigHome() {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && xdg.length > 0 ? xdg : path3.join(os3.homedir(), ".config");
  return path3.join(base, "opencode");
}
async function existingConfigs(dir) {
  const found = [];
  for (const name of CONFIG_NAMES) {
    const file = path3.join(dir, name);
    try {
      await fs2.access(file);
      found.push(file);
    } catch {}
  }
  return found;
}
async function configFiles(opts = {}) {
  const files = [];
  files.push(...await existingConfigs(opts.configHome ?? defaultConfigHome()));
  const levels = [];
  const root = opts.projectRoot ? path3.resolve(opts.projectRoot) : undefined;
  let dir = path3.resolve(opts.projectDir ?? process.cwd());
  for (;; ) {
    levels.push(dir);
    if (root && dir === root)
      break;
    const parent = path3.dirname(dir);
    if (parent === dir)
      break;
    dir = parent;
  }
  levels.reverse();
  for (const level of levels)
    files.push(...await existingConfigs(level));
  for (const level of levels)
    files.push(...await existingConfigs(path3.join(level, ".opencode")));
  return files;
}
async function readUserLimits(opts = {}) {
  const limits = new Map;
  for (const file of await configFiles(opts)) {
    let config;
    try {
      config = parseJsonc(await fs2.readFile(file, "utf8"));
    } catch {
      continue;
    }
    for (const rootKey of ["providers", "provider"]) {
      const providers = config?.[rootKey];
      if (!providers || typeof providers !== "object")
        continue;
      for (const [providerID, provider] of Object.entries(providers)) {
        const models = provider?.models;
        if (!models || typeof models !== "object")
          continue;
        for (const [modelID, model] of Object.entries(models)) {
          const context = model?.limit?.context;
          if (typeof context === "number" && Number.isFinite(context) && context > 0) {
            limits.set(`${providerID}/${modelID}`, context);
          }
        }
      }
    }
  }
  return limits;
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
    const readLimits = async () => {
      const location = ctx.location;
      try {
        return await readUserLimits({
          configHome: options.configHome,
          projectDir: options.projectDir ?? location?.directory,
          projectRoot: location?.project?.canonical
        });
      } catch (error) {
        logger.debug("User config unreadable; server limits win", {
          error: error instanceof Error ? error.message : String(error)
        });
        return new Map;
      }
    };
    let userLimits = await readLimits();
    const readVariants = async () => {
      if (!options.autoDetectVariants)
        return new Map;
      try {
        const dirs = options.mlxModelsDir === undefined ? defaultMlxModelsDirs() : [options.mlxModelsDir].flat();
        const found = await scanMlxModels(dirs);
        logger.debug("MLX chat templates scanned", { models: found.size });
        return found;
      } catch (error) {
        logger.debug("MLX model folder unreadable; no variants added", {
          error: error instanceof Error ? error.message : String(error)
        });
        return new Map;
      }
    };
    let localVariants = await readVariants();
    const patches = new Map;
    const attempted = new Set;
    const added = new Set;
    const discovered = new Map;
    const appliedContext = new Map;
    const writtenBody = new Map;
    const writtenVariants = new Map;
    const scanned = [];
    let scannedAt;
    const reportState = () => ({ scanned, discovered, added, scannedAt, appliedContext });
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
      const mergeOptions = { ...mergeOptionsOf(options), userLimits, localVariants };
      scanned.push(...summary.scanned);
      scannedAt = new Date;
      for (const [providerID, infos] of summary.discovered) {
        discovered.set(providerID, infos);
        const perProvider = patchesFor(infos, mergeOptions, providerID);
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
      appliedContext.clear();
      scanned.length = 0;
      scannedAt = undefined;
      userLimits = await readLimits();
      localVariants = await readVariants();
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
        const providerBody = editor.provider.get(providerID)?.provider?.body;
        let updated = 0;
        for (const [modelID, patch] of perProvider) {
          if (!editor.get(providerID, modelID))
            added.add(`${providerID}/${modelID}`);
          editor.update(providerID, modelID, (model) => {
            const key = `${providerID}/${modelID}`;
            const changed = applyPatch(model, patch, providerBody, writtenBody.get(key), writtenVariants.get(key));
            if (changed.length > 0)
              updated++;
            if (patch.variants) {
              const ids = variantIdsWritten(model, patch);
              if (ids.length > 0)
                writtenVariants.set(key, ids);
            }
            if (patch.sampling) {
              const record = {};
              const named = model;
              const body = named.body ?? {};
              for (const [samplingKey, value] of Object.entries(patch.sampling)) {
                if (typeof value === "number" && body[samplingKey] === value)
                  record[samplingKey] = value;
              }
              if (Object.keys(record).length > 0)
                writtenBody.set(key, record);
            }
            if (patch.limit) {
              const named = model;
              appliedContext.set(key, named.limit?.context ?? patch.limit.context);
            }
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
    const reportSeq = new Map;
    const registration = await ctx.rpc.register(OsaurusReport, {});
    const post = async (sessionID, text, title) => {
      const seq = (reportSeq.get(sessionID) ?? 0) + 1;
      reportSeq.set(sessionID, seq);
      await registration.events.emit("report", {
        sessionID,
        seq,
        text: notice(text),
        title,
        at: new Date().toISOString()
      });
    };
    await ctx.command.transform((editor) => {
      editor.add({
        name: "osaurus-model-discovery",
        description: "Rescan every Osaurus host and show what was detected",
        execute: async ({ sessionID }) => {
          const result = await rescan();
          await post(sessionID, result.ok ? renderDiscovery(reportState()) : `Provider inventory could not be read (${result.reason}). Showing the last successful scan.

${renderDiscovery(reportState())}`, "osaurus-model-discovery");
        }
      });
      editor.add({
        name: "osaurus-model-info",
        description: "Show the model limits opencode holds for Osaurus providers",
        execute: async ({ sessionID }) => {
          const listed = await ctx.model.list();
          await post(sessionID, renderInfo(reportState(), listed?.data ?? []), "osaurus-model-info");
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
