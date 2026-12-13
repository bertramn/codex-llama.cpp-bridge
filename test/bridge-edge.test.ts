import { describe, expect, it, vi } from 'vitest';
import {
  completeResponses,
  mapUpstreamOutput,
  mapUpstreamResponse,
  ResponsesRequestError,
  responsesInputForUpstream,
  responsesRequestForUpstream,
  sanitizeToolName,
  transformResponsesTools,
} from '../src/bridge.js';
import type { BridgeConfig, JsonObject, ResponsesRequest, ResponsesResponse, ResponsesTool } from '../src/types.js';

const config: BridgeConfig = { listen: { host: '127.0.0.1', port: 0 }, upstream: { baseUrl: 'http://llama.invalid/v1' } };

function envelope(...tools: ResponsesTool[]): JsonObject {
  return { type: 'additional_tools', role: 'developer', tools };
}

function developerNotice(...parts: string[]): JsonObject {
  return { type: 'message', role: 'developer', content: parts.map((text) => ({ type: 'input_text', text })) };
}

async function translatedRequest(request: ResponsesRequest, options: Partial<BridgeConfig> = {}): Promise<ResponsesRequest> {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ status: 'completed', output: [] }));
  try {
    await completeResponses(request, { ...config, ...options });
    expect(fetch).toHaveBeenCalledOnce();
    const body = fetch.mock.calls[0]?.[1]?.body;
    if (typeof body !== 'string') throw new Error('Expected a JSON request body');
    return JSON.parse(body) as ResponsesRequest;
  } finally {
    fetch.mockRestore();
  }
}

async function expectRejected(request: ResponsesRequest, options: Partial<BridgeConfig> = {}): Promise<void> {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ status: 'completed', output: [] }));
  try {
    await expect(completeResponses(request, { ...config, ...options })).rejects.toBeInstanceOf(ResponsesRequestError);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
}

describe('tool transformation boundaries', () => {
  it('sanitizes primitive names and falls back for unsupported values', () => {
    expect(sanitizeToolName('get.current time')).toBe('get_current_time');
    expect(sanitizeToolName(42)).toBe('42');
    expect(sanitizeToolName(false)).toBe('false');
    expect(sanitizeToolName(12n)).toBe('12');
    expect(sanitizeToolName(null, 'fallback')).toBe('fallback');
    expect(sanitizeToolName({}, 'fallback')).toBe('fallback');
    expect(sanitizeToolName('', 'fallback')).toBe('fallback');
  });

  it('restores original custom and MCP names after using sanitized upstream names', () => {
    const tools: ResponsesTool[] = [
      { type: 'function', name: 'read.file' },
      { type: 'custom', name: 'apply.patch' },
      {
        type: 'namespace',
        name: 'mcp.time',
        tools: [{ type: 'function', name: 'get.current' }],
      },
    ];
    const { responseTools, registry } = transformResponsesTools(tools);
    expect(responseTools.map((tool) => tool.name)).toEqual(['read_file', 'apply_patch', 'mcp_time__get_current']);

    expect(
      mapUpstreamOutput(
        [
          { type: 'function_call', name: 'read_file', arguments: '{}' },
          { type: 'function_call', name: 'apply_patch', arguments: '{"input":"patch"}' },
          { type: 'function_call', name: 'mcp_time__get_current', arguments: '{}' },
        ],
        registry,
      ),
    ).toMatchObject([
      { type: 'function_call', name: 'read.file' },
      { type: 'custom_tool_call', name: 'apply.patch', input: 'patch' },
      { type: 'function_call', name: 'get.current', namespace: 'mcp.time' },
    ]);

    expect(
      responsesInputForUpstream([
        { type: 'function_call', name: 'read.file', arguments: '{}' },
        { type: 'custom_tool_call', name: 'apply.patch', input: 'patch' },
        { type: 'function_call', name: 'get.current', namespace: 'mcp.time', arguments: '{}' },
      ]),
    ).toMatchObject([
      { type: 'function_call', name: 'read_file', arguments: '{}' },
      { type: 'function_call', name: 'apply_patch', arguments: '{"input":"patch"}' },
      { type: 'function_call', name: 'mcp_time__get_current', arguments: '{}' },
    ]);
  });

  it('rejects transformed-name collisions and unsupported tool types', () => {
    expect(() =>
      transformResponsesTools([
        { type: 'function', name: 'same.name' },
        { type: 'custom', name: 'same_name' },
      ]),
    ).toThrow('Transformed tool name collision: same_name');

    expect(() => transformResponsesTools([{ type: 'computer_use_preview', name: 'computer' }])).toThrow(
      'Unsupported Responses tool type: computer_use_preview',
    );
  });

  it.each(['take_screenshot', 'mcp__chrome_devtools__take_screenshot'])(
    'filters both MCP declaration shapes with exclusion %s',
    (excludedName) => {
      for (const flat of [false, true]) {
        const tools: ResponsesTool[] = [
          ...(flat
            ? [{ type: 'function', name: 'mcp__chrome_devtools__take_screenshot' }]
            : [{ type: 'namespace', name: 'mcp__chrome_devtools', tools: [{ name: 'take_screenshot' }] }]),
          { name: 'take_screenshot' },
          { name: 'mcp__other__take_screenshot' },
          { name: 'mcp__chrome_devtools_extra__take_screenshot' },
          { name: 'mcp__chrome_devtools__navigate' },
        ];
        const { responseTools } = transformResponsesTools(tools, {
          excludedMcpTools: [{ namespace: 'mcp__chrome_devtools', tools: [excludedName] }],
        });
        expect(responseTools.map((tool) => tool.name)).toEqual([
          'take_screenshot',
          'mcp__other__take_screenshot',
          'mcp__chrome_devtools_extra__take_screenshot',
          'mcp__chrome_devtools__navigate',
        ]);
      }
    },
  );

  it('uses the same sanitization for flat MCP tools and exclusions', () => {
    expect(
      transformResponsesTools([{ name: 'mcp.chrome__take.screenshot' }], {
        excludedMcpTools: [{ namespace: 'mcp.chrome', tools: ['take.screenshot'] }],
      }).responseTools,
    ).toEqual([]);
  });

  it('round-trips namespaced custom tools and translates every choice without aliasing names', () => {
    const custom: ResponsesTool = {
      type: 'custom',
      name: 'apply_patch',
      format: { type: 'grammar', syntax: 'lark', definition: 'start: "patch"' },
    };
    const tools: ResponsesTool[] = [
      custom,
      {
        type: 'namespace',
        name: 'editor.ns',
        description: 'Editor tools',
        tools: [custom, { type: 'custom', name: 'editor_ns__apply_patch' }, { name: 'status' }],
      },
    ];
    const { responseTools, registry } = transformResponsesTools(tools);
    expect(responseTools.map((tool) => tool.name)).toEqual([
      'apply_patch',
      'editor_ns__apply_patch',
      'editor_ns__editor_ns__apply_patch',
      'editor_ns__status',
    ]);
    expect(responseTools[1]?.description).toContain('Editor tools');
    expect(responseTools[1]?.description).toContain('start: "patch"');
    expect(responseTools[1]?.description).toContain('*** Begin Patch');
    expect(responseTools[1]?.parameters).toMatchObject({ required: ['input'], additionalProperties: false });

    const choices = [
      { type: 'custom', name: 'apply_patch' },
      { type: 'custom', namespace: 'editor.ns', name: 'apply_patch' },
      { type: 'custom', namespace: 'editor.ns', name: 'editor_ns__apply_patch' },
    ];
    const output = choices.map((_choice, index) => ({
      type: 'function_call',
      id: `item_${String(index)}`,
      call_id: `call_${String(index)}`,
      name: responseTools[index]?.name,
      arguments: '{"input":"patch"}',
      status: 'completed',
    }));
    const mapped = mapUpstreamOutput(output, registry);
    expect(mapped).toMatchObject(choices.map((choice) => ({ ...choice, type: 'custom_tool_call', input: 'patch' })));
    expect(responsesInputForUpstream(mapped)).toEqual(output);
    const expectedChoices = output.map(({ name }) => ({ type: 'function', name }));
    for (const [index, choice] of choices.entries()) {
      expect(responsesRequestForUpstream({ model: 'qwen', tool_choice: choice }, responseTools, false, registry)).toMatchObject({
        tool_choice: 'required',
        tools: [responseTools[index]],
      });
    }
    for (const mode of ['auto', 'required']) {
      expect(
        responsesRequestForUpstream(
          { model: 'qwen', tool_choice: { type: 'allowed_tools', mode, tools: choices } },
          responseTools,
          true,
          registry,
        ).tool_choice,
      ).toEqual({ type: 'allowed_tools', mode, tools: expectedChoices });
    }
    expect(tools[1]?.tools?.[0]).toEqual(custom);
  });

  it.each(['web_search', 'web_search_preview'])('rejects hosted %s definitions and choices', (type) => {
    expect(() => transformResponsesTools([{ type }])).toThrow('Hosted web search requires a webSearchTool mapping');
    expect(() => responsesRequestForUpstream({ model: 'qwen', tool_choice: { type } }, [])).toThrow('an available Codex MCP search tool');
    expect(() =>
      responsesRequestForUpstream({ model: 'qwen', tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type }] } }, []),
    ).toThrow('Hosted web search requires a webSearchTool mapping');
  });

  it.each([false, true])('maps hosted search to an advertised MCP tool without inventing a client tool (flat=%s)', (flat) => {
    const searchTool: ResponsesTool = {
      type: 'function',
      name: flat ? 'mcp__search__find' : 'find',
      parameters: { type: 'object', properties: { search_terms: { type: 'string' } }, required: ['search_terms'] },
    };
    const tools: ResponsesTool[] = [
      { type: 'web_search' },
      flat ? searchTool : { type: 'namespace', name: 'mcp__search', tools: [searchTool] },
      { type: 'web_search_preview' },
    ];
    const { responseTools, registry, webSearchToolName } = transformResponsesTools(tools, {
      webSearchTool: { namespace: 'mcp__search', tool: 'find' },
    });
    expect(webSearchToolName).toBe('mcp__search__find');
    expect(responseTools).toHaveLength(1);
    expect(responseTools[0]).toMatchObject({ type: 'function', name: webSearchToolName, parameters: searchTool.parameters });
    for (const type of ['web_search', 'web_search_preview']) {
      expect(
        responsesRequestForUpstream({ model: 'qwen', tools, tool_choice: { type } }, responseTools, false, registry, webSearchToolName),
      ).toMatchObject({ tool_choice: 'required', tools: responseTools });
      expect(
        responsesRequestForUpstream(
          { model: 'qwen', tools, tool_choice: { type: 'allowed_tools', mode: 'required', tools: [{ type }] } },
          responseTools,
          true,
          registry,
          webSearchToolName,
        ).tool_choice,
      ).toEqual({ type: 'allowed_tools', mode: 'required', tools: [{ type: 'function', name: webSearchToolName }] });
    }
    const call = { type: 'function_call', name: webSearchToolName, call_id: 'search', arguments: '{"search_terms":"test"}' };
    const mapped = mapUpstreamOutput([call], registry);
    expect(mapped[0]).toMatchObject(flat ? call : { ...call, name: 'find', namespace: 'mcp__search' });
    expect(responsesInputForUpstream(mapped)).toEqual([call]);
  });

  it.each([false, true])('rejects missing, mismatched, or excluded MCP search targets (flat=%s)', (flat) => {
    const tools: ResponsesTool[] = [
      flat ? { name: 'mcp__search__search' } : { type: 'namespace', name: 'mcp__search', tools: [{ name: 'search' }] },
      { type: 'web_search' },
    ];
    for (const options of [
      { webSearchTool: { namespace: 'mcp__missing', tool: 'search' } },
      { webSearchTool: { namespace: 'mcp__search', tool: 'missing' } },
      { webSearchTool: { namespace: 'mcp__search', tool: 'search' }, excludedMcpTools: [{ namespace: 'mcp__search', tools: ['search'] }] },
    ]) {
      expect(() => transformResponsesTools(tools, options)).toThrow('an available Codex MCP search tool');
    }
  });

  it('still permits client-executed functions named web_search', () => {
    const { responseTools, registry } = transformResponsesTools([{ type: 'function', name: 'web_search' }]);
    expect(responseTools).toMatchObject([{ type: 'function', name: 'web_search' }]);
    expect(mapUpstreamOutput([{ type: 'function_call', name: 'web_search', arguments: '{}' }], registry)).toEqual([
      { type: 'function_call', name: 'web_search', arguments: '{}' },
    ]);
  });

  it('rejects malformed and aliased selectors rather than selecting a different retained tool', () => {
    const tools: ResponsesTool[] = [
      { name: 'read.file' },
      { name: 'ordinary' },
      { type: 'custom', name: 'patch' },
      { type: 'namespace', name: 'ns', tools: [{ name: 'run' }] },
    ];
    const { responseTools, registry } = transformResponsesTools(tools);
    for (const tool_choice of [
      null,
      [],
      true,
      42,
      'bogus',
      {},
      { type: 'function' },
      { type: 'function', name: ' ' },
      { type: 'function', name: 'read_file' },
      { type: 'function', name: 'ns__run' },
      { type: 'custom', name: 'ordinary' },
      { type: 'function', name: 'patch' },
      { type: 'function', name: 'ordinary', namespace: {} },
      { type: 'unknown', name: 'ordinary' },
    ]) {
      expect(
        () => responsesRequestForUpstream({ model: 'qwen', tools, tool_choice }, responseTools, false, registry),
        JSON.stringify(tool_choice),
      ).toThrow();
    }
    for (const tool_choice of ['auto', 'none', 'required']) {
      expect(responsesRequestForUpstream({ model: 'qwen', tools, tool_choice }, responseTools, false, registry).tool_choice).toBe(
        tool_choice,
      );
    }
    expect(() => responsesRequestForUpstream({ model: 'qwen', tools: [], tool_choice: 'required' }, [])).toThrow();
  });

  it('round-trips namespace tools whose original names include the namespace prefix', () => {
    const { responseTools, registry } = transformResponsesTools([
      { type: 'namespace', name: 'ns', tools: [{ name: 'run' }, { name: 'ns__run' }] },
    ]);
    const output = responseTools.map((tool, index) => ({
      type: 'function_call',
      name: tool.name,
      arguments: '{}',
      call_id: `call_${String(index)}`,
    }));
    expect(output.map((item) => item.name)).toEqual(['ns__run', 'ns__ns__run']);
    expect(responsesInputForUpstream(mapUpstreamOutput(output, registry))).toEqual(output);
  });

  it('keeps malformed custom arguments available as raw input', () => {
    const { registry } = transformResponsesTools([{ type: 'custom', name: 'apply_patch' }]);
    expect(mapUpstreamOutput([{ type: 'function_call', name: 'apply_patch', arguments: 'not-json' }], registry)).toMatchObject([
      { type: 'custom_tool_call', input: 'not-json' },
    ]);
    expect(mapUpstreamOutput([{ type: 'function_call', name: 'apply_patch', arguments: '"text"' }], registry)).toMatchObject([
      { type: 'custom_tool_call', input: '"text"' },
    ]);
  });

  it('derives output text only when upstream omitted it', () => {
    const response: ResponsesResponse = {
      id: 'response',
      object: 'response',
      model: 'qwen',
      status: 'completed',
      output: [
        { type: 'message', content: [{ type: 'output_text', text: 'one' }, null, { type: 'output_text', text: ' two' }] },
        { type: 'reasoning', content: [{ text: 'hidden' }] },
      ],
    };
    expect(mapUpstreamResponse(response, new Map()).output_text).toBe('one two');
    expect(mapUpstreamResponse({ ...response, output_text: 'provided' }, new Map()).output_text).toBe('provided');
  });

  it('preserves requests without tools and primitive input values', () => {
    const request: ResponsesRequest = { model: 'qwen', input: 0, metadata: { trace: true } };
    expect(responsesRequestForUpstream(request, [])).toEqual({ ...request, stream: false });
    expect(responsesInputForUpstream(null)).toBeNull();
    expect(responsesInputForUpstream([null, 'text', 1, { role: 'user', content: 'hello' }])).toEqual([
      null,
      'text',
      1,
      { role: 'user', content: 'hello' },
    ]);
  });

  it('maps forced tool choices to their transformed upstream names', () => {
    const tools: ResponsesTool[] = [
      { type: 'function', name: 'read.file' },
      { type: 'custom', name: 'apply.patch' },
      {
        type: 'namespace',
        name: 'mcp.time',
        tools: [{ type: 'function', name: 'get.current' }],
      },
    ];
    const { responseTools, registry } = transformResponsesTools(tools);

    expect(
      responsesRequestForUpstream(
        { model: 'qwen', tools, tool_choice: { type: 'function', name: 'read.file' } },
        responseTools,
        false,
        registry,
      ),
    ).toMatchObject({ tool_choice: 'required', tools: [{ type: 'function', name: 'read_file' }] });
    expect(
      responsesRequestForUpstream(
        { model: 'qwen', tools, tool_choice: { type: 'custom', name: 'apply.patch' } },
        responseTools,
        false,
        registry,
      ),
    ).toMatchObject({ tool_choice: 'required', tools: [{ type: 'function', name: 'apply_patch' }] });
    expect(
      responsesRequestForUpstream(
        {
          model: 'qwen',
          tools,
          tool_choice: { type: 'function', name: 'get.current', namespace: 'mcp.time' },
        },
        responseTools,
        false,
        registry,
      ),
    ).toMatchObject({ tool_choice: 'required', tools: [{ type: 'function', name: 'mcp_time__get_current' }] });
  });

  it.each(['auto', 'required'])('translates every allowed tool in %s mode', (mode) => {
    const tools: ResponsesTool[] = [
      { type: 'function', name: 'read.file' },
      { type: 'custom', name: 'apply_patch' },
      { type: 'namespace', name: 'mcp.time', tools: [{ name: 'now' }] },
    ];
    const { responseTools, registry } = transformResponsesTools(tools);
    const toolChoice = {
      type: 'allowed_tools',
      mode,
      tools: [
        { type: 'function', name: 'read.file' },
        { type: 'custom', name: 'apply_patch' },
        { type: 'function', namespace: 'mcp.time', name: 'now' },
      ],
    };
    for (const stream of [false, true]) {
      expect(
        responsesRequestForUpstream({ model: 'qwen', tools, tool_choice: toolChoice }, responseTools, stream, registry).tool_choice,
      ).toEqual({
        type: 'allowed_tools',
        mode,
        tools: [
          { type: 'function', name: 'read_file' },
          { type: 'function', name: 'apply_patch' },
          { type: 'function', name: 'mcp_time__now' },
        ],
      });
    }
    expect(toolChoice.tools[1]?.type).toBe('custom');
    expect(toolChoice.tools[2]?.namespace).toBe('mcp.time');
  });

  it.each([
    { mode: 'none', tools: [{ type: 'function', name: 'tool' }] },
    { mode: 'auto', tools: {} },
    { mode: 'auto', tools: [] },
    { mode: 'auto', tools: [null] },
    { mode: 'auto', tools: [[]] },
    { mode: 'auto', tools: [{ type: 'custom', name: '' }] },
    { mode: 'auto', tools: [{ type: 'function' }] },
    { mode: 'auto', tools: [{ type: 'unknown', name: 'tool' }] },
  ])('rejects invalid allowed-tools choices: $mode / $tools', (choice) => {
    expect(() => responsesRequestForUpstream({ model: 'qwen', tool_choice: { type: 'allowed_tools', ...choice } }, [])).toThrow();
  });

  it('uses default function schemas and combines namespace descriptions', () => {
    const { responseTools } = transformResponsesTools([
      {
        type: 'namespace',
        name: 'mcp__time',
        description: 'Server description',
        tools: [{ name: 'now', description: 'Tool description', strict: false }],
      },
    ]);
    expect(responseTools[0]).toMatchObject({
      type: 'function',
      name: 'mcp__time__now',
      description: 'Server description\n\nTool description',
      strict: false,
      parameters: { type: 'object', properties: {}, additionalProperties: true },
    });
  });

  it.each([
    { response: new Response('not-json'), message: 'Upstream returned invalid JSON' },
    { response: Response.json({ status: 'completed' }), message: 'Upstream returned an invalid Responses object' },
  ])('rejects malformed non-streaming upstream responses', async ({ response, message }) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    await expect(
      completeResponses(
        { model: 'qwen', input: 'hello' },
        { listen: { host: '127.0.0.1', port: 0 }, upstream: { baseUrl: 'http://llama.invalid/v1' } },
      ),
    ).rejects.toThrow(message);
    expect(fetch).toHaveBeenCalledOnce();
    fetch.mockRestore();
  });
});

describe('additional tool request translation', () => {
  const read: ResponsesTool = {
    type: 'function',
    name: 'read.file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    strict: false,
  };
  const withdrawTool = 'The following tools are no longer available. Do not call them:';
  const withdrawNamespace =
    'The following namespaces are no longer available. Do not call tools in them unless those tools are declared in a later update:';

  it.each([false, true])('moves envelope tools into the upstream declarations (mixed=%s)', async (mixed) => {
    const user = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Read the fixture.' }] };
    const developer = developerNotice('Leave existing messages in order.');
    const result = await translatedRequest({
      model: 'qwen',
      ...(mixed ? { tools: [{ name: 'status' }] } : {}),
      input: [developer, { ...envelope(read), id: 'at_read' }, user],
      previous_response_id: null,
    });
    expect(result.input).toEqual([developer, user]);
    expect(result.tools?.map(({ name }) => name)).toEqual(mixed ? ['status', 'read_file'] : ['read_file']);
    expect(result.tools?.at(-1)).toMatchObject({ type: 'function', parameters: read.parameters, strict: false });
  });

  it.each([{ tools: [] }, { tools: [{ ...read, defer_loading: true }] }])(
    'sends an explicit empty list after consuming %j',
    async ({ tools }) => {
      await expect(translatedRequest({ model: 'qwen', input: [envelope(...tools)] })).resolves.toMatchObject({
        input: [],
        tools: [],
      });
    },
  );

  it('keeps tools omitted for a notice-only request with no declarations', async () => {
    const notice = developerNotice(`${withdrawTool}\n- read.file`);
    const result = await translatedRequest({ model: 'qwen', input: [notice] });
    expect(result.input).toEqual([notice]);
    expect(result).not.toHaveProperty('tools');
  });

  it('applies disclosure, deferral, combined withdrawal, and reactivation in input order', async () => {
    const namespace: ResponsesTool = { type: 'namespace', name: 'editor', tools: [{ name: 'find' }] };
    const notice = developerNotice(`${withdrawNamespace}\n- editor\n\n${withdrawTool}\n- read.file\n- missing`);
    const input = [
      envelope(read, namespace, { name: 'status' }),
      envelope({ ...read, defer_loading: true }),
      envelope(read),
      notice,
      envelope(read),
    ];
    const expected = [
      ['editor__find', 'read_file', 'status'],
      ['editor__find', 'status'],
      ['editor__find', 'read_file', 'status'],
      ['status'],
      ['read_file', 'status'],
    ];
    for (const [index, aliases] of expected.entries()) {
      const result = await translatedRequest({ model: 'qwen', input: input.slice(0, index + 1) });
      expect(result.tools?.map(({ name }) => name).sort()).toEqual(aliases);
      expect(result.input).toEqual(index >= 3 ? [notice] : []);
    }

    const compacted = await translatedRequest({ model: 'qwen', input: [envelope(namespace)] });
    expect(compacted.tools?.map(({ name }) => name)).toEqual(['editor__find']);
  });

  it('coalesces equivalent definitions and applies a later schema', async () => {
    const equivalent = { ...read, parameters: { required: ['path'], properties: { path: { type: 'string' } }, type: 'object' } };
    const updated = { ...read, parameters: { type: 'object', properties: { uri: { type: 'string' } }, required: ['uri'] } };
    const result = await translatedRequest({ model: 'qwen', input: [envelope(read, equivalent), envelope(updated)] });
    expect(result.tools).toMatchObject([{ name: 'read_file', parameters: updated.parameters }]);
  });

  it('allows a later definition to replace a retired top-level declaration', async () => {
    const updated = { ...read, strict: true };
    const deferred = envelope({ ...read, defer_loading: true });
    const removed = developerNotice(`${withdrawTool}\n- read.file`);
    for (const retired of [deferred, removed]) {
      const result = await translatedRequest({ model: 'qwen', tools: [read], input: [retired, envelope(updated)] });
      expect(result.tools).toMatchObject([{ name: 'read_file', strict: true }]);
    }
  });

  it('rejects conflicting declarations and aliases shared with replayed calls', async () => {
    const updated = { ...read, strict: true };
    const replay = { type: 'function_call', id: 'item_one', call_id: 'call_one', name: 'read.file', arguments: '{}' };
    const cases: ResponsesRequest[] = [
      { model: 'qwen', tools: [read], input: [envelope(updated)] },
      { model: 'qwen', input: [envelope(read, updated)] },
      {
        model: 'qwen',
        input: [envelope(read), developerNotice(`${withdrawTool}\n- read.file`), envelope({ type: 'custom', name: 'read.file' })],
      },
      { model: 'qwen', input: [replay, envelope({ name: 'read_file' })] },
      { model: 'qwen', input: [replay, envelope({ type: 'custom', name: 'read.file' })] },
    ];
    for (const candidate of cases) await expectRejected(candidate);
    await expect(
      translatedRequest({
        model: 'qwen',
        input: [replay, envelope({ name: 'read_file' }, { name: 'status' })],
        tool_choice: { type: 'function', name: 'status' },
      }),
    ).rejects.toThrow('Transformed tool name collision: read_file');

    const repeated = { ...replay, id: 'item_two', call_id: 'call_two' };
    const result = await translatedRequest({ model: 'qwen', input: [envelope(read), replay, repeated] });
    expect(result.input).toEqual([
      { ...replay, name: 'read_file' },
      { ...repeated, name: 'read_file' },
    ]);
  });

  it('applies namespace description updates and clears without altering multipart developer messages', async () => {
    const declaration: ResponsesTool = {
      type: 'namespace',
      name: 'editor',
      description: 'Old instructions.',
      tools: [
        { name: 'find', description: 'Find text.' },
        { name: 'list', description: 'List files.' },
      ],
    };
    const update = developerNotice('Keep this part.', 'Updated instructions for the editor namespace:\nRead-only tools.', 'Keep this too.');
    const clear = developerNotice('The editor namespace no longer has additional instructions.', 'Keep this last.');
    const updated = await translatedRequest({ model: 'qwen', input: [envelope(declaration), update] });
    expect(updated.tools?.map(({ description }) => description)).toEqual([
      'Read-only tools.\n\nFind text.',
      'Read-only tools.\n\nList files.',
    ]);
    expect(updated.input).toEqual([update]);

    const cleared = await translatedRequest({ model: 'qwen', input: [envelope(declaration), update, clear] });
    expect(cleared.tools?.map(({ description }) => description)).toEqual(['Find text.', 'List files.']);
    expect(cleared.input).toEqual([update, clear]);
  });

  describe('namespace description notices without active members', () => {
    const editor: ResponsesTool = {
      type: 'namespace',
      name: 'editor',
      tools: [{ name: 'find', description: 'Find text.' }],
    };
    const update = developerNotice('Updated instructions for the editor namespace:\nRead-only tools.');
    const clear = developerNotice('The editor namespace no longer has additional instructions.');
    const withdrawal = developerNotice(`${withdrawNamespace}\n- editor`);

    it.each([false, true])('inherits the notice or uses the explicit declaration (after withdrawal=%s)', async (withdrawn) => {
      const input = withdrawn ? [envelope(editor), withdrawal, update] : [update];
      const inactive = await translatedRequest({ model: 'qwen', input });
      if (withdrawn) {
        expect(inactive.tools).toEqual([]);
      } else {
        expect(inactive).not.toHaveProperty('tools');
      }

      const inherited = await translatedRequest({ model: 'qwen', input: [...input, envelope(editor)] });
      expect(inherited.tools).toMatchObject([{ name: 'editor__find', description: 'Read-only tools.\n\nFind text.' }]);

      const explicit = await translatedRequest({
        model: 'qwen',
        input: [...input, envelope({ ...editor, description: 'Editor instructions.' })],
      });
      expect(explicit.tools).toMatchObject([{ name: 'editor__find', description: 'Editor instructions.\n\nFind text.' }]);
    });

    it.each([
      { label: 'whole-namespace withdrawal after an active update', input: [envelope(editor), update, withdrawal] },
      { label: 'whole-namespace withdrawal before the first declaration', input: [update, withdrawal] },
      { label: 'clear notice after withdrawal and a pending update', input: [envelope(editor), withdrawal, update, clear] },
    ])('clears recorded instructions on $label', async ({ input }) => {
      const result = await translatedRequest({ model: 'qwen', input: [...input, envelope(editor)] });
      expect(result.tools).toMatchObject([{ name: 'editor__find', description: 'Find text.' }]);
    });
  });

  it('restricts the exact callable aliases and supports the existing hosted search mapping', async () => {
    const base = {
      model: 'qwen',
      tools: [{ type: 'web_search' }],
      input: [envelope(read, { name: 'status' }, { type: 'namespace', name: 'mcp__search', tools: [{ name: 'find' }] })],
    };
    const options = { webSearchTool: { namespace: 'mcp__search', tool: 'find' } };
    const readChoice = { type: 'function', name: 'read.file' };
    const searchChoice = { type: 'web_search' };
    const choices = [
      { selector: readChoice, mode: 'required', aliases: ['read_file'] },
      { selector: searchChoice, mode: 'required', aliases: ['mcp__search__find'] },
      ...['auto', 'required'].map((mode) => ({
        selector: { type: 'allowed_tools', mode, tools: [readChoice, searchChoice] },
        mode,
        aliases: ['mcp__search__find', 'read_file'],
      })),
    ];
    for (const { selector, mode, aliases } of choices) {
      const result = await translatedRequest({ ...base, tool_choice: selector }, options);
      expect(result.tool_choice).toBe(mode);
      expect(result.tools?.map(({ name }) => name).sort()).toEqual(aliases);
    }
    await expect(translatedRequest({ ...base, tool_choice: 'none' }, options)).resolves.toMatchObject({ tool_choice: 'none' });
  });

  it('rejects unavailable or aliased selections and native tool overrides before upstream', async () => {
    const group: ResponsesTool = { type: 'namespace', name: 'mcp__editor', tools: [{ name: 'find' }] };
    const base = { model: 'qwen', input: [envelope(read, group)] };
    const readChoice = { type: 'function', name: 'read.file' };
    const cases = [
      { ...base, tool_choice: { ...readChoice, name: 'read_file' } },
      { ...base, input: [envelope({ ...read, defer_loading: true })], tool_choice: readChoice },
      { ...base, input: [...base.input, developerNotice(`${withdrawTool}\n- read.file`)], tool_choice: readChoice },
      { ...base, tool_choice: readChoice, extra_params: { tools: [] } },
      { ...base, tool_choice: readChoice, extra_params: { tool_choice: 'auto' } },
    ];
    for (const candidate of cases) await expectRejected(candidate);
    await expectRejected(
      {
        ...base,
        tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', namespace: 'mcp__editor', name: 'find' }] },
      },
      { excludedMcpTools: [{ namespace: 'mcp__editor', tools: ['find'] }] },
    );
  });
});

describe('client tool search request translation', () => {
  const search: ResponsesTool = {
    type: 'tool_search',
    execution: 'client',
    description: 'Search for deferred tools.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'number' } },
      required: ['query'],
      additionalProperties: false,
    },
  };
  const namespace = 'mcp__files';
  const lookup: ResponsesTool = {
    type: 'function',
    name: 'lookup.file',
    description: 'Look up a file.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
    strict: true,
    defer_loading: true,
  };
  const lookupAlias = 'mcp__files__lookup_file';
  const patch: ResponsesTool = {
    type: 'custom',
    name: 'append.note',
    description: 'Append a note.',
    format: { type: 'grammar', syntax: 'lark', definition: 'start: "note"' },
    defer_loading: true,
  };
  const patchAlias = 'mcp__files__append_note';
  const standalone: ResponsesTool = { ...lookup, name: 'lookup.local', strict: false };
  const standaloneAlias = 'lookup_local';
  const group = (...tools: ResponsesTool[]): ResponsesTool => ({ type: 'namespace', name: namespace, description: 'File tools.', tools });
  const inventory = { [namespace]: { functions: { 'lookup.file': { deferred: true }, 'append.note': { deferred: true } } } };
  const metadata = (turn: JsonObject): JsonObject => ({ 'x-codex-turn-metadata': JSON.stringify(turn), fixture: 'keep' });
  const withInventory = (namespaces: JsonObject = inventory): JsonObject => metadata({ tool_namespaces_info: namespaces });
  const pair = (suffix: string, ...tools: ResponsesTool[]): [JsonObject, JsonObject] => {
    const callId = `search_${suffix}`;
    const argumentsObject = { query: 'file lookup', limit: 3 };
    return [
      {
        type: 'tool_search_call',
        id: `call_item_${suffix}`,
        call_id: callId,
        execution: 'client',
        status: 'completed',
        arguments: argumentsObject,
      },
      { type: 'tool_search_output', id: `result_item_${suffix}`, call_id: callId, execution: 'client', status: 'completed', tools },
    ];
  };
  const requestWithSearch = (input: JsonObject[], extra: Partial<ResponsesRequest> = {}): ResponsesRequest => ({
    model: 'qwen',
    tools: [search],
    input,
    client_metadata: withInventory(),
    ...extra,
  });
  const aliases = (request: ResponsesRequest) => request.tools?.map(({ name }) => name).sort();

  function expectSearchReplay(
    request: ResponsesRequest,
    callIndex: number,
    suffix: string,
    resultAliases: string[],
    outputIndex = callIndex + 1,
  ): void {
    expect(request.input).toBeInstanceOf(Array);
    const input = request.input as JsonObject[];
    const call = input[callIndex];
    const output = input[outputIndex];
    expect(call).toMatchObject({
      type: 'function_call',
      id: `call_item_${suffix}`,
      call_id: `search_${suffix}`,
      name: 'tool_search',
      arguments: '{"query":"file lookup","limit":3}',
    });
    expect(call).not.toHaveProperty('execution');
    expect(output).toMatchObject({ type: 'function_call_output', id: `result_item_${suffix}`, call_id: `search_${suffix}` });
    expect(output).not.toHaveProperty('tools');
    expect(output).not.toHaveProperty('execution');
    expect(typeof output?.output).toBe('string');
    const projected: unknown = JSON.parse(String(output?.output));
    if (resultAliases.length === 0) expect(output?.output).toBe('{"tools":[]}');
    expect(projected).toEqual({ tools: resultAliases });
  }

  it.each([false, true])('T14 lowers one client declaration and consumes the inventory (envelope=%s)', async (inEnvelope) => {
    const developer = developerNotice('Keep this instruction.');
    const user = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Find the fixture.' }] };
    const result = await translatedRequest({
      model: 'qwen',
      ...(inEnvelope ? {} : { tools: [search] }),
      input: [developer, ...(inEnvelope ? [envelope(search)] : []), user],
      client_metadata: metadata({ turn_id: 'turn-1', tool_namespaces_info: inventory, request_kind: 'normal' }),
    });
    expect(result.input).toEqual([developer, user]);
    expect(result.tools).toMatchObject([
      { type: 'function', name: 'tool_search', description: search.description, parameters: search.parameters },
    ]);
    expect(result.tools?.[0]).not.toHaveProperty('execution');
    expect(result.client_metadata).toEqual(metadata({ turn_id: 'turn-1', request_kind: 'normal' }));
  });

  it.each([false, true])('T16 replays an inactive search with an empty result (inventory=%s)', async (hasInventory) => {
    const result = await translatedRequest({
      model: 'qwen',
      tools: [{ name: 'status' }],
      input: pair('old', group(lookup)),
      ...(hasInventory ? { client_metadata: withInventory() } : {}),
    });
    expect(aliases(result)).toEqual(['status']);
    expectSearchReplay(result, 0, 'old', []);
  });

  it('T17 exposes discovered standalone, namespace function and custom tools, then restores and replays their identities', async () => {
    const before = developerNotice('Find the right tool for each action.');
    const after = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Use the fixture tools.' }] };
    const searchRequest = requestWithSearch([before, ...pair('all', standalone, group(lookup, patch)), after], {
      client_metadata: withInventory({ ...inventory, functions: { functions: { 'lookup.local': { deferred: true } } } }),
    });
    const nativeCalls = [
      { name: standaloneAlias, arguments: '{"path":"local.txt"}' },
      { name: lookupAlias, arguments: '{"path":"readme.txt"}' },
      { name: patchAlias, arguments: '{"input":"note"}' },
    ].map((call, index) => ({
      ...call,
      type: 'function_call',
      id: `call_item_${String(index)}`,
      call_id: `call_${String(index)}`,
      status: 'completed',
    }));
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ status: 'completed', output: nativeCalls }));
    let upstream: ResponsesRequest;
    let response: ResponsesResponse;
    try {
      response = await completeResponses(searchRequest, config);
      expect(fetch).toHaveBeenCalledOnce();
      const body = fetch.mock.calls[0]?.[1]?.body;
      if (typeof body !== 'string') throw new Error('Expected a JSON request body');
      upstream = JSON.parse(body) as ResponsesRequest;
    } finally {
      fetch.mockRestore();
    }
    expect(aliases(upstream)).toEqual([standaloneAlias, patchAlias, lookupAlias, 'tool_search']);
    expect(upstream.tools?.find(({ name }) => name === standaloneAlias)).toMatchObject({
      parameters: standalone.parameters,
      strict: false,
    });
    expect(upstream.tools?.find(({ name }) => name === lookupAlias)).toMatchObject({
      type: 'function',
      parameters: lookup.parameters,
      strict: true,
      description: 'File tools.\n\nLook up a file.',
    });
    const custom = upstream.tools?.find(({ name }) => name === patchAlias);
    expect(custom).toMatchObject({ type: 'function', parameters: { required: ['input'], additionalProperties: false } });
    expect(custom?.description).toContain('File tools.\n\nAppend a note.');
    expect(custom?.description).toContain('start: "note"');
    expect(upstream.input).toHaveLength(4);
    expect(upstream.input).toMatchObject([before, {}, {}, after]);
    expectSearchReplay(upstream, 1, 'all', [standaloneAlias, lookupAlias, patchAlias]);

    expect(response.output).toEqual([
      { ...nativeCalls[0], name: 'lookup.local' },
      { ...nativeCalls[1], name: 'lookup.file', namespace },
      {
        type: 'custom_tool_call',
        id: 'call_item_2',
        call_id: 'call_2',
        namespace,
        name: 'append.note',
        input: 'note',
        status: 'completed',
      },
    ]);
    const outputs = response.output.map(({ call_id, type }, index) => ({
      type: type === 'custom_tool_call' ? 'custom_tool_call_output' : 'function_call_output',
      id: `value_item_${String(index)}`,
      call_id,
      output: `fixture result ${String(index)}`,
    }));
    const followUp = await translatedRequest({
      ...searchRequest,
      input: [before, ...pair('all', standalone, group(lookup, patch)), after, ...response.output.flatMap((call, i) => [call, outputs[i]])],
    });
    expectSearchReplay(followUp, 1, 'all', [standaloneAlias, lookupAlias, patchAlias]);
    expect((followUp.input as JsonObject[]).slice(4)).toEqual(
      nativeCalls.flatMap((call, i) => [call, { ...outputs[i], type: 'function_call_output' }]),
    );
  });

  it('T18 prioritizes a direct schema, otherwise the latest eligible schema, and keeps an empty pair', async () => {
    const revised = { ...lookup, parameters: { type: 'object', required: ['uri'], properties: { uri: { type: 'string' } } } };
    const direct = { ...lookup, parameters: { type: 'object', properties: {} }, defer_loading: false };
    const input = [...pair('first', group(lookup)), ...pair('latest', group(revised)), ...pair('empty')];
    for (const directDeclaration of [[], [group(direct)]]) {
      const result = await translatedRequest(requestWithSearch(input, { tools: [search, ...directDeclaration] }));
      expect(aliases(result)).toEqual([lookupAlias, 'tool_search']);
      const hasDirect = directDeclaration.length > 0;
      expect(result.tools?.find(({ name }) => name === lookupAlias)?.parameters).toEqual(
        hasDirect ? direct.parameters : revised.parameters,
      );
      expectSearchReplay(result, 0, 'first', hasDirect ? [] : [lookupAlias]);
      expectSearchReplay(result, 2, 'latest', hasDirect ? [] : [lookupAlias]);
      expectSearchReplay(result, 4, 'empty', []);
    }
    const empty = await translatedRequest(requestWithSearch(pair('empty')));
    expect(aliases(empty)).toEqual(['tool_search']);
    expectSearchReplay(empty, 0, 'empty', []);
  });

  it('T19 rebuilds identically on retry, hides lost eligibility, and uses old or fresh schemas when it returns', async () => {
    const first = requestWithSearch(pair('first', group(lookup)));
    const original = await translatedRequest(first);
    expect(aliases(original)).toEqual([lookupAlias, 'tool_search']);
    expect(original.tools?.find(({ name }) => name === lookupAlias)?.parameters).toEqual(lookup.parameters);
    expectSearchReplay(original, 0, 'first', [lookupAlias]);
    for (const namespaces of [
      {},
      { [namespace]: { functions: {} } },
      { [namespace]: { functions: { 'lookup.file': { deferred: false } } } },
    ]) {
      const hidden = await translatedRequest({ ...first, client_metadata: withInventory(namespaces) });
      expect(aliases(hidden)).toEqual(['tool_search']);
      expectSearchReplay(hidden, 0, 'first', []);
      expect(await translatedRequest(first)).toEqual(original);
    }
    const fresh = { ...lookup, parameters: { type: 'object', properties: { uri: { type: 'string' } } } };
    const refreshed = await translatedRequest(requestWithSearch([...pair('first', group(lookup)), ...pair('fresh', group(fresh))]));
    expect(refreshed.tools?.find(({ name }) => name === lookupAlias)?.parameters).toEqual(fresh.parameters);
    expectSearchReplay(refreshed, 2, 'fresh', [lookupAlias]);
  });

  it.each(['defer', 'withdraw member', 'withdraw namespace'] as const)(
    'T20 retires a direct and discovered member on %s while preserving its sibling',
    async (action) => {
      const direct: ResponsesTool = { ...lookup, defer_loading: false };
      const oldCall = {
        type: 'function_call',
        name: lookup.name,
        namespace,
        id: 'item_lookup',
        call_id: 'call_lookup',
        arguments: '{"path":"fixture.txt"}',
      };
      const oldOutput = { type: 'function_call_output', id: 'item_lookup_result', call_id: 'call_lookup', output: 'fixture value' };
      const update = developerNotice(`Updated instructions for the ${namespace} namespace:\nUpdated file instructions.`);
      const changes = {
        defer: envelope(group({ ...direct, defer_loading: true })),
        'withdraw member': developerNotice(`The following tools are no longer available. Do not call them:\n- ${namespace}.lookup.file`),
        'withdraw namespace': developerNotice(
          `The following namespaces are no longer available. Do not call tools in them unless those tools are declared in a later update:\n- ${namespace}`,
        ),
      };
      const change = changes[action];
      const input = [envelope(group(direct)), ...pair('sibling', group(lookup, patch)), oldCall, oldOutput];
      const before = await translatedRequest(requestWithSearch(input));
      expect(aliases(before)).toEqual([patchAlias, lookupAlias, 'tool_search']);
      const retired = await translatedRequest(requestWithSearch([...input, change]));
      const updated = await translatedRequest(requestWithSearch([...input, change, update]));
      for (const [result, description] of [
        [retired, 'File tools.\n\nAppend a note.'],
        [updated, 'Updated file instructions.\n\nAppend a note.'],
      ] as const) {
        expect(aliases(result)).toEqual([patchAlias, 'tool_search']);
        expect(result.tools?.find(({ name }) => name === patchAlias)?.description).toContain(description);
        expectSearchReplay(result, 0, 'sibling', [patchAlias]);
        const replay = (result.input as JsonObject[]).slice(2, 4);
        expect(replay).toEqual([
          { type: 'function_call', name: lookupAlias, id: oldCall.id, call_id: oldCall.call_id, arguments: oldCall.arguments },
          oldOutput,
        ]);
      }
      const restored = await translatedRequest(requestWithSearch([...input, change, ...pair('fresh', group(lookup))]));
      expect(aliases(restored)).toEqual([patchAlias, lookupAlias, 'tool_search']);
      expectSearchReplay(restored, 0, 'sibling', [patchAlias]);
      expectSearchReplay(restored, action === 'defer' ? 4 : 5, 'fresh', [lookupAlias]);
    },
  );

  it.each([
    'Removed deferred tool namespaces:\n- mcp__files',
    'Removed deferred tool namespaces:\n- mcp__files: File tools.',
    'Removed:\n- mcp__files',
    'Removed:\n- mcp__files: File tools.',
  ])('T21 retires earlier results on a named removal (%j)', async (section) => {
    const oldPair = pair('old', group(lookup));
    const removal = developerNotice(`<tools>\n${section}\n</tools>`);
    const retired = await translatedRequest(requestWithSearch([...oldPair, removal]));
    expect(aliases(retired)).toEqual(['tool_search']);
    expectSearchReplay(retired, 0, 'old', []);
    expect((retired.input as JsonObject[])[2]).toEqual(removal);
    const restored = await translatedRequest(requestWithSearch([...oldPair, removal, ...pair('fresh', group(lookup))]));
    expect(aliases(restored)).toEqual([lookupAlias, 'tool_search']);
    expectSearchReplay(restored, 0, 'old', []);
    expectSearchReplay(restored, 3, 'fresh', [lookupAlias]);
  });

  it.each(['Removed deferred tool namespaces:\n... 1 additional namespaces omitted.', '1 more removed'])(
    'T21 treats a removal count as a hint (%j)',
    async (section) => {
      const count = developerNotice(`<tools>\n${section}\n</tools>`);
      const kept = await translatedRequest(requestWithSearch([...pair('old', group(lookup)), count]));
      expect(aliases(kept)).toEqual([lookupAlias, 'tool_search']);
      expectSearchReplay(kept, 0, 'old', [lookupAlias]);
    },
  );

  it('T22 retires earlier results on search withdrawal and requires a fresh result after redisclosure', async () => {
    const removal = developerNotice('The following tools are no longer available. Do not call them:\n- tool_search');
    const input = [envelope(search), ...pair('old', group(lookup)), removal];
    const history = (items: JsonObject[]) => requestWithSearch(items, { tools: [{ name: 'status' }] });
    const retired = await translatedRequest(history(input));
    expect(aliases(retired)).toEqual(['status']);
    expectSearchReplay(retired, 0, 'old', []);
    const redisclosed = await translatedRequest(history([...input, envelope(search)]));
    expect(aliases(redisclosed)).toEqual(['status', 'tool_search']);
    expectSearchReplay(redisclosed, 0, 'old', []);
    const [oldCall, lateOutput] = pair('late', group(lookup));
    const straddled = await translatedRequest(history([envelope(search), oldCall, removal, envelope(search), lateOutput]));
    expect(aliases(straddled)).toEqual(['status', 'tool_search']);
    expectSearchReplay(straddled, 0, 'late', [], 2);
    expect((straddled.input as JsonObject[])[1]).toEqual(removal);
    const rediscovered = await translatedRequest(history([...input, envelope(search), ...pair('fresh', group(lookup))]));
    expect(aliases(rediscovered)).toEqual([lookupAlias, 'status', 'tool_search']);
    expectSearchReplay(rediscovered, 0, 'old', []);
    expectSearchReplay(rediscovered, 3, 'fresh', [lookupAlias]);
  });

  it.each([false, true])(
    'T23 keeps ordinary tools on compaction and rebuilds only from retained evidence (inventory=%s)',
    async (hasInventory) => {
      const compact = requestWithSearch(pair('retained', group(lookup)), {
        tools: [search, { name: 'status' }],
        client_metadata: metadata({ request_kind: 'compaction', ...(hasInventory ? { tool_namespaces_info: inventory } : {}) }),
      });
      const result = await translatedRequest(compact);
      expect(aliases(result)).toEqual(['status']);
      expectSearchReplay(result, 0, 'retained', []);
      expect(result.client_metadata).toEqual(metadata({ request_kind: 'compaction' }));

      const retained = await translatedRequest({ ...compact, client_metadata: withInventory() });
      expect(aliases(retained)).toEqual([lookupAlias, 'status', 'tool_search']);
      expectSearchReplay(retained, 0, 'retained', [lookupAlias]);
      const lost = await translatedRequest({ ...compact, input: [], client_metadata: withInventory() });
      expect(aliases(lost)).toEqual(['status', 'tool_search']);
    },
  );

  it('T24 lowers typed selectors and filters skipped tools from replay as well as the callable list', async () => {
    const options = { excludedMcpTools: [{ namespace, tools: ['append.note'] }] };
    const base = requestWithSearch(pair('restricted', group(lookup, patch)), { tools: [search, { name: 'status' }] });
    const discover = { type: 'tool_search' };
    const selectLookup = { type: 'function', namespace, name: 'lookup.file' };
    const forced = await translatedRequest({ ...base, tool_choice: discover }, options);
    expect(aliases(forced)).toEqual(['tool_search']);
    expect(forced.tool_choice).toBe('required');
    expectSearchReplay(forced, 0, 'restricted', []);

    for (const mode of ['auto', 'required']) {
      const allowed = await translatedRequest(
        { ...base, tool_choice: { type: 'allowed_tools', tools: [selectLookup, discover], mode } },
        options,
      );
      expect(aliases(allowed)).toEqual([lookupAlias, 'tool_search']);
      expect(allowed.tool_choice).toBe(mode);
      expectSearchReplay(allowed, 0, 'restricted', [lookupAlias]);
    }
    const none = await translatedRequest({ ...base, tool_choice: 'none' }, options);
    expect(none.tool_choice).toBe('none');
    expectSearchReplay(none, 0, 'restricted', []);
  });
});
