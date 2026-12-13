# Bridge Design

## Architecture Contract

Codex sends `/v1/responses` to the bridge, which calls the same endpoint on llama.cpp. Codex owns tool discovery,
approval, and execution. The bridge translates requests and responses. llama.cpp runs inference. See the [README](README.md) for setup.

<!-- prettier-ignore -->
| Codex tool | Bridge translation |
| --- | --- |
| `custom`, including `apply_patch` | Function with an `input` string upstream. Restore `custom_tool_call` on return. |
| `namespace` | Flatten function and custom names upstream. Restore the namespace, original member name, and call type. |
| `web_search` / `web_search_preview` | Use the configured `webSearchTool` MCP function. Codex executes it. |
| Client `tool_search` | Expose a native function. Restore the client search call so Codex can run it. See [Tool Search](#tool-search). |

### Tools and History

- **Validate.** Declarations must be objects. Function, custom, and namespace declarations require a non-empty string `name`.
  An omitted `type` means `function`. Namespace `tools` must be an array of function or custom declarations. Validate the types of
  descriptions, schemas, strictness, and custom format fields. Invalid or unsupported declarations receive HTTP 400 before
  upstream contact or SSE headers.
- **Preserve identity.** Use the original namespace, name, and type for matching. Sanitize aliases only for llama.cpp.
  Return HTTP 400 for collisions across callable aliases and, when rebuilding tools, aliases from replayed calls. An explicit
  `namespace` means the name is already the original member name, even if it starts with that namespace. Preserve schemas,
  strictness, custom grammar, input order, item IDs, `call_id`, arguments, and results. Retained calls can replay after withdrawal.
- **Restrict.** Apply `excludedMcpTools` to namespaced and already-flattened MCP declarations. Accept either member or flattened
  names in the configuration. Resolve selectors by original identity and type, including the hosted-search mapping.
  Unavailable, excluded, or mismatched selectors receive HTTP 400.

```json
{
  "excludedMcpTools": [{ "namespace": "mcp__chrome_devtools", "tools": ["screenshot", "take_screenshot"] }]
}
```

For a forced choice, send only the resolved function with `tool_choice: "required"` on ordinary requests and requests
that rebuild tools from history. When rebuilding tools, lower `allowed_tools` to its exact subset and mode. Mode `none`
permits no calls. For forced choices and rebuilt tool lists, reject
`extra_params.tools` and `extra_params.tool_choice`. Check new calls against the restricted list before emitting them.
Invalid upstream calls return HTTP 502 for JSON or `response.failed` and an upstream abort for SSE.
[Issue #3](https://github.com/bertramn/codex-llama.cpp-bridge/issues/3)
· [Selector parser](https://github.com/ggml-org/llama.cpp/blob/1579b0254/common/chat.cpp#L339-L384)
· [Override order](https://github.com/ggml-org/llama.cpp/blob/1579b0254/tools/server/server-chat.cpp#L342-L349).

### Streaming and Relay

- Forward native reasoning deltas. Buffer custom arguments until the call can be restored. Preserve interleaved text and
  actual message completion events. Deliver the complete assistant message lifecycle to Codex before releasing interleaved
  tool events. Preserve explicit phases and infer missing ones, including Qwen omissions, so Codex can restore its working
  indicator after commentary.
- The first `response.completed`, `response.failed`, or `response.incomplete` ends the stream and releases upstream.
  A missing terminal produces `response.failed`. Rejected or malformed streams abort upstream. Client disconnects cancel
  streaming and non-streaming generation and MCP relay processes.
- The optional relay passes end-to-end headers, including MCP session IDs, strips hop-by-hop and `Connection`-named headers
  in both directions, and keeps `Set-Cookie` headers separate.

## llama.cpp Requirements

The server and model must support native Responses function declarations, call items, and follow-up
`function_call` / `function_call_output` history. The model and template must emit valid calls for forced choices.
The bridge preserves native reasoning, usage, and metadata alongside its tool translations.

## Additional Tools

Rebuild one function list from top-level declarations and ordered Codex 0.177.3 history. An `additional_tools` envelope
requires `role: "developer"`, a `tools` array, and a string `id` if present. An empty array adds zero tools. If the request
has an envelope or recognized notice, reject non-null `previous_response_id`. Other requests use the ordinary path.
Match notices before sanitizing names.
[Issue #2](https://github.com/bertramn/codex-llama.cpp-bridge/issues/2)
· [Codex request builder](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/client.rs#L1299-L1355).

<!-- prettier-ignore -->
| Change in history | Effect on ordinary declarations |
| --- | --- |
| Function or custom declaration | Missing or false `defer_loading` makes it callable. True defers it, including an active tool. Other values receive HTTP 400. |
| Repeated declaration | Compare with defaults and ignore object key order. Compare deferral and namespace descriptions separately. Latest envelope wins. Reject conflicting duplicates in one envelope, conflicting active top-level and envelope definitions, or type changes across declarations or replay, even after withdrawal. |
| Withdrawal | Match pinned headings in a developer message with one `input_text` part. Accept a namespace or tool section, or both in that order with a blank line between them. Each `- ` entry names a namespace, standalone tool, or `namespace.member`. Ignore unknown names. Reject malformed entries and ambiguous matches. |
| Namespace description | Apply pinned update and clear notices per developer `input_text` part, including multipart messages. Process descriptions in history order under the original namespace name. |

A description notice can set or clear the description before the first member is declared or after the whole namespace
is withdrawn. Notices leave tool availability unchanged. When a later declaration omits the namespace description, its
members inherit the stored description. An explicit description replaces it, and an empty description clears it.
A whole-namespace withdrawal clears any description recorded before it, including one set while no member was active.
The current description applies to all active members.
[Issue #5](https://github.com/bertramn/codex-llama.cpp-bridge/issues/5).

Consume the envelopes and preserve the remaining history, including notices and changes to tools inside `functions.exec`.
Apply [tool restrictions](#tools-and-history) and send `tools: []` when translation leaves the list empty. Tool lists and name maps
live for one request. Retries, restarts, and compaction use the supplied history. Mixed declarations are additive.
A complete replacement via top-level declarations needs a fresh context window.
[Notice formats](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/prompts/src/model_messages/incremental_tools.rs#L32-L59)
· [Withdrawal fixture](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/tests/suite/snapshots/all__suite__scenarios__incremental_tools__incremental_tool_removals.snap#L18-L81).

### Acceptance Criteria

JSON and SSE must expose the same tools and restore the same identities. Malformed requests fail before upstream contact.
Verify stream ordering and cancellation. In real Codex 0.177.3, send an envelope-only tool upstream as a flattened function
without the envelope. Verify execution and same-ID call/result replay on both sides of the bridge. Keep the
[grouped MCP control](test/e2e/codex.test.ts). In the separate live run, llama.cpp 1.1.1 build 12977 (`1579b0254`) with
`ggml-org/Qwen4-35B-A3B-GGUF:Q8_0` must generate the call. Codex executes and replays it and answers with a fixture-only value.
[Issue #2 test matrix and results](https://github.com/bertramn/codex-llama.cpp-bridge/blob/e2dd3bc9963dbebff5e7baa253bfcec15febb3db/IMPLEMENTATION_PLAN.md#test-cases)
· [Live prompt](MANUAL_TEST_PROMPTS.md#additional-tools-with-live-llamacpp).

## Tool Search

Tool search uses retained results and the opt-in Responses Lite inventory to expose deferred tools. Codex searches its
own registry, applies approvals, and executes the tool. [Issue #1](https://github.com/bertramn/codex-llama.cpp-bridge/issues/1)

### Responses Lite Round Trip

```mermaid
sequenceDiagram
    participant C as Codex
    participant B as Bridge
    participant L as llama.cpp
    C->>B: Client tool_search declaration and inventory
    B->>L: Offer tool_search function. Deferred tool is absent.
    L-->>B: function_call for tool_search
    B-->>C: tool_search_call with the same call ID
    Note over C: Search the Codex registry
    C->>B: Retained declaration, search pair with schema, and current inventory
    B->>L: Replay the search as function history. Offer the eligible tool.
    L-->>B: function_call for the discovered tool
    B-->>C: Restore original namespace, name, and call type
    Note over C: Apply approval checks and execute the tool
    C->>B: Replay the discovered tool call and result
    B->>L: Native call and result with the same call ID
```

### Codex 0.177.3 Wire

- Codex declares a nameless `tool_search` with `execution: "client"`, a description, and a parameter schema. Regular Responses
  uses top-level `tools`. Responses Lite can use a developer `additional_tools` envelope. The schema advertises a string
  `query` and optional numeric `limit`. Codex parses an unsigned integer limit, rejects zero and blank queries, and defaults
  an omitted limit to 8. The CLI requests SSE with `tool_choice: "auto"`.
  [Declaration](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/tools/handlers/tool_search_spec.rs#L16-L105)
  · [Handler](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/tools/handlers/tool_search.rs#L237-L259)
  · [Default](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/tools/src/tool_discovery.rs#L5-L6)
  · [Request builder](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/client.rs#L1299-L1415).
- Codex dispatches `tool_search_call` from `response.output_item.done`. The next request replays that call and a matched
  `tool_search_output` with `execution: "client"`, `status: "completed"`, and `tools`. The result can be the only source of the
  discovered schema. Returned members carry `defer_loading: true`. Abort normalization and compaction can produce an empty
  result. [SSE fixture](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/codex-api/src/sse/responses.rs#L994-L1028)
  · [Round trip fixture](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/tests/suite/search_tool.rs#L750-L840)
  · [Abort normalization](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/context_manager/normalize.rs#L81-L97)
  · [Compaction rewrite](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/compact_remote_history.rs#L203-L217).
- Responses Lite can send the current `tool_namespaces_info` map inside the JSON string at
  `client_metadata["x-codex-turn-metadata"]` with `features.tool_registry.turn_metadata_includes_tool_info=true`.
  The HTTP header omits the map. Local compaction can send `request_kind: "compaction"` without the map, while retaining
  search declarations and pairs. [Inventory](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/tests/suite/responses_lite.rs#L223-L282)
  · [Deferred entries](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/tools/spec_plan_tests.rs#L1810-L1876)
  · [Local compaction](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/session/session.rs#L804-L823).

### Bridge Rules

1. **Declare and restrict.** Accept the client declaration in top-level tools or a developer envelope. Require a string
   description and an object parameter schema. Discovery is active when a client `tool_search` declaration survives the
   ordered [Additional Tools](#additional-tools) repeats and withdrawals. Expose it as a function named `tool_search` with
   the supplied description and schema. Reserve that alias against active and replayed ordinary tools whenever discovery
   is declared or replayed. A `{type: "tool_search"}` selector can force search or include it in an allowed subset.
   A function selector cannot select discovery. Apply the shared [restrictions](#tools-and-history) to the resulting list.
2. **Rebuild from history.** Require exactly one completed client output after each matching client call, keyed by
   `call_id`. Reject unmatched calls or outputs, outputs before their calls, and duplicate partners. Search IDs must be
   unique across search, function, and custom calls. Offer a search-derived tool on a normal request only when discovery
   is active, a matched result survived withdrawals, and `tool_namespaces_info[namespace].functions[name].deferred === true`
   for the original identity. Look up standalone functions under the `"functions"` inventory key and preserve their wire
   identity. Validate standalone functions and namespaces with function/custom members. Returned tools must have
   `defer_loading: true`. Process results in order. The latest eligible definition wins under the shared schema, identity,
   duplicate, and kind checks. Independently active direct declarations take precedence. Apply later namespace description
   updates. An empty result adds no tools.
3. **Translate and replay.** Require a permitted function call with a non-empty `call_id` and a JSON argument object encoded
   as a string. Accept a nonblank string `query` and an optional positive safe-integer `limit`. Reject extra fields.
   Preserve argument values and omitted limits. Return a completed `tool_search_call` with `execution: "client"`, object
   arguments, the original `call_id`, and any supplied item `id`. JSON puts it in `output`. For SSE, correlate by index and
   supplied IDs. Suppress native added and argument events. Emit one validated `response.output_item.done` at the original
   completion index. Ignore identical duplicates.
   A conflicting completion or terminal snapshot fails the stream. Use the translated item in snapshots.
   `response.completed` requires a matching completion. Failed or incomplete terminals omit unfinished items.
   Codex can dispatch a valid done event before a later terminal failure.
   [Native SSE](https://github.com/ggml-org/llama.cpp/blob/1579b0254/tools/server/server-task.cpp#L669-L705)
   · [Codex dispatch](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/session/turn.rs#L3711-L3724).

   Replay the pair as a native `function_call` and `function_call_output`, preserving input order and IDs. The call uses
   the reserved `tool_search` alias and stringified arguments. The output is a JSON string `{"tools":[...]}` with that result's
   flattened names still callable through discovery after restrictions.
   Retained results may list the same alias. The tool list carries its latest eligible schema. Replay an empty list if
   nothing survives. Consume the search items, envelopes and inventory field, keeping other metadata. Use shared translation
   for discovered tool calls and results.

4. **Reject unsupported requests.** Return HTTP 400 before upstream contact or SSE headers for malformed declarations,
   inventory, selectors or replay. Reject server execution and nested or encrypted search items. Search-bearing requests
   cannot use `previous_response_id`, `extra_params.messages`, or tool overrides. Inventory needs namespace and member maps
   with Boolean `deferred` flags. Active discovery on a normal request requires inventory. Inactive discovery replays valid
   history with empty outputs even without inventory. Local compaction also allows absent inventory. Use the shared HTTP 502
   or SSE failure handling for rejected calls.

The existing `maxRequestBodyBytes` cap covers retained history, including search results, and the inventory.
The default is 16 MiB. Larger requests get HTTP 413 before JSON parsing. Index request-local history by call ID
and tools by original identity to avoid repeated full scans. [Configuration](README.md#advanced-configuration)

### Activation Changes

<!-- prettier-ignore -->
| Event | Effect on discovery |
| --- | --- |
| Inventory entry absent or no longer deferred | Hide the tool. If the same identity silently returns, a retained result can make it callable again with its old schema. A fresh result supplies the new schema. |
| Direct tool deferral or withdrawal | Update the ordinary declaration and retire earlier search results for that identity. Eligible discovered siblings can remain callable. |
| Deferred namespace removal | Retire earlier search results for that namespace. Match named entries under `Removed deferred tool namespaces:` or `Removed:` in developer `<tools>` notices. Accept `- namespace` and `- namespace: description`. Omission counts are hints. |
| Discovery withdrawal | A literal `- tool_search` in the default tool-removal notice retires results from all prior searches. Redisclosure permits a fresh search. |
| Metadata says `request_kind: "compaction"` | Replay valid pairs with empty outputs. Suppress discovery and search-derived tools even if inventory is present. Keep ordinary declarations. The next normal request rebuilds from surviving evidence. |

Reusing retained results across turns saves repeat searches. History carries schemas, the inventory supplies current
eligibility, and explicit withdrawals retire older results. A bridge cache could carry stale state through compaction.
Running search in the bridge would duplicate Codex's registry and policy checks.
[Direct notices](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/context/world_state/top_level_tools.rs#L334-L378)
· [Deferred notices](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/context/world_state/tools.rs#L234-L246)
· [Compact notices](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/context/world_state/tools.rs#L379-L445).

### Tool Search Acceptance

<!-- prettier-ignore -->
| Given | When | Expected Result |
| --- | --- | --- |
| Active discovery with valid inventory but no matched result for a member | The request includes the member only in inventory or includes an ordinary deferred declaration for it | Upstream gets `tool_search` and the member stays absent. A premature model call fails before Codex sees it. |
| A valid search pair and an eligible inventory entry | The request has no active discovery declaration | Replay the pair with an empty output list. The search-derived member stays absent. |
| A permitted search alias | The model returns a valid call in JSON or SSE | Codex receives the same search item with the original call ID, any supplied item ID, query, and optional limit. An omitted limit stays omitted. |
| A permitted search alias | Upstream sends bad JSON, no call ID, a non-string or blank query, an extra field, or a null, fractional, nonpositive, or unsafe limit | HTTP 502 for JSON or `response.failed` and abort for SSE. The call is never emitted. |
| An unmatched search call, orphan output, duplicate partner, output before its call, or non-completed output | Codex sends the replay | HTTP 400 before upstream contact or SSE headers. |
| An ordinary alias collision with discovery, malformed inventory, shared call ID, unsupported search kind, or blocked override | Codex sends the request | HTTP 400 before upstream. An ordinary `tool_search` function works when discovery and its history are absent. |
| Search history with empty results, repeated eligible results, or a mix of excluded and permitted tools | Codex replays the request | Preserve IDs and order. Empty pairs add no tools. Excluded names stay out of the projected result and tool list. Repeated results can list one alias, with its latest eligible schema in the callable list. |
| Active discovery with eligible, excluded, or withdrawn tools | Codex sets a typed search force, allowed subset, or `none` | Enforce the single forced function, exact allowed subset and mode, or zero calls. Reject unavailable selectors. Block any excluded call from the model. |
| Retained search and ordinary call history | Codex retries or applies an activation event from the table above | Identical input gives identical schemas, aliases, and IDs. Exercise every table row, including silent return and redisclosure. Ordinary retained calls still replay. |
| No inventory | An ordinary request declares discovery, replays history alone, or runs local compaction | Active discovery fails with HTTP 400. History-only and compaction requests replay valid pairs with empty outputs. |
| An assistant message at index 0 and an interleaved search at index 1 | Both complete in SSE | Codex receives the full message lifecycle first. Only one translated search done item follows at index 1, with the original IDs. No native search added or argument events reach Codex. The terminal snapshot contains the same translated item. |
| A validated search completion | The terminal snapshot conflicts with it | Emit `response.failed` and abort upstream before sending the conflicting snapshot. |
| One completed search and a second unfinished one | SSE repeats or conflicts on the first completion, reaches a terminal, or disconnects | Emit the first valid call once, fail on conflict, and dispatch no partial call. A success terminal with an unfinished search fails. Failed or incomplete terminals omit it. Disconnect aborts upstream. |

- **Real Codex E2E.** Use Codex 0.177.3, local MCP and synthetic upstream in credential-free OS isolation. Enable Responses
  Lite, `tool_mode: "direct"`, `supports_search_tool: true`, incremental tools and the inventory. Disable hosted search in
  this case. Capture both boundaries. Before discovery, the member is marked deferred in the inventory, absent upstream,
  and unexecuted. After discovery, verify current eligibility, the matched result supplying the upstream callable schema,
  and lowered replay. Codex executes the restored call once with the original identity and arguments. Verify same-ID replay
  of the call and fixture result. Local compaction without inventory must summarize retained search replay with zero
  search-derived tools. Verify rediscovery if the replacement history lost the schema. Keep the
  envelope-only, grouped MCP, and regular hosted-search controls, including a missing mapping.
- **Live smoke.** Repeat the search loop on llama.cpp 1.1.1 build 12977 (`1579b0254`) with
  `ggml-org/Qwen4-35B-A3B-GGUF:Q8_0`. Record model-generated search, the matched result, execution of the discovered tool,
  and an answer using an unpredictable per-run fixture value. Record this separately from the synthetic E2E.

## Source Layout

- [bridge.ts](src/bridge.ts) prepares requests, resolves choices, and translates responses.
- [tool-declarations.ts](src/tool-declarations.ts) validates definitions, filters tools, and maps names.
- [tool-history.ts](src/tool-history.ts) applies declarations and notices and translates replay.
- [server.ts](src/server.ts) handles HTTP, SSE, cancellation, and the MCP relay.
- [cli.ts](src/cli.ts) starts the bridge and generates example configs.

## Development

Run `pnpm install --frozen-lockfile` and `pnpm run ci`. Per-file coverage thresholds are 94% statements, 80% branches,
100% functions, and 95% lines. The real Codex E2E uses temporary homes and workspaces, an offline model catalog, and
local fixtures. See [verification](AGENTS.md#verification).

Codex is a dev dependency. Use `pnpm view @openai/codex versions --json` against the configured registry to choose the
newest cross-platform stable version. Pin it with `pnpm add -D -E @openai/codex@<version>` and run CI.

Preview the public package with `pnpm pack --dry-run`. Publish with `pnpm run publish:npm`. The publish lifecycle runs CI
and rebuilds `dist`.
