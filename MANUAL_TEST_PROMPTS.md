# Manual test prompts

Use these prompts with Codex configured to send Responses requests to the bridge. They cover the bridge-specific behavior that upstream llama.cpp should not need to implement directly.

## Simple response

```text
Reply with exactly: bridge-ok
```

Expected: no tool calls; `/v1/responses` returns a normal assistant message.

## Custom `apply_patch`

```text
Create a file named bridge-smoke.txt containing exactly "hello from bridge".

Important: this is a bridge smoke test for the custom apply_patch tool. Use apply_patch for the file creation. Do not use shell commands or command execution tools such as echo, printf, cat, tee, python, node, perl, sed, or touch.
```

Expected: Codex sends a custom `apply_patch` tool, the bridge exposes it to llama.cpp as a function with freeform patch instructions, and Codex applies the returned patch. In YOLO mode, Codex may otherwise choose a shell command for simple file creation, which does not exercise this bridge path.

## Web search through a mapped MCP tool

Configure a search MCP server in Codex and set `webSearchTool` in the bridge config to its namespace and tool name.
For the generated examples, the server is `search`, its namespace is `mcp__search`, and its tool is `search`.

```text
Search the web for the current llama.cpp GitHub repository description and summarize it in one sentence.
```

Expected: the hosted search declaration resolves to the configured MCP function, the model calls that function using its actual schema,
and Codex executes the search and follows up with the result. There should be no `unsupported call: web_search` result.

Remove the mapping or exclude its target and retry: expected HTTP 400 with guidance about the required `webSearchTool` mapping.

## Time MCP namespace

```text
Use the time MCP tool to tell me the current time in UTC.
```

Expected: Codex exposes the configured `time` MCP server, the bridge translates it to a function tool such as `mcp__time__get_current_time`, then maps the returned call back so Codex executes it.

## Fetch MCP namespace

```text
Fetch https://example.com with the fetch MCP tool and tell me the page title or main heading.
```

Expected: Codex executes the configured fetch MCP tool after the bridge maps the model's function call back to a Responses tool call.

## Chrome DevTools MCP namespace

```text
Use Chrome DevTools MCP to list the open pages, then evaluate document.title on the active page.
```

Expected: Codex routes calls to the configured `chrome_devtools` MCP server. When running in the container, ensure the DevTools target is reachable via the configured host/IP.

## Tool loop follow-up

```text
Search the web for one fact about Qwen models, then use that result to answer without calling any more tools.
```

Expected: Codex executes the first tool call, sends the result back through the bridge as Responses tool history, and the next upstream request can produce final text instead of looping on tool calls.

## Named Function Choice With Live llama.cpp

Replace `[model-id]` with the ID of a model served by llama.cpp that supports function calls. Send the body to the bridge's
`/v1/responses` endpoint.

```json
{
  "model": "[model-id]",
  "input": "Call decoy_probe with value OK.",
  "stream": false,
  "tools": [
    { "type": "function", "name": "decoy_probe" },
    {
      "type": "function",
      "name": "usage_probe",
      "parameters": {
        "type": "object",
        "properties": { "value": { "type": "string" } },
        "required": ["value"]
      }
    }
  ],
  "tool_choice": { "type": "function", "name": "usage_probe" }
}
```

Expect HTTP 200 and a `function_call` for `usage_probe`. Repeat with `"stream": true` and check the call in
`response.output_item.done` and the terminal `response.completed` snapshot.

## Additional Tools With Live llama.cpp

Use Codex `0.177.3` and llama.cpp `1.1.1`, build `12977` (`1579b0254`), serving `ggml-org/Qwen4-35B-A3B-GGUF:Q8_0`.
Run the read-only fixture below on loopback. It exposes `probe.echo` and returns a fixed value that the model receives only as a tool result.

Save this script as `mcp-smoke.mjs` in a temporary directory and run `node mcp-smoke.mjs`.

```js
import { createServer } from 'node:http';

const tool = {
  name: 'echo',
  description: 'Return the fixture value.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/servers/probe/mcp') return res.writeHead(404).end();
  try {
    req.setEncoding('utf8');
    let body = '';
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    if (id === undefined) return res.writeHead(202).end();
    const results = {
      initialize: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1' } },
      ping: {},
      'tools/list': { tools: [tool] },
    };
    let result = Object.hasOwn(results, method) ? results[method] : undefined;
    if (method === 'tools/call' && params?.name === 'echo') {
      console.log('Invoked probe.echo');
      result = { content: [{ type: 'text', text: 'clb-t13-pine-429' }], isError: false };
    }
    const reply = result === undefined ? { error: { code: -32601, message: 'Unknown method or tool' } } : { result };
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, ...reply }));
  } catch {
    return res.writeHead(400).end();
  }
}).listen(10921, '127.0.0.1');
```

1. Set bridge `mcpProxy` to `http://127.0.0.1:10921/servers` and its `/v1` upstream to the live model server. Use loopback HTTP
   recorders at the Codex-to-bridge and bridge-to-llama.cpp Responses boundaries. Forward SSE unchanged.
2. Start a fresh session with the [Responses Lite profile](README.md#responses-lite-opt-in) in a temporary Codex home without
   credentials. Select the named model and give Codex a timeout suitable for live inference. Use this MCP entry with a bridge on port `10901`.

   ```toml
   [mcp_servers.probe]
   url = "http://127.0.0.1:10901/mcp/probe"
   default_tools_approval_mode = "approve"
   ```

3. Send this prompt.

   ```text
   Call the MCP tool named echo from server probe exactly once and reply with only its returned text.
   ```

| Boundary          | Expected Evidence                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Codex request     | `mcp__probe.echo` appears only in an input item of type `additional_tools`.                                            |
| llama.cpp request | `mcp__probe__echo` appears as a native function in `tools`. The envelope is absent from `input`.                       |
| Model and MCP     | llama.cpp emits the call. Codex runs it and the fixture logs `Invoked probe.echo`.                                     |
| Follow-up         | Both requests retain the same `call_id` and result. Codex uses the original identity and llama.cpp the flattened name. |
| Final answer      | The answer contains the fixture value.                                                                                 |

Keep the build, model, and sanitized wire evidence with the live result. Report it separately from the synthetic `pnpm test:e2e` result.

## Tool Search with live llama.cpp

Use Codex CLI `0.177.3` and llama.cpp `1.1.1` build `12977` (`1579b0254`) with
`ggml-org/Qwen4-35B-A3B-GGUF:Q8_0`. Run Codex in a credential-free, loopback-only OS sandbox.

1. Reuse the loopback MCP fixture and recorders above. Give the fixture tool a searchable description such as
   `Return the runtime calibration token`. Return a fresh random token available only from that tool.
2. Start a fresh Codex session with [Tool Discovery](README.md#tool-discovery) enabled and register the fixture as a direct MCP server.
3. Send this prompt and capture the requests on both sides of the bridge, the model's tool calls, and the fixture's execution count.

   ```text
   Search the available tools for the runtime calibration token. Call the tool you find exactly once and answer with its returned token.
   ```

<!-- prettier-ignore -->
| Step | Expected Evidence |
| --- | --- |
| Before discovery | Codex's inventory marks the tool deferred. llama.cpp receives `tool_search` and no fixture tool. |
| Search | llama.cpp generates a search call. The next Codex request contains the matched result and the fixture schema. |
| Execution | llama.cpp receives the discovered function and calls it. Codex invokes the original MCP tool once. |
| Replay and answer | Both requests replay the same call ID and token. The final answer contains the fresh fixture token. |

Record the live result separately from `pnpm test:e2e`. Keep the pinned versions and sanitized wire evidence.

## Container connectivity smoke

```text
Check whether the bridge can answer a basic request and then create bridge-container-smoke.txt with "ok".

Use apply_patch for the file creation. Do not use shell commands or command execution tools.
```

Expected: verifies both bridge reachability from the Codex container and custom tool mapping.
