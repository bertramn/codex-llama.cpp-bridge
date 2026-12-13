import { isDeepStrictEqual } from 'node:util';
import { isJsonObject, stringFromUnknown } from './json.js';
import {
  functionTool,
  namespaceToolName,
  ResponsesRequestError,
  sanitizeToolName,
  transformResponsesTools,
  unsupportedToolError,
  validateResponsesTools,
} from './tool-declarations.js';
import type { JsonObject, ResponsesRequest, ResponsesTool, ToolKind, ToolRegistry, ToolTransformOptions } from './types.js';

interface ToolIdentity {
  namespace: string | undefined;
  name: string;
  kind: ToolKind;
}

interface ToolDeclaration extends ToolIdentity {
  definition: ResponsesTool;
  deferred: boolean;
}

interface DisclosedTool extends ToolDeclaration {
  active: boolean;
  fromTopLevel: boolean;
}

type ToolHistoryChange =
  | { kind: 'declaration'; item: JsonObject; index: number }
  | { kind: 'withdrawal'; namespaces: string[]; tools: string[] }
  | { kind: 'description'; namespace: string; description: string };

// Codex 0.177.3 emits these default notices without message annotation on custom providers.
const REMOVED_NAMESPACES =
  'The following namespaces are no longer available. Do not call tools in them unless those tools are declared in a later update:';
const REMOVED_TOOLS = 'The following tools are no longer available. Do not call them:';

function withdrawalNotice(text: string): Extract<ToolHistoryChange, { kind: 'withdrawal' }> | undefined {
  const firstLine = text.split('\n', 1)[0];
  if (firstLine !== REMOVED_NAMESPACES && firstLine !== REMOVED_TOOLS) return;
  const withdrawal: Extract<ToolHistoryChange, { kind: 'withdrawal' }> = { kind: 'withdrawal', namespaces: [], tools: [] };
  const sections = text.split('\n\n');
  if (sections.length > 2) throw new ResponsesRequestError('Malformed Codex withdrawal notice');
  for (const [index, section] of sections.entries()) {
    const [heading, ...entries] = section.split('\n');
    const expectedHeading = index === 0 ? firstLine : firstLine === REMOVED_NAMESPACES ? REMOVED_TOOLS : undefined;
    if (heading !== expectedHeading || entries.length === 0 || entries.some((line) => !line.startsWith('- ') || !line.slice(2).trim())) {
      throw new ResponsesRequestError('Malformed Codex withdrawal notice');
    }
    const targets = heading === REMOVED_NAMESPACES ? withdrawal.namespaces : withdrawal.tools;
    for (const entry of entries) targets.push(entry.slice(2));
  }
  return withdrawal;
}

function toolHistoryChanges(input: unknown[]): ToolHistoryChange[] {
  const changes: ToolHistoryChange[] = [];
  for (const [index, item] of input.entries()) {
    if (!isJsonObject(item)) continue;
    if (item.type === 'additional_tools') {
      changes.push({ kind: 'declaration', item, index });
      continue;
    }
    if (item.type !== 'message' || item.role !== 'developer' || !Array.isArray(item.content)) continue;
    const content: unknown[] = item.content;
    for (const part of content) {
      if (!isJsonObject(part) || part.type !== 'input_text' || typeof part.text !== 'string') continue;
      if (content.length === 1) {
        const withdrawal = withdrawalNotice(part.text);
        if (withdrawal) {
          changes.push(withdrawal);
          continue;
        }
      }
      const update = /^Updated instructions for the (.+) namespace:\n([\s\S]*)$/.exec(part.text);
      const clear = /^The (.+) namespace no longer has additional instructions\.$/.exec(part.text);
      const namespace = update?.[1] ?? (clear?.[0] === part.text ? clear[1] : undefined);
      if (namespace !== undefined) changes.push({ kind: 'description', namespace, description: update?.[2] ?? '' });
    }
  }
  return changes;
}

function identityKey({ namespace, name }: Pick<ToolIdentity, 'namespace' | 'name'>): string {
  return JSON.stringify([namespace ?? null, name]);
}

function originalQualifiedName(namespace: string | undefined, name: string): string {
  return namespace === undefined ? name : `${namespace}.${name}`;
}

function readDeclarationBatch(value: unknown, location: string, fromTopLevel: boolean) {
  const hostedTools: ResponsesTool[] = [];
  validateResponsesTools(value, location);
  const batch = new Map<string, ToolDeclaration>();
  const descriptions = new Map<string, string>();
  const addToolDeclaration = (tool: ResponsesTool, namespace?: string): void => {
    const name = stringFromUnknown(tool.name);
    const kind: ToolKind = tool.type === 'custom' ? 'custom' : 'function';
    const { defer_loading: deferred, ...raw } = tool;
    if (deferred !== undefined && typeof deferred !== 'boolean') {
      throw new ResponsesRequestError(`${location}.${originalQualifiedName(namespace, name)}.defer_loading must be a boolean`);
    }
    const definition =
      kind === 'function'
        ? { ...raw, ...functionTool(tool), name }
        : { ...raw, type: kind, description: tool.description ?? (namespace === undefined ? 'Call the custom tool.' : '') };
    const declaration = { namespace, name, kind, deferred: deferred === true, definition };
    const key = identityKey(declaration);
    const existing = batch.get(key);
    if (existing && !isDeepStrictEqual(existing, declaration)) {
      throw new ResponsesRequestError(`Conflicting tool declarations: ${originalQualifiedName(namespace, name)}`);
    }
    batch.set(key, declaration);
  };

  for (const tool of value as ResponsesTool[]) {
    switch (tool.type ?? 'function') {
      case 'namespace': {
        const name = stringFromUnknown(tool.name);
        if (tool.description !== undefined) {
          const previous = descriptions.get(name);
          if (previous !== undefined && previous !== tool.description) {
            throw new ResponsesRequestError(`Conflicting namespace descriptions: ${name}`);
          }
          descriptions.set(name, tool.description);
        }
        for (const member of tool.tools ?? []) addToolDeclaration(member, name);
        break;
      }
      case 'function':
      case 'custom':
        addToolDeclaration(tool);
        break;
      case 'web_search':
      case 'web_search_preview':
        if (!fromTopLevel) throw unsupportedToolError(tool.type);
        hostedTools.push(tool);
        break;
      default:
        throw unsupportedToolError(tool.type);
    }
  }

  return { batch, descriptions, hostedTools };
}

function declarationsForRequest(
  topLevelTools: ResponsesTool[],
  changes: ToolHistoryChange[],
): {
  tools: ResponsesTool[];
  kinds: Map<string, ToolKind>;
} {
  const tools = new Map<string, DisclosedTool>();
  const namespaceDescriptions = new Map<string, string>();
  const namespaceMembers = new Map<string, Set<string>>();
  const noticeNames = new Map<string, Set<string>>();
  const hostedTools: ResponsesTool[] = [];

  const addDeclarations = (value: unknown, location: string, fromTopLevel: boolean): void => {
    const { batch, descriptions, hostedTools: hosted } = readDeclarationBatch(value, location, fromTopLevel);
    for (const tool of hosted) hostedTools.push(tool);
    for (const [namespace, description] of descriptions) namespaceDescriptions.set(namespace, description);
    for (const [key, declaration] of batch) {
      const { name, namespace, kind, definition, deferred } = declaration;
      const qualifiedName = originalQualifiedName(namespace, name);
      const existing = tools.get(key);
      if (existing && existing.kind !== kind) throw new ResponsesRequestError(`Tool type changed: ${qualifiedName}`);
      const keepTopLevel = existing?.active === true && existing.fromTopLevel;
      if (keepTopLevel && !deferred && !isDeepStrictEqual(existing.definition, definition)) {
        throw new ResponsesRequestError(`Conflicting top-level tool declaration: ${qualifiedName}`);
      }
      if (!existing) {
        const noticeKeys = noticeNames.get(qualifiedName) ?? new Set<string>();
        noticeKeys.add(key);
        noticeNames.set(qualifiedName, noticeKeys);
        if (namespace !== undefined) {
          const members = namespaceMembers.get(namespace) ?? new Set<string>();
          members.add(key);
          namespaceMembers.set(namespace, members);
        }
      }
      tools.set(key, { ...declaration, active: !deferred, fromTopLevel: fromTopLevel || (keepTopLevel && !deferred) });
    }
  };

  const withdraw = (keys: Iterable<string>): void => {
    for (const key of keys) {
      const tool = tools.get(key);
      if (tool) {
        tool.active = false;
        tool.fromTopLevel = false;
      }
    }
  };

  addDeclarations(topLevelTools, 'tools', true);
  for (const change of changes) {
    if (change.kind === 'declaration') {
      const location = `input[${String(change.index)}]`;
      if (change.item.role !== 'developer') throw new ResponsesRequestError(`${location}.role must be "developer"`);
      if (change.item.id !== undefined && typeof change.item.id !== 'string') {
        throw new ResponsesRequestError(`${location}.id must be a string`);
      }
      addDeclarations(change.item.tools, `${location}.tools`, false);
    } else if (change.kind === 'description') {
      namespaceDescriptions.set(change.namespace, change.description);
    } else {
      for (const namespace of change.namespaces) {
        withdraw(namespaceMembers.get(namespace) ?? []);
        namespaceDescriptions.delete(namespace);
      }
      for (const name of change.tools) {
        const keys = noticeNames.get(name);
        if (!keys) continue;
        if (keys.size > 1) throw new ResponsesRequestError(`Ambiguous Codex withdrawal: ${name}`);
        withdraw(keys);
      }
    }
  }

  const available = [...hostedTools];
  const kinds = new Map<string, ToolKind>();
  for (const [key, { active, namespace, definition, kind }] of tools) {
    kinds.set(key, kind);
    if (!active) continue;
    if (namespace === undefined) available.push(definition);
    else {
      const description = namespaceDescriptions.get(namespace);
      available.push({ type: 'namespace', name: namespace, ...(description !== undefined ? { description } : {}), tools: [definition] });
    }
  }
  return { tools: available, kinds };
}

function replayToolIdentity(item: JsonObject, kind: ToolKind) {
  const fallback = kind === 'custom' ? 'custom_tool' : 'function';
  const namespace = item.namespace ? stringFromUnknown(item.namespace) : undefined;
  return {
    namespace,
    name: stringFromUnknown(item.name, fallback),
    alias: namespace === undefined ? sanitizeToolName(item.name, fallback) : namespaceToolName(namespace, item.name),
  };
}

function validateReplayAliases(
  input: unknown[],
  responseTools: ResponsesTool[],
  registry: ToolRegistry,
  kinds: Map<string, ToolKind>,
): void {
  const owners = new Map<string, string>();
  for (const tool of responseTools) {
    const alias = stringFromUnknown(tool.name);
    const entry = registry.get(alias);
    owners.set(
      alias,
      identityKey({
        name: entry?.kind === 'mcp' ? entry.tool : (entry?.name ?? alias),
        namespace: entry && entry.kind !== 'client_function' ? entry.namespace : undefined,
      }),
    );
  }
  for (const item of input) {
    if (!isJsonObject(item) || (item.type !== 'function_call' && item.type !== 'custom_tool_call')) continue;
    const kind: ToolKind = item.type === 'custom_tool_call' ? 'custom' : 'function';
    const { name, namespace, alias } = replayToolIdentity(item, kind);
    const key = identityKey({ namespace, name });
    const previousKind = kinds.get(key);
    if (previousKind && previousKind !== kind) {
      throw new ResponsesRequestError(`Tool type changed in replay: ${originalQualifiedName(namespace, name)}`);
    }
    const owner = owners.get(alias);
    if (owner !== undefined && owner !== key) throw new ResponsesRequestError(`Transformed tool name collision: ${alias}`);
    owners.set(alias, key);
    kinds.set(key, kind);
  }
}

export function responsesInputForUpstream(input: unknown): unknown {
  if (!Array.isArray(input)) return input;
  return input.map((item: unknown) => {
    if (!isJsonObject(item)) return item;
    if (item.type === 'custom_tool_call') {
      return {
        type: 'function_call',
        id: item.id,
        call_id: item.call_id,
        name: replayToolIdentity(item, 'custom').alias,
        arguments: JSON.stringify({ input: item.input ?? '' }),
        status: item.status,
      };
    }
    if (item.type === 'custom_tool_call_output') {
      return { ...item, type: 'function_call_output' };
    }
    if (item.type === 'function_call') {
      const { alias, namespace } = replayToolIdentity(item, 'function');
      const call: JsonObject = { ...item, name: alias };
      if (namespace !== undefined) delete call.namespace;
      return call;
    }
    return item;
  });
}

export function resolveToolHistory(request: ResponsesRequest, options: ToolTransformOptions) {
  const input: unknown[] = Array.isArray(request.input) ? request.input : [];
  const changes = toolHistoryChanges(input);
  if (changes.length === 0) return;
  if (request.previous_response_id != null) {
    throw new ResponsesRequestError('additional_tools and Codex tool notices require full history without previous_response_id');
  }
  const extraParams = request.extra_params;
  if (isJsonObject(extraParams) && (Object.hasOwn(extraParams, 'tools') || Object.hasOwn(extraParams, 'tool_choice'))) {
    throw new ResponsesRequestError('extra_params cannot override tools or tool_choice on a Codex tool history request');
  }
  const { tools, kinds } = declarationsForRequest(request.tools ?? [], changes);
  const { responseTools, registry, webSearchToolName } = transformResponsesTools(tools, options);
  validateReplayAliases(input, responseTools, registry, kinds);
  const remainingInput = input.filter((item) => !isJsonObject(item) || item.type !== 'additional_tools');
  const includeTools = request.tools !== undefined || changes.some((change) => change.kind === 'declaration');
  return { input: remainingInput, includeTools, responseTools, registry, webSearchToolName };
}
