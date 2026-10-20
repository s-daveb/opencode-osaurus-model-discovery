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
run) and loads the committed, self-contained bundle `dist/plugin.js`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "git+ssh://git@github.com/s-daveb/opencode-osaurus-model-discovery.git#v1.7.0",
      "options": { "timeoutMs": 1500 }
    }
  ]
}
```

Or let the CLI add it for you:

```sh
opencode plugin add "git+ssh://git@github.com/s-daveb/opencode-osaurus-model-discovery.git#v1.7.0" -g
```

`#v1.7.0` is a Git tag; pin a specific release by changing it. New releases get
new tags — existing tags are never moved.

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
| `providers.include` | `string[]` | —        | Only scan these provider ids. |
| `providers.exclude` | `string[]` | —        | Never scan these provider ids. |
| `showEndpoint`      | `string`   | `/show`  | Path appended to `baseURL` for the show call. |
| `modelsEndpoint`    | `string`   | `/models` | Path appended to `baseURL` to list models. |
| `autoDetectPorts`   | `number[]` | `[1337]` | Ports that mark a provider as Osaurus. |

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
2. **`~/.local/share/opencode/opencode.db`** — opencode v2's current store, a
   SQLite `credential` table keyed by `integration_id`:

   ```
   id             cred_145a255c8001...
   integration_id bryyo
   label          Osaurus (Bryyo)
   value          {"type":"key","key":"osk-v1...."}
   ```

3. **`~/.local/share/opencode/auth.json`** — the v1 store:

   ```json
   {
     "myhost":     { "type": "api", "key": "osk-v1...." },
     "otherhost":  { "type": "api", "key": "osk-v1...." }
   }
   ```

4. **`~/.local/share/opencode/auth.json.old`** — left behind when v2 migrated
   to SQLite.

The key is looked up by the provider's config id. Note that the stores disagree
on the discriminant — the JSON writes `type: "api"`, SQLite writes
`type: "key"` — so both are accepted; matching on `"api"` alone reads nothing
from the current store and reproduces the 401.

`auth.json.old` is worth knowing about because opencode leaves it behind during
the migration rather than deleting it, so the keys are usually still there.

An explicit `providers.<id>.settings.apiKey` always wins, as does the older
`{ "provider": { … } }` nesting written by opencode v1. A provider stored with a
trailing slash is matched either way.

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

Two slash commands are registered wherever the plugin loads. Both post their
output as a **synthetic session message** with `resume: false`, which lands the
report in the chat and starts no model turn — nothing is sent to the model, so
these cost no tokens. Reporting is done entirely by the plugin's own code.

- **`/osaurus-model-discovery`** — **rescans every Osaurus host**, then reports
  what it found: every host it tried, what `/models` listed, and what `/show`
  reported for each model (context, sampling parameters, capabilities). Failing
  hosts are named with the reason. Models added to or removed from a host show
  up immediately, and a successful rescan reloads the model domain so opencode
  picks up the change.
- **`/osaurus-model-info`** — what opencode actually holds after discovery:
  `limit.context`, `limit.output`, the `sampling` pushed into each model body,
  and whether each model was declared in your config or created by discovery.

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

Tables are emitted inside fenced blocks so the columns line up in the chat
instead of rendering ragged in proportional text.

`resume: false` is load-bearing here. `POST /session/{id}/synthetic` "schedules
execution unless `resume` is false" — synthetic input is not a passive
transcript write, so posting it without that flag lets the model answer a report
it had no part in producing.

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
- **Everything opencode already resolved is preserved** — variants, cost,
  status, `enabled`, and anything the config declared explicitly.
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
npm run compile     # tsc + bun build -> single-file dist/plugin.js
```

> **Why `dist/plugin.js` and not the project root?** opencode imports the
> referenced module and validates its default export. The package root resolves
> to `dist/index.js`, which also exports the library surface; `dist/plugin.js` is
> a single bundled file whose only export is the plugin definition. The package
> declares an `"./server"` export pointing at `dist/plugin.js`, so installing by
> package name or Git works too.
>
> **Why no `build`/`prepare` script?** When opencode installs a plugin from Git,
> its installer runs a dependency "prepare" step for packages that declare a
> `build`, `prepare`, or similar lifecycle script. The committed bundle means no
> build is needed at install time, so the build task is intentionally named
> `compile` to skip that step. Rebuild only for local development.

## Layout

```
src/
  index.ts    Public exports
  plugin.ts   OpenCode v2 plugin entry (id + setup, model transform)
  enhance.ts  Orchestrates scanning across providers
  osaurus.ts  /models + /show client and /show parsing
  merge.ts    What discovery wants to write onto a model
  report.ts   Renders the two session-command reports
  userconfig.ts  Reads user-written limit.context values from the config files
  auth.ts     Reads opencode's auth store: OPENCODE_AUTH_CONTENT, the SQLite
              credential table, auth.json, then auth.json.old
  config.ts   Options parsing + provider detection
  jsonc.ts    Tolerant JSONC parser (comments, trailing commas)
  logger.ts   Structured console logger
  cli.ts      Standalone read-only scanner
test/
  plugin.test.ts  Drives the plugin through the v2 model transform lifecycle
```

## License

MIT © 2026 s-daveb. See [LICENSE](./LICENSE).
