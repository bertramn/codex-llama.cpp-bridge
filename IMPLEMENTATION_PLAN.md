# Issue #2 Implementation Plan

[Request contract and acceptance criteria](DESIGN.md#additional-tools-target-state). Check off tasks after verification.

## Tasks

### 1. Share Request Preparation

- [x] **1.1** Add shared preparation in [bridge.ts](src/bridge.ts). Return the upstream body, callable aliases, and identity map.
- [x] **1.2** Call it before fetch or SSE headers from [completeResponses](src/bridge.ts#L767) and [streamResponsesNative](src/server.ts#L410). Preserve exported helpers. Verify T01.

### 2. Translate and Verify

- [x] **2.1** Validate envelopes and apply disclosures, deferrals, withdrawals, and descriptions in input order. Keep state request-local. Verify T02–T06 and T08. [bridge.ts](src/bridge.ts)
- [x] **2.2** Apply exclusions, check aliases against replay, resolve choices, and forward native tools and history. Verify T05 and T07. [bridge.ts](src/bridge.ts)
- [x] **2.3** Validate new calls and restore original identities. Reuse SSE failure, ordering, and cancellation. Verify T09–T11. [bridge.ts](src/bridge.ts) · [server.ts](src/server.ts)
- [x] **2.4** Add T02–T07 to [bridge-edge.test.ts](test/bridge-edge.test.ts) and T08–T11 to [server-edge.test.ts](test/server-edge.test.ts). Run `pnpm check` and `pnpm test`.

### 3. Prove the Round Trip

- [x] **3.1** Add T12 using the existing [Codex E2E fixture](test/e2e/codex.test.ts). Keep the grouped MCP control.
- [x] **3.2** Document opt-in in [README.md](README.md) and the [example config](examples/llama.cpp/llama-cpp.config.toml). Keep shipped defaults.
- [x] **3.3** Document T13 in [MANUAL_TEST_PROMPTS.md](MANUAL_TEST_PROMPTS.md).
- [x] **3.4** Regenerate `dist/` with `pnpm build`. Run the [repository checks](AGENTS.md#verification) and record T12 and T13 separately.

## Test Cases

<!-- prettier-ignore -->
| ID | Given / When | Expected Result |
| --- | --- | --- |
| T01 | Existing top-level request without notices or envelopes | Same upstream shape and call mapping in JSON and SSE. |
| T02 | Envelope only, mixed declarations, empty envelope, deferred-only envelope | Flattened functions retain schemas and strictness. History keeps its order without envelopes. Empty lists send `tools: []`. |
| T03 | Disclose → defer → activate → withdraw both a tool and a namespace → reactivate. Submit each prefix, then compact history. | Availability follows each event. After compaction, only supplied history contributes tools. |
| T04 | Repeat an identical definition or update it in a later envelope | One tool. The latest valid schema wins. |
| T05 | Conflicting active top-level or same-envelope definitions, changed type, or alias shared with a replayed call | HTTP 400. Equal definitions and repeated calls to one identity remain valid. |
| T06 | Update or clear a namespace description in a multipart developer message | Apply to every active member of that namespace. Keep all input text in order. |
| T07 | Force a tool, allow a subset, map hosted search, choose `none`, or try an unavailable target or native override | Exact subset and mode. Unavailable targets or `extra_params` overrides of `tools` or `tool_choice` receive HTTP 400. |
| T08 | Malformed envelope or default notice, ambiguous name, `tool_search`, or non-null `previous_response_id` with an envelope or notice | HTTP 400 before upstream contact or SSE headers. |
| T09 | Namespaced custom call, then replay it after withdrawal | Preserve grammar, original call type and identity, IDs, input, and result. Tool remains unavailable for new calls. |
| T10 | Upstream returns an unexpected new call | JSON returns HTTP 502. SSE emits `response.failed` and aborts upstream before forwarding the call. |
| T11 | Complete a valid SSE tool call, then exercise an early disconnect in a separate run | Call events precede the terminal event. Early disconnect aborts upstream. |
| T12 | Pinned Codex with synthetic upstream and one envelope-only MCP tool | Ingress envelope → flattened upstream tool → actual MCP execution → original Codex replay and flattened upstream replay, with the same `call_id` and result. |
| T13 | Repeat T12 with the llama.cpp build and Qwen model in the [acceptance criteria](DESIGN.md#acceptance-criteria) | Model generates the call. Codex executes and replays it. Final answer contains the fixture value absent from the prompt. |

For T12 and T13, use a fresh Codex 0.177.3 session with `use_responses_lite: true`, `tool_mode: "direct"`,
`supports_search_tool: false`, `features.incremental_tools=true`, and `web_search="disabled"`. Capture both request boundaries
on loopback and keep MCP on the bridge relay. Run E2E with OS isolation and no credentials. Give the live smoke a separate
inference timeout.

## Verification Results

- **T01–T11:** `pnpm run ci` passed formatting, lint, type checks, 168 unit tests, and coverage thresholds.
- **T12:** All 10 pinned Codex E2E tests passed in a credential-free, loopback-only OS sandbox. Codex executed and replayed
  the envelope-only MCP call. The existing grouped MCP control passed.
- **T13:** Live llama.cpp 1.1.1 build 12977 (`1579b0254`) with `ggml-org/Qwen4-35B-A3B-GGUF:Q8_0` passed. The model
  emitted the call, the fixture ran once, both requests replayed the same `call_id` and result, and the final answer used the
  fixture value.
