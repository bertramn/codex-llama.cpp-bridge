import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, loadConfig } from '../src/server.js';
import type { BridgeConfig, JsonObject } from '../src/types.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

interface HttpResult {
  status: number;
  text: string;
  headers: http.IncomingHttpHeaders;
}

async function request(
  port: number,
  method: string,
  requestPath: string,
  body?: string,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: requestPath,
        headers: {
          ...headers,
          ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('aborted', () => {
          reject(new Error('response aborted'));
        });
        res.on('error', reject);
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

async function withBridge<T>(config: BridgeConfig, callback: (port: number) => Promise<T>): Promise<T> {
  const server = createServer(config);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await callback((server.address() as AddressInfo).port);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
}

function bridgeConfig(overrides: Partial<BridgeConfig> = {}): BridgeConfig {
  return {
    listen: { host: '127.0.0.1', port: 0 },
    upstream: { baseUrl: 'http://llama.invalid/v1' },
    ...overrides,
  };
}

function mockFetch(handler: (url: URL, init: RequestInit | undefined) => Response | Promise<Response>): void {
  globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    return Promise.resolve(handler(url, init));
  });
}

function sse(events: (JsonObject | string)[]): Response {
  const body = events
    .map((event) => {
      if (typeof event === 'string') return event;
      return `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
    })
    .join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}

function sseEvents(text: string): JsonObject[] {
  return [...text.matchAll(/^data: (.+)$/gm)].map((match) => JSON.parse(match[1] ?? '') as JsonObject);
}

describe('additional tools over HTTP', () => {
  const tool = {
    type: 'namespace',
    name: 'editor',
    tools: [
      {
        type: 'custom',
        name: 'apply_patch',
        format: { type: 'grammar', syntax: 'lark', definition: 'start: "PATCH"' },
      },
    ],
  };
  const envelope = { type: 'additional_tools', role: 'developer', tools: [tool] };
  const withdrawal = (name: string): JsonObject => ({
    type: 'message',
    role: 'developer',
    content: [{ type: 'input_text', text: `The following tools are no longer available. Do not call them:\n- ${name}` }],
  });

  it.each([false, true])('rejects conflicting namespace descriptions in one envelope (stream=%s)', async (stream) => {
    mockFetch(() => Response.json({ status: 'completed', output: [] }));
    const namespace = { type: 'namespace', name: 'editor', tools: [{ type: 'function', name: 'find' }] };
    const body = {
      model: 'fixture',
      stream,
      input: [
        {
          ...envelope,
          tools: [
            { ...namespace, description: 'First.' },
            { ...namespace, description: 'Second.' },
          ],
        },
      ],
    };

    await withBridge(bridgeConfig(), async (port) => {
      const result = await request(port, 'POST', '/v1/responses', JSON.stringify(body));
      expect(result.status).toBe(400);
      expect(result.headers['content-type']).toContain('application/json');
      expect(JSON.parse(result.text) as unknown).toMatchObject({ error: { message: 'Conflicting namespace descriptions: editor' } });
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });
  });

  it.each([false, true])('rejects invalid envelopes, notices, and continuations before upstream (stream=%s)', async (stream) => {
    mockFetch(() => Response.json({ status: 'completed', output: [] }));
    const invalidBodies: JsonObject[] = [
      { input: [{ ...envelope, role: 'user' }] },
      { input: [{ ...envelope, id: 42 }] },
      { input: [{ ...envelope, tools: {} }] },
      { input: [{ ...envelope, tools: [{ type: 'function', name: 'status', defer_loading: 'true' }] }] },
      { input: [{ ...envelope, tools: [{ type: 'tool_search' }] }] },
      { input: [envelope, withdrawal('')] },
      { input: [envelope, withdrawal('editor.apply_patch')], tools: [{ type: 'function', name: 'editor.apply_patch' }] },
      { input: [envelope], previous_response_id: 'resp_previous' },
      { input: [withdrawal('editor.apply_patch')], previous_response_id: 'resp_previous' },
    ];
    await withBridge(bridgeConfig(), async (port) => {
      for (const body of invalidBodies) {
        const result = await request(port, 'POST', '/v1/responses', JSON.stringify({ model: 'qwen', stream, ...body }));
        expect(result.status, JSON.stringify(body)).toBe(400);
        expect(result.headers['content-type']).toContain('application/json');
      }
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });
  });

  it.each([false, true])('restores the custom call and replays it after withdrawal (stream=%s)', async (stream) => {
    const call = {
      type: 'function_call',
      id: 'item_patch',
      call_id: 'call_patch',
      name: 'editor__apply_patch',
      arguments: '{"input":"PATCH"}',
      status: 'completed',
    };
    const notice = withdrawal('editor.apply_patch');
    const resultItem = { type: 'custom_tool_call_output', id: 'item_result', call_id: call.call_id, output: 'patch applied' };
    const mappedCall = {
      type: 'custom_tool_call',
      id: call.id,
      call_id: call.call_id,
      namespace: 'editor',
      name: 'apply_patch',
      input: 'PATCH',
      status: 'completed',
    };
    const upstreamRequests: JsonObject[] = [];
    mockFetch((_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected a JSON request body');
      upstreamRequests.push(JSON.parse(init.body) as JsonObject);
      const first = upstreamRequests.length === 1;
      const response = { status: 'completed', output: first ? [call] : [] };
      return stream
        ? sse([
            ...(first
              ? [
                  { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
                  { type: 'response.function_call_arguments.delta', output_index: 0, item_id: call.id, delta: call.arguments },
                  { type: 'response.output_item.done', output_index: 0, item: call },
                ]
              : []),
            { type: 'response.completed', response },
          ])
        : Response.json(response);
    });

    await withBridge(bridgeConfig(), async (port) => {
      const first = await request(port, 'POST', '/v1/responses', JSON.stringify({ model: 'qwen', stream, input: [envelope] }));
      expect(first.status).toBe(200);
      if (stream) {
        const events = sseEvents(first.text);
        expect(events.map(({ type }) => type)).toEqual(['response.output_item.added', 'response.output_item.done', 'response.completed']);
        expect(events.slice(0, 2).map(({ item }) => item)).toEqual([mappedCall, mappedCall]);
        expect(events[2]?.response).toMatchObject({ output: [mappedCall] });
      } else {
        expect(JSON.parse(first.text) as unknown).toMatchObject({ output: [mappedCall] });
      }

      const next = await request(
        port,
        'POST',
        '/v1/responses',
        JSON.stringify({ model: 'qwen', stream, input: [envelope, mappedCall, resultItem, notice] }),
      );
      expect(next.status).toBe(200);
      const nextOutput: unknown = stream ? sseEvents(next.text).at(-1)?.response : JSON.parse(next.text);
      expect(nextOutput).toMatchObject({ status: 'completed', output: [] });
    });

    const grammar: unknown = expect.stringContaining('start: "PATCH"');
    expect(upstreamRequests).toMatchObject([
      {
        input: [],
        tools: [
          {
            type: 'function',
            name: call.name,
            description: grammar,
            parameters: { required: ['input'] },
          },
        ],
      },
      { input: [call, { ...resultItem, type: 'function_call_output' }, notice], tools: [] },
    ]);
  });

  it.each([
    { stream: false, terminalOnly: true, forbiddenBy: 'allowed_tools' },
    { stream: true, terminalOnly: false, forbiddenBy: 'allowed_tools' },
    { stream: true, terminalOnly: true, forbiddenBy: 'none' },
    { stream: false, terminalOnly: true, forbiddenBy: 'named' },
    { stream: true, terminalOnly: false, forbiddenBy: 'named' },
  ])(
    'rejects an upstream call forbidden by $forbiddenBy (stream=$stream, terminalOnly=$terminalOnly)',
    async ({ stream, terminalOnly, forbiddenBy }) => {
      const call = { type: 'function_call', id: 'item_status', call_id: 'call_status', name: 'status', arguments: '{}' };
      const response = { status: 'completed', output: [call] };
      let signal: AbortSignal | undefined;
      mockFetch((_url, init) => {
        signal = init?.signal ?? undefined;
        return stream
          ? sse([
              ...(terminalOnly ? [] : [{ type: 'response.output_item.added', output_index: 0, item: call }]),
              { type: 'response.completed', response },
            ])
          : Response.json(response);
      });
      const body =
        forbiddenBy === 'named'
          ? { tools: [{ name: 'status' }, { name: 'usage_probe' }], tool_choice: { type: 'function', name: 'usage_probe' } }
          : {
              input: [envelope],
              tools: [{ name: 'status' }],
              tool_choice:
                forbiddenBy === 'none'
                  ? 'none'
                  : { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'custom', namespace: 'editor', name: 'apply_patch' }] },
            };

      await withBridge(bridgeConfig(), async (port) => {
        const result = await request(port, 'POST', '/v1/responses', JSON.stringify({ model: 'qwen', stream, ...body }));
        if (stream) {
          expect(sseEvents(result.text).map(({ type }) => type)).toEqual(['response.failed']);
          expect(signal?.aborted).toBe(true);
        } else {
          expect(result.status).toBe(502);
          expect(JSON.parse(result.text) as unknown).not.toHaveProperty('output');
        }
      });
    },
  );

  it('aborts streaming generation after the client disconnects', async () => {
    const { promise: started, resolve: notifyStarted } = Promise.withResolvers<AbortSignal>();
    mockFetch((_url, init) => {
      const signal = init?.signal;
      if (!signal) throw new Error('Expected an upstream abort signal');
      notifyStarted(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    await withBridge(bridgeConfig(), async (port) => {
      const client = http.request({ host: '127.0.0.1', port, path: '/v1/responses', method: 'POST' });
      client.on('error', () => {
        // An intentional disconnect can reset the socket.
      });
      client.end(JSON.stringify({ model: 'qwen', stream: true, input: [envelope] }));
      const signal = await started;
      client.destroy();
      await vi.waitFor(() => {
        expect(signal.aborted).toBe(true);
      });
    });
  });
});

describe('client tool search over HTTP', () => {
  const declaration = {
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
  const member = { type: 'function', name: 'lookup', defer_loading: true, parameters: { type: 'object' } };
  const memberAlias = 'mcp__files__lookup';
  const group = { type: 'namespace', name: namespace, tools: [member] };
  const inventory = { [namespace]: { name: namespace, functions: { lookup: { name: 'lookup', direct: false, deferred: true } } } };
  const metadata = (namespaces: unknown = inventory) => ({ 'x-codex-turn-metadata': JSON.stringify({ tool_namespaces_info: namespaces }) });
  const searchCall = {
    type: 'tool_search_call',
    id: 'search_call_item',
    call_id: 'search_call',
    execution: 'client',
    status: 'completed',
    arguments: { query: 'find fixture' },
  };
  const searchOutput = {
    type: 'tool_search_output',
    id: 'search_output_item',
    call_id: searchCall.call_id,
    execution: 'client',
    status: 'completed',
    tools: [group],
  };
  const nativeSearch = {
    type: 'function_call',
    id: 'search_native_item',
    call_id: 'search_native_call',
    name: 'tool_search',
    arguments: '{"query":" find fixture ","limit":2}',
    status: 'completed',
  };
  const answeredSearch = {
    type: 'tool_search_call',
    id: nativeSearch.id,
    call_id: nativeSearch.call_id,
    arguments: { query: ' find fixture ', limit: 2 },
    execution: 'client',
    status: 'completed',
  };
  const searchBody = (stream: boolean, extra: JsonObject = {}): JsonObject => ({
    model: 'qwen',
    stream,
    tools: [declaration],
    client_metadata: metadata(),
    ...extra,
  });
  const done = (item: JsonObject = nativeSearch, index = 0): JsonObject => ({
    type: 'response.output_item.done',
    output_index: index,
    item,
  });
  const added = (item: JsonObject = nativeSearch, index = 0): JsonObject => ({
    type: 'response.output_item.added',
    output_index: index,
    item: { ...item, status: 'in_progress', arguments: '' },
  });
  const terminal = (status: string, ...output: JsonObject[]): JsonObject => ({
    type: `response.${status}`,
    response: { id: 'resp_fixture', object: 'response', model: 'qwen', status, output },
  });
  const submit = (port: number, body: JsonObject, headers: Record<string, string> = {}): Promise<HttpResult> =>
    request(port, 'POST', '/v1/responses', JSON.stringify(body), { 'content-type': 'application/json', ...headers });

  async function expectRejectedSearchRequests(
    stream: boolean,
    cases: { label: string; body: JsonObject; headers?: Record<string, string> }[],
    options: Partial<BridgeConfig> = {},
  ): Promise<void> {
    mockFetch(() => Response.json({ status: 'completed', output: [] }));
    await withBridge(bridgeConfig(options), async (port) => {
      for (const { label, body, headers } of cases) {
        const result = await submit(port, searchBody(stream, body), headers);
        expect(result.status, label).toBe(400);
        expect(result.headers['content-type'], label).toContain('application/json');
        expect(JSON.parse(result.text) as unknown, label).toMatchObject({ error: { message: expect.any(String) as unknown } });
        expect(globalThis.fetch, label).not.toHaveBeenCalled();
      }
    });
  }

  it.each([false, true])('T15 blocks a deferred tool before a matched result (stream=%s)', async (stream) => {
    const prematureCall = { ...nativeSearch, name: memberAlias, arguments: '{}' };
    await withBridge(bridgeConfig(), async (port) => {
      for (const tools of [[declaration], [declaration, group]]) {
        for (const attempt of [false, true]) {
          let upstream: JsonObject | undefined;
          let signal: AbortSignal | undefined;
          mockFetch((_url, init) => {
            if (typeof init?.body !== 'string') throw new Error('Expected an upstream request body');
            upstream = JSON.parse(init.body) as JsonObject;
            signal = init.signal ?? undefined;
            const call = attempt ? prematureCall : nativeSearch;
            return stream ? sse([done(call), terminal('completed', call)]) : Response.json({ status: 'completed', output: [call] });
          });
          const result = await submit(port, searchBody(stream, { tools }));
          expect(upstream?.tools).toMatchObject([{ type: 'function', name: 'tool_search' }]);
          if (!attempt) {
            expect(result.status).toBe(200);
            if (stream) expect(sseEvents(result.text)[0]?.item).toEqual(answeredSearch);
            else expect(JSON.parse(result.text) as unknown).toMatchObject({ output: [answeredSearch] });
          } else if (stream) {
            expect(sseEvents(result.text).map(({ type }) => type)).toEqual(['response.failed']);
            expect(signal?.aborted).toBe(true);
          } else {
            expect(result.status).toBe(502);
            expect(JSON.parse(result.text) as unknown).not.toHaveProperty('output');
          }
        }
      }
    });
  });

  it.each([false, true])('T24 rejects excluded, withdrawn and wrongly typed selectors before upstream (stream=%s)', async (stream) => {
    const withdraw = {
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text: 'The following tools are no longer available. Do not call them:\n- tool_search' }],
    };
    const excluded = { type: 'function', namespace, name: member.name };
    const options = { excludedMcpTools: [{ namespace, tools: [member.name] }] };
    await expectRejectedSearchRequests(
      stream,
      [
        { label: 'excluded member', body: { input: [searchCall, searchOutput], tool_choice: excluded } },
        {
          label: 'excluded member in allowed tools',
          body: { input: [searchCall, searchOutput], tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [excluded] } },
        },
        { label: 'withdrawn search', body: { input: [searchCall, searchOutput, withdraw], tool_choice: { type: 'tool_search' } } },
        { label: 'ordinary function choice for search', body: { tool_choice: { type: 'function', name: 'tool_search' } } },
      ],
      options,
    );
  });

  it.each([false, true])('T24 blocks excluded discovered calls and blocks dispatch in none mode (stream=%s)', async (stream) => {
    const excludedCall = { ...nativeSearch, name: memberAlias, arguments: '{}' };
    await withBridge(bridgeConfig({ excludedMcpTools: [{ namespace, tools: [member.name] }] }), async (port) => {
      for (const [call, tool_choice] of [
        [excludedCall, 'auto'],
        [nativeSearch, 'none'],
      ] as const) {
        let signal: AbortSignal | undefined;
        mockFetch((_url, init) => {
          signal = init?.signal ?? undefined;
          return stream ? sse([done(call), terminal('completed', call)]) : Response.json({ status: 'completed', output: [call] });
        });
        const result = await submit(port, searchBody(stream, { input: [searchCall, searchOutput], tool_choice }));
        if (stream) {
          expect(sseEvents(result.text).map(({ type }) => type)).toEqual(['response.failed']);
          expect(signal?.aborted).toBe(true);
        } else {
          expect(result.status).toBe(502);
          expect(JSON.parse(result.text) as unknown).not.toHaveProperty('output');
        }
      }
    });
  });

  it.each([false, true])('T25 reserves the search alias in declarations and replay (stream=%s)', async (stream) => {
    const ordinary = { type: 'function', name: 'tool_search' };
    const collidingAlias = { type: 'function', name: 'tool.search' };
    const prior = { type: 'function_call', name: 'tool.search', call_id: 'ordinary_call', arguments: '{}' };
    await expectRejectedSearchRequests(stream, [
      { label: 'search declaration and ordinary declaration', body: { tools: [declaration, ordinary] } },
      { label: 'search declaration and aliased ordinary declaration', body: { tools: [declaration, collidingAlias] } },
      { label: 'search declaration and prior ordinary call', body: { input: [prior] } },
      { label: 'search history and ordinary declaration', body: { tools: [ordinary], input: [searchCall, searchOutput] } },
      { label: 'search history and prior ordinary call', body: { tools: [], input: [prior, searchCall, searchOutput] } },
    ]);

    const call = { ...nativeSearch, arguments: '{}' };
    mockFetch(() =>
      stream ? sse([added(call), done(call), terminal('completed', call)]) : Response.json({ status: 'completed', output: [call] }),
    );
    await withBridge(bridgeConfig(), async (port) => {
      const result = await submit(port, { model: 'qwen', stream, tools: [ordinary] });
      expect(result.status).toBe(200);
      if (stream)
        expect(
          sseEvents(result.text)
            .filter(({ type }) => type === 'response.output_item.done')
            .map(({ item }) => item),
        ).toEqual([call]);
      else expect(JSON.parse(result.text) as unknown).toMatchObject({ output: [call] });
    });
  });

  it.each([false, true])('T26 rejects malformed search pairs before upstream (stream=%s)', async (stream) => {
    await expectRejectedSearchRequests(stream, [
      { label: 'call without output', body: { input: [searchCall] } },
      { label: 'output without call', body: { input: [searchOutput] } },
      { label: 'duplicate call', body: { input: [searchCall, searchCall, searchOutput] } },
      { label: 'duplicate output', body: { input: [searchCall, searchOutput, searchOutput] } },
      { label: 'output before call', body: { input: [searchOutput, searchCall] } },
      { label: 'unfinished output', body: { input: [searchCall, { ...searchOutput, status: 'in_progress' }] } },
      {
        label: 'call ID shared with preceding function call',
        body: {
          input: [{ type: 'function_call', call_id: searchCall.call_id, name: 'status', arguments: '{}' }, searchCall, searchOutput],
        },
      },
      {
        label: 'call ID shared with subsequent custom call',
        body: { input: [searchCall, searchOutput, { type: 'custom_tool_call', call_id: searchCall.call_id, name: 'status', input: '' }] },
      },
      {
        label: 'call ID shared with a preceding ordinary function output',
        body: {
          input: [{ type: 'function_call_output', call_id: searchCall.call_id, output: 'ordinary result' }, searchCall, searchOutput],
        },
      },
      {
        label: 'call ID shared with a subsequent ordinary custom output',
        body: {
          input: [searchCall, searchOutput, { type: 'custom_tool_call_output', call_id: searchCall.call_id, output: 'ordinary result' }],
        },
      },
    ]);
  });

  it.each([false, true])('T27 rejects absent and invalid inventory before upstream (stream=%s)', async (stream) => {
    const metadataHeader = 'x-codex-turn-metadata';
    await expectRejectedSearchRequests(stream, [
      { label: 'no inventory', body: { client_metadata: undefined } },
      { label: 'header only', body: { client_metadata: undefined }, headers: metadata() },
      { label: 'metadata field is not an object', body: { client_metadata: [] } },
      { label: 'turn metadata is not a string', body: { client_metadata: { [metadataHeader]: {} } } },
      { label: 'malformed metadata JSON', body: { client_metadata: { [metadataHeader]: '{' } } },
      { label: 'metadata JSON is not an object', body: { client_metadata: { [metadataHeader]: '[]' } } },
      { label: 'malformed namespace map', body: { client_metadata: metadata([]) } },
      { label: 'malformed namespace entry', body: { client_metadata: metadata({ [namespace]: null }) } },
      { label: 'malformed member map', body: { client_metadata: metadata({ [namespace]: { functions: [] } }) } },
      { label: 'malformed member entry', body: { client_metadata: metadata({ [namespace]: { functions: { lookup: null } } }) } },
      { label: 'not Boolean', body: { client_metadata: metadata({ [namespace]: { functions: { lookup: { deferred: 'true' } } } }) } },
      { label: 'missing deferred flag', body: { client_metadata: metadata({ [namespace]: { functions: { lookup: {} } } }) } },
    ]);
  });

  it.each([false, true])('T28 rejects unsupported declarations, history and overrides before upstream (stream=%s)', async (stream) => {
    await expectRejectedSearchRequests(stream, [
      { label: 'missing description', body: { tools: [{ ...declaration, description: undefined }] } },
      { label: 'missing parameter schema', body: { tools: [{ ...declaration, parameters: undefined }] } },
      { label: 'malformed parameter schema', body: { tools: [{ ...declaration, parameters: [] }] } },
      { label: 'server declaration', body: { tools: [{ ...declaration, execution: 'server' }] } },
      { label: 'server call', body: { input: [{ ...searchCall, execution: 'server' }, searchOutput] } },
      { label: 'server output', body: { input: [searchCall, { ...searchOutput, execution: 'server' }] } },
      { label: 'search nested in a message', body: { input: [{ type: 'message', role: 'assistant', content: [searchCall] }] } },
      {
        label: 'search item in ordinary function output content',
        body: { input: [{ type: 'function_call_output', call_id: 'ordinary_call', output: [searchCall] }] },
      },
      {
        label: 'search item in ordinary custom output content',
        body: { input: [{ type: 'custom_tool_call_output', call_id: 'ordinary_call', output: [searchOutput] }] },
      },
      {
        label: 'nesting search in an ordinary tool output content part',
        body: {
          input: [
            {
              type: 'function_call_output',
              call_id: 'ordinary_call',
              output: [{ type: 'input_text', text: 'fixture', content: [searchCall] }],
            },
          ],
        },
      },
      { label: 'search call nested in search call input', body: { input: [{ ...searchCall, input: [searchCall] }, searchOutput] } },
      {
        label: 'search output nested in search output content',
        body: { input: [searchCall, { ...searchOutput, content: [searchOutput] }] },
      },
      {
        label: 'search call with developer message fields',
        body: { input: [{ ...searchCall, role: 'developer', content: 'fixture' }, searchOutput] },
      },
      {
        label: 'search output with developer message fields',
        body: { input: [searchCall, { ...searchOutput, role: 'developer', content: 'fixture' }] },
      },
      { label: 'encrypted search item', body: { input: [{ ...searchCall, encrypted_content: 'opaque' }, searchOutput] } },
      { label: 'malformed result tool list', body: { input: [searchCall, { ...searchOutput, tools: {} }] } },
      { label: 'unsupported result tool type', body: { input: [searchCall, { ...searchOutput, tools: [{ type: 'web_search' }] }] } },
      {
        label: 'missing standalone function result schema',
        body: { input: [searchCall, { ...searchOutput, tools: [{ ...member, parameters: undefined }] }] },
      },
      {
        label: 'missing namespace function result schema',
        body: { input: [searchCall, { ...searchOutput, tools: [{ ...group, tools: [{ ...member, parameters: undefined }] }] }] },
      },
      {
        label: 'missing namespace custom result format',
        body: {
          input: [searchCall, { ...searchOutput, tools: [{ ...group, tools: [{ type: 'custom', name: 'append', defer_loading: true }] }] }],
        },
      },
      {
        label: 'missing result deferral',
        body: { input: [searchCall, { ...searchOutput, tools: [{ ...group, tools: [{ ...member, defer_loading: undefined }] }] }] },
      },
      {
        label: 'result member is not deferred',
        body: { input: [searchCall, { ...searchOutput, tools: [{ ...group, tools: [{ ...member, defer_loading: false }] }] }] },
      },
      {
        label: 'conflicting result definitions',
        body: {
          input: [
            searchCall,
            { ...searchOutput, tools: [{ ...group, tools: [member, { ...member, parameters: { type: 'object', required: ['path'] } }] }] },
          ],
        },
      },
      { label: 'server continuation', body: { previous_response_id: 'previous_response' } },
      { label: 'tool list override', body: { extra_params: { tools: [] } } },
      { label: 'choice override', body: { extra_params: { tool_choice: 'auto' } } },
      {
        label: 'message override with history only',
        body: { tools: [], input: [searchCall, searchOutput], extra_params: { messages: [] } },
      },
    ]);
  });

  it('T28 preserves protocol lookalikes stored as ordinary tool data and schema values', async () => {
    const declarationWithData = {
      type: 'function',
      name: 'read_fixture',
      parameters: {
        type: 'object',
        properties: { example: { default: { type: 'tool_search_call', arguments: { query: 'fixture data' } } } },
      },
    };
    const output = {
      type: 'function_call_output',
      call_id: 'ordinary_call',
      output: { record: { type: 'tool_search_output', tools: [] } },
    };
    let upstream: JsonObject | undefined;
    mockFetch((_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected an upstream request body');
      upstream = JSON.parse(init.body) as JsonObject;
      return Response.json({ status: 'completed', output: [] });
    });
    await withBridge(bridgeConfig(), async (port) => {
      const body = searchBody(false, { tools: [declaration, declarationWithData], input: [output, searchCall, searchOutput] });
      expect((await submit(port, body)).status).toBe(200);
      expect(globalThis.fetch).toHaveBeenCalledOnce();
      expect(upstream?.tools).toEqual(expect.arrayContaining([expect.objectContaining(declarationWithData)]));
      expect(upstream?.input).toMatchObject([output, { type: 'function_call', name: 'tool_search' }, { type: 'function_call_output' }]);
    });
  });

  it('T29 enforces the body cap before parsing oversized search inventory or history', async () => {
    const base = searchBody(true, { input: [searchCall, searchOutput] });
    const limit = Buffer.byteLength(JSON.stringify(base)) + 10;
    const largeText = 'x'.repeat(limit);
    const oversized = [
      searchBody(true, { client_metadata: metadata({ [largeText]: { functions: {} } }) }),
      searchBody(true, { input: [searchCall, { ...searchOutput, tools: [{ ...group, description: largeText }] }] }),
    ];
    mockFetch(() => sse([terminal('completed')]));
    await withBridge(bridgeConfig({ maxRequestBodyBytes: limit }), async (port) => {
      expect((await submit(port, base)).status).toBe(200);
      expect(globalThis.fetch).toHaveBeenCalledOnce();
      for (const body of [...oversized.map((body) => JSON.stringify(body)), `${JSON.stringify(oversized[0])}{`]) {
        const result = await request(port, 'POST', '/v1/responses', body, { 'content-type': 'application/json' });
        expect(result.status).toBe(413);
        expect(result.headers['content-type']).toContain('application/json');
        expect(JSON.parse(result.text) as unknown).toMatchObject({
          error: { message: `request body exceeds the configured limit of ${String(limit)} bytes` },
        });
        expect(globalThis.fetch).toHaveBeenCalledOnce();
      }
    });
  });

  it.each([false, true])('T30 restores search arguments and IDs with and without optional fields (stream=%s)', async (stream) => {
    await withBridge(bridgeConfig(), async (port) => {
      for (const includeId of [false, true]) {
        for (const rawLimit of [undefined, '2', '0.2e1']) {
          const argumentsObject = { query: ' find fixture ', ...(rawLimit === undefined ? {} : { limit: 2 }) };
          const { id, ...base } = nativeSearch;
          const argumentsText = rawLimit === undefined ? '{"query":" find fixture "}' : `{"query":" find fixture ","limit":${rawLimit}}`;
          const native = { ...base, ...(includeId ? { id } : {}), arguments: argumentsText };
          const expected = {
            type: 'tool_search_call',
            ...(includeId ? { id } : {}),
            call_id: native.call_id,
            arguments: argumentsObject,
            execution: 'client',
            status: 'completed',
          };
          mockFetch(() =>
            stream
              ? sse([added(native), done(native), terminal('completed', native)])
              : Response.json({ status: 'completed', output: [native] }),
          );
          const result = await submit(port, searchBody(stream));
          expect(result.status).toBe(200);
          if (stream) {
            const events = sseEvents(result.text);
            expect(events.map(({ type }) => type)).toEqual(['response.output_item.done', 'response.completed']);
            expect(events[0]?.item).toEqual(expected);
            expect(events[1]?.response).toMatchObject({ output: [events[0]?.item] });
          } else {
            expect((JSON.parse(result.text) as JsonObject).output).toEqual([expected]);
          }
        }
      }
    });
  });

  it('T30 retains the upstream item ID when only the native added event supplies it', async () => {
    const withoutId = { ...nativeSearch, id: undefined };
    mockFetch(() => sse([added(), done(withoutId), terminal('completed', withoutId)]));
    await withBridge(bridgeConfig(), async (port) => {
      const events = sseEvents((await submit(port, searchBody(true))).text);
      expect(events.map(({ type }) => type)).toEqual(['response.output_item.done', 'response.completed']);
      expect(events[0]?.item).toEqual(answeredSearch);
      expect(events[1]?.response).toMatchObject({ output: [answeredSearch] });
    });
  });

  it.each([false, true])('T31 rejects malformed upstream searches without dispatch (stream=%s)', async (stream) => {
    const invalid: { label: string; overrides: JsonObject }[] = [
      { label: 'invalid JSON', overrides: { arguments: '{' } },
      { label: 'not an encoded string', overrides: { arguments: { query: 'fixture' } } },
      { label: 'not a JSON object', overrides: { arguments: '[]' } },
      { label: 'missing call ID', overrides: { call_id: undefined } },
      { label: 'empty call ID', overrides: { call_id: '' } },
      { label: 'unfinished call', overrides: { status: 'in_progress' } },
      { label: 'missing query', overrides: { arguments: '{}' } },
      { label: 'non-string query', overrides: { arguments: '{"query":3}' } },
      { label: 'blank query', overrides: { arguments: '{"query":"   "}' } },
      { label: 'extra field', overrides: { arguments: '{"query":"fixture","unexpected":true}' } },
      { label: 'null limit', overrides: { arguments: '{"query":"fixture","limit":null}' } },
      { label: 'fractional limit', overrides: { arguments: '{"query":"fixture","limit":1.5}' } },
      { label: 'zero limit', overrides: { arguments: '{"query":"fixture","limit":0}' } },
      { label: 'negative limit', overrides: { arguments: '{"query":"fixture","limit":-1}' } },
      { label: 'unsafe limit', overrides: { arguments: '{"query":"fixture","limit":9007199254740992}' } },
      { label: 'fraction rounded to maximum safe integer', overrides: { arguments: '{"query":"fixture","limit":9007199254740991.1}' } },
      { label: 'fraction rounded to one', overrides: { arguments: '{"query":"fixture","limit":0.99999999999999999}' } },
    ];
    await withBridge(bridgeConfig(), async (port) => {
      for (const { label, overrides } of invalid) {
        const call = { ...nativeSearch, ...overrides };
        let signal: AbortSignal | undefined;
        mockFetch((_url, init) => {
          signal = init?.signal ?? undefined;
          return stream ? sse([done(call), terminal('completed', call)]) : Response.json({ status: 'completed', output: [call] });
        });
        const result = await submit(port, searchBody(stream));
        if (stream) {
          expect(result.status, label).toBe(200);
          expect(
            sseEvents(result.text).map(({ type }) => type),
            label,
          ).toEqual(['response.failed']);
          expect(signal?.aborted, label).toBe(true);
        } else {
          expect(result.status, label).toBe(502);
          expect(JSON.parse(result.text) as unknown, label).not.toHaveProperty('output');
        }
      }
    });
  });

  it.each([false, true])(
    'T32 completes the assistant lifecycle before search dispatch (provisional index=%s)',
    async (provisionalIndex) => {
      const text = { type: 'output_text', text: 'Let me find the fixture.', annotations: [] };
      const message = { type: 'message', id: 'message_1', role: 'assistant', status: 'completed', content: [text] };
      const messagePosition = { output_index: 0, item_id: message.id, content_index: 0 };
      const searchPosition = { output_index: 1, item_id: nativeSearch.id };
      const start = { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } };
      const part = { type: 'response.content_part.added', ...messagePosition, part: { ...text, text: '' } };
      const first = { type: 'response.output_text.delta', ...messagePosition, delta: 'Let me ' };
      const last = { type: 'response.output_text.delta', ...messagePosition, delta: 'find the fixture.' };
      const textDone = { type: 'response.output_text.done', ...messagePosition, text: text.text };
      const partDone = { type: 'response.content_part.done', ...messagePosition, part: text };
      const searchIndex = provisionalIndex ? 0 : 1;
      const searchStart = [
        added(nativeSearch, searchIndex),
        { type: 'response.function_call_arguments.delta', ...searchPosition, output_index: searchIndex, delta: nativeSearch.arguments },
      ];
      mockFetch(() =>
        sse([
          // llama.cpp can start a tool before it allocates the assistant message index.
          ...(provisionalIndex ? searchStart : []),
          start,
          part,
          first,
          ...(provisionalIndex ? [] : searchStart),
          last,
          { type: 'response.function_call_arguments.done', ...searchPosition, arguments: nativeSearch.arguments },
          done(nativeSearch, 1),
          textDone,
          partDone,
          done(message),
          terminal('completed', message, nativeSearch),
        ]),
      );
      await withBridge(bridgeConfig(), async (port) => {
        const result = await submit(port, searchBody(true));
        expect(result.status).toBe(200);
        const events = sseEvents(result.text);
        const completedMessage = { ...message, phase: 'commentary' };
        const expected = [
          { ...start, item: { ...start.item, phase: 'commentary' } },
          part,
          first,
          last,
          textDone,
          partDone,
          done(completedMessage),
          done(answeredSearch, 1),
          {
            type: 'response.completed',
            response: {
              id: 'resp_fixture',
              object: 'response',
              model: 'qwen',
              status: 'completed',
              output: [completedMessage, answeredSearch],
              output_text: text.text,
            },
          },
        ];
        expect(events).toEqual(expected.map((event, sequence_number) => ({ ...event, sequence_number })));
      });
    },
  );

  it.each(['before tools', 'after tools', 'absent'])('T32 preserves tool order with assistant completion %s', async (messageEnd) => {
    const text = { type: 'output_text', text: 'Checking the fixture.' };
    const message = { type: 'message', id: 'message_1', role: 'assistant', status: 'completed', content: [text] };
    const ordinary = { ...nativeSearch, id: 'item_status', call_id: 'call_status', name: 'status', arguments: '{}' };
    const hasMessage = messageEnd !== 'absent';
    const searchIndex = hasMessage ? 1 : 0;
    const ordinaryIndex = searchIndex + 1;
    const initialOutput = hasMessage ? [message] : [];
    const messageStart = { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } };
    const textDelta = { type: 'response.output_text.delta', output_index: 0, item_id: message.id, delta: text.text };
    const ordinaryDelta = {
      type: 'response.function_call_arguments.delta',
      output_index: ordinaryIndex,
      item_id: ordinary.id,
      delta: ordinary.arguments,
    };
    mockFetch(() =>
      sse([
        ...(hasMessage ? [messageStart] : []),
        added(nativeSearch, searchIndex),
        added(ordinary, ordinaryIndex),
        ...(hasMessage ? [textDelta] : []),
        ...(messageEnd === 'before tools' ? [done(message)] : []),
        ordinaryDelta,
        done(ordinary, ordinaryIndex),
        done(nativeSearch, searchIndex),
        ...(messageEnd === 'after tools' ? [done(message)] : []),
        terminal('completed', ...initialOutput, nativeSearch, ordinary),
      ]),
    );
    await withBridge(bridgeConfig(), async (port) => {
      const result = await submit(port, searchBody(true, { tools: [declaration, { type: 'function', name: ordinary.name }] }));
      const events = sseEvents(result.text);
      expect(events.map(({ type, output_index }) => [type, output_index])).toEqual([
        ...(hasMessage
          ? [
              ['response.output_item.added', 0],
              ['response.output_text.delta', 0],
              ['response.output_item.done', 0],
            ]
          : []),
        ['response.output_item.done', searchIndex],
        ['response.output_item.added', ordinaryIndex],
        ['response.function_call_arguments.delta', ordinaryIndex],
        ['response.output_item.done', ordinaryIndex],
        ['response.completed', undefined],
      ]);
      const output = [...initialOutput.map((item) => ({ ...item, phase: 'commentary' })), answeredSearch, ordinary];
      expect(events.filter(({ type }) => type === 'response.output_item.done').map(({ item }) => item)).toEqual(output);
      expect(events.at(-1)?.response).toMatchObject({ output });
    });
  });

  it.each(
    ['search-search', 'search-function', 'function-search'].flatMap((sequence) =>
      (['id', 'call_id'] as const).flatMap((identity) => [false, true].map((stream) => ({ sequence, identity, stream }))),
    ),
  )(
    'T33 rejects a $sequence $identity collision before the conflicting dispatch (stream=$stream)',
    async ({ sequence, identity, stream }) => {
      const secondSearch = { ...nativeSearch, id: 'second_search_item', call_id: 'second_search_call' };
      const ordinary = { ...nativeSearch, id: 'ordinary_item', call_id: 'ordinary_call', name: 'status', arguments: '{}' };
      const first = sequence === 'function-search' ? ordinary : nativeSearch;
      const second = { ...(sequence === 'search-function' ? ordinary : secondSearch), [identity]: first[identity] };
      let signal: AbortSignal | undefined;
      mockFetch((_url, init) => {
        signal = init?.signal ?? undefined;
        return stream
          ? sse([done(first), done(second, 1), terminal('completed', first, second)])
          : Response.json({ status: 'completed', output: [first, second] });
      });
      await withBridge(bridgeConfig(), async (port) => {
        const result = await submit(port, searchBody(stream, { tools: [declaration, { type: 'function', name: ordinary.name }] }));
        if (stream) {
          const events = sseEvents(result.text);
          expect(events.map(({ type }) => type)).toEqual(['response.output_item.done', 'response.failed']);
          expect(events[0]?.item).toEqual(first === ordinary ? ordinary : answeredSearch);
          expect(signal?.aborted).toBe(true);
        } else {
          expect(result.status).toBe(502);
          expect(JSON.parse(result.text) as unknown).not.toHaveProperty('output');
        }
      });
    },
  );

  it.each([
    { ordinaryType: 'function_call', searchFirst: false },
    { ordinaryType: 'function_call', searchFirst: true },
    { ordinaryType: 'message', searchFirst: false },
    { ordinaryType: 'message', searchFirst: true },
  ])('T33 rejects a reused final index with $ordinaryType (search first=$searchFirst)', async ({ ordinaryType, searchFirst }) => {
    const ordinary =
      ordinaryType === 'function_call'
        ? { ...nativeSearch, id: 'ordinary_item', call_id: 'ordinary_call', name: 'status', arguments: '{}' }
        : { type: 'message', id: 'assistant_item', status: 'completed', role: 'assistant', content: [] };
    const [first, second] = searchFirst ? [nativeSearch, ordinary] : [ordinary, nativeSearch];
    let signal: AbortSignal | undefined;
    mockFetch((_url, init) => {
      signal = init?.signal ?? undefined;
      return sse([done(first), done(second), terminal('completed', second)]);
    });
    await withBridge(bridgeConfig(), async (port) => {
      const result = await submit(port, searchBody(true, { tools: [declaration, { type: 'function', name: 'status' }] }));
      const events = sseEvents(result.text);
      expect(events.map(({ type }) => type)).toEqual(['response.output_item.done', 'response.failed']);
      expect(events[0]?.item).toMatchObject({ id: first.id });
      expect(signal?.aborted).toBe(true);
    });
  });

  it('T33 emits an identical search completion once', async () => {
    mockFetch(() => sse([added(), done(), done({ ...nativeSearch }), terminal('completed', nativeSearch)]));
    await withBridge(bridgeConfig(), async (port) => {
      const events = sseEvents((await submit(port, searchBody(true))).text);
      expect(events.map(({ type }) => type)).toEqual(['response.output_item.done', 'response.completed']);
      expect(events[0]?.item).toEqual(answeredSearch);
      expect(events[1]?.response).toMatchObject({ output: [answeredSearch] });
    });
  });

  it.each([
    { label: 'item ID', item: { ...nativeSearch, id: 'different_item' }, index: 0 },
    { label: 'call ID', item: { ...nativeSearch, call_id: 'different_call' }, index: 0 },
    { label: 'output index', item: nativeSearch, index: 1 },
    { label: 'arguments', item: { ...nativeSearch, arguments: '{"query":"a different fixture"}' }, index: 0 },
  ])('T33 fails on a repeated done with a changed $label', async ({ item, index }) => {
    let signal: AbortSignal | undefined;
    mockFetch((_url, init) => {
      signal = init?.signal ?? undefined;
      return sse([added(), done(), done(item, index), terminal('completed', nativeSearch)]);
    });
    await withBridge(bridgeConfig(), async (port) => {
      const events = sseEvents((await submit(port, searchBody(true))).text);
      expect(events.map(({ type }) => type)).toEqual(['response.output_item.done', 'response.failed']);
      expect(events[0]?.item).toEqual(answeredSearch);
      expect(signal?.aborted).toBe(true);
    });
  });

  it.each([
    { label: 'item ID', snapshot: [{ ...nativeSearch, id: 'different_item' }] },
    { label: 'call ID', snapshot: [{ ...nativeSearch, call_id: 'different_call' }] },
    { label: 'arguments', snapshot: [{ ...nativeSearch, arguments: '{"query":"a different fixture"}' }] },
    { label: 'completion status', snapshot: [{ ...nativeSearch, status: 'in_progress' }] },
    { label: 'output index', snapshot: [{ type: 'message', id: 'message_shift', role: 'assistant', content: [] }, nativeSearch] },
  ])('T34 fails before forwarding a terminal snapshot with changed $label', async ({ snapshot }) => {
    let signal: AbortSignal | undefined;
    mockFetch((_url, init) => {
      signal = init?.signal ?? undefined;
      return sse([added(), done(), terminal('completed', ...snapshot)]);
    });
    await withBridge(bridgeConfig(), async (port) => {
      const events = sseEvents((await submit(port, searchBody(true))).text);
      expect(events.map(({ type }) => type)).toEqual(['response.output_item.done', 'response.failed']);
      expect(events[0]?.item).toEqual(answeredSearch);
      expect(signal?.aborted).toBe(true);
    });
  });

  it.each(['completed', 'failed', 'incomplete', 'eof'])(
    'T35 suppresses unfinished searches at %s and stops at the first terminal',
    async (status) => {
      const unfinished = { ...nativeSearch, id: 'partial_item', call_id: 'partial_call', status: 'in_progress', arguments: '{"qu' };
      const lateDone = { ...unfinished, status: 'completed', arguments: '{"query":"a late fixture"}' };
      let signal: AbortSignal | undefined;
      mockFetch((_url, init) => {
        signal = init?.signal ?? undefined;
        return sse([
          added(),
          done(),
          added(unfinished, 1),
          { type: 'response.function_call_arguments.delta', output_index: 1, item_id: unfinished.id, delta: unfinished.arguments },
          ...(status === 'eof'
            ? []
            : [terminal(status, nativeSearch, unfinished), done(lateDone, 1), terminal('completed', nativeSearch, lateDone)]),
        ]);
      });
      await withBridge(bridgeConfig(), async (port) => {
        const result = await submit(port, searchBody(true));
        const events = sseEvents(result.text);
        const expectedStatus = status === 'incomplete' ? 'incomplete' : 'failed';
        expect(events.map(({ type }) => type)).toEqual(['response.output_item.done', `response.${expectedStatus}`]);
        expect(events[0]?.item).toEqual(answeredSearch);
        expect(result.text).not.toContain('partial_item');
        if (status === 'failed' || status === 'incomplete') {
          expect(events[1]?.response).toMatchObject({ id: 'resp_fixture', status, output: [answeredSearch] });
        } else {
          expect(signal?.aborted).toBe(true);
          expect(events[1]?.response).not.toMatchObject({ id: 'resp_fixture' });
        }
      });
    },
  );

  it('T35 rejects a successful snapshot containing a search without a done event', async () => {
    mockFetch(() => sse([terminal('completed', nativeSearch)]));
    await withBridge(bridgeConfig(), async (port) => {
      const events = sseEvents((await submit(port, searchBody(true))).text);
      expect(events.map(({ type }) => type)).toEqual(['response.failed']);
    });
  });

  it('T35 keeps a search undispatched when success arrives before the assistant message completes', async () => {
    const text = { type: 'output_text', text: 'Checking the fixture.' };
    const message = { type: 'message', id: 'unfinished_message', role: 'assistant', status: 'completed', content: [text] };
    let signal: AbortSignal | undefined;
    mockFetch((_url, init) => {
      signal = init?.signal ?? undefined;
      return sse([
        { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
        { type: 'response.output_text.delta', output_index: 0, item_id: message.id, content_index: 0, delta: text.text },
        added(nativeSearch, 1),
        done(nativeSearch, 1),
        terminal('completed', message, nativeSearch),
      ]);
    });
    await withBridge(bridgeConfig(), async (port) => {
      const events = sseEvents((await submit(port, searchBody(true))).text);
      expect(events.map(({ type }) => type)).toEqual(['response.output_item.added', 'response.output_text.delta', 'response.failed']);
      expect(events.at(-1)?.response).toMatchObject({ status: 'failed', output: [] });
      expect(signal?.aborted).toBe(true);
    });
  });

  it('T36 aborts upstream when Codex disconnects during a search without dispatching it', async () => {
    const { promise: upstreamAborted, resolve: notifyUpstreamAbort } = Promise.withResolvers<true>();
    const marker = { type: 'response.in_progress', response: { id: 'resp_fixture', status: 'in_progress', output: [] } };
    const partial = { type: 'response.function_call_arguments.delta', output_index: 0, item_id: nativeSearch.id, delta: '{"qu' };
    const frame = new TextEncoder().encode(await sse([added(), partial, marker]).text());
    mockFetch((_url, init) => {
      const signal = init?.signal;
      if (!signal) throw new Error('Expected an upstream abort signal');
      signal.addEventListener(
        'abort',
        () => {
          notifyUpstreamAbort(true);
        },
        { once: true },
      );
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(frame);
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    });
    await withBridge(bridgeConfig(), async (port) => {
      const body = JSON.stringify(searchBody(true));
      const { promise: reachedSearch, resolve: notifyReachedSearch, reject: notifyError } = Promise.withResolvers<true>();
      let received = '';
      const client = http.request({
        host: '127.0.0.1',
        port,
        path: '/v1/responses',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
      });
      client.on('error', notifyError);
      client.on('response', (response) => {
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          received += chunk;
          if (received.includes('event: response.in_progress') && received.endsWith('\n\n')) notifyReachedSearch(true);
        });
        response.on('end', () => {
          notifyReachedSearch(true);
        });
        response.on('error', notifyError);
      });
      client.end(body);
      try {
        await reachedSearch;
        expect(sseEvents(received).map(({ type }) => type)).toEqual(['response.in_progress']);
      } finally {
        client.destroy();
      }
      await upstreamAborted;
      expect(sseEvents(received).map(({ type }) => type)).toEqual(['response.in_progress']);
    });
  });
});

describe('configuration validation', () => {
  it('loads defaults, object URL forms, and explicit MCP disablement', async () => {
    await expect(loadConfig()).resolves.toEqual({
      listen: { host: '127.0.0.1', port: 10901 },
      maxRequestBodyBytes: 16777216,
      upstream: { baseUrl: 'http://127.0.0.1:5656/v1' },
    });

    const directory = await mkdtemp(path.join(tmpdir(), 'codex-llama-config-'));
    const configPath = path.join(directory, 'config.json');
    try {
      await writeFile(
        configPath,
        JSON.stringify({
          listen: { host: ' 0.0.0.0 ', port: 0 },
          maxRequestBodyBytes: 1024,
          upstream: { baseUrl: 'https://llama.example/v1/' },
          mcpProxy: { baseUrl: 'https://mcp.example/servers/' },
          webSearchTool: { namespace: 'mcp__search', tool: 'search' },
        }),
      );
      await expect(loadConfig(configPath)).resolves.toEqual({
        listen: { host: '0.0.0.0', port: 0 },
        maxRequestBodyBytes: 1024,
        upstream: { baseUrl: 'https://llama.example/v1' },
        mcpProxy: { baseUrl: 'https://mcp.example/servers' },
        webSearchTool: { namespace: 'mcp__search', tool: 'search' },
      });
      await writeFile(configPath, JSON.stringify({ mcpProxy: null }));
      expect(await loadConfig(configPath)).not.toHaveProperty('mcpProxy');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { value: [], message: 'config must be a JSON object' },
    { value: { listen: 'localhost' }, message: 'listen must be an object' },
    { value: { listen: { host: '  ' } }, message: 'listen.host must be a non-empty string' },
    { value: { listen: { port: -1 } }, message: 'listen.port must be an integer' },
    { value: { listen: { port: 1.5 } }, message: 'listen.port must be an integer' },
    { value: { maxRequestBodyBytes: 0 }, message: 'maxRequestBodyBytes must be a positive safe integer' },
    { value: { maxRequestBodyBytes: 1.5 }, message: 'maxRequestBodyBytes must be a positive safe integer' },
    { value: { upstream: 42 }, message: 'upstream must be a URL string or an object with baseUrl' },
    { value: { upstream: {} }, message: 'upstream.baseUrl is required' },
    { value: { upstream: 'not a URL' }, message: 'upstream must be a valid URL' },
    { value: { upstream: 'file:///tmp/llama' }, message: 'upstream must use http or https' },
    { value: { upstream: 'https://user:secret@llama.example/v1' }, message: 'upstream must not include credentials' },
    { value: { upstream: 'https://llama.example/v1?token=value' }, message: 'upstream must not include a query string or fragment' },
    { value: { mcpProxy: 42 }, message: 'mcpProxy must be a URL string or an object with baseUrl' },
    { value: { mcpProxy: {} }, message: 'mcpProxy.baseUrl is required' },
    { value: { webSearchTool: null }, message: 'webSearchTool must contain non-empty namespace and tool strings' },
    { value: { webSearchTool: {} }, message: 'webSearchTool must contain non-empty namespace and tool strings' },
    {
      value: { webSearchTool: { namespace: '', tool: 'search' } },
      message: 'webSearchTool must contain non-empty namespace and tool strings',
    },
    {
      value: { webSearchTool: { namespace: 'mcp__search', tool: ' ' } },
      message: 'webSearchTool must contain non-empty namespace and tool strings',
    },
    {
      value: { webSearchTool: { namespace: 'mcp__search', tool: 1 } },
      message: 'webSearchTool must contain non-empty namespace and tool strings',
    },
    { value: { excludedMcpTools: {} }, message: 'excludedMcpTools must be an array' },
    { value: { excludedMcpTools: [null] }, message: 'excludedMcpTools[0] must be an object' },
    {
      value: { excludedMcpTools: [{ namespace: '', tools: ['one'] }] },
      message: 'excludedMcpTools[0].namespace must be a non-empty string',
    },
    {
      value: { excludedMcpTools: [{ namespace: 'mcp__time', tools: [1] }] },
      message: 'excludedMcpTools[0].tools must be a non-empty string array',
    },
  ])('rejects invalid config: $message', async ({ value, message }) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'codex-llama-invalid-config-'));
    const configPath = path.join(directory, 'config.json');
    try {
      await writeFile(configPath, JSON.stringify(value));
      await expect(loadConfig(configPath)).rejects.toThrow(message);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('HTTP and upstream boundaries', () => {
  it.each([false, true])('rejects malformed upstream output instead of reporting completion (stream=%s)', async (stream) => {
    for (const output of [undefined, null, {}, [null], [[]], [42]]) {
      const response = { id: 'response', status: 'completed', output };
      mockFetch(() => (stream ? sse([{ type: 'response.completed', response }]) : Response.json(response)));
      await withBridge(bridgeConfig(), async (port) => {
        const result = await request(port, 'POST', '/v1/responses', JSON.stringify({ model: 'qwen', stream }));
        if (stream) {
          expect(
            sseEvents(result.text).map((event) => event.type),
            JSON.stringify(output),
          ).toEqual(['response.failed']);
        } else {
          expect(result.status).toBe(500);
        }
        expect(result.text).toContain('invalid Responses');
      });
    }
  });

  it('does not accept terminal SSE without a response object', async () => {
    mockFetch(() => sse([{ type: 'response.completed' }]));
    await withBridge(bridgeConfig(), async (port) => {
      const result = await request(port, 'POST', '/v1/responses', '{"model":"qwen","stream":true}');
      expect(sseEvents(result.text).map((event) => event.type)).toEqual(['response.failed']);
      expect(result.text).toContain('invalid Responses');
    });
  });

  it.each([
    'event: response.completed\ndata: {"type":"response.failed","response":{"status":"failed","output":[]}}\n\n',
    'data: {"type":"response.completed","response":{"status":"failed","output":[]}}\n\n',
    'data: {"response":{"status":"completed","output":[]}}\n\n',
  ])('rejects inconsistent SSE event identity or terminal status', async (payload) => {
    mockFetch(() => sse([payload]));
    await withBridge(bridgeConfig(), async (port) => {
      const result = await request(port, 'POST', '/v1/responses', '{"model":"qwen","stream":true}');
      const events = sseEvents(result.text);
      expect(events.map((event) => event.type)).toEqual(['response.failed']);
      expect(result.text).toContain('Upstream returned');
    });
  });

  it('accepts SSE event identity from its header without a redundant JSON type', async () => {
    mockFetch(() => sse(['event: response.completed\ndata: {"response":{"status":"completed","output":[]}}\n\n']));
    await withBridge(bridgeConfig(), async (port) => {
      const result = await request(port, 'POST', '/v1/responses', '{"model":"qwen","stream":true}');
      expect(sseEvents(result.text).map((event) => event.type)).toEqual(['response.completed']);
    });
  });

  it.each([false, true])('rejects malformed selectors and tool field shapes before upstream (stream=%s)', async (stream) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Must not reach upstream'));
    await withBridge(bridgeConfig(), async (port) => {
      const invalid = [
        ...[null, [], 42, {}, 'bogus', { type: 'function' }, { type: 'custom', name: 'ordinary' }].map((tool_choice) => ({
          tools: [{ name: 'ordinary' }],
          tool_choice,
        })),
        ...[{ description: {} }, { strict: 'yes' }, { parameters: [] }, { format: 'lark' }, { format: { definition: 42 } }].map(
          (fields) => ({ tools: [{ type: 'custom', name: 'patch', ...fields }] }),
        ),
      ];
      for (const fields of invalid) {
        const response = await request(port, 'POST', '/v1/responses', JSON.stringify({ model: 'qwen', stream, ...fields }));
        expect(response.status, JSON.stringify(fields)).toBe(400);
        expect(response.headers['content-type']).toBe('application/json');
      }
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([false, true])('rejects selectors for excluded tools before upstream (stream=%s)', async (stream) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Must not reach upstream'));
    await withBridge(bridgeConfig({ excludedMcpTools: [{ namespace: 'mcp__test', tools: ['excluded'] }] }), async (port) => {
      for (const flat of [false, true]) {
        const tools = flat
          ? [{ name: 'mcp__test__allowed' }, { name: 'mcp__test__excluded' }]
          : [{ type: 'namespace', name: 'mcp__test', tools: [{ name: 'allowed' }, { name: 'excluded' }] }];
        const choice = flat
          ? { type: 'function', name: 'mcp__test__excluded' }
          : { type: 'function', namespace: 'mcp__test', name: 'excluded' };
        for (const tool_choice of [choice, { type: 'allowed_tools', mode: 'required', tools: [choice] }]) {
          const result = await request(port, 'POST', '/v1/responses', JSON.stringify({ model: 'qwen', stream, tools, tool_choice }));
          expect(result.status).toBe(400);
          expect(result.headers['content-type']).toBe('application/json');
          expect(result.text).toContain('unavailable tool');
        }
      }
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([false, true])('forces the named Responses function with other tools declared (stream=%s)', async (stream) => {
    const selected = {
      type: 'function',
      name: 'usage_probe',
      parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
    };
    const call = {
      type: 'function_call',
      id: 'item_probe',
      call_id: 'call_probe',
      name: selected.name,
      arguments: '{"value":"OK"}',
      status: 'completed',
    };
    mockFetch((_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected a JSON request body');
      expect(JSON.parse(init.body) as unknown).toMatchObject({
        stream,
        tools: [selected],
        tool_choice: 'required',
        extra_params: { seed: 3 },
      });
      const response = { status: 'completed', output: [call] };
      return stream
        ? sse([
            { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
            { type: 'response.output_item.done', output_index: 0, item: call },
            { type: 'response.completed', response },
          ])
        : Response.json(response);
    });

    await withBridge(bridgeConfig(), async (port) => {
      const body = {
        model: 'qwen',
        input: 'Call usage_probe with value OK.',
        stream,
        tools: [{ type: 'function', name: 'decoy' }, selected],
        tool_choice: { type: 'function', name: selected.name },
      };
      const result = await request(port, 'POST', '/v1/responses', JSON.stringify({ ...body, extra_params: { seed: 3 } }));
      expect(result.status).toBe(200);
      const response: unknown = stream ? sseEvents(result.text).at(-1)?.response : JSON.parse(result.text);
      expect(response).toMatchObject({ status: 'completed', output: [call] });
      if (stream) expect(sseEvents(result.text).find(({ type }) => type === 'response.output_item.done')?.item).toEqual(call);

      for (const extra_params of [{ tools: body.tools }, { tool_choice: 'auto' }]) {
        const rejected = await request(port, 'POST', '/v1/responses', JSON.stringify({ ...body, extra_params }));
        expect(rejected.status).toBe(400);
        expect(rejected.text).toContain('extra_params cannot override tools or tool_choice');
      }
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });
  });

  it('strips hop-by-hop fields in both relay directions without dropping MCP session headers', async () => {
    let calls = 0;
    const upstream = http.createServer((req, res) => {
      calls++;
      req.resume();
      expect(req.headers['x-request-hop']).toBeUndefined();
      expect(req.headers['keep-alive']).toBeUndefined();
      expect(req.headers.te).toBeUndefined();
      expect(req.headers['proxy-authorization']).toBeUndefined();
      expect(req.headers['mcp-session-id']).toBe('session');
      res.writeHead(200, {
        'content-type': 'application/json',
        connection: 'keep-alive, X-Response-Hop',
        'x-response-hop': 'private',
        'mcp-session-id': 'session',
        'set-cookie': ['session=one; HttpOnly', 'csrf=two; SameSite=Strict'],
        trailer: 'x-trailer',
      });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    try {
      await withBridge(
        bridgeConfig({ mcpProxy: { baseUrl: `http://127.0.0.1:${String((upstream.address() as AddressInfo).port)}/servers` } }),
        async (port) => {
          const result = await request(port, 'POST', '/mcp/test', '{}', {
            connection: 'keep-alive, X-Request-Hop',
            'keep-alive': 'timeout=5',
            'x-request-hop': 'private',
            te: 'trailers',
            'proxy-authorization': 'local-proxy-only',
            'mcp-session-id': 'session',
          });
          expect(result.status).toBe(200);
          expect(result.text).toBe('{"ok":true}');
          expect(result.headers['x-response-hop']).toBeUndefined();
          expect(result.headers.trailer).toBeUndefined();
          expect(result.headers['mcp-session-id']).toBe('session');
          expect(result.headers['set-cookie']).toEqual(['session=one; HttpOnly', 'csrf=two; SameSite=Strict']);
        },
      );
      expect(calls).toBe(1);
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) =>
        upstream.close(() => {
          resolve();
        }),
      );
    }
  });

  it.each([false, true])('rejects malformed tool entries before invoking upstream (stream=%s)', async (stream) => {
    const invalidTools = [
      { value: null, message: 'tools[0] must be an object' },
      { value: [], message: 'tools[0] must be an object' },
      { value: 'broken', message: 'tools[0] must be an object' },
      { value: 42, message: 'tools[0] must be an object' },
      { value: false, message: 'tools[0] must be an object' },
      { value: {}, message: 'tools[0].name must be a non-empty string' },
      { value: { name: '' }, message: 'tools[0].name must be a non-empty string' },
      { value: { name: ' ' }, message: 'tools[0].name must be a non-empty string' },
      { value: { name: 42 }, message: 'tools[0].name must be a non-empty string' },
      { value: { type: null, name: 'tool' }, message: 'tools[0].type must be a string' },
      { value: { type: 42, name: 'tool' }, message: 'tools[0].type must be a string' },
      { value: { type: 'namespace', name: 'editor' }, message: 'tools[0].tools must be an array' },
      { value: { type: 'namespace', name: 'editor', tools: {} }, message: 'tools[0].tools must be an array' },
      { value: { type: 'namespace', name: 'editor', tools: [null] }, message: 'tools[0].tools[0] must be an object' },
      { value: { type: 'namespace', name: 'editor', tools: ['broken'] }, message: 'tools[0].tools[0] must be an object' },
      { value: { type: 'namespace', name: 'editor', tools: [[]] }, message: 'tools[0].tools[0] must be an object' },
      {
        value: { type: 'namespace', name: 'editor', tools: [{ type: 'custom', name: '' }] },
        message: 'tools[0].tools[0].name must be a non-empty string',
      },
      {
        value: { type: 'namespace', name: 'editor', tools: [{ type: 'web_search' }] },
        message: 'Unsupported Responses tool type: web_search',
      },
      {
        value: { type: 'namespace', name: 'editor', tools: [{ type: 'namespace', name: 'nested', tools: [] }] },
        message: 'Unsupported Responses tool type: namespace',
      },
    ];
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Invalid tools must not reach upstream'));
    await withBridge(bridgeConfig(), async (port) => {
      for (const { value, message } of invalidTools) {
        const result = await request(port, 'POST', '/v1/responses', JSON.stringify({ model: 'qwen', stream, tools: [value] }));
        expect(result.status, JSON.stringify(value)).toBe(400);
        expect(result.headers['content-type']).toBe('application/json');
        expect(JSON.parse(result.text)).toEqual({ error: { message } });
      }
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([false, true])('filters flat and namespaced MCP tools over HTTP (stream=%s)', async (stream) => {
    mockFetch((_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected a JSON request body');
      expect(JSON.parse(init.body)).toMatchObject({
        tools: [{ name: 'mcp__chrome_devtools__navigate' }, { name: 'mcp__other__take_screenshot' }],
      });
      const response = { id: 'response', object: 'response', model: 'qwen', status: 'completed', output: [] };
      return stream ? sse([{ type: 'response.completed', response }]) : Response.json(response);
    });
    await withBridge(
      bridgeConfig({ excludedMcpTools: [{ namespace: 'mcp__chrome_devtools', tools: ['take_screenshot'] }] }),
      async (port) => {
        for (const flat of [false, true]) {
          const tools = [
            ...(flat
              ? [{ name: 'mcp__chrome_devtools__take_screenshot' }, { name: 'mcp__chrome_devtools__navigate' }]
              : [{ type: 'namespace', name: 'mcp__chrome_devtools', tools: [{ name: 'take_screenshot' }, { name: 'navigate' }] }]),
            { name: 'mcp__other__take_screenshot' },
          ];
          const result = await request(port, 'POST', '/v1/responses', JSON.stringify({ model: 'qwen', stream, tools }));
          expect(result.status).toBe(200);
          expect(result.text).not.toContain('response.failed');
        }
      },
    );
  });

  it.each([false, true])('round-trips namespaced custom tools over HTTP (stream=%s)', async (stream) => {
    const patch = '*** Begin Patch\n*** Add File: custom.txt\n+ok\n*** End Patch\n';
    const call = {
      type: 'function_call',
      id: 'patch',
      call_id: 'patch_call',
      name: 'editor__apply_patch',
      arguments: JSON.stringify({ input: patch }),
      status: 'completed',
    };
    let turn = 0;
    mockFetch((_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected a JSON request body');
      const body: unknown = JSON.parse(init.body);
      expect(body).toMatchObject({
        tools: [{ type: 'function', name: 'editor__apply_patch', parameters: { required: ['input'] } }],
      });
      turn += 1;
      if (turn === 1) {
        expect(body).toMatchObject({ tool_choice: 'required' });
      } else {
        expect(body).toMatchObject({
          input: [call, { type: 'function_call_output', call_id: 'patch_call', output: 'created custom.txt' }],
          tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', name: 'editor__apply_patch' }] },
        });
      }
      const response = { id: 'response', object: 'response', model: 'qwen', status: 'completed', output: turn === 1 ? [call] : [] };
      return stream
        ? sse([
            ...(turn === 1
              ? [
                  { type: 'response.output_item.added', output_index: 0, item: { ...call, arguments: '' } },
                  { type: 'response.function_call_arguments.delta', output_index: 0, item_id: call.id, delta: call.arguments },
                  { type: 'response.function_call_arguments.done', output_index: 0, item_id: call.id, arguments: call.arguments },
                  { type: 'response.output_item.done', output_index: 0, item: call },
                ]
              : []),
            { type: 'response.completed', response },
          ])
        : Response.json(response);
    });
    await withBridge(bridgeConfig(), async (port) => {
      const tools = [{ type: 'namespace', name: 'editor', tools: [{ type: 'custom', name: 'apply_patch' }] }];
      const choice = { type: 'custom', namespace: 'editor', name: 'apply_patch' };
      const first = await request(port, 'POST', '/v1/responses', JSON.stringify({ model: 'qwen', stream, tools, tool_choice: choice }));
      expect(first.status).toBe(200);
      const events = stream ? sseEvents(first.text) : [];
      const response: unknown = stream ? events.at(-1)?.response : JSON.parse(first.text);
      const mappedCall = {
        type: 'custom_tool_call',
        id: call.id,
        call_id: call.call_id,
        name: 'apply_patch',
        namespace: 'editor',
        input: patch,
        status: 'completed',
      };
      expect(response).toMatchObject({ output: [mappedCall] });
      if (stream) {
        expect(events.map((event) => event.type)).toEqual([
          'response.output_item.added',
          'response.output_item.done',
          'response.completed',
        ]);
        expect(events.slice(0, 2).map((event) => event.item)).toEqual([mappedCall, mappedCall]);
      }
      const followup = await request(
        port,
        'POST',
        '/v1/responses',
        JSON.stringify({
          model: 'qwen',
          stream,
          tools,
          input: [mappedCall, { type: 'custom_tool_call_output', call_id: call.call_id, output: 'created custom.txt' }],
          tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [choice] },
        }),
      );
      expect(followup.status).toBe(200);
      expect(followup.text).not.toContain('response.failed');
      expect(turn).toBe(2);
    });
  });

  it.each([false, true])('maps hosted search choices and returned calls through HTTP (stream=%s)', async (stream) => {
    const call = { type: 'function_call', id: 'search', call_id: 'search', name: 'mcp__search__find', arguments: '{"terms":"test"}' };
    mockFetch((_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected a JSON request body');
      expect(JSON.parse(init.body)).toMatchObject({
        stream,
        tools: [{ type: 'function', name: 'mcp__search__find', parameters: { required: ['terms'] } }],
        tool_choice: { type: 'allowed_tools', mode: 'required', tools: [{ type: 'function', name: 'mcp__search__find' }] },
      });
      const response = { id: 'response', object: 'response', model: 'qwen', status: 'completed', output: [call] };
      return stream ? sse([{ type: 'response.completed', response }]) : Response.json(response);
    });
    await withBridge(bridgeConfig({ webSearchTool: { namespace: 'mcp__search', tool: 'find' } }), async (port) => {
      const result = await request(
        port,
        'POST',
        '/v1/responses',
        JSON.stringify({
          model: 'qwen',
          stream,
          tools: [
            { type: 'web_search' },
            {
              type: 'namespace',
              name: 'mcp__search',
              tools: [{ name: 'find', parameters: { type: 'object', properties: { terms: { type: 'string' } }, required: ['terms'] } }],
            },
          ],
          tool_choice: { type: 'allowed_tools', mode: 'required', tools: [{ type: 'web_search' }] },
        }),
      );
      expect(result.status).toBe(200);
      const response: unknown = stream ? sseEvents(result.text)[0]?.response : JSON.parse(result.text);
      expect(response).toMatchObject({ output: [{ ...call, name: 'find', namespace: 'mcp__search' }] });
    });
  });

  it.each([false, true])('rejects hosted search before sending headers or calling upstream (stream=%s)', async (stream) => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    await withBridge(bridgeConfig(), async (port) => {
      for (const options of [
        { tools: [{ type: 'web_search' }] },
        { tool_choice: { type: 'web_search_preview' } },
        { tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'web_search' }] } },
      ]) {
        const result = await request(port, 'POST', '/v1/responses', JSON.stringify({ model: 'qwen', stream, ...options }));
        expect(result.status).toBe(400);
        expect(result.headers['content-type']).toBe('application/json');
        expect(result.text).toContain('webSearchTool mapping');
      }
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { body: '{', message: 'request body must contain valid JSON' },
    { body: '[]', message: 'request body must be a JSON object' },
    { body: '{}', message: 'model must be a non-empty string' },
    { body: '{"model":"qwen","stream":"yes"}', message: 'stream must be a boolean' },
    { body: '{"model":"qwen","tools":{}}', message: 'tools must be an array' },
  ])('returns HTTP 400 for invalid Responses requests', async ({ body, message }) => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    await withBridge(bridgeConfig(), async (port) => {
      const response = await request(port, 'POST', '/v1/responses', body, { 'content-type': 'application/json' });
      expect(response.status).toBe(400);
      expect(JSON.parse(response.text)).toEqual({ error: { message } });
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('forwards model query strings, status, headers, and empty bodies', async () => {
    mockFetch((url) => {
      expect(url.href).toBe('http://llama.invalid/v1/models?details=true');
      return new Response(null, { status: 204, headers: { 'x-upstream': 'models' } });
    });
    await withBridge(bridgeConfig(), async (port) => {
      const response = await request(port, 'GET', '/v1/models?details=true');
      expect(response.status).toBe(204);
      expect(response.text).toBe('');
      expect(response.headers['x-upstream']).toBe('models');
    });
  });

  it('aborts model listing when its client disconnects', async () => {
    let upstreamSignal: AbortSignal | undefined;
    let notifyStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    mockFetch((_url, init) => {
      upstreamSignal = init?.signal ?? undefined;
      notifyStarted?.();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    await withBridge(bridgeConfig(), async (port) => {
      const client = http.request({ host: '127.0.0.1', port, path: '/v1/models', method: 'GET' });
      client.on('error', () => {
        // The intentional disconnect may reset the socket.
      });
      client.end();
      await started;
      client.destroy();
      await vi.waitFor(() => {
        expect(upstreamSignal?.aborted).toBe(true);
      });
    });
  });

  it('returns valid non-streaming Responses output', async () => {
    mockFetch((url, init) => {
      expect(url.href).toBe('http://llama.invalid/v1/responses');
      expect(init?.method).toBe('POST');
      return Response.json({
        id: 'response',
        object: 'response',
        model: 'qwen',
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }],
      });
    });

    await withBridge(bridgeConfig(), async (port) => {
      const response = await request(port, 'POST', '/v1/responses', '{"model":"qwen"}', {
        'content-type': 'application/json',
      });
      expect(response.status).toBe(200);
      expect(JSON.parse(response.text)).toMatchObject({ output_text: 'done' });
    });
  });

  it('preserves non-streaming upstream error status codes', async () => {
    mockFetch(() => new Response('rate limited', { status: 429 }));
    await withBridge(bridgeConfig(), async (port) => {
      const response = await request(port, 'POST', '/v1/responses', '{"model":"qwen"}', {
        'content-type': 'application/json',
      });
      expect(response.status).toBe(429);
      expect(JSON.parse(response.text)).toEqual({ error: { message: 'Upstream 429: rate limited' } });
    });
  });

  it('returns HTTP 413 when a Responses request exceeds the configured body limit', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    await withBridge(bridgeConfig({ maxRequestBodyBytes: 32 }), async (port) => {
      const response = await request(port, 'POST', '/v1/responses', JSON.stringify({ model: 'qwen', input: 'x'.repeat(64) }), {
        'content-type': 'application/json',
      });
      expect(response.status).toBe(413);
      expect(JSON.parse(response.text)).toEqual({
        error: { message: 'request body exceeds the configured limit of 32 bytes' },
      });
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('enforces the Responses body limit without a Content-Length header', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    await withBridge(bridgeConfig({ maxRequestBodyBytes: 32 }), async (port) => {
      const response = await new Promise<HttpResult>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/v1/responses',
            headers: { 'content-type': 'application/json' },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('error', reject);
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                text: Buffer.concat(chunks).toString('utf8'),
                headers: res.headers,
              });
            });
          },
        );
        req.on('error', reject);
        req.write('{"model":"qwen","input":"');
        req.end(`${'x'.repeat(64)}"}`);
      });
      expect(response.status).toBe(413);
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('returns HTTP 413 when an MCP request exceeds the configured body limit', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    await withBridge(bridgeConfig({ maxRequestBodyBytes: 8, mcpProxy: { baseUrl: 'http://mcp.invalid/servers' } }), async (port) => {
      const response = await request(port, 'POST', '/mcp/time', '123456789', { 'content-type': 'application/json' });
      expect(response.status).toBe(413);
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('aborts non-streaming generation when its client disconnects', async () => {
    let upstreamSignal: AbortSignal | undefined;
    let notifyStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    mockFetch((_url, init) => {
      upstreamSignal = init?.signal ?? undefined;
      notifyStarted?.();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    await withBridge(bridgeConfig(), async (port) => {
      const client = http.request({
        host: '127.0.0.1',
        port,
        path: '/v1/responses',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
      client.on('error', () => {
        // The intentional disconnect may reset the socket.
      });
      client.end(JSON.stringify({ model: 'qwen', stream: false, input: 'keep working' }));
      await started;
      client.destroy();
      await vi.waitFor(() => {
        expect(upstreamSignal?.aborted).toBe(true);
      });
    });
  });

  it('forwards MCP methods, query strings, headers, bodies, and response metadata', async () => {
    let captured:
      | {
          method: string | undefined;
          url: string;
          body: string;
          header: string | undefined;
        }
      | undefined;
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        captured = {
          method: req.method,
          url: req.url ?? '',
          body: Buffer.concat(chunks).toString('utf8'),
          header: req.headers['x-mcp-test'] as string | undefined,
        };
        res.writeHead(201, { 'content-type': 'application/json', 'x-mcp-upstream': 'yes' });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    try {
      await withBridge(bridgeConfig({ mcpProxy: { baseUrl: `http://127.0.0.1:${String(upstreamPort)}/servers` } }), async (port) => {
        const response = await request(port, 'PATCH', '/mcp/time?session=one', '{"ping":true}', {
          'content-type': 'application/json',
          'x-mcp-test': 'forwarded',
        });
        expect(response.status).toBe(201);
        expect(response.text).toBe('{"ok":true}');
        expect(response.headers['x-mcp-upstream']).toBe('yes');
        expect(captured).toEqual({
          method: 'PATCH',
          url: '/servers/time/mcp?session=one',
          body: '{"ping":true}',
          header: 'forwarded',
        });
      });
    } finally {
      await new Promise<void>((resolve) => {
        upstream.close(() => {
          resolve();
        });
      });
    }
  });

  it('returns 404 for MCP routes when no proxy is configured', async () => {
    await withBridge(bridgeConfig(), async (port) => {
      const response = await request(port, 'POST', '/mcp/time', '{}');
      expect(response.status).toBe(404);
    });
  });

  it('aborts an MCP request when its client disconnects', async () => {
    let upstreamSignal: AbortSignal | undefined;
    let notifyStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    mockFetch((_url, init) => {
      upstreamSignal = init?.signal ?? undefined;
      notifyStarted?.();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    await withBridge(bridgeConfig({ mcpProxy: { baseUrl: 'http://mcp.invalid/servers' } }), async (port) => {
      const client = http.request({
        host: '127.0.0.1',
        port,
        path: '/mcp/time',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
      client.on('error', () => {
        // The intentional disconnect may reset the socket.
      });
      client.end('{}');
      await started;
      client.destroy();
      await vi.waitFor(() => {
        expect(upstreamSignal?.aborted).toBe(true);
      });
    });
  });

  it.each([
    {
      name: 'non-SSE content',
      response: () => Response.json({ status: 'completed' }),
      expected: 'must use text/event-stream',
    },
    {
      name: 'invalid SSE JSON',
      response: () => new Response('event: response.created\ndata: {invalid}\n\n', { headers: { 'content-type': 'text/event-stream' } }),
      expected: 'invalid JSON in an SSE event',
    },
    {
      name: 'non-object SSE JSON',
      response: () => new Response('event: response.created\ndata: []\n\n', { headers: { 'content-type': 'text/event-stream' } }),
      expected: 'non-object JSON in an SSE event',
    },
    {
      name: 'truncated SSE stream',
      response: () =>
        sse([
          {
            type: 'response.created',
            response: { id: 'response', object: 'response', model: 'qwen', status: 'in_progress', output: [] },
          },
        ]),
      expected: 'ended before a terminal event',
    },
  ])('emits response.failed for $name', async ({ response, expected }) => {
    mockFetch(() => response());
    await withBridge(bridgeConfig(), async (port) => {
      const result = await request(port, 'POST', '/v1/responses', '{"model":"qwen","stream":true}', {
        'content-type': 'application/json',
      });
      expect(result.status).toBe(200);
      expect(result.text).toContain('event: response.failed');
      expect(result.text).toContain(expected);
    });
  });

  it.each([
    { contentType: 'text/event-stream', body: 'event: response.created\ndata: {invalid}\n\n' },
    { contentType: 'application/json', body: '{"unfinished":' },
  ])('closes an unfinished upstream connection after rejecting $contentType', async ({ contentType, body }) => {
    let upstreamClosed = false;
    const upstream = http.createServer((req, res) => {
      req.resume();
      res.on('close', () => {
        upstreamClosed = true;
      });
      res.writeHead(200, { 'content-type': contentType });
      res.write(body);
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    try {
      await withBridge(
        bridgeConfig({ upstream: { baseUrl: `http://127.0.0.1:${String((upstream.address() as AddressInfo).port)}/v1` } }),
        async (port) => {
          const result = await request(port, 'POST', '/v1/responses', '{"model":"qwen","stream":true}');
          expect(result.text).toContain('event: response.failed');
          await vi.waitFor(() => {
            expect(upstreamClosed).toBe(true);
          });
        },
      );
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) =>
        upstream.close(() => {
          resolve();
        }),
      );
    }
  });

  it.each(['completed', 'failed', 'incomplete'])('preserves all interleaved messages before response.%s', async (status) => {
    const messages = ['first', 'second'].map((id) => ({
      type: 'message',
      id,
      role: 'assistant',
      content: [{ type: 'output_text', text: id }],
    }));
    const events: JsonObject[] = [
      ...messages.map((item, output_index) => ({
        type: 'response.output_item.added',
        output_index,
        item: { ...item, content: [] },
      })),
      ...messages.flatMap((item, output_index) => [
        { type: 'response.output_text.delta', output_index, item_id: item.id, delta: item.id },
        { type: 'response.output_item.done', output_index, item },
      ]),
      { type: `response.${status}`, response: { id: 'response', status, output: messages } },
    ];
    mockFetch(() => sse(events));
    await withBridge(bridgeConfig(), async (port) => {
      const result = await request(port, 'POST', '/v1/responses', '{"model":"qwen","stream":true}');
      const output = sseEvents(result.text);
      expect(output.map((event) => event.type)).toEqual(events.map((event) => event.type));
      expect(output.filter((event) => event.type === 'response.output_text.delta').map((event) => event.delta)).toEqual([
        'first',
        'second',
      ]);
      expect(output.filter((event) => event.type === 'response.output_item.done').map((event) => event.item)).toEqual(
        messages.map((item) => ({ ...item, phase: 'final_answer' })),
      );
      expect(output.map((event) => event.sequence_number)).toEqual(output.map((_, index) => index));
    });
  });

  it.each(['completed', 'failed', 'incomplete'])('preserves late text and authoritative phases before response.%s', async (status) => {
    const first = {
      type: 'message',
      id: 'first',
      role: 'assistant',
      status: 'completed',
      phase: 'commentary',
      content: [
        { type: 'output_text', text: 'Before after.' },
        { type: 'output_text', text: 'Second part.' },
      ],
    };
    const call = { type: 'function_call', id: 'call', call_id: 'call', name: 'probe', arguments: '{}' };
    const final = { type: 'message', id: 'final', phase: 'final_answer', content: [{ type: 'output_text', text: 'Final.' }] };
    mockFetch(() =>
      sse([
        { type: 'response.output_item.added', output_index: 0, item: { ...first, phase: undefined, status: 'in_progress', content: [] } },
        { type: 'response.output_text.delta', output_index: 0, item_id: 'first', content_index: 0, delta: 'Before ' },
        { type: 'response.output_item.added', output_index: 1, item: call },
        { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'call', delta: '{}' },
        { type: 'response.output_text.delta', output_index: 0, item_id: 'first', content_index: 0, delta: 'after.' },
        { type: 'response.output_text.delta', output_index: 0, item_id: 'first', content_index: 1, delta: 'Second part.' },
        { type: 'response.output_item.done', output_index: 0, item: first },
        { type: 'response.output_item.done', output_index: 1, item: call },
        { type: 'response.output_item.added', output_index: 2, item: { ...final, content: [] } },
        { type: 'response.output_item.done', output_index: 2, item: final },
        { type: `response.${status}`, response: { id: 'response', status, output: [first, call, final] } },
      ]),
    );
    await withBridge(bridgeConfig(), async (port) => {
      const events = sseEvents((await request(port, 'POST', '/v1/responses', '{"model":"qwen","stream":true}')).text);
      expect(
        events
          .filter((event) => event.type === 'response.output_text.delta')
          .map((event) => event.delta)
          .join(''),
      ).toBe('Before after.Second part.');
      const done = events.filter((event) => event.type === 'response.output_item.done');
      expect(done.map((event) => event.item)).toEqual([first, call, final]);
      const firstDone = done[0];
      if (!firstDone) throw new Error('Missing message completion');
      expect(events.indexOf(firstDone)).toBeLessThan(
        events.findIndex((event) => event.type === 'response.output_item.added' && (event.item as JsonObject).id === 'call'),
      );
      expect(
        events.filter((event) => event.type === 'response.output_item.added').map((event) => (event.item as JsonObject).phase),
      ).toEqual(['commentary', undefined, 'final_answer']);
      expect(events.map((event) => event.sequence_number)).toEqual(events.map((_, index) => index));
    });
  });

  it.each([false, true])(
    'infers a final answer after an earlier tool without rewriting it as commentary (interleaved=%s)',
    async (interleaved) => {
      const call = { type: 'function_call', id: 'call', call_id: 'call', name: 'probe', arguments: '{}' };
      const item = { type: 'message', id: 'final', content: [{ type: 'output_text', text: 'Done.' }] };
      mockFetch(() =>
        sse([
          { type: 'response.output_item.added', output_index: 0, item: call },
          ...(!interleaved ? [{ type: 'response.output_item.done', output_index: 0, item: call }] : []),
          { type: 'response.output_item.added', output_index: 1, item: { ...item, content: [] } },
          ...(interleaved ? [{ type: 'response.output_item.done', output_index: 0, item: call }] : []),
          { type: 'response.output_item.done', output_index: 1, item },
          { type: 'response.completed', response: { status: 'completed', output: [call, item] } },
        ]),
      );
      await withBridge(bridgeConfig(), async (port) => {
        const events = sseEvents((await request(port, 'POST', '/v1/responses', '{"model":"qwen","stream":true}')).text);
        expect(
          events
            .filter((event) => (event.item as JsonObject | undefined)?.type === 'message')
            .map((event) => (event.item as JsonObject).phase),
        ).toEqual(['final_answer', 'final_answer']);
        expect(events.at(-1)).toMatchObject({ response: { output: [call, { ...item, phase: 'final_answer' }] } });
      });
    },
  );

  it.each(['done', 'terminal'])('uses an explicit phase first supplied at %s throughout the message lifecycle', async (source) => {
    const item = { type: 'message', id: 'message', content: [{ type: 'output_text', text: 'text' }] };
    mockFetch(() =>
      sse([
        { type: 'response.output_item.added', item: { ...item, content: [] }, output_index: 0 },
        { type: 'response.output_item.done', item: { ...item, ...(source === 'done' ? { phase: 'commentary' } : {}) }, output_index: 0 },
        { type: 'response.completed', response: { status: 'completed', output: [{ ...item, phase: 'commentary' }] } },
      ]),
    );
    await withBridge(bridgeConfig(), async (port) => {
      const events = sseEvents((await request(port, 'POST', '/v1/responses', '{"model":"qwen","stream":true}')).text);
      expect(events.filter((event) => event.item).map((event) => (event.item as JsonObject).phase)).toEqual(['commentary', 'commentary']);
    });
  });

  it.each([false, true])('preserves item lifecycles across all message/tool interleavings (custom=%s)', async (custom) => {
    const message = { type: 'message', id: 'message', content: [{ type: 'output_text', text: 'Complete.' }] };
    const call = { type: 'function_call', id: 'call', call_id: 'call', name: 'probe', arguments: '{"input":"value"}' };
    const messageEvents = [
      { type: 'response.output_item.added', output_index: 0, item: { ...message, content: [] } },
      { type: 'response.output_text.delta', output_index: 0, item_id: 'message', delta: 'Complete.' },
      { type: 'response.output_item.done', output_index: 0, item: message },
    ];
    const callEvents = [
      { type: 'response.output_item.added', output_index: 1, item: { ...call, arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: call.arguments },
      { type: 'response.output_item.done', output_index: 1, item: call },
    ];
    const merge = (left: JsonObject[], right: JsonObject[]): JsonObject[][] => {
      const first = left[0];
      const second = right[0];
      if (!first) return [right];
      if (!second) return [left];
      return [
        ...merge(left.slice(1), right).map((tail) => [first, ...tail]),
        ...merge(left, right.slice(1)).map((tail) => [second, ...tail]),
      ];
    };
    const permutations = merge(messageEvents, callEvents).filter((events) => events[0] === messageEvents[0]);
    expect(permutations).toHaveLength(10);
    await withBridge(bridgeConfig(), async (port) => {
      for (const permutation of permutations) {
        mockFetch(() => sse([...permutation, { type: 'response.completed', response: { status: 'completed', output: [message, call] } }]));
        const result = await request(
          port,
          'POST',
          '/v1/responses',
          JSON.stringify({
            model: 'qwen',
            stream: true,
            tools: [{ type: custom ? 'custom' : 'function', name: 'probe' }],
          }),
        );
        const events = sseEvents(result.text);
        expect(events.filter((event) => event.type === 'response.output_text.delta').map((event) => event.delta)).toEqual(['Complete.']);
        const completions = events.filter((event) => event.type === 'response.output_item.done');
        expect(completions[0]?.item).toEqual({ ...message, phase: 'commentary' });
        expect(completions[1]?.item).toMatchObject(custom ? { type: 'custom_tool_call', input: 'value' } : call);
        const callAdded = events.findIndex(
          (event) => event.type === 'response.output_item.added' && (event.item as JsonObject).id === 'call',
        );
        if (custom) {
          expect(events.some((event) => event.type === 'response.function_call_arguments.delta')).toBe(false);
        } else {
          expect(events.findIndex((event) => event.type === 'response.function_call_arguments.delta')).toBeGreaterThan(callAdded);
        }
        expect(events.map((event) => event.sequence_number)).toEqual(events.map((_, index) => index));
      }
    });
  });

  it.each(['completed', 'failed', 'incomplete'])(
    'treats response.%s as final despite malformed or duplicate trailing events',
    async (status) => {
      mockFetch(() =>
        sse([
          { type: `response.${status}`, response: { id: 'response', status, output: [] } },
          { type: 'response.completed', response: { status: 'completed', output: [] } },
          'data: {broken}\n\n',
        ]),
      );
      await withBridge(bridgeConfig(), async (port) => {
        const events = sseEvents((await request(port, 'POST', '/v1/responses', '{"model":"qwen","stream":true}')).text);
        expect(events.map((event) => event.type)).toEqual([`response.${status}`]);
      });
    },
  );

  it.each([false, true])('completes every buffered commentary message before a tool (already completed=%s)', async (completed) => {
    const messages = ['first', 'second'].map((id) => ({
      type: 'message',
      id,
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: id }],
    }));
    const call = { type: 'function_call', id: 'call', call_id: 'call', name: 'probe', arguments: '{}' };
    const doneEvents = messages.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item }));
    mockFetch(() =>
      sse([
        ...messages.flatMap((item, output_index) => [
          { type: 'response.output_item.added', output_index, item: { ...item, status: 'in_progress', content: [] } },
          { type: 'response.output_text.delta', output_index, item_id: item.id, delta: item.id },
        ]),
        ...(completed ? doneEvents : []),
        { type: 'response.output_item.added', output_index: 2, item: call },
        ...(completed ? [] : doneEvents),
        { type: 'response.output_item.done', output_index: 2, item: call },
        { type: 'response.completed', response: { id: 'response', status: 'completed', output: [...messages, call] } },
      ]),
    );
    await withBridge(bridgeConfig(), async (port) => {
      const result = await request(port, 'POST', '/v1/responses', '{"model":"qwen","stream":true}');
      const events = sseEvents(result.text);
      const toolIndex = events.findIndex(
        (event) => event.type === 'response.output_item.added' && (event.item as JsonObject).id === 'call',
      );
      const messageCompletions = events.filter(
        (event) => event.type === 'response.output_item.done' && (event.item as JsonObject).type === 'message',
      );
      expect(messageCompletions.map((event) => event.item)).toEqual(messages.map((item) => ({ ...item, phase: 'commentary' })));
      expect(messageCompletions.every((event) => events.indexOf(event) < toolIndex)).toBe(true);
    });
  });

  it.each([false, true])('flushes buffered messages when the upstream stream ends without a terminal event (tool=%s)', async (tool) => {
    mockFetch(() =>
      sse([
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { type: 'message', id: 'message', content: [{ type: 'output_text', text: '' }] },
        },
        { type: 'response.output_text.delta', output_index: 0, item_id: 'message', delta: 'partial' },
        ...(tool
          ? [{ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'call', name: 'probe' } }]
          : []),
      ]),
    );
    await withBridge(bridgeConfig(), async (port) => {
      const result = await request(port, 'POST', '/v1/responses', '{"model":"qwen","stream":true}', {
        'content-type': 'application/json',
      });
      const messageIndex = result.text.indexOf('"delta":"partial"');
      const failureIndex = result.text.indexOf('event: response.failed');
      expect(result.text).toContain(`"phase":"${tool ? 'commentary' : 'final_answer'}"`);
      expect(messageIndex).toBeGreaterThanOrEqual(0);
      expect(failureIndex).toBeGreaterThan(messageIndex);
      expect(result.text).toContain('ended before a terminal event');
    });
  });

  it('flushes buffered messages before terminal failure events', async () => {
    mockFetch(() =>
      sse([
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { type: 'message', id: 'message', content: [{ type: 'output_text', text: '' }] },
        },
        { type: 'response.output_text.delta', output_index: 0, item_id: 'message', delta: 'partial' },
        {
          type: 'response.failed',
          response: { id: 'response', object: 'response', model: 'qwen', status: 'failed', output: [] },
        },
      ]),
    );
    await withBridge(bridgeConfig(), async (port) => {
      const result = await request(port, 'POST', '/v1/responses', '{"model":"qwen","stream":true}', {
        'content-type': 'application/json',
      });
      expect(result.text).toContain('"phase":"final_answer"');
      expect(result.text).toContain('event: response.failed');
      expect(result.text).not.toContain('ended before a terminal event');
    });
  });

  it.each(['\n', '\r\n', '\r'])('decodes UTF-8 and SSE records across every byte boundary (%j)', async (newline) => {
    const text = 'caf\u00e9 \ud83e\udd99';
    const item = { type: 'message', id: 'message', content: [{ type: 'output_text', text }] };
    const payload = [
      ': comment',
      '',
      `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } })}`,
      '',
      `data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'message', output_index: 0, delta: text })}`,
      '',
      `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item })}`,
      '',
      'event: response.completed',
      'data: {"type":"response.completed",',
      `data: "response":${JSON.stringify({ status: 'completed', output: [item] })}}`,
      '',
      '',
    ].join(newline);
    mockFetch(() => {
      const bytes = new TextEncoder().encode(payload);
      let position = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (position === bytes.length) controller.close();
            else controller.enqueue(bytes.slice(position, ++position));
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    });
    await withBridge(bridgeConfig(), async (port) => {
      const events = sseEvents((await request(port, 'POST', '/v1/responses', '{"model":"qwen","stream":true}')).text);
      expect(events.map((event) => event.type)).toEqual([
        'response.output_item.added',
        'response.output_text.delta',
        'response.output_item.done',
        'response.completed',
      ]);
      expect(events[1]?.delta).toBe(text);
      expect(events[2]).toMatchObject({ item });
    });
  });

  it.each(['completed', 'failed', 'incomplete'])('closes a still-open upstream immediately after response.%s', async (status) => {
    let closed = false;
    const upstream = http.createServer((req, res) => {
      req.resume();
      res.once('close', () => {
        closed = true;
      });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ type: `response.${status}`, response: { status, output: [] } })}\n\n`);
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    try {
      await withBridge(
        bridgeConfig({ upstream: { baseUrl: `http://127.0.0.1:${String((upstream.address() as AddressInfo).port)}/v1` } }),
        async (port) => {
          const result = await request(port, 'POST', '/v1/responses', '{"model":"qwen","stream":true}');
          expect(sseEvents(result.text).map((event) => event.type)).toEqual([`response.${status}`]);
          await vi.waitFor(() => {
            expect(closed).toBe(true);
          });
        },
      );
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) =>
        upstream.close(() => {
          resolve();
        }),
      );
    }
  });

  it('preserves the SSE done marker after a terminal event', async () => {
    mockFetch(() =>
      sse([
        {
          type: 'response.completed',
          response: { id: 'response', object: 'response', model: 'qwen', status: 'completed', output: [] },
        },
        'data: [DONE]\n\n',
      ]),
    );
    await withBridge(bridgeConfig(), async (port) => {
      const result = await request(port, 'POST', '/v1/responses', '{"model":"qwen","stream":true}', {
        'content-type': 'application/json',
      });
      expect(result.text).toContain('event: response.completed');
      expect(result.text).toContain('data: [DONE]');
    });
  });

  it('waits for downstream SSE backpressure before completing the stream', async () => {
    mockFetch(() =>
      sse([
        {
          type: 'response.completed',
          response: { id: 'response', object: 'response', model: 'qwen', status: 'completed', output: [] },
        },
      ]),
    );
    const originalWriteValue: unknown = Reflect.get(http.ServerResponse.prototype, 'write');
    if (typeof originalWriteValue !== 'function') throw new Error('ServerResponse.write is unavailable');
    const originalWrite = originalWriteValue as (this: http.ServerResponse, ...args: unknown[]) => boolean;
    let blocked = false;
    vi.spyOn(http.ServerResponse.prototype, 'write').mockImplementation(function (this: http.ServerResponse, ...args: unknown[]) {
      const result = originalWrite.apply(this, args);
      if (!blocked && typeof args[0] === 'string' && args[0].includes('event: response.completed')) {
        blocked = true;
        setTimeout(() => {
          this.emit('drain');
        }, 50);
        return false;
      }
      return result;
    });

    await withBridge(bridgeConfig(), async (port) => {
      const started = Date.now();
      const result = await request(port, 'POST', '/v1/responses', '{"model":"qwen","stream":true}', {
        'content-type': 'application/json',
      });
      expect(result.status).toBe(200);
      expect(result.text).toContain('event: response.completed');
      expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    });
  });

  it('aborts downstream responses when a proxied body fails after headers', async () => {
    mockFetch(() => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('partial'));
          controller.error(new Error('upstream body failed'));
        },
      });
      return new Response(body, { headers: { 'content-type': 'application/json' } });
    });
    await withBridge(bridgeConfig(), async (port) => {
      await expect(request(port, 'GET', '/v1/models')).rejects.toThrow(/response aborted|socket hang up/);
    });
  });
});
