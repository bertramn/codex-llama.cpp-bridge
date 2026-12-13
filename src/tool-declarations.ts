import { isJsonObject, stringFromUnknown } from './json.js';
import { TOOL_SEARCH_ALIAS } from './tool-search.js';
import type { JsonObject, McpToolExclusion, ResponsesTool, ToolRegistry, ToolRegistryEntry, ToolTransformOptions } from './types.js';

export class ResponsesRequestError extends Error {}

export function unsupportedToolError(type: unknown): ResponsesRequestError {
  return new ResponsesRequestError(
    type === 'web_search' || type === 'web_search_preview'
      ? 'Hosted web search requires a webSearchTool mapping to an available Codex MCP search tool.'
      : `Unsupported Responses tool type: ${String(type)}`,
  );
}

export function sanitizeToolName(name: unknown, fallback = 'tool'): string {
  const sanitized = stringFromUnknown(name, fallback).replace(/[^A-Za-z0-9_-]/g, '_');
  return sanitized || fallback;
}

export function namespaceToolName(namespaceName: string, toolName: unknown): string {
  return `${sanitizeToolName(namespaceName, 'namespace')}__${sanitizeToolName(toolName, 'tool')}`;
}

function customToolDescription(tool: ResponsesTool): string {
  const parts = [tool.description ?? 'Call the custom tool.'];
  if (tool.format?.definition) parts.push(`Input must match this ${tool.format.syntax ?? ''} grammar:\n${tool.format.definition}`);
  if (tool.name === 'apply_patch') parts.push('Example input:\n*** Begin Patch\n*** Add File: example.txt\n+hello\n*** End Patch\n');
  return parts.filter(Boolean).join('\n\n');
}

export function functionTool(tool: ResponsesTool, fallbackName = 'function'): ResponsesTool {
  return {
    type: 'function',
    name: sanitizeToolName(tool.name, fallbackName),
    description: tool.description ?? '',
    parameters: tool.parameters ?? { type: 'object', properties: {}, additionalProperties: true },
    strict: tool.strict ?? true,
  };
}

function customTool(tool: ResponsesTool): ResponsesTool {
  const description = customToolDescription(tool);
  return functionTool(
    {
      name: sanitizeToolName(tool.name, 'custom_tool'),
      description,
      parameters: {
        type: 'object',
        properties: { input: { type: 'string', description } },
        required: ['input'],
        additionalProperties: false,
      },
      strict: true,
    },
    'custom_tool',
  );
}

export function isExcludedMcpTool(namespaceName: string, toolName: unknown, excludedMcpTools: McpToolExclusion[] = []): boolean {
  const sanitizedNamespace = sanitizeToolName(namespaceName, 'namespace');
  const sanitizedTool = sanitizeToolName(toolName, 'tool');
  const fullName = namespaceToolName(sanitizedNamespace, sanitizedTool);
  return excludedMcpTools.some((exclusion) => {
    if (sanitizeToolName(exclusion.namespace, 'namespace') !== sanitizedNamespace) return false;
    return exclusion.tools.some((tool) => {
      const excludedTool = sanitizeToolName(tool, 'tool');
      return excludedTool === sanitizedTool || excludedTool === fullName;
    });
  });
}

export function isExcludedFlatMcpTool(toolName: unknown, excludedMcpTools: McpToolExclusion[] = []): boolean {
  const name = sanitizeToolName(toolName, 'function');
  return excludedMcpTools.some((exclusion) => {
    const prefix = `${sanitizeToolName(exclusion.namespace, 'namespace')}__`;
    return name.startsWith(prefix) && isExcludedMcpTool(exclusion.namespace, name.slice(prefix.length), [exclusion]);
  });
}

export function validateResponsesTools(value: unknown, location = 'tools', inNamespace = false): void {
  if (!Array.isArray(value)) throw new ResponsesRequestError(`${location} must be an array`);
  const tools: unknown[] = value;
  for (const [index, raw] of tools.entries()) {
    const field = `${location}[${String(index)}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ResponsesRequestError(`${field} must be an object`);
    }
    const tool = raw as JsonObject;
    if (tool.type !== undefined && typeof tool.type !== 'string') {
      throw new ResponsesRequestError(`${field}.type must be a string`);
    }
    const type = tool.type ?? 'function';
    if (tool.description !== undefined && typeof tool.description !== 'string') {
      throw new ResponsesRequestError(`${field}.description must be a string`);
    }
    if (tool.strict !== undefined && tool.strict !== null && typeof tool.strict !== 'boolean') {
      throw new ResponsesRequestError(`${field}.strict must be a boolean or null`);
    }
    if (
      tool.parameters !== undefined &&
      tool.parameters !== null &&
      (typeof tool.parameters !== 'object' || Array.isArray(tool.parameters))
    ) {
      throw new ResponsesRequestError(`${field}.parameters must be an object or null`);
    }
    if (tool.format !== undefined) {
      if (!tool.format || typeof tool.format !== 'object' || Array.isArray(tool.format)) {
        throw new ResponsesRequestError(`${field}.format must be an object`);
      }
      const format = tool.format as JsonObject;
      for (const key of ['type', 'syntax', 'definition']) {
        if (format[key] !== undefined && typeof format[key] !== 'string') {
          throw new ResponsesRequestError(`${field}.format.${key} must be a string`);
        }
      }
    }
    if (inNamespace && type !== 'function' && type !== 'custom') {
      throw new ResponsesRequestError(`Unsupported Responses tool type: ${type}`);
    }
    if (type === 'function' || type === 'custom' || type === 'namespace') {
      if (typeof tool.name !== 'string' || tool.name.trim().length === 0) {
        throw new ResponsesRequestError(`${field}.name must be a non-empty string`);
      }
    }
    if (type === 'tool_search') {
      if (tool.execution !== 'client') throw new ResponsesRequestError(`${field}.execution must be "client" for tool_search`);
      if (Object.hasOwn(tool, 'name')) throw new ResponsesRequestError(`${field}.name is unsupported for tool_search`);
      if (typeof tool.description !== 'string') throw new ResponsesRequestError(`${field}.description must be a string for tool_search`);
      if (!isJsonObject(tool.parameters)) throw new ResponsesRequestError(`${field}.parameters must be an object for tool_search`);
    }
    if (type === 'namespace') validateResponsesTools(tool.tools, `${field}.tools`, true);
  }
}

export function transformResponsesTools(
  tools: ResponsesTool[] = [],
  options: ToolTransformOptions = {},
): { responseTools: ResponsesTool[]; registry: ToolRegistry; webSearchToolName?: string } {
  validateResponsesTools(tools);
  const responseTools: ResponsesTool[] = [];
  const registry: ToolRegistry = new Map();
  const aliases = new Set<string>();
  let hostedSearchRequested = false;

  const addTool = (tool: ResponsesTool, entry?: ToolRegistryEntry): void => {
    const name = stringFromUnknown(tool.name);
    if (aliases.has(name)) throw new ResponsesRequestError(`Transformed tool name collision: ${name}`);
    aliases.add(name);
    responseTools.push(tool);
    if (entry) registry.set(name, entry);
  };

  for (const tool of tools) {
    if (tool.type === 'web_search' || tool.type === 'web_search_preview') {
      hostedSearchRequested = true;
      continue;
    }
    if ((tool.type ?? 'function') === 'function') {
      if (isExcludedFlatMcpTool(tool.name, options.excludedMcpTools)) continue;
      const originalName = stringFromUnknown(tool.name) || 'function';
      const converted = functionTool(tool);
      addTool(converted, converted.name === originalName ? undefined : { kind: 'client_function', name: originalName });
      continue;
    }

    if (tool.type === 'tool_search') {
      addTool(functionTool({ ...tool, name: TOOL_SEARCH_ALIAS }), { kind: 'client_search', name: TOOL_SEARCH_ALIAS });
      continue;
    }

    if (tool.type === 'custom') {
      const converted = customTool(tool);
      const originalName = stringFromUnknown(tool.name) || 'custom_tool';
      addTool(converted, {
        kind: 'client_custom',
        name: originalName,
      });
      continue;
    }

    if (tool.type === 'namespace') {
      const originalNamespace = stringFromUnknown(tool.name) || 'namespace';
      const namespace = sanitizeToolName(originalNamespace, 'namespace');
      for (const nested of Array.isArray(tool.tools) ? tool.tools : []) {
        if (isExcludedMcpTool(namespace, nested.name, options.excludedMcpTools)) continue;
        const originalToolName = stringFromUnknown(nested.name) || 'tool';
        const name = namespaceToolName(namespace, nested.name);
        const described = { ...nested, description: [tool.description, nested.description].filter(Boolean).join('\n\n') };
        const converted = nested.type === 'custom' ? customTool(described) : functionTool(described);
        addTool(
          { ...converted, name },
          nested.type === 'custom'
            ? { kind: 'client_custom', namespace: originalNamespace, name: originalToolName }
            : { kind: 'mcp', namespace: originalNamespace, tool: originalToolName },
        );
      }
      continue;
    }

    throw unsupportedToolError(tool.type);
  }

  let webSearchToolName: string | undefined;
  if (options.webSearchTool && !isExcludedMcpTool(options.webSearchTool.namespace, options.webSearchTool.tool, options.excludedMcpTools)) {
    const target = options.webSearchTool;
    const flattenedName = namespaceToolName(target.namespace, target.tool);
    webSearchToolName =
      [...registry].find(([, entry]) => entry.kind === 'mcp' && entry.namespace === target.namespace && entry.tool === target.tool)?.[0] ??
      responseTools.find((tool) => tool.name === flattenedName && !registry.has(flattenedName))?.name;
  }
  if (hostedSearchRequested && !webSearchToolName) {
    throw unsupportedToolError('web_search');
  }
  return { responseTools, registry, ...(webSearchToolName ? { webSearchToolName } : {}) };
}
