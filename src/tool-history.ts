import { isDeepStrictEqual } from 'node:util';
import { isJsonObject, stringFromUnknown } from './json.js';
import {
  functionTool,
  isExcludedFlatMcpTool,
  isExcludedMcpTool,
  namespaceToolName,
  ResponsesRequestError,
  sanitizeToolName,
  transformResponsesTools,
  unsupportedToolError,
  validateResponsesTools,
} from './tool-declarations.js';
import { parseToolSearchArguments, TOOL_SEARCH_ALIAS } from './tool-search.js';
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

interface SearchDeclaration {
  definition: ResponsesTool;
  deferred: boolean;
}

interface SearchResult {
  index: number;
  callIndex: number;
  callId: string;
  tools: unknown;
}

type SearchInventory = Map<string, Set<string>>;

type ToolHistoryChange =
  | { kind: 'declaration'; item: JsonObject; index: number }
  | { kind: 'withdrawal'; index: number; namespaces: string[]; tools: string[] }
  | { kind: 'description'; namespace: string; description: string }
  | { kind: 'deferred_withdrawal'; namespaces: string[] }
  | ({ kind: 'search_result' } & SearchResult);

// Codex 0.177.3 emits these default notices without message annotation on custom providers.
const REMOVED_NAMESPACES =
  'The following namespaces are no longer available. Do not call tools in them unless those tools are declared in a later update:';
const REMOVED_TOOLS = 'The following tools are no longer available. Do not call them:';
const TURN_METADATA = 'x-codex-turn-metadata';

function withdrawalNotice(text: string, index: number): Extract<ToolHistoryChange, { kind: 'withdrawal' }> | undefined {
  const firstLine = text.split('\n', 1)[0];
  if (firstLine !== REMOVED_NAMESPACES && firstLine !== REMOVED_TOOLS) return;
  const withdrawal: Extract<ToolHistoryChange, { kind: 'withdrawal' }> = { kind: 'withdrawal', index, namespaces: [], tools: [] };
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

function deferredWithdrawalNotice(text: string): string[] {
  const match = /^<tools>\n([\s\S]*?)\n<\/tools>$/.exec(text);
  if (match?.[1] === undefined) return [];
  const names: string[] = [];
  let removed = false;
  for (const line of match[1].split('\n')) {
    if (line === 'Removed deferred tool namespaces:' || line === 'Removed:') removed = true;
    else if (line.startsWith('- ')) {
      const name = /^- ([^\s:]+)(?:: |$)/.exec(line)?.[1];
      if (removed && name) names.push(name);
    } else if (line.endsWith(':')) removed = false;
  }
  return names;
}

function toolHistoryChanges(input: unknown[], searchResults: Map<number, SearchResult>): ToolHistoryChange[] {
  const changes: ToolHistoryChange[] = [];
  for (const [index, item] of input.entries()) {
    if (!isJsonObject(item)) continue;
    if (item.type === 'additional_tools') {
      changes.push({ kind: 'declaration', item, index });
      continue;
    }
    const searchResult = searchResults.get(index);
    if (searchResult) {
      changes.push({ kind: 'search_result', ...searchResult });
      continue;
    }
    if (item.type !== 'message' || item.role !== 'developer' || !Array.isArray(item.content)) continue;
    const content: unknown[] = item.content;
    for (const part of content) {
      if (!isJsonObject(part) || part.type !== 'input_text' || typeof part.text !== 'string') continue;
      if (content.length === 1) {
        const withdrawal = withdrawalNotice(part.text, index);
        if (withdrawal) {
          changes.push(withdrawal);
          continue;
        }
      }
      const update = /^Updated instructions for the (.+) namespace:\n([\s\S]*)$/.exec(part.text);
      const clear = /^The (.+) namespace no longer has additional instructions\.$/.exec(part.text);
      const namespace = update?.[1] ?? (clear?.[0] === part.text ? clear[1] : undefined);
      if (namespace !== undefined) changes.push({ kind: 'description', namespace, description: update?.[2] ?? '' });
      const namespaces = deferredWithdrawalNotice(part.text);
      if (namespaces.length > 0) changes.push({ kind: 'deferred_withdrawal', namespaces });
    }
  }
  return changes;
}

function isSearchItem(item: JsonObject): boolean {
  return item.type === 'tool_search_call' || item.type === 'tool_search_output';
}

function rejectNestedSearchItems(value: unknown): void {
  const pending = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    if (Array.isArray(item)) {
      for (const entry of item as unknown[]) pending.push(entry);
    } else if (isJsonObject(item)) {
      if (isSearchItem(item)) throw new ResponsesRequestError('Nested tool search history is unsupported');
      if (item.input !== undefined) pending.push(item.input);
      if (item.content !== undefined) pending.push(item.content);
    }
  }
}

function readSearchResults(input: unknown[]): Map<number, SearchResult> {
  const calls = new Map<string, { index: number; completed: boolean }>();
  const ordinaryCallIds = new Set<string>();
  const results = new Map<number, SearchResult>();
  for (const [index, item] of input.entries()) {
    if (!isJsonObject(item) || !isSearchItem(item)) {
      rejectNestedSearchItems(item);
      if (isJsonObject(item)) {
        const output = item.type === 'function_call_output' || item.type === 'custom_tool_call_output';
        if (output && Array.isArray(item.output)) rejectNestedSearchItems(item.output);
        if ((output || item.type === 'function_call' || item.type === 'custom_tool_call') && typeof item.call_id === 'string') {
          ordinaryCallIds.add(item.call_id);
        }
      }
      continue;
    }

    rejectNestedSearchItems(item.input);
    rejectNestedSearchItems(item.content);
    const location = `input[${String(index)}]`;
    if (Object.hasOwn(item, 'role') || Object.hasOwn(item, 'content') || Object.hasOwn(item, 'input')) {
      throw new ResponsesRequestError(`${location} must not contain message fields in tool search history`);
    }
    if (item.execution !== 'client' || Object.keys(item).some((key) => key.startsWith('encrypted_'))) {
      throw new ResponsesRequestError(`${location} must be unencrypted client tool search history`);
    }
    const callId = item.call_id;
    if (typeof callId !== 'string' || callId.trim().length === 0) {
      throw new ResponsesRequestError(`${location}.call_id must be a non-empty string`);
    }
    if (item.id !== undefined && typeof item.id !== 'string') throw new ResponsesRequestError(`${location}.id must be a string`);

    if (item.type === 'tool_search_call') {
      if (calls.has(callId)) throw new ResponsesRequestError(`${location} duplicates a tool_search_call`);
      if ((item.status !== undefined && item.status !== 'completed') || !parseToolSearchArguments(item.arguments)) {
        throw new ResponsesRequestError(`${location} must be a completed tool_search_call with valid arguments`);
      }
      calls.set(callId, { index, completed: false });
    } else {
      const call = calls.get(callId);
      if (!call || call.completed || item.status !== 'completed') {
        throw new ResponsesRequestError(`${location} requires one matching prior tool_search_call and completed status`);
      }
      call.completed = true;
      results.set(index, { index, callIndex: call.index, callId, tools: item.tools });
    }
  }
  for (const [callId, { completed }] of calls) {
    if (!completed) throw new ResponsesRequestError('tool_search_call is missing a matching tool_search_output');
    if (ordinaryCallIds.has(callId))
      throw new ResponsesRequestError('A tool search call_id is also used by an ordinary tool call or output');
  }
  return results;
}

function hasSearchDeclaration(tools: unknown): boolean {
  return Array.isArray(tools) && tools.some((tool: unknown) => isJsonObject(tool) && tool.type === 'tool_search');
}

function readSearchMetadata(clientMetadata: unknown, searchBearing: boolean) {
  if (!isJsonObject(clientMetadata)) {
    if (searchBearing && clientMetadata !== undefined) throw new ResponsesRequestError('client_metadata must be an object');
    return;
  }
  const raw = clientMetadata[TURN_METADATA];
  if (raw === undefined) return;

  let turnMetadata: unknown;
  try {
    if (typeof raw === 'string') turnMetadata = JSON.parse(raw) as unknown;
  } catch {
    // Invalid metadata is rejected when it could affect tool search.
  }
  if (!isJsonObject(turnMetadata)) {
    if (searchBearing) throw new ResponsesRequestError(`${TURN_METADATA} must encode a JSON object`);
    return;
  }
  const compaction = turnMetadata.request_kind === 'compaction';
  if (!Object.hasOwn(turnMetadata, 'tool_namespaces_info')) return { compaction };

  const { tool_namespaces_info: namespaces, ...remaining } = turnMetadata;
  const inventory: SearchInventory = new Map();
  if (!isJsonObject(namespaces)) throw new ResponsesRequestError('tool_namespaces_info must be an object');
  for (const [namespace, entry] of Object.entries(namespaces)) {
    if (!namespace.trim() || !isJsonObject(entry) || !isJsonObject(entry.functions)) {
      throw new ResponsesRequestError('tool_namespaces_info namespaces require a functions object');
    }
    const members = new Set<string>();
    for (const [name, member] of Object.entries(entry.functions)) {
      if (!name.trim() || !isJsonObject(member) || typeof member.deferred !== 'boolean') {
        throw new ResponsesRequestError('tool_namespaces_info functions require a boolean deferred flag');
      }
      if (member.deferred) members.add(name);
    }
    inventory.set(namespace, members);
  }
  return { compaction, inventory, clientMetadata: { ...clientMetadata, [TURN_METADATA]: JSON.stringify(remaining) } };
}

function identityKey({ namespace, name }: Pick<ToolIdentity, 'namespace' | 'name'>): string {
  return JSON.stringify([namespace ?? null, name]);
}

function originalQualifiedName(namespace: string | undefined, name: string): string {
  return namespace === undefined ? name : `${namespace}.${name}`;
}

function readDeclarationBatch(value: unknown, location: string, source: 'top-level' | 'envelope' | 'search-result') {
  const hostedTools: ResponsesTool[] = [];
  validateResponsesTools(value, location);
  const batch = new Map<string, ToolDeclaration>();
  const descriptions = new Map<string, string>();
  let search: SearchDeclaration | undefined;
  const addToolDeclaration = (tool: ResponsesTool, namespace?: string): void => {
    const name = stringFromUnknown(tool.name);
    const field = `${location}.${originalQualifiedName(namespace, name)}`;
    const kind: ToolKind = tool.type === 'custom' ? 'custom' : 'function';
    const { defer_loading: deferred, ...raw } = tool;
    if (deferred !== undefined && typeof deferred !== 'boolean') {
      throw new ResponsesRequestError(`${field}.defer_loading must be a boolean`);
    }
    if (source === 'search-result') {
      if (deferred !== true) throw new ResponsesRequestError(`${field}.defer_loading must be true`);
      if (kind === 'function' && !isJsonObject(tool.parameters)) {
        throw new ResponsesRequestError(`${field}.parameters must be an object for a discovered function`);
      }
      if (kind === 'custom' && (tool.format?.type !== 'grammar' || !tool.format.syntax?.trim() || !tool.format.definition?.trim())) {
        throw new ResponsesRequestError(`${field}.format must supply a grammar with a syntax and definition for a discovered custom tool`);
      }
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
        if (source === 'search-result' && tool.type === 'custom') throw unsupportedToolError(tool.type);
        addToolDeclaration(tool);
        break;
      case 'tool_search': {
        if (source === 'search-result') throw unsupportedToolError(tool.type);
        const { defer_loading: deferred, ...definition } = tool;
        if (deferred !== undefined && typeof deferred !== 'boolean') {
          throw new ResponsesRequestError(`${location}.tool_search.defer_loading must be a boolean`);
        }
        const declaration = { definition: { ...definition, strict: tool.strict ?? true }, deferred: deferred === true };
        if (search && !isDeepStrictEqual(search, declaration)) throw new ResponsesRequestError('Conflicting tool_search declarations');
        search = declaration;
        break;
      }
      case 'web_search':
      case 'web_search_preview':
        if (source !== 'top-level') throw unsupportedToolError(tool.type);
        hostedTools.push(tool);
        break;
      default:
        throw unsupportedToolError(tool.type);
    }
  }

  return { batch, descriptions, hostedTools, search };
}

function declarationsForRequest(
  topLevelTools: ResponsesTool[],
  changes: ToolHistoryChange[],
  options: ToolTransformOptions,
  searchMetadata: ReturnType<typeof readSearchMetadata>,
  reserveSearchAlias: boolean,
) {
  const tools = new Map<string, DisclosedTool>();
  const kinds = new Map<string, ToolKind>();
  const namespaceDescriptions = new Map<string, { description: string; position: number }>();
  const namespaceMembers = new Map<string, Set<string>>();
  const noticeNames = new Map<string, Set<string>>();
  const hostedTools: ResponsesTool[] = [];
  const results: { callId: string; callIndex: number; position: number; declarations: ReturnType<typeof readDeclarationBatch> }[] = [];
  const deferredWithdrawals = new Map<string, number>();
  const toolWithdrawals = new Map<string, number>();
  let search: { definition: ResponsesTool; active: boolean; fromTopLevel: boolean } | undefined;
  let searchWithdrawnAt = -1;

  const recordKind = (key: string, { kind, namespace, name }: ToolIdentity): void => {
    const previous = kinds.get(key);
    const qualifiedName = originalQualifiedName(namespace, name);
    if (previous) {
      if (previous !== kind) throw new ResponsesRequestError(`Tool type changed: ${qualifiedName}`);
      return;
    }
    kinds.set(key, kind);
    const noticeKeys = noticeNames.get(qualifiedName) ?? new Set<string>();
    noticeKeys.add(key);
    noticeNames.set(qualifiedName, noticeKeys);
  };

  const addDeclarations = (value: unknown, location: string, position: number): void => {
    const fromTopLevel = position === -1;
    const {
      batch,
      descriptions,
      hostedTools: hosted,
      search: searchDeclaration,
    } = readDeclarationBatch(value, location, fromTopLevel ? 'top-level' : 'envelope');
    for (const tool of hosted) hostedTools.push(tool);
    for (const [namespace, description] of descriptions) namespaceDescriptions.set(namespace, { description, position });
    if (searchDeclaration) {
      const { definition, deferred } = searchDeclaration;
      const keepTopLevel = search?.active === true && search.fromTopLevel && !deferred;
      if (keepTopLevel && !isDeepStrictEqual(search?.definition, definition)) {
        throw new ResponsesRequestError('Conflicting top-level tool_search declaration');
      }
      search = { definition, active: !deferred, fromTopLevel: fromTopLevel || keepTopLevel };
    }
    for (const [key, declaration] of batch) {
      const { name, namespace, definition, deferred } = declaration;
      const qualifiedName = originalQualifiedName(namespace, name);
      const existing = tools.get(key);
      recordKind(key, declaration);
      const keepTopLevel = existing?.active === true && existing.fromTopLevel;
      if (keepTopLevel && !deferred && !isDeepStrictEqual(existing.definition, definition)) {
        throw new ResponsesRequestError(`Conflicting top-level tool declaration: ${qualifiedName}`);
      }
      if (!existing && namespace !== undefined) {
        const members = namespaceMembers.get(namespace) ?? new Set<string>();
        members.add(key);
        namespaceMembers.set(namespace, members);
      }
      if (deferred) toolWithdrawals.set(key, position);
      tools.set(key, { ...declaration, active: !deferred, fromTopLevel: fromTopLevel || (keepTopLevel && !deferred) });
    }
  };

  const withdraw = (keys: Iterable<string>, position: number): void => {
    for (const key of keys) {
      toolWithdrawals.set(key, position);
      const tool = tools.get(key);
      if (tool) {
        tool.active = false;
        tool.fromTopLevel = false;
      }
    }
  };

  addDeclarations(topLevelTools, 'tools', -1);
  for (const [position, change] of changes.entries()) {
    if (change.kind === 'declaration') {
      const location = `input[${String(change.index)}]`;
      if (change.item.role !== 'developer') throw new ResponsesRequestError(`${location}.role must be "developer"`);
      if (change.item.id !== undefined && typeof change.item.id !== 'string') {
        throw new ResponsesRequestError(`${location}.id must be a string`);
      }
      addDeclarations(change.item.tools, `${location}.tools`, position);
    } else if (change.kind === 'description') {
      namespaceDescriptions.set(change.namespace, { description: change.description, position });
    } else if (change.kind === 'deferred_withdrawal') {
      for (const namespace of change.namespaces) deferredWithdrawals.set(namespace, position);
    } else if (change.kind === 'search_result') {
      const declarations = readDeclarationBatch(change.tools, `input[${String(change.index)}].tools`, 'search-result');
      for (const [key, declaration] of declarations.batch) recordKind(key, declaration);
      results.push({ callId: change.callId, callIndex: change.callIndex, position, declarations });
    } else {
      for (const namespace of change.namespaces) {
        withdraw(namespaceMembers.get(namespace) ?? [], position);
        namespaceDescriptions.delete(namespace);
      }
      for (const name of change.tools) {
        if (name === TOOL_SEARCH_ALIAS && reserveSearchAlias) {
          searchWithdrawnAt = change.index;
          if (search) search = { ...search, active: false, fromTopLevel: false };
        }
        const keys = noticeNames.get(name);
        if (!keys) continue;
        if (keys.size > 1) throw new ResponsesRequestError(`Ambiguous Codex withdrawal: ${name}`);
        withdraw(keys, position);
      }
    }
  }

  const available = [...hostedTools];
  for (const tool of tools.values()) {
    if (tool.active) available.push(describeMember(tool, namespaceDescriptions.get(tool.namespace ?? '')?.description));
  }
  const resultAliases = new Map<string, string[]>();
  if (search?.active && !searchMetadata?.compaction) {
    const inventory = searchMetadata?.inventory;
    if (!inventory) throw new ResponsesRequestError('Active tool_search requires tool_namespaces_info in body turn metadata');
    available.push(search.definition);

    const discovered = new Map<string, ToolDeclaration>();
    const discoveredDescriptions = new Map<string, { description: string; position: number }>();
    for (const { callId, callIndex, position, declarations } of results) {
      if (callIndex <= searchWithdrawnAt) continue;
      const aliases: string[] = [];
      for (const [key, tool] of declarations.batch) {
        const inventoryNamespace = tool.namespace ?? 'functions';
        if (
          position <= (deferredWithdrawals.get(inventoryNamespace) ?? -1) ||
          position <= (toolWithdrawals.get(key) ?? -1) ||
          !inventory.get(inventoryNamespace)?.has(tool.name) ||
          tools.get(key)?.active
        ) {
          continue;
        }
        if (tool.namespace === undefined) {
          if (isExcludedFlatMcpTool(tool.name, options.excludedMcpTools)) continue;
          aliases.push(sanitizeToolName(tool.name));
        } else {
          if (isExcludedMcpTool(tool.namespace, tool.name, options.excludedMcpTools)) continue;
          aliases.push(namespaceToolName(tool.namespace, tool.name));
          const description = declarations.descriptions.get(tool.namespace);
          if (description !== undefined) discoveredDescriptions.set(tool.namespace, { description, position });
        }
        discovered.set(key, tool);
      }
      resultAliases.set(callId, aliases);
    }
    for (const tool of discovered.values()) {
      const namespace = tool.namespace ?? '';
      const direct = namespaceDescriptions.get(namespace);
      const result = discoveredDescriptions.get(namespace);
      const description = !result || (direct && direct.position > result.position) ? direct?.description : result.description;
      available.push(describeMember(tool, description));
    }
  }
  return { tools: available, kinds, resultAliases };
}

function describeMember({ namespace, definition }: ToolDeclaration, description: string | undefined): ResponsesTool {
  if (namespace === undefined) return definition;
  return { type: 'namespace', name: namespace, ...(description !== undefined ? { description } : {}), tools: [definition] };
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
  reserveSearchAlias: boolean,
): void {
  const owners = new Map<string, string>();
  for (const tool of responseTools) {
    const alias = stringFromUnknown(tool.name);
    const entry = registry.get(alias);
    if (entry?.kind === 'client_search') continue;
    if (reserveSearchAlias && alias === TOOL_SEARCH_ALIAS) throw new ResponsesRequestError(`Transformed tool name collision: ${alias}`);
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
    if (reserveSearchAlias && alias === TOOL_SEARCH_ALIAS) throw new ResponsesRequestError(`Transformed tool name collision: ${alias}`);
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

export function responsesInputForUpstream(
  input: unknown,
  searchReplay?: { resultAliases: ReadonlyMap<string, string[]>; callableAliases: ReadonlySet<string> },
): unknown {
  if (!Array.isArray(input)) return input;
  return input.map((item: unknown) => {
    if (!isJsonObject(item)) return item;
    if (searchReplay && isSearchItem(item)) {
      const { id, call_id, status } = item;
      if (item.type === 'tool_search_call') {
        return {
          type: 'function_call',
          id,
          call_id,
          status,
          name: TOOL_SEARCH_ALIAS,
          arguments: JSON.stringify(item.arguments),
        };
      }
      const aliases = searchReplay.resultAliases.get(stringFromUnknown(call_id)) ?? [];
      return {
        type: 'function_call_output',
        id,
        call_id,
        status,
        output: JSON.stringify({ tools: aliases.filter((alias) => searchReplay.callableAliases.has(alias)) }),
      };
    }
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
  if (!Array.isArray(request.input)) rejectNestedSearchItems(request.input);
  const searchResults = readSearchResults(input);
  const changes = toolHistoryChanges(input, searchResults);
  const extraParams = isJsonObject(request.extra_params) ? request.extra_params : undefined;
  const searchBearing =
    searchResults.size > 0 ||
    hasSearchDeclaration(request.tools) ||
    hasSearchDeclaration(extraParams?.tools) ||
    changes.some((change) => change.kind === 'declaration' && hasSearchDeclaration(change.item.tools));
  const searchMetadata = readSearchMetadata(request.client_metadata, searchBearing);
  const clientMetadata = searchMetadata?.clientMetadata;
  if (!searchBearing && changes.every((change) => change.kind === 'deferred_withdrawal')) {
    rejectNestedSearchItems(extraParams?.messages);
    return { clientMetadata };
  }
  if (request.previous_response_id != null) {
    throw new ResponsesRequestError('Codex tool history requires full history without previous_response_id');
  }
  if (extraParams) {
    if (Object.hasOwn(extraParams, 'tools') || Object.hasOwn(extraParams, 'tool_choice')) {
      throw new ResponsesRequestError('extra_params cannot override tools or tool_choice on a Codex tool history request');
    }
    if (searchBearing && Object.hasOwn(extraParams, 'messages')) {
      throw new ResponsesRequestError('extra_params cannot override messages on a tool search request');
    }
    rejectNestedSearchItems(extraParams.messages);
  }
  const { tools, kinds, resultAliases } = declarationsForRequest(request.tools ?? [], changes, options, searchMetadata, searchBearing);
  const { responseTools, registry, webSearchToolName } = transformResponsesTools(tools, options);
  validateReplayAliases(input, responseTools, registry, kinds, searchBearing);
  const remainingInput = Array.isArray(request.input)
    ? input.filter((item) => !isJsonObject(item) || item.type !== 'additional_tools')
    : request.input;
  const includeTools = searchBearing || request.tools !== undefined || changes.some((change) => change.kind === 'declaration');
  return { clientMetadata, history: { input: remainingInput, includeTools, responseTools, registry, webSearchToolName, resultAliases } };
}
