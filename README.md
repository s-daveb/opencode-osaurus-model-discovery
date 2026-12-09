# opencode-osaurus-model-discovery

An [OpenCode](https://opencode.ai) plugin that discovers **context windows**,
**capabilities**, and **sampling parameters** for [Osaurus](https://osaurus.ai)
providers, then feeds them into opencode at load time.

Osaurus exposes richer metadata than a plain OpenAI-compatible `/v1/models`
response: the model's real context length and default sampling parameters live
behind `POST /show`. This plugin queries both endpoints and contributes the
results as opencode models.

**Requires opencode v2.** Verified against `2.0.30`. There is no opencode v1
release of this plugin — earlier `v0.x` tags predate the v2 plugin contract and
have been removed.

> **Version note.** This is the first supported release, `v1.0.0`. Some `v0.2.x`
> tags existed that discovered models but never attached them (they used the
> provider transform, whose editor does not carry config-defined providers).
> Those tags are gone; the history explaining why is kept in the commit log.

## Status: alpha

This project is **LLM-assisted** and currently **in testing** — expect **alpha
quality**. It is provided **"as is", without warranty of any kind**; use at your
own risk.

## What it discovers

For every Osaurus-backed provider it:

1. `GET {baseURL}/models` — enumerates the model ids.
2. `POST {baseURL}/show` with `{ "model": "<id>" }` — reads:
   - `model_info.<arch>.context_length` → the model's `limit.context`
   - `parameters` → the model's `temperature`, `top_p`, `top_k`, pushed into
     the model's request `body` so every call carries them explicitly
   - `capabilities` (`["completion","tools","vision","thinking"]`) → optional
     capability flags (`tools`, image input)

Discovery never overwrites a value you configured yourself. In precedence order:

1. **your config** — a `limit.context` or a `body.temperature` / `top_p` /
   `top_k` you wrote on the model (or provider) wins;
2. **discovery** — the `/show` values fill in anything you left unset;
3. **opencode defaults** — only used when neither of the above said anything.

The `/show` payload looks like:

```json
{
  "capabilities": ["completion", "tools", "thinking"],
  "details": { "family": "nanbeige", "parameter_size": "3B", "quantization_level": "JANG 6M" },
  "model_info": { "nanbeige.context_length": 262144, "nanbeige.embedding_length": 3072 },
  "parameters": "temperature 0.6\ntop_p 0.95\ntop_k 20"
}
```

Models the server serves but your config does not declare are **added**, so a
newly installed Osaurus model shows up in the model list without editing any
config. This is what makes a default `model` entry resolve even when it was
never listed.

## Install

Install straight from Git. opencode clones the repo (build scripts are **not**
run) and loads the committed, self-contained bundles:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "git+ssh://git@github.com/s-daveb/opencode-osaurus-model-discovery.git#v1.10.0",
      "options": { "timeoutMs": 1500 }
    }
  ]
}
```

Or let the CLI add it for you:

```sh
opencode plugin add "git+ssh://git@github.com/s-daveb/opencode-osaurus-model-discovery.git#v1.10.0" -g
```

`#v1.10.0` is a Git tag; pin a specific release by changing it. New releases get
new tags — existing tags are never moved.

### The plugin has two halves, and both must load

This plugin ships **a server half and a TUI half**, and the transcript output
depends on both:

| Half | Entry | What it does |
|------|-------|--------------|
| Server | `dist/plugin.js` (`./server` export) | Runs discovery, the model transform, and the `/osaurus-model-*` commands. |
| TUI | `dist/tui.js` (`./tui` export) | Renders each command's report as a **shell row** in the transcript. |

**You do not install them separately.** A plugin listed in `opencode.json(c)`
that exposes a `./tui` export has its TUI component loaded by the CLI
automatically — the CLI reads the active plugin list from the connected server,
so this works against a remote server too. Adding the package once installs both
halves. (Adding it to `cli.json` as well is unnecessary and is only for
CLI-only plugins.)

If the TUI half does **not** load, the server commands still run, but their
report is published to plugin storage and nothing draws it — so you see no
output at all. If you see no output from `/osaurus-model-*`, check that the
package's `./tui` export resolves (see [Troubleshooting](#troubleshooting-the-tui-half)).

### Installing from a local checkout

For development, a local directory works, but note one opencode v2 quirk: a
**bare directory path in the `plugins` array is resolved but not loaded**, while
a **discovered** plugin directory is loaded reliably. Prefer the discovered
layout, which keeps both halves together exactly as a package does:

```text
~/.config/opencode/plugins/osaurus/
  index.ts   # export { default } from "<checkout>/dist/plugin.js"
  tui.ts     # export { default } from "<checkout>/dist/tui.js"
```

Each `tui.ts` sits beside the `index.ts` that references it; opencode
auto-discovers both from the global config directory. See
[Layout](#layout) for what to put in them.

### Migrating from a v1-era config (opencode v1)

opencode v2 replaced the plugin config format:

```diff
- "plugin": [[ "<spec>", { "timeoutMs": 1500 }]]
+ "plugins": [{ "package": "<spec>", "options": { "timeoutMs": 1500 } }]
```

The plugin implementation changed too — v2 requires the default export to be a
definition object with an `id` and a `setup` function, where v1 took a bare
function. See the
[v2 plugin migration guide](https://opencode.ai/v2/docs/build/plugins/migrate-v1/).

### Provider detection

A provider is treated as Osaurus when **any** of these hold:

- `providers.<id>.settings.osaurus === true`, or
- its `baseURL` uses a `.local` hostname (e.g. `http://myhost.local:1337/v1`), or
- its `baseURL` host is (or is a subdomain of) `agent.osaurus.ai`
  (e.g. `https://0x1234….abcd.agent.osaurus.ai/v1`), or
- its `baseURL` port is in `autoDetectPorts` (default `[1337]`).

Force it off with `settings.osaurus === false`, or use the plugin-level
`providers.include` / `providers.exclude` lists.

### Options

| Option              | Type       | Default  | Description |
|---------------------|------------|----------|-------------|
| `enabled`           | `boolean`  | `true`   | Master switch. |
| `timeoutMs`         | `number`   | `10000`  | Per-request timeout. |
| `capabilities`      | `boolean`  | `false`  | Also derive `tools` / image-input capability flags from `/show`. |
| `sampling`          | `boolean`  | `true`   | Push discovered `temperature` / `top_p` / `top_k` into each model's request `body`. |
| `preserveContext`   | `boolean`  | `false`  | Write no `limit.context` at all, leaving opencode's value in place. |
| `autoDetectVariants` | `boolean` | `true`   | Add variants (`reasoning-default`/`reasoning-off`, `reasoning-<level>`) from local MLX chat templates. See [Variants from local MLX models](#variants-from-local-mlx-models). |
| `mlxModelsDir`      | `string \| string[]` | `~/.MLXModels`, then `~/MLXModels` | MLX model folder(s) read for chat templates. Set one path, or a list to read several. |
| `providers.include` | `string[]` | —        | Only scan these provider ids. |
| `providers.exclude` | `string[]` | —        | Never scan these provider ids. |
| `showEndpoint`      | `string`   | `/show`  | Path appended to `baseURL` for the show call. |
| `modelsEndpoint`    | `string`   | `/models` | Path appended to `baseURL` to list models. |
| `autoDetectPorts`   | `number[]` | `[1337]` | Ports that mark a provider as Osaurus. (Host-name detection is built in: `.local` and `*.agent.osaurus.ai`.) |

> **`preserveContext`** — opencode gives every model a default `limit.context`
> of 200 000, which is a guess. By default the plugin replaces it with the value
> the server reports, because that is the entire point of discovery. Set
> `preserveContext: true` to leave limits entirely alone.
>
> A `limit.context` you write in an opencode config file is **always** kept,
> with or without this option. See [Compacting sooner](#compacting-sooner).

> **`sampling`** — on by default because neither side's defaults are trusted.
> A key you set yourself — `body.temperature`, `body.top_p`, or `body.top_k`,
> on the model or at provider scope — is never replaced. Turn the whole feature
> off with `"sampling": false`.

### Variants from local MLX models

MLX model folders (`~/.MLXModels/<namespace>/<model>/`) carry each model's
`chat_template.jinja`. When the template reads a thinking switch, the plugin adds
the matching variants to the served model, so you can pick thinking on or off
from opencode's variant menu:

| Template reads | Variants added | Request body |
|---|---|---|
| `enable_thinking` | `reasoning-default`, `reasoning-off` | `chat_template_kwargs.enable_thinking` `true` / `false` |
| `reasoning_effort` levels named in the template | `reasoning-low`, `reasoning-high`, … | `chat_template_kwargs.reasoning_effort` |

A model folder is matched to the served model by its lowercased folder name, so
`OsaurusAI/Raptor-0.7-4B-JANG_6M` applies to the model served as
`raptor-0.7-4b-jang_6m`. A folder needs a `config.json` to count.

To read a different folder, or several, set `mlxModelsDir` in the plugin options:

```json
{
  "plugins": [
    {
      "package": "git+ssh://git@github.com/s-daveb/opencode-osaurus-model-discovery.git#v1.10.0",
      "options": { "mlxModelsDir": ["/Volumes/models/MLX", "~/.MLXModels"] }
    }
  ]
}
```

Rules, same as the rest of discovery:

- A variant whose id you declared yourself on the model is kept exactly as you
  wrote it. Only variants discovery added are refreshed on replay.
- `autoDetectVariants: false` turns this off; the folder is then not read at all.
- The folder is re-read on `/osaurus-model-discovery`, so a newly downloaded
  model is picked up without a restart.

`enable_thinking` on/off is confirmed against a live Osaurus host: with
`enable_thinking: false` the response carries no reasoning, with `true` it does.
`reasoning_effort` is emitted the same way but has not been verified live yet.

### Compacting sooner

opencode's automatic compaction fires when a session approaches the model's
**`limit.context`**:
`estimated tokens > limit.context − max(output allowance, buffer)`. So lowering
`limit.context` makes compaction happen earlier — useful for a model that
degrades long before its advertised window.

Write the limit you want in your config; the plugin will not overwrite it:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "osaurus": {
      "models": {
        "raptor-0.6-4b-jang_6m": {
          // Real window is 1M, but quality falls off long before that.
          // opencode compacts near this value, not near 1M.
          "limit": { "context": 65536 }
        }
      }
    }
  }
}
```

`/osaurus-model-info` reports such a row as `declared in config` and does not
flag it as a mismatch against `/show`.

### Logging

opencode v2 removed the `app.log` client API that v1 plugins used, so there is
no longer a way for a plugin to write into opencode's own log. The plugin emits
structured lines to **stderr** instead:

```
message="Osaurus discovery complete" level=INFO service=osaurus-model-discovery providers=2 models=16
```

Those lines surface wherever the plugin's process output is shown — reliably
with a standalone run:

```sh
OSAURUS_DISCOVERY_LOG_LEVEL=debug opencode models --standalone --print-logs
```

They do **not** appear in `~/.local/share/opencode/log/opencode.log` when
opencode runs as a background service; only opencode's own entries do there.
Set `OSAURUS_DISCOVERY_LOG_LEVEL=debug` for verbose output (default `info`).

## Authentication

Osaurus hosts reject an unauthenticated `/models` with **401**, so a host that
cannot be reached and a host whose credential could not be found look alike
from the outside. Keys are read from opencode's auth store, which is where
opencode itself keeps them — the plugin never holds a key of its own.

Sources are tried in order, first hit wins:

1. **`OPENCODE_AUTH_CONTENT`** — inlined by opencode for RPC-invoked plugins.
2. **`~/.local/share/opencode/opencode.db`** — opencode v2's store, a SQLite
   `credential` table keyed by `integration_id`:

   ```
   id             cred_145a255c8001...
   integration_id bryyo
   label          Osaurus (Bryyo)
   value          {"type":"key","key":"osk-v1...."}
   ```

The key is looked up by the provider's config id. The `value` discriminant is
`type: "key"`; any entry carrying a `key` is accepted. The plugin reads
`opencode.db` strictly read-only.

The v1 `auth.json` and `auth.json.old` files are no longer read: opencode v2 does
not use them.

An explicit `providers.<id>.settings.apiKey` always wins. A provider stored with
a trailing slash is matched either way.

When a host answers 401 and the plugin had **no** key to send, the report says
`no credential found for provider "…"`, because that is a failure in this lookup
rather than a key the host rejected:

```
=== bryyo  http://bryyo.local:1337/v1  FAILED: no credential found for provider "bryyo" (HTTP 401 Unauthorized) ===
```

## CLI: scan offline

The bundled `osaurus-scan` CLI runs the same discovery outside opencode. It is
read-only — opencode v2 plugins contribute models through the runtime rather
than by rewriting your config, so there is no `--write` mode.

```sh
node dist/cli.js                       # table of detected limits
node dist/cli.js --json                # raw JSON
node dist/cli.js --timeout 3000        # shorter per-request timeout
node dist/cli.js --config <path>       # point at a specific config
```

Sample output:

```
=== myhost (http://myhost.local:1337/v1) ===
  nanbeige4.2-3b-jang_6m   262144  temp=0.6  top_p=0.95  top_k=20   completion,tools,thinking
  raptor-0.6-4b-jang_6m   1048576  temp=1    top_p=0.95  top_k=-1   completion,tools,thinking
```

## Session commands

Two slash commands are registered wherever the plugin loads:

- **`/osaurus-model-discovery`** — **rescans every Osaurus host**, then reports
  what it found: every host it tried, what `/models` listed, and what `/show`
  reported for each model (context, sampling parameters, capabilities). Failing
  hosts are named with the reason. Models added to or removed from a host show
  up immediately, and a successful rescan reloads the model domain so opencode
  picks up the change.
- **`/osaurus-model-info`** — what opencode actually holds after discovery:
  `limit.context`, `limit.output`, the `sampling` pushed into each model body,
  and whether each model was declared in your config or created by discovery.

Running a command sends **nothing** to the model, so it costs no tokens.
Reporting is done entirely by the plugin's own code.

```
Osaurus models in opencode — scanned 2026-10-16T09:00:00.000Z

provider  model                  limit.context  limit.output  sampling                    state
--------  ---------------------  -------------  ------------  --------------------------  ------------------
host1     ornith-1.5-9b-mxfp8    262144         32000         temp=0.6 top_p=0.95 top_k=20  declared in config
host1     raptor-0.6-4b-jang_6m  65536          32000         temp=1 top_p=0.95 top_k=-1    declared in config

2 model(s): 0 added by discovery, 2 declared in config.

Detected but not available (1):
  host1/foundation

limit.context comes from the host's /show response unless the config sets one.
limit.output is opencode's own default (32000) and is never discovered from Osaurus.
sampling holds the temperature/top_p/top_k pushed into each model body from /show.
A value already set in the config is never overwritten.
```

### How the output is rendered

The report is drawn as a **shell row** in the transcript, not as a grey
`synthetic` notice. That is deliberate: a synthetic notice is rendered as a
detached block that does not interleave with other rows, while a shell row sits
in transcript order alongside the commands around it.

This takes both plugin halves, and the split is forced by the API:

- A **server** plugin cannot post a shell row. Its `ctx.session` deliberately
  omits `shell`, and its `ctx.shell` is a hook-only domain — so a server plugin's
  only output primitive is a `synthetic` notice.
- A **TUI** plugin *can* post a shell row, via the full client's
  `session.shell()`.

So the server half runs the command and emits the rendered report over the
**plugin RPC** (`ctx.rpc.register`, then `registration.events.emit("report", …)`);
the TUI half subscribes with `context.client.rpc(…).events.on("report", …)` and
posts the report as a shell row into the session the command was invoked from.
The row's displayed command is a short, readable `cat /tmp/opencode/osaurus-report.txt`.
The TUI writes the report text to that scratch file just before posting the row,
so the table's newlines and quotes never sit on the command line. The file is
overwritten on every report; each row's output is frozen into the transcript at
execution time, so later overwrites cannot alter already-rendered rows. If the
file cannot be written, the TUI falls back to carrying the text as base64 on the
command line (`echo <base64> | base64 -d`), so the report still renders.

The event carries the target session and a monotonic per-session sequence, so two
TUI instances on the same session cannot both write a duplicate row. RPC event
subscriptions are live-only: a TUI that opens later misses past reports, and a
report emitted while no TUI has the session open is dropped there.

Two details worth knowing:

- **`limit.output` is never discovered.** Osaurus does not report one, so the
  value is opencode's own default, applied when `editor.update` materialises a
  model. The report says so rather than implying it came from the host.
- **"Detected but not available"** lists models the host serves that opencode
  does not expose — typically because a `disabled` flag in your config hides
  them. opencode omits disabled models from its list entirely rather than
  reporting them with a flag.

A model whose effective `limit.context` differs from the value discovery
applied is flagged `MISMATCH`, which is the row worth watching if you change a
host's models. A limit you wrote yourself is not drift and is never flagged.

`/osaurus-model-info` reports what opencode holds at the moment you run it. It
does not rescan on its own — run `/osaurus-model-discovery` first if you have
changed models on a host.

The rescan is opt-in per invocation, so it costs one `/models` plus one `/show`
per model per host, once, when you ask for it. If the provider inventory cannot
be read, the previous scan is kept and reported under a warning rather than
being blanked.

### Troubleshooting the TUI half

If `/osaurus-model-*` runs but shows nothing, the TUI half is not loaded. Check
in this order:

1. **The `./tui` export resolves.** `dist/tui.js` must exist and be committed —
   it is the TUI half. A package built without it has only a server entry.
2. **The CLI reconciled it.** In `~/.local/share/opencode/log/opencode.log`,
   filter `role=cli` and look for `plugin reconciliation completed`; the plugin
   count should include this plugin.
3. **No setup error.** Filter for `plugin operation failed` or an unhandled
   error naming `osaurus-model-discovery.tui` — a broken subscription or an
   unexpected context surfaces there.

> **Earlier v1.8.0 installs.** `v1.8.0` bridged the two halves with plugin
> storage and produced no visible output: the server's `ctx.storage` and the
> TUI's `storage.store` look like one store but are not — the server writes a
> database `kv` table, the TUI writes JSON files under `<data>/tui/`. `v1.8.1`
> replaced the channel with the plugin RPC. If you pin `#v1.8.0`, the commands
> run but print nothing; upgrade instead.

## How it works

Discovery is a single **model transform**:

```ts
await ctx.model.transform((editor) => {
  for (const [providerID, perModel] of patches) {
    for (const [modelID, patch] of perModel) {
      editor.update(providerID, modelID, (model) => {
        model.limit.context = patch.context
      })
    }
  }
})
```

The model domain's `update` materialises a model that does not exist yet, as
long as its provider is available — that is how undeclared models get added
without the plugin constructing a whole `Model.Info`. It is also the documented
destination for the v1 `config` and `provider` hooks.

Because transforms must stay synchronous and replayable, all the network work
happens in `setup` and the results are captured in a closure. The first pass
already carries them, so nothing is ever reloaded.

Semantics:

- **`limit.context` is refreshed** from the server for every model that reports
  one, unless the config already sets it. See `preserveContext` above.
- **Sampling parameters are written into each model's request `body`** when
  `sampling` is on (the default); keys you configured yourself are skipped.
- **Every discovered model is materialised**, including ones whose `/show`
  returned nothing — those keep opencode's own default.
- **Variants from local MLX chat templates are added** by id, and a variant you
  declared with the same id keeps its body. See
  [Variants from local MLX models](#variants-from-local-mlx-models).
- **Everything else opencode already resolved is preserved** — variants you did
  not name locally, cost, status, `enabled`, and anything the config declared
  explicitly.
- Capability flags are only touched when `capabilities: true`.

## Programmatic use

```ts
import { scanModels, parseParameters } from "opencode-osaurus-model-discovery"

const infos = await scanModels("http://myhost.local:1337/v1", apiKey)
for (const info of infos) {
  console.log(info.id, info.context, info.params.temperature)
}
```

## Development

```sh
npm install
npm run typecheck   # tsc --noEmit, covers src/ and test/
npm test            # bun test, spins up a fake Osaurus host
npm run compile     # tsc + bun build -> dist/plugin.js and dist/tui.js
```

`compile` produces **two** bundles:

- `dist/plugin.js` — the server half (single file, no runtime deps).
- `dist/tui.js` — the TUI half, with `@opencode/plugin/tui/plugin` left external
  so opencode resolves its own copy at load time.

> **Why `dist/plugin.js` and not the project root?** opencode imports the
> referenced module and validates its default export. The package root resolves
> to `dist/index.js`, which also exports the library surface; `dist/plugin.js` is
> a single bundled file whose only export is the plugin definition. The package
> declares `"./server"` → `dist/plugin.js` and `"./tui"` → `dist/tui.js`, so
> installing by package name or Git loads both halves.
>
> **Why no `build`/`prepare` script?** When opencode installs a plugin from Git,
> its installer runs a dependency "prepare" step for packages that declare a
> `build`, `prepare`, or similar lifecycle script. The committed bundles mean no
> build is needed at install time, so the build task is intentionally named
> `compile` to skip that step. Rebuild only for local development.

> **The TUI bundle and `solid-js`.** `@opencode/plugin/tui` re-exports from
> `solid.js`, and importing the package root drags in `solid-js`, which is only
> needed when a plugin renders JSX. This plugin renders no JSX, so the TUI entry
> imports the deep path `@opencode/plugin/tui/plugin` (just `define`, an identity
> function) and marks it external. That keeps `dist/tui.js` free of a
> `solid-js` dependency.

## Layout

```
src/
  index.ts    Public exports
  channel.ts  Server -> TUI report channel: storage key + payload contract
  plugin.ts   OpenCode v2 server plugin entry (id + setup, model transform)
  tui.ts      OpenCode v2 TUI plugin entry: renders reports as shell rows
  enhance.ts  Orchestrates scanning across providers
  osaurus.ts  /models + /show client and /show parsing
  merge.ts    What discovery wants to write onto a model
  report.ts   Renders the two session-command reports
  userconfig.ts  Reads user-written limit.context values from the config files
  auth.ts     Reads opencode's auth store: OPENCODE_AUTH_CONTENT, the SQLite
              credential table
   mlx.ts      Reads local MLX model folders for chat-template variants
  config.ts   Options parsing + provider detection
  jsonc.ts    Tolerant JSONC parser (comments, trailing commas)
  logger.ts   Structured console logger
  cli.ts      Standalone read-only scanner
test/
  plugin.test.ts  Drives the plugin through the v2 model transform lifecycle
  mlx.test.ts     Chat-template variant detection and merge rules
  auth.test.ts    Credential lookup against an opencode-shaped SQLite store
```

## License

MIT © 2026 s-daveb. See [LICENSE](./LICENSE).
