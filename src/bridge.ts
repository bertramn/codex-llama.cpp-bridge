import { isJsonObject, isJsonObjectArray, stringFromUnknown } from './json.js';
import { ResponsesRequestError, transformResponsesTools, unsupportedToolError } from './tool-declarations.js';
import { resolveToolHistory, responsesInputForUpstream } from './tool-history.js';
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
  responseTools: ResponsesTool[],
  registry: ToolRegistry,
  webSearchToolName: string | undefined,
): FunctionToolChoice {
  if (choice.type === 'web_search' || choice.type === 'web_search_preview') {
    if (!webSearchToolName || !responseTools.some((tool) => tool.name === webSearchToolName)) throw unsupportedToolError(choice.type);
    return { type: 'function', name: webSearchToolName };
  }
  if (choice.type !== 'function' && choice.type !== 'custom') throw unsupportedToolError(choice.type);
  if (typeof choice.name !== 'string' || choice.name.trim().length === 0) {
    throw new ResponsesRequestError('tool_choice requires a non-empty tool name');
  }
  if (choice.namespace !== undefined && (typeof choice.namespace !== 'string' || choice.namespace.trim().length === 0)) {
    throw new ResponsesRequestError('tool_choice.namespace must be a non-empty string');
  }

  const namespace = stringFromUnknown(choice.namespace);
  const transformedName =
    [...registry].find(([, entry]) => {
      if (entry.kind === 'client_function') {
        return choice.type === 'function' && !namespace && entry.name === choice.name;
      }
      if (entry.kind === 'client_custom')
        return choice.type === 'custom' && (entry.namespace ?? '') === namespace && entry.name === choice.name;
      return choice.type === 'function' && entry.namespace === namespace && entry.tool === choice.name;
    })?.[0] ??
    (choice.type === 'function' && !namespace && !registry.has(choice.name) && responseTools.some((tool) => tool.name === choice.name)
      ? choice.name
      : undefined);
  if (!transformedName || !responseTools.some((tool) => tool.name === transformedName)) {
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
  if (choice.type !== 'allowed_tools') return functionChoiceForUpstream(choice, responseTools, registry, webSearchToolName);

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
      return functionChoiceForUpstream(entry, responseTools, registry, webSearchToolName);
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
  const history = resolveToolHistory(request, options);
  if (!history) {
    const { responseTools, registry, webSearchToolName } = transformResponsesTools(request.tools ?? [], options);
    return { upstreamBody: responsesRequestForUpstream(request, responseTools, stream, registry, webSearchToolName), registry };
  }
  const { input, includeTools, responseTools, registry, webSearchToolName } = history;
  const choice = toolChoiceForUpstream(request.tool_choice, responseTools, registry, webSearchToolName);
  const { tools: selectedTools, mode } = selectUpstreamTools(responseTools, choice);
  const upstreamInput = responsesInputForUpstream(input);
  const upstreamBody = upstreamRequestBody(request, upstreamInput, stream, includeTools ? selectedTools : undefined, mode);
  const callableAliases = new Set(mode === 'none' ? [] : selectedTools.map((tool) => stringFromUnknown(tool.name)));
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
  const choice = toolChoiceForUpstream(request.tool_choice, responseTools, registry, webSearchToolName);
  const upstreamInput = responsesInputForUpstream(request.input);
  return upstreamRequestBody(request, upstreamInput, stream, request.tools ? responseTools : undefined, choice);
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

export function mapUpstreamOutput(output: JsonObject[] = [], registry: ToolRegistry): JsonObject[] {
  if (!isJsonObjectArray(output)) throw new Error('Upstream returned invalid Responses output');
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
