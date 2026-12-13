# Issue #1 Tool Search Implementation Plan

[Protocol and activation rules](DESIGN.md#tool-search) · [Acceptance criteria](DESIGN.md#tool-search-acceptance).
Check off each item when its verification passes.

## Code and Configuration

- [x] **Declarations and selectors.** Add client `tool_search` to the shared request preparation in [bridge.ts](src/bridge.ts),
      [tool-declarations.ts](src/tool-declarations.ts), and [types.ts](src/types.ts). Preserve the supplied schema, reserve the
      native alias against active and replayed tools, and resolve typed search selectors through the existing restrictions.
- [x] **Activation and replay.** Extend [tool-history.ts](src/tool-history.ts) to validate search pairs, decode the current
      inventory, and apply declarations, results, and withdrawals in order. Index pairs by call ID and tools by original
      identity for each request. Lower retained pairs to native function history and filter their results against the callable
      list. Strip the consumed inventory field. Cover inactive discovery and local compaction without changing ordinary
      disclosure processing.
- [x] **Call translation.** Use the same call validation for JSON in [bridge.ts](src/bridge.ts) and SSE in [server.ts](src/server.ts).
      Restore Codex search items with the original IDs and arguments. Preserve message ordering, correlate completion and
      terminal snapshots, and use the existing failure and upstream cancellation paths.
- [x] **Opt-in instructions.** Document discovery settings in [README.md](README.md) and the
      [llama.cpp example profile](examples/llama.cpp/llama-cpp.config.toml). Keep the disclosure-only profile available.
      Add the pinned live smoke procedure to [MANUAL_TEST_PROMPTS.md](MANUAL_TEST_PROMPTS.md).

## Tool Search Verification

- [x] **Request fixtures.** Extend [bridge-edge.test.ts](test/bridge-edge.test.ts) and [server-edge.test.ts](test/server-edge.test.ts)
      with T14–T29. Check rejected requests before upstream contact or SSE headers.
- [x] **Response fixtures.** Add T30–T36 to the JSON and SSE fixtures in [bridge-edge.test.ts](test/bridge-edge.test.ts) and
      [server-edge.test.ts](test/server-edge.test.ts).
- [x] **Real Codex E2E.** Extend the loopback [Codex fixture](test/e2e/codex.test.ts) to capture search items and inventory at
      ingress and translated history upstream. Use pinned Codex 0.177.3 in credential-free OS isolation. Enable the discovery
      settings in [Tool Search Acceptance](DESIGN.md#tool-search-acceptance), including `supports_search_tool: true` and
      `features.tool_registry.turn_metadata_includes_tool_info=true`. Verify T37–T39.
- [x] **Repository checks.** Run `pnpm format:check`, `pnpm lint`, `pnpm check`, `pnpm test`, and `pnpm test:e2e` as required
      by [AGENTS.md](AGENTS.md#verification). The E2E command rebuilds `dist/`.
- [x] **Live llama.cpp smoke.** Run the pinned build and model in [Tool Search Acceptance](DESIGN.md#tool-search-acceptance).
      Verify T40. Record the live and synthetic E2E results separately.

## Tool Search Test Cases

### Requests and Replay

<!-- prettier-ignore -->
| ID | Given | When | Expected Result |
| --- | --- | --- | --- |
| T14 | A valid client search declaration and inventory in body metadata | Put the declaration in top-level tools or an `additional_tools` envelope | Upstream gets one ordinary `tool_search` function with the original description and schema. Consume the envelope and inventory field, and keep the other metadata and input. |
| T15 | Active discovery and no matched result for a deferred tool | Advertise it only in inventory or include an ordinary deferred declaration. Attempt a premature call in JSON and SSE | Search stays callable and the deferred tool stays absent. The attempted call fails before Codex sees it. |
| T16 | A valid retained search pair and no active discovery declaration | Replay with an eligible inventory entry or without inventory | The pair replays with the original IDs and an empty result. No search-derived tool becomes callable. |
| T17 | Active discovery, a matched result, and exact eligible identities in inventory | Discover a standalone function and a namespace containing function and custom members. Call each | Use the `functions` inventory key for the standalone tool. Preserve schemas, strictness, namespace descriptions, and custom grammar. Restore original call identities and types. Replay the pair in order as native function history with the same IDs and flattened result names. |
| T18 | One active direct definition and two eligible search results for the same identity | Replay the results, including an empty result in a separate case | The active direct definition wins. Without it, the latest eligible result supplies the callable schema. Both retained results can list that alias. An empty result adds no tools and replays as `{"tools":[]}`. |
| T19 | A retained result and an initially eligible inventory entry | Retry identical input, remove the entry or mark it non-deferred, then restore it without a withdrawal | Retry keeps schemas, aliases, and IDs. Loss of eligibility hides the tool. Silent return can reuse the old schema. A fresh result replaces it. |
| T20 | A direct member and retained search results for it and a sibling | Defer or withdraw the direct member. Apply a namespace description update in a separate request. | The direct member's old search result cannot reactivate it. The sibling remains callable. The description updates surviving tools, and ordinary historical calls still replay. |
| T21 | A discovered namespace with retained results | Replay a deferred namespace removal using each pinned heading and entry form, and an omission-count-only variant | A named removal retires its prior results even if inventory lists it again. An omission count retires none. A fresh result can restore eligibility. |
| T22 | Active search with retained results | Withdraw the literal `tool_search` declaration, then redisclose it | Withdrawal retires prior search results. Redisclosure restores only the search function until a fresh result arrives. Valid old pairs still replay with empty outputs. |
| T23 | Local compaction with retained search history and ordinary disclosures | Send `request_kind: "compaction"` with and without inventory. Follow with a normal request whose history retained or lost the pair | Compaction replays empty search outputs, suppresses discovery and derived tools, and keeps ordinary tools. The next normal request rebuilds from surviving evidence. A lost pair requires a new search. |
| T24 | Active discovery with permitted and excluded members | Force typed search, select an allowed subset in `auto` or `required`, set `none`, or target an excluded, withdrawn, or wrongly typed tool | Forced search lowers to one function with `required`. Allowed choices keep the exact subset and mode. `none` prevents dispatch. Excluded names stay out of tools and replayed results. Invalid selectors get HTTP 400. An excluded upstream call fails before Codex sees it. |
| T25 | Discovery declaration or replay and an ordinary alias of `tool_search` | Supply the conflicting tool as an active declaration or retained call | HTTP 400. With no discovery declaration or history, an ordinary function named `tool_search` works. |
| T26 | Malformed search history | Submit a call without output, orphan output, duplicate call or output, output before its call, non-completed output, or call ID shared with an ordinary call or output | HTTP 400 before upstream contact or SSE headers. |
| T27 | Active discovery on a normal request | Omit inventory, send it only in the header, or send invalid metadata, malformed maps, or a non-Boolean `deferred` flag | HTTP 400 before upstream contact. |
| T28 | A malformed or unsupported search-bearing request | Send an incomplete declaration, server execution, nested or encrypted search items, search replay with message fields, malformed or conflicting result definitions, a result without `defer_loading: true`, `previous_response_id`, or an override of `tools`, `tool_choice`, or `messages` | HTTP 400 before upstream contact or SSE headers. |
| T29 | A configured request-body cap | Send discovery history or inventory that pushes the request over the cap | HTTP 413 before JSON parsing or upstream contact. |

### JSON and SSE Responses

<!-- prettier-ignore -->
| ID | Given | When | Expected Result |
| --- | --- | --- | --- |
| T30 | A permitted search function | Return a valid query in JSON and SSE with and without `limit` and item `id`. In SSE, send the item ID only at start. | Codex receives the client `tool_search_call` with the same call ID, any supplied item ID, and object arguments. An omitted limit stays omitted. |
| T31 | A permitted search function | Return malformed JSON, an empty or missing call ID, a missing, non-string or blank query, extra fields, a null, fractional, nonpositive or unsafe limit, or a done item marked unfinished | JSON returns HTTP 502. SSE emits `response.failed` and aborts upstream. The invalid call never reaches Codex. |
| T32 | An assistant message and interleaved native search, optionally followed by an ordinary call | Complete the items in different orders. Exercise the provisional search index moving when text starts. | Deliver the full message lifecycle first, then the search done at its completion index before any later tool. Suppress native search start and argument events. Use the same translated item in the terminal snapshot. |
| T33 | A validated search completion | Repeat the identical done item, change its IDs, index, or arguments, or share its call ID with another call | An identical SSE repeat emits nothing extra. A conflict fails the stream and aborts upstream without a second dispatch. Duplicate call IDs fail the JSON response atomically. |
| T34 | A validated search completion | Send a terminal snapshot with a conflicting search item | Emit `response.failed` and abort upstream before forwarding the conflicting snapshot. A completion already sent to Codex stands. |
| T35 | A search that has started but lacks a valid done event | Send `response.completed`, `response.failed`, or `response.incomplete`, or end without a terminal. Exercise trailing events after a terminal | Success with an unfinished search and EOF without a terminal produce `response.failed`. Failed and incomplete terminals omit the unfinished item. The first terminal wins and no partial call dispatches. |
| T36 | A search still in flight | Disconnect Codex before call completion | Abort upstream and emit no search completion. |

### Real Codex and Live Inference

<!-- prettier-ignore -->
| ID | Given | When | Expected Result |
| --- | --- | --- | --- |
| T37 | Real Codex 0.177.3, synthetic upstream, and an eligible deferred MCP fixture tool | Consult discovery, call the discovered tool, and capture both boundaries | Before search, the member is in inventory but absent upstream and unexecuted. Codex returns a matched result with its schema. The next request exposes it, Codex executes the original namespace/name once with the expected arguments, and both boundaries replay the same IDs and fixture value. |
| T38 | Real Codex with retained discovery history | Trigger local compaction without inventory and continue the turn | Compaction succeeds with empty translated search results and zero search-derived tools. When replacement history loses the pair, the next normal request requires rediscovery. |
| T39 | The existing disclosure-only, grouped MCP, and regular hosted-search fixtures | Run each control against the updated bridge using its existing profile | Each executes and replays as before. Hosted search without a configured mapping still fails before upstream contact. |
| T40 | llama.cpp 1.1.1 build 12977 (`1579b0254`), `ggml-org/Qwen4-35B-A3B-GGUF:Q8_0`, and a local MCP fixture | Run the discovery loop with live inference | The model generates discovery and a discovered-tool call. Codex executes the tool and replays its result. The final answer uses the unpredictable fixture value. |
