export type JsonObject = Record<string, unknown>;

export interface BridgeConfig {
  listen: {
    host: string;
    port: number;
  };
  maxRequestBodyBytes?: number;
  upstream: {
    baseUrl: string;
  };
  mcpProxy?: {
    baseUrl: string;
  };
  excludedMcpTools?: McpToolExclusion[];
  webSearchTool?: McpToolReference;
}

export interface McpToolReference {
  namespace: string;
  tool: string;
}

export interface McpToolExclusion {
  namespace: string;
  tools: string[];
}

export interface ToolTransformOptions {
  excludedMcpTools?: McpToolExclusion[] | undefined;
  webSearchTool?: McpToolReference | undefined;
}

export type ToolKind = 'function' | 'custom';

export type ToolChoiceMode = 'auto' | 'none' | 'required';
export type FunctionToolChoice = JsonObject & { type: 'function'; name: string };
export type UpstreamToolChoice =
  ToolChoiceMode | FunctionToolChoice | (JsonObject & { type: 'allowed_tools'; mode: 'auto' | 'required'; tools: FunctionToolChoice[] });

export interface ResponsesTool extends JsonObject {
  type?: string;
  name?: string;
  description?: string;
  strict?: boolean;
  parameters?: JsonObject;
  tools?: ResponsesTool[];
  format?: {
    type?: string;
    syntax?: string;
    definition?: string;
  };
}

export interface ResponsesRequest extends JsonObject {
  model: string;
  input?: unknown;
  tools?: ResponsesTool[];
  stream?: boolean;
}

export interface ResponsesResponse extends JsonObject {
  id: string;
  object: string;
  model: string;
  status: string;
  output: JsonObject[];
}

export type AssistantMessagePhase = 'commentary' | 'final_answer';

export type ToolRegistryEntry =
  | { kind: 'client_function'; name: string }
  | { kind: 'client_search'; name: string }
  | { kind: 'client_custom'; name: string; namespace?: string }
  | { kind: 'mcp'; namespace: string; tool: string };

export type ToolRegistry = Map<string, ToolRegistryEntry>;
