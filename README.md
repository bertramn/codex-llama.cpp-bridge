# codex-llama.cpp-bridge

Run OpenAI Codex against llama.cpp's native Responses endpoint.

Codex sends model requests through the bridge to llama.cpp and executes tools in its own session. See [DESIGN.md](DESIGN.md) for the protocol contract and contributor checks.

## Requirements

- Node.js 22 or newer.
- OpenAI Codex CLI.
- A llama.cpp server whose native `/v1/responses` endpoint supports ordinary function tools.

The bridge accepts standard named function choices and sends llama.cpp only the selected function with `tool_choice: "required"`.
See the [named function smoke test](MANUAL_TEST_PROMPTS.md#named-function-choice-with-live-llamacpp).

## Local Inference

Install the bridge and generate the llama.cpp setup in an empty directory.

```sh
pnpm add --global codex-llama.cpp-bridge
mkdir codex-llama.cpp
cd codex-llama.cpp
codex-llama.cpp-bridge --init
```

If your installed version generates older files, copy the templates from [examples/llama.cpp](examples/llama.cpp). The generated `codex.config.toml` is named `llama-cpp.config.toml` in that folder.

Start llama.cpp in its own terminal. The [model preset](examples/llama.cpp/models.ini) starts Qwen4 at 200,192 context tokens. Gemma 4 E2B and 12B load on demand at 90,112 and 200,192 tokens respectively. The router keeps one model loaded at a time.

```sh
llama serve --host 127.0.0.1 --port 5656 --models-max 1 --models-preset ./models.ini
```

From another terminal, check which models the router offers.

```sh
curl --fail --silent --show-error http://127.0.0.1:5656/v1/models
```

The [Codex model catalog](examples/llama.cpp/models.json) uses the same IDs and context sizes. For an offline server, pull each model into its cache before selecting it. [llama.cpp router documentation](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md#using-multiple-models)

## Bridge Setup

The generated `bridge.config.json` has the settings below. The `webSearchTool` entry routes Codex’s built-in search to Exa.

```json
{
  "listen": {
    "host": "127.0.0.1",
    "port": 10901
  },
  "upstream": "http://127.0.0.1:5656/v1",
  "webSearchTool": {
    "namespace": "mcp__exa",
    "tool": "web_search_exa"
  }
}
```

If your llama.cpp server already runs on another address, use its `/v1` base URL as `upstream`. Codex still connects to the bridge on port `10901`.

Start the bridge and leave it running:

```sh
codex-llama.cpp-bridge ./bridge.config.json
```

If you built from source, run `node dist/cli.mjs` from the checkout and pass the path to your `bridge.config.json`.

Verify it from another terminal:

```sh
curl --fail http://127.0.0.1:10901/health
```

## Codex Profile

Install the generated profile and catalog into Codex home.

```sh
codex_config_dir="${CODEX_HOME:-$HOME/.codex}"
mkdir -p "$codex_config_dir/local-inference/llama.cpp"
cp -i codex.config.toml "$codex_config_dir/llama-cpp.config.toml"
cp -i models.json "$codex_config_dir/local-inference/llama.cpp/"
```

The profile loads the backend’s model catalog and defaults to Qwen4.

```toml
model = "ggml-org/Qwen4-35B-A3B-GGUF:Q8_0"
model_reasoning_effort = "low"
model_provider = "llama_cpp_bridge"
model_catalog_json = "local-inference/llama.cpp/models.json"
web_search = "live"

[model_providers.llama_cpp_bridge]
name = "llama.cpp through codex-llama.cpp-bridge"
base_url = "http://127.0.0.1:10901/v1"
wire_api = "responses"
requires_openai_auth = false

[mcp_servers.exa]
url = "https://mcp.exa.ai/mcp"
required = true
```

Start Codex with the profile. To switch models, use `/model` or pass a model ID with `--model`. Add any new model to both the router preset and the catalog.

Qwen4 offers `low`, `high`, and `xhigh` reasoning. Select `none` to turn thinking off.

```sh
codex --profile llama-cpp
```

This profile uses Exa for live web search. See [Web Search](#web-search) to verify a search or switch providers. [Codex profile configuration](https://learn.chatgpt.com/docs/config-file/config-basic#configuration-precedence)

### Responses Lite Opt-In

Use a separate profile and model catalog to enable incremental tool declarations with Codex CLI `0.177.3`.

1. In the selected model entry, set `use_responses_lite` to `true`, `tool_mode` to `"direct"`, and `supports_search_tool` to `false`.
2. In the profile, point `model_catalog_json` at that catalog. Set `features.incremental_tools = true` and `web_search = "disabled"`.
3. Configure your direct MCP tools and start a fresh Codex session.

The bridge reads `additional_tools` declarations and Codex’s default tool notices from the full request history.
A namespace description notice can supply instructions for a later declaration without making any tools callable.
See the [request contract](DESIGN.md#additional-tools) and [live smoke test](MANUAL_TEST_PROMPTS.md#additional-tools-with-live-llamacpp).

#### Tool Discovery

To also enable discovery for deferred MCP tools, set `supports_search_tool` to `true` in the model entry and add
`features.tool_registry.turn_metadata_includes_tool_info = true` to the profile. Keep `web_search = "disabled"` and start a
fresh Codex session. Codex searches its registry, approves calls, and executes discovered tools.

The bridge needs the current Codex inventory and retained search history to expose discovered tools to llama.cpp. If local
compaction drops a search result, Codex can rediscover the tool on a later turn. See the [discovery protocol](DESIGN.md#tool-search)
and [live smoke test](MANUAL_TEST_PROMPTS.md#tool-search-with-live-llamacpp).

## Ollama

The [Ollama example](examples/ollama/README.md) has its own Codex profile and model catalog. It connects directly to Ollama on port 11434, defaults to Gemma 4 31B MLX, and makes Exa available as an MCP tool.

## Web Search

**With an OpenAI-hosted model**, Codex gets OpenAI’s built-in web search out of the box. It defaults to cached results, or live search in full-access mode. Set `web_search = "live"` to request live search explicitly. [Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)

**With local llama.cpp inference**, choose an MCP search provider such as Exa or DuckDuckGo. The provider receives the search query. OpenAI-hosted search is unavailable on this route, including with `web_search = "live"`.

**Use built-in search for everyday searches.** The [Codex profile](#codex-profile) enables `web_search = "live"` and the [bridge config](#bridge-setup) routes it to Exa. You can ask Codex to search the same way with an OpenAI-hosted model or a local model. Each bridge configuration maps built-in search to one MCP tool.

**Call an MCP tool directly when you want a specific provider or tool.** For example, you can ask Codex to use Exa’s advanced search or choose between Exa and DuckDuckGo in the same session. If you only want direct calls, set `web_search = "disabled"` and omit the bridge mapping.

### Exa

Exa runs search on its hosted MCP server. Add this table to the Codex profile.

```toml
[mcp_servers.exa]
url = "https://mcp.exa.ai/mcp"
```

To route built-in search through the bridge, merge this property into the active bridge JSON and restart the bridge.

```json
{
  "webSearchTool": {
    "namespace": "mcp__exa",
    "tool": "web_search_exa"
  }
}
```

Start Codex with the profile and ask it to find the official llama.cpp repository. Check that the tool call is `web_search_exa`. [Exa MCP setup](https://github.com/exa-labs/exa-mcp-server#installation)

### DuckDuckGo

Codex starts the DuckDuckGo MCP server locally, and the server sends search queries to DuckDuckGo. Install Python 3.10 or newer, make `uvx` available on Codex’s `PATH`, and add this table to the Codex profile.

```toml
[mcp_servers.ddg-search]
command = "uvx"
args = ["--with", "duckduckgo-mcp-server[browser]", "duckduckgo-mcp-server"]
startup_timeout_sec = 60
tool_timeout_sec = 60
```

To route built-in search through the bridge, merge this property into the active bridge JSON and restart the bridge.

```json
{
  "webSearchTool": {
    "namespace": "mcp__ddg_search",
    "tool": "search"
  }
}
```

Start Codex with the profile and ask it to find the official llama.cpp repository. Check that the tool call goes to `ddg-search`. [Complete Codex profile](examples/duckduckgo/llama-ddg.config.toml) · [Complete bridge config](examples/duckduckgo/bridge.config.json)

## Deployment and Multiple Models

The bridge can run as a host service, as a sidecar, or in the same container as Codex.

On macOS, use the Homebrew services below to start at login. For startup before login, use the [launchd boot-time setup](examples/llama.cpp/README.md#start-at-boot-on-macos).

### Run the bridge with Homebrew Services

The [Homebrew formula](Formula/codex-llama-cpp-bridge.rb) installs the published bridge release. Once the formula is in the fork's default branch, tap the fork and install it.

```sh
brew tap bertramn/codex-bridge https://github.com/bertramn/codex-llama.cpp-bridge.git
brew install bertramn/codex-bridge/codex-llama-cpp-bridge
```

The service reads `$(brew --prefix)/etc/codex-llama-cpp-bridge/bridge.config.json`. It defaults to bridge port `10901` and llama.cpp port `5656`. Edit this file for your own upstream or MCP search mapping. Homebrew preserves edited configuration on upgrades.

Stop any bridge already using port `10901`, then register the service to start at login.

```sh
brew services start codex-llama-cpp-bridge
brew services info codex-llama-cpp-bridge
curl --fail --silent --show-error http://127.0.0.1:10901/v1/models
```

Service logs are under `$(brew --prefix)/var/log/codex-llama-cpp-bridge/`. The bridge service expects a separately running llama.cpp server.

### Run llama.cpp with Homebrew Services

The [llama-cpp formula](Formula/llama-cpp.rb) uses Homebrew's `llama.cpp` package and registers a macOS job named `llama.cpp`. Install it from the same tap.

```sh
brew install bertramn/codex-bridge/llama-cpp
```

The service listens on `127.0.0.1:5656`, preloads Qwen4 Q8_0, and keeps at most one model loaded. Its preset is `$(brew --prefix)/etc/llama.cpp/models.ini`. Homebrew preserves edits to that file on upgrades. The service uses the account's default llama.cpp cache. For an existing cache at a custom location, set `LLAMA_CACHE` to its absolute path in `~/.homebrew/services/llama-cpp.env`. Add `LLAMA_ARG_OFFLINE=1` there to require cached files and prevent downloads. [Homebrew service environment](https://docs.brew.sh/Manpage#services-subcommand)

Stop any previous `llama.cpp` service or foreground server on port `5656` before starting the formula's service.

```sh
brew services start llama-cpp
brew services info llama-cpp
curl --fail --silent --show-error http://127.0.0.1:5656/v1/models
```

Service logs are under `$(brew --prefix)/var/log/llama.cpp/`.

### Serve multiple models with llama.cpp

Use llama.cpp router mode to serve multiple models at one address. The model names in the llama.cpp documentation illustrate its configuration. Your router can serve the models in its cache, a local GGUF directory, or a preset file. Each model you use with Codex must meet the [llama.cpp requirements](DESIGN.md#llamacpp-requirements), including function calling through `/v1/responses`.

Start the router on the address in `bridge.config.json`. If a single-model server already uses that address, stop it first. Leave out `-m` and `-hf` from the router command.

```sh
llama-server --host 127.0.0.1 --port 5656 --models-max 1
```

This command discovers cached models. Add `--models-dir /path/to/gguf-models` to also discover models in a local directory. Put each sharded model in its own subdirectory with all its shards. See [llama.cpp router mode](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md#using-multiple-models) for the directory layout.

For stable IDs or per-model settings, save a file such as `models.ini`. Replace the paths with the GGUF files on the server. For a sharded model, use the path to its first shard.

```ini
version = 1

[coding-small]
model = /path/to/small-model.gguf
ctx-size = 8192

[coding-large]
model = /path/to/large-model.gguf
ctx-size = 32768
```

Start the router with the preset file.

```sh
llama-server --host 127.0.0.1 --port 5656 --models-max 1 --models-preset ./models.ini
```

The router loads the requested model on demand. With `--models-max 1`, it keeps one model loaded at a time, so the first request after a switch waits for the new model to load.

List the model IDs through the bridge and use one as the profile's `model` value or pass it with `--model` when starting Codex. The preset above exposes `coding-small` and `coding-large`. Both use the same Codex provider and bridge configuration.

```sh
curl --fail --silent --show-error http://127.0.0.1:10901/v1/models | jq -r '.data[].id'
codex --profile llama-cpp --model coding-small
```

The listing confirms discovery. To verify a model for Codex, start a session with it and run a prompt that calls a tool and uses its result.

## Advanced Configuration

Start the package with `codex-llama.cpp-bridge` or its `clb` alias. Pass the config path or set `CODEX_LLAMA_CPP_BRIDGE_CONFIG`. Use `--help` for CLI options.

| Setting               | What it controls                                                                                                      |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `listen`              | The address Codex connects to. Defaults to `127.0.0.1:10901`.                                                         |
| `upstream`            | The llama.cpp base URL ending in `/v1`. Defaults to `http://127.0.0.1:5656/v1`.                                       |
| `maxRequestBodyBytes` | Maximum buffered request body for Responses and MCP. Defaults to 16 MiB. Larger requests receive HTTP 413.            |
| `mcpProxy`            | Optional relay base URL. The bridge forwards `/mcp/<server>` to `<mcpProxy>/<server>/mcp`.                            |
| `excludedMcpTools`    | MCP tools to hide from the model, grouped by namespace. See the [exclusion example](DESIGN.md#architecture-contract). |
| `webSearchTool`       | MCP tool that handles Codex’s built-in search. See [Web Search](#web-search).                                         |

`upstream` and `mcpProxy` accept an HTTP(S) URL string or an object with `baseUrl`. Use URLs without embedded credentials, query strings, or fragments. The bridge rejects invalid settings at startup.

`GET /health` reports the adapter protocol, whether the MCP relay is enabled, and the active upstream, MCP relay, request-size,
tool-exclusion, and web-search mapping configuration.

Manual smoke-test prompts live in [`MANUAL_TEST_PROMPTS.md`](./MANUAL_TEST_PROMPTS.md).

## License

[MIT License](LICENSE).

Copyright (c) 2026 Marat Abdullin.
