# Bridge Design

See [README.md](README.md) to install, configure, and use the bridge.

## Architecture Contract

The bridge is intentionally the only place that knows about Codex-specific Responses extensions. Upstream llama.cpp remains a normal native Responses server.

Codex talks to the bridge:

```text
Codex /v1/responses
  -> codex-llama.cpp-bridge
  -> llama.cpp /v1/responses
```

Tool handling:

| Codex Responses tool                   | Bridge behavior                                                                                       | llama.cpp requirement      |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------- |
| `custom` / `apply_patch`               | Convert to a function with an `input` string and map model calls back to `custom_tool_call` for Codex | Responses function calling |
| `namespace` with function/custom tools | Flatten names, then restore the original namespace, name, and function/custom call shape for Codex    | Responses function calling |
| `web_search` / `web_search_preview`    | Select the configured `webSearchTool` MCP function; Codex executes it                                 | Responses function calling |

`excludedMcpTools` removes selected MCP tools from both namespaced and already-flattened function declarations. The bridge still leaves MCP execution to Codex; filtering only prevents the model from choosing excluded options. Tool names in exclusions can be nested MCP names such as `take_screenshot` or flattened names such as `mcp__chrome_devtools__take_screenshot`:

```json
{
  "excludedMcpTools": [{ "namespace": "mcp__chrome_devtools", "tools": ["screenshot", "take_screenshot"] }]
}
```

Tool names are sanitized only for the upstream llama.cpp request and restored before calls return to Codex. If two client tools would
collapse to the same sanitized name, or Codex sends an unsupported Responses tool type, the bridge returns HTTP 400 rather than routing
the call ambiguously. Forced choices and `tool_choice.allowed_tools` entries receive the same name/type translation as tool definitions.
Selectors that reference unavailable or excluded tools receive HTTP 400 before contacting upstream; the bridge does not silently relax
the caller's tool restrictions.
History items with an explicit `namespace` contain the original tool name, even when that name itself begins with the namespace.
This also applies to namespaced custom tools: the bridge preserves their grammar and namespace through streaming/non-streaming
responses, forced/allowed choices, and follow-up history.

Tool declarations must be objects. Function, custom, and namespace tools require a non-empty string `name`; an omitted `type`
remains shorthand for `function`. Namespace `tools` must be an array of function/custom declarations. Malformed entries and unsupported
nested tool types receive HTTP 400 before any upstream request or streaming headers are sent.
Tool descriptions, schemas, strictness, and custom-format fields are checked for valid JSON field types. Selectors must match the
original tool identity and function/custom type, not another tool's sanitized alias.

The bridge forwards native reasoning deltas as they arrive. It buffers custom-tool arguments until it can restore the completed call to Codex’s `custom_tool_call` shape.

Streaming preserves message content and authoritative completion events. When llama.cpp interleaves a tool with an unfinished message,
the bridge buffers those events until the message finishes, then delivers its complete lifecycle before starting the tool for Codex.
The bridge preserves explicit message phases and infers missing phases consistently, including when Qwen omits them. It retains interleaved text until the actual completion events arrive so Codex can restore `Working...` after commentary.
The first `response.completed`, `response.failed`, or `response.incomplete` ends the response and releases the upstream connection;
trailing data cannot change that outcome. A stream that ends without a terminal event produces `response.failed`.

Client disconnects abort active streaming and non-streaming llama.cpp generation
and MCP relay processes so abandoned turns do not retain model or process capacity. Rejected or malformed upstream streams are also aborted.

The optional MCP relay forwards end-to-end headers, including MCP session identifiers, but removes hop-by-hop headers and fields
named by `Connection` in both directions. Multiple `Set-Cookie` headers remain separate.

## llama.cpp Requirements

The upstream llama.cpp server and model must support:

1. `/v1/responses` with ordinary `function` tools.
2. Function-call output items in the native Responses shape.
3. Follow-up `function_call` and `function_call_output` input items.
4. The model/template combination can emit valid function calls for forced tool prompts.

Raw llama.cpp does not need to support Codex's `custom`, `namespace`, or `web_search` tool definitions. The bridge converts custom and
namespace tools and resolves configured web-search mappings while preserving native Responses reasoning, usage, and metadata.

## Source Layout

- [src/bridge.ts](src/bridge.ts) validates tools, maps names, and translates requests and responses.
- [src/server.ts](src/server.ts) handles HTTP routes, SSE ordering and cancellation, and the optional MCP relay.
- [src/cli.ts](src/cli.ts) starts the bridge and generates example configs.

## Development

```sh
pnpm install --frozen-lockfile
pnpm run ci
```

The package is TypeScript-first, built with tsdown, tested with Vitest coverage, formatted with Prettier, and linted with ESLint.
Coverage thresholds are enforced per source file: 94% statements, 80% branches, 100% functions, and 95% lines.

`pnpm test:e2e` builds the package and runs the real Codex CLI against the built bridge, a local synthetic Responses server, and a local
MCP search fixture. It covers multiple assistant messages, actual `apply_patch` file creation and history replay, MCP searches through
the relay, missing search mappings, and upstream stream cleanup. It also runs in `pnpm run ci`.

The E2E suite uses isolated temporary homes/workspaces and an explicit offline model catalog advertising custom-tool support.
It requires no API keys or live model/search services and does not measure llama.cpp model quality.

Codex is pinned as a development dependency, not a runtime dependency. Installation and version queries honor the registry configured
in `.npmrc`. To update it, inspect `pnpm view @openai/codex versions --json`, choose the newest cross-platform stable release, then run
`pnpm add -D -E @openai/codex@<version>` and CI. Do not blindly use `latest` if the configured registry resolves that tag to a
platform-specific build or prerelease.

Inspect exactly what will be published:

```sh
pnpm pack --dry-run
```

Publish the current version to the public npm registry:

```sh
pnpm run publish:npm
```

The publish script runs the complete CI check through `prepublishOnly`, and `prepack` rebuilds `dist`.
