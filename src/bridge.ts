import { isJsonObject, isJsonObjectArray, stringFromUnknown } from './json.js';
import { ResponsesRequestError, transformResponsesTools, unsupportedToolError } from './tool-declarations.js';
import { resolveToolHistory, responsesInputForUpstream } from './tool-history.js';
import { parseToolSearchArguments, reviveExactSearchLimit, TOOL_SEARCH_ALIAS } from './tool-search.js';
import type {
  BridgeConfig,
  FunctionToolChoice,
  JsonObject,
  ResponsesRequest,
  ResponsesResponse,
  ResponsesTool,
  ToolRegistry,
  ToolTransformOptions,
  UpstreamToolChoice,
} from './types.js';

export { namespaceToolName, ResponsesRequestError, sanitizeToolName, transformResponsesTools } from './tool-declarations.js';
export { responsesInputForUpstream } from './tool-history.js';
export type { ToolTransformOptions } from './types.js';

function parseJsonObject(value: unknown): JsonObject {
  if (isJsonObject(value)) return value;
  try {
    const parsed = JSON.parse(stringFromUnknown(value, '{}')) as unknown;
    return isJsonObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function functionChoiceForUpstream(
  choice: JsonObject,
  aliasesByIdentity: ReadonlyMap<string, string>,
  webSearchToolName: string | undefined,
): FunctionToolChoice {
  if (choice.type === 'web_search' || choice.type === 'web_search_preview') {
    if (!webSearchToolName) throw unsupportedToolError(choice.type);
    return { type: 'function', name: webSearchToolName };
  }
  if (choice.type === 'tool_search') {
    if (!aliasesByIdentity.has(TOOL_SEARCH_ALIAS) || choice.name !== undefined || choice.namespace !== undefined) {
      throw new ResponsesRequestError('tool_choice references an unavailable tool_search');
    }
    return { type: 'function', name: TOOL_SEARCH_ALIAS };
  }
  if (choice.type !== 'function' && choice.type !== 'custom') throw unsupportedToolError(choice.type);
  if (typeof choice.name !== 'string' || choice.name.trim().length === 0) {
    throw new ResponsesRequestError('tool_choice requires a non-empty tool name');
  }
  if (choice.namespace !== undefined && (typeof choice.namespace !== 'string' || choice.namespace.trim().length === 0)) {
    throw new ResponsesRequestError('tool_choice.namespace must be a non-empty string');
  }

  const namespace = choice.namespace;
  const transformedName = aliasesByIdentity.get(JSON.stringify([choice.type, namespace ?? null, choice.name]));
  if (transformedName === undefined) {
    throw new ResponsesRequestError(`tool_choice references an unavailable tool: ${namespace ? `${namespace}.` : ''}${choice.name}`);
  }
  const transformed: FunctionToolChoice = { ...choice, type: 'function', name: transformedName };
  delete transformed.namespace;
  return transformed;
}

function toolChoiceForUpstream(
  choice: unknown,
  responseTools: ResponsesTool[],
  registry: ToolRegistry,
  webSearchToolName?: string,
): UpstreamToolChoice | undefined {
  if (choice === undefined || choice === 'auto' || choice === 'none' || choice === 'required') {
    if (choice === 'required' && responseTools.length === 0) {
      throw new ResponsesRequestError('tool_choice "required" needs an available tool');
    }
    return choice;
  }
  if (!isJsonObject(choice)) {
    throw new ResponsesRequestError('tool_choice must be "auto", "none", "required", or a tool choice object');
  }
  const aliasesByIdentity = new Map<string, string>();
  let hostedAlias: string | undefined;
  for (const tool of responseTools) {
    if (tool.name === undefined) continue;
    const alias = tool.name;
    if (alias === webSearchToolName) hostedAlias = alias;
    const entry = registry.get(alias);
    if (entry?.kind === 'client_search') aliasesByIdentity.set(TOOL_SEARCH_ALIAS, alias);
    else {
      const type = entry?.kind === 'client_custom' ? 'custom' : 'function';
      const namespace = entry?.kind === 'client_custom' || entry?.kind === 'mcp' ? entry.namespace : undefined;
      const name = entry?.kind === 'mcp' ? entry.tool : (entry?.name ?? alias);
      aliasesByIdentity.set(JSON.stringify([type, namespace ?? null, name]), alias);
    }
  }
  if (choice.type !== 'allowed_tools') return functionChoiceForUpstream(choice, aliasesByIdentity, hostedAlias);

  const { mode, tools } = choice;
  if ((mode !== 'auto' && mode !== 'required') || !Array.isArray(tools) || tools.length === 0) {
    throw new ResponsesRequestError('allowed_tools requires mode "auto" or "required" and a non-empty tools array');
  }
  return {
    ...choice,
    type: 'allowed_tools',
    mode,
    tools: tools.map((entry: unknown) => {
      if (!isJsonObject(entry)) throw new ResponsesRequestError('allowed_tools entries must be tool choice objects');
      if ((entry.type === 'function' || entry.type === 'custom') && (typeof entry.name !== 'string' || entry.name.length === 0)) {
        throw new ResponsesRequestError('allowed_tools entries require a non-empty tool name');
      }
      return functionChoiceForUpstream(entry, aliasesByIdentity, hostedAlias);
    }),
  };
}

function selectUpstreamTools(responseTools: ResponsesTool[], choice: UpstreamToolChoice | undefined) {
  if (choice === undefined || typeof choice === 'string') return { tools: responseTools, mode: choice };
  const selectors = choice.type === 'allowed_tools' ? choice.tools : [choice];
  const names = new Set(selectors.map(({ name }) => name));
  return {
    tools: responseTools.filter((tool) => tool.name !== undefined && names.has(tool.name)),
    mode: choice.type === 'allowed_tools' ? choice.mode : 'required',
  };
}

export function prepareResponsesRequest(
  request: ResponsesRequest,
  options: ToolTransformOptions,
  stream: boolean,
): { upstreamBody: ResponsesRequest; registry: ToolRegistry; callableAliases?: ReadonlySet<string> } {
  const { history, clientMetadata } = resolveToolHistory(request, options);
  const upstreamRequest = clientMetadata ? { ...request, client_metadata: clientMetadata } : request;
  if (!history) {
    const { responseTools, registry, webSearchToolName } = transformResponsesTools(request.tools ?? [], options);
    return { ...prepareOrdinaryRequest(upstreamRequest, responseTools, stream, registry, webSearchToolName), registry };
  }
  const { input, includeTools, responseTools, registry, webSearchToolName, resultAliases } = history;
  const choice = toolChoiceForUpstream(request.tool_choice, responseTools, registry, webSearchToolName);
  const { tools: selectedTools, mode } = selectUpstreamTools(responseTools, choice);
  const callableAliases = new Set(mode === 'none' ? [] : selectedTools.map((tool) => stringFromUnknown(tool.name)));
  const upstreamInput = responsesInputForUpstream(input, { resultAliases, callableAliases });
  const upstreamBody = upstreamRequestBody(upstreamRequest, upstreamInput, stream, includeTools ? selectedTools : undefined, mode);
  return { upstreamBody, registry, callableAliases };
}

export function validateUpstreamToolCall(item: unknown, callableAliases: ReadonlySet<string> | undefined): void {
  if (!callableAliases || !isJsonObject(item) || typeof item.type !== 'string' || !item.type.endsWith('_call')) return;
  if (item.type === 'function_call' && item.namespace == null && typeof item.name === 'string' && callableAliases.has(item.name)) return;
  throw new UpstreamHttpError(502, `Unexpected upstream tool call: ${stringFromUnknown(item.name, item.type)}`);
}

export function responsesRequestForUpstream(
  request: ResponsesRequest,
  responseTools: ResponsesTool[],
  stream = false,
  registry: ToolRegistry = new Map(),
  webSearchToolName?: string,
): ResponsesRequest {
  return prepareOrdinaryRequest(request, responseTools, stream, registry, webSearchToolName).upstreamBody;
}

function prepareOrdinaryRequest(
  request: ResponsesRequest,
  responseTools: ResponsesTool[],
  stream: boolean,
  registry: ToolRegistry,
  webSearchToolName?: string,
): { upstreamBody: ResponsesRequest; callableAliases?: ReadonlySet<string> } {
  const choice = toolChoiceForUpstream(request.tool_choice, responseTools, registry, webSearchToolName);
  const upstreamInput = responsesInputForUpstream(request.input);
  if (typeof choice === 'object' && choice.type === 'function') {
    const extraParams = request.extra_params;
    if (isJsonObject(extraParams) && (Object.hasOwn(extraParams, 'tools') || Object.hasOwn(extraParams, 'tool_choice'))) {
      throw new ResponsesRequestError('extra_params cannot override tools or tool_choice on a forced tool request');
    }
    const { tools, mode } = selectUpstreamTools(responseTools, choice);
    return { upstreamBody: upstreamRequestBody(request, upstreamInput, stream, tools, mode), callableAliases: new Set([choice.name]) };
  }
  return { upstreamBody: upstreamRequestBody(request, upstreamInput, stream, request.tools ? responseTools : undefined, choice) };
}

function upstreamRequestBody(
  request: ResponsesRequest,
  input: unknown,
  stream: boolean,
  tools: ResponsesTool[] | undefined,
  choice: UpstreamToolChoice | undefined,
): ResponsesRequest {
  return {
    ...request,
    input,
    ...(choice !== undefined ? { tool_choice: choice } : {}),
    stream,
    ...(tools !== undefined ? { tools } : {}),
  };
}

export function mapUpstreamToolSearchCall(item: JsonObject, addedItemId?: string): JsonObject {
  const { id = addedItemId, call_id: callId } = item;
  if (typeof callId !== 'string' || callId.trim().length === 0) {
    throw new UpstreamHttpError(502, 'Tool search call requires a non-empty call_id');
  }
  if (id !== undefined && typeof id !== 'string') throw new UpstreamHttpError(502, 'Tool search item id must be a string');
  if (item.status !== undefined && item.status !== 'completed') {
    throw new UpstreamHttpError(502, 'Tool search call item is not completed');
  }

  if (typeof item.arguments !== 'string') throw new UpstreamHttpError(502, 'Tool search call arguments must be a JSON object string');
  let parsed: unknown;
  try {
    parsed = JSON.parse(item.arguments, reviveExactSearchLimit) as unknown;
  } catch {
    throw new UpstreamHttpError(502, 'Tool search call arguments must be a JSON object string');
  }
  const args = parseToolSearchArguments(parsed);
  if (!args) throw new UpstreamHttpError(502, 'Invalid tool search call arguments');

  return {
    type: 'tool_search_call',
    execution: 'client',
    status: 'completed',
    call_id: callId,
    ...(id === undefined ? {} : { id }),
    arguments: args,
  };
}

export function mapUpstreamOutput(output: JsonObject[] = [], registry: ToolRegistry): JsonObject[] {
  if (!isJsonObjectArray(output)) throw new Error('Upstream returned invalid Responses output');
  const callIdentities =
    registry.get(TOOL_SEARCH_ALIAS)?.kind === 'client_search'
      ? { id: new Map<string, boolean>(), call_id: new Map<string, boolean>() }
      : undefined;
  return output.map((item) => {
    if (item.type === 'reasoning' && (!Array.isArray(item.summary) || item.summary.length === 0) && Array.isArray(item.content)) {
      const text = item.content
        .map((part) => (part && typeof part === 'object' ? stringFromUnknown((part as JsonObject).text) : ''))
        .filter(Boolean)
        .join('\n');
      return text ? { ...item, summary: [{ type: 'summary_text', text }] } : item;
    }
    if (item.type !== 'function_call') return item;
    const name = stringFromUnknown(item.name);
    const metadata = registry.get(name);
    const search = metadata?.kind === 'client_search';
    if (callIdentities) {
      for (const field of ['id', 'call_id'] as const) {
        const identity = item[field];
        if (typeof identity !== 'string') continue;
        const previousSearch = callIdentities[field].get(identity);
        if (previousSearch !== undefined && (search || previousSearch)) {
          throw new UpstreamHttpError(502, `Tool search ${field} conflicts with another tool call`);
        }
        callIdentities[field].set(identity, search);
      }
    }
    if (search) return mapUpstreamToolSearchCall(item);
    if (metadata?.kind === 'client_function') {
      return { ...item, name: metadata.name };
    }
    if (metadata?.kind === 'client_custom') {
      const parsed = parseJsonObject(item.arguments);
      const rest = { ...item };
      delete rest.arguments;
      return {
        ...rest,
        type: 'custom_tool_call',
        name: metadata.name,
        ...(metadata.namespace ? { namespace: metadata.namespace } : {}),
        input: typeof parsed.input === 'string' ? parsed.input : stringFromUnknown(item.arguments),
      };
    }
    if (metadata?.kind === 'mcp') {
      return { ...item, name: metadata.tool, namespace: metadata.namespace };
    }
    return item;
  });
}

function responseOutputText(output: JsonObject[]): string {
  return output
    .filter((item) => item.type === 'message')
    .flatMap((item): unknown[] => (Array.isArray(item.content) ? (item.content as unknown[]) : []))
    .map((part) => (part && typeof part === 'object' ? stringFromUnknown((part as JsonObject).text) : ''))
    .join('');
}

export function mapUpstreamResponse(response: ResponsesResponse, registry: ToolRegistry): ResponsesResponse {
  if (!Array.isArray(response.output)) throw new Error('Upstream returned an invalid Responses object');
  const output = mapUpstreamOutput(response.output, registry);
  return {
    ...response,
    output,
    output_text: typeof response.output_text === 'string' ? response.output_text : responseOutputText(output),
  };
}

function upstreamUrl(baseUrl: string, path: string): URL {
  const url = new URL(baseUrl);
  const prefix = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
  url.pathname = `${prefix}${path.replace(/^\/+/, '')}`;
  return url;
}

async function upstreamResponses(baseUrl: string, body: ResponsesRequest, signal?: AbortSignal): Promise<ResponsesResponse> {
  const response = await fetch(upstreamUrl(baseUrl, 'responses'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  const text = await response.text();
  if (!response.ok) throw new UpstreamHttpError(response.status, text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error('Upstream returned invalid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray((parsed as { output?: unknown }).output)) {
    throw new Error('Upstream returned an invalid Responses object');
  }
  return parsed as ResponsesResponse;
}

export class UpstreamHttpError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`Upstream ${String(status)}: ${body}`);
  }
}

export async function completeResponses(request: ResponsesRequest, config: BridgeConfig, signal?: AbortSignal): Promise<ResponsesResponse> {
  const { upstreamBody, registry, callableAliases } = prepareResponsesRequest(request, config, false);
  const response = await upstreamResponses(config.upstream.baseUrl, upstreamBody, signal);
  for (const item of response.output) validateUpstreamToolCall(item, callableAliases);
  return mapUpstreamResponse(response, registry);
}
