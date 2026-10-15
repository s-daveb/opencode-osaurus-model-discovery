# opencode-osaurus-model-discovery

An [OpenCode](https://opencode.ai) plugin that discovers **context windows**,
**sampling capabilities**, and **model limits** for [Osaurus](https://osaurus.ai)
providers, then fills them into your opencode config at load time.

Osaurus exposes richer metadata than a plain OpenAI-compatible `/v1/models`
response: the model's real context length and default sampling parameters live
behind `POST /show`. This plugin queries both endpoints and translates the
results into opencode's `provider.<id>.models.<model>` shape.

## Status: alpha

This project is **LLM-assisted** and currently **in testing** — expect **alpha
quality**. It is provided **"as is", without warranty of any kind**; use at your
own risk.

## What it discovers

For every Osaurus-backed provider it:

1. `GET {baseURL}/models` — enumerates the model ids.
2. `POST {baseURL}/show` with `{ "model": "<id>" }` — reads:
   - `model_info.<arch>.context_length` → `limit.context`
   - `parameters` (`"temperature 0.6\ntop_p 0.95\ntop_k 20"`) → temperature
     capability flag
   - `capabilities` (`["completion","tools","vision","thinking"]`) → optional
     `tool_call` / `reasoning` / image modality flags

The `/show` payload looks like:

```json
{
  "capabilities": ["completion", "tools", "thinking"],
  "details": { "family": "nanbeige", "parameter_size": "3B", "quantization_level": "JANG 6M" },
  "model_info": { "nanbeige.context_length": 262144, "nanbeige.embedding_length": 3072 },
  "parameters": "temperature 0.6\ntop_p 0.95\ntop_k 20"
}
```

## Install

Install straight from Git. opencode clones the repo (build scripts are **not**
run) and loads the committed, self-contained bundle `dist/plugin.js`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    [
      "git+ssh://git@github.com/s-daveb/opencode-osaurus-model-discovery.git#v0.1.2",
      { "enabled": true }
    ]
  ]
}
```

Or let the CLI add it for you (writes the same tuple):

```sh
opencode plugin "git+ssh://git@github.com/s-daveb/opencode-osaurus-model-discovery.git#v0.1.2" -g
```

The tuple form `[spec, options]` passes plugin options (see below). `#v0.1.2` is
a Git tag; pin a specific release by changing it.

### From a local checkout

```sh
npm install
npm run compile   # tsc + bun build -> single-file dist/plugin.js
```

Then reference the built entrypoint by absolute path:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    [
      "file:///absolute/path/to/osaurus-model-discovery/dist/plugin.js",
      { "enabled": true }
    ]
  ]
}
```

> **Why `dist/plugin.js` and not the project root?** opencode imports every
> export of the referenced module and requires each to be a function. The
> package root resolves to `dist/index.js`, which also exports non-function
> values and therefore fails to load. `dist/plugin.js` is a single bundled file
> that exports only the plugin. The package also declares an `"./server"` export
> pointing at `dist/plugin.js`, so installing by package name or Git works too.
>
> **Why no `build`/`prepare` script?** When opencode installs a plugin from Git,
> its installer runs a dependency "prepare" step for packages that declare a
> `build`, `prepare`, or similar lifecycle script. The committed bundle means no
> build is needed at install time, so the build task is intentionally named
> `compile` to skip that step. Rebuild only for local development.

On startup the plugin hooks the `config` event and injects limits in-memory.
You do **not** need to hand-write `limit.context` values — they are fetched
each launch.

### Provider detection

A provider is treated as Osaurus when **any** of these hold:

- `provider.<id>.options.osaurus === true`, or
- its `baseURL` uses a `.local` hostname (e.g. `http://host1.local:1337/v1`), or
- its `baseURL` port is in `autoDetectPorts` (default `[1337]`).

Force it off with `options.osaurus === false`, or use the plugin-level
`providers.include` / `providers.exclude` lists.

### Options

| Option            | Type       | Default        | Description |
|-------------------|------------|----------------|-------------|
| `enabled`         | `boolean`  | `true`         | Master switch. |
| `capabilities`    | `boolean`  | `false`        | Also derive `tool_call`, `reasoning`, and image modality from `/show` capabilities. |
| `providers.include` | `string[]` | —            | Only scan these provider ids. |
| `providers.exclude` | `string[]` | —            | Never scan these provider ids. |
| `showEndpoint`    | `string`   | `/show`        | Path appended to `baseURL` for the show call. |
| `timeoutMs`       | `number`   | `10000`        | Per-request timeout. |
| `autoDetectPorts` | `number[]` | `[1337]`       | Ports that mark a provider as Osaurus. |

## Authentication

API keys are read from opencode's auth store:

```
~/.local/share/opencode/auth.json
```

```json
{
  "host1": { "type": "api", "key": "osk-v1...." },
  "host2":  { "type": "api", "key": "osk-v1...." }
}
```

The key for a provider is looked up by its config id (`provider.<id>`). An
explicit `provider.<id>.options.apiKey` always wins. `OPENCODE_AUTH_CONTENT`
(used by opencode over RPC) is also honored.

## CLI: scan and merge

The bundled `osaurus-scan` CLI does the same discovery offline and can write
the detected limits back to a config file — the same thing done manually in
project setup.

```sh
# print detected contexts/limits (no writes)
node dist/cli.js

# also show tool_call / reasoning / vision
node dist/cli.js --capabilities

# emit raw JSON
node dist/cli.js --json

# merge detected values into a config file
node dist/cli.js --config ~/.config/opencode/opencode.jsonc --write
```

Sample output:

```
=== host1 (http://host1.local:1337/v1) ===
  nanbeige4.2-3b-jang_6m   262144  temp=0.6  top_p=0.95  top_k=20   completion,tools,thinking
  raptor-0.6-4b-jang_6m   1048576  temp=1    top_p=0.95  top_k=-1   completion,tools,thinking
  -> host1/raptor-0.6-4b-jang_6m: limit.context=1048576
```

> **Note:** `--write` re-serializes the file as plain JSON. If the target is a
> `.jsonc` file, comments and trailing commas are lost. The CLI warns in that
> case. Prefer the runtime plugin, which never rewrites your config.

## How merging works

Merging is **non-destructive** — existing values in your config always win:

- `limit.context` is only set when missing (as `{ context, output: 0 }`).
  `output: 0` preserves opencode's own output-token fallback.
- `temperature` is set to `true` (a capability flag) only when `/show`
  advertises a temperature parameter. opencode does not accept a *numeric*
  temperature at the model level — numeric values live only on agents.
- Capability flags are only added when `capabilities: true`.

## Programmatic use

```ts
import { scanModels, mergeModels, parseParameters } from "opencode-osaurus-model-discovery"

const infos = await scanModels("http://host1.local:1337/v1", apiKey)
for (const info of infos) {
  console.log(info.id, info.context, info.params.temperature)
}
```

## Layout

```
src/
  index.ts    Public exports
  plugin.ts   OpenCode plugin entry (config hook)
  enhance.ts  Orchestrates scan + merge across providers
  osaurus.ts  /models + /show client and /show parsing
  merge.ts    Non-destructive model merge
  auth.ts     Reads ~/.local/share/opencode/auth.json
  config.ts   Options parsing + provider detection
  jsonc.ts    Tolerant JSONC parser (comments, trailing commas)
  logger.ts   client.app.log wrapper with console fallback
  cli.ts      Standalone scanner / merger
```

## License

MIT © 2026 s-daveb. See [LICENSE](./LICENSE).
