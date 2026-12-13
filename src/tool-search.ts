import { isJsonObject } from './json.js';
import type { JsonObject } from './types.js';

export const TOOL_SEARCH_ALIAS = 'tool_search';

export function reviveExactSearchLimit(key: string, value: unknown, context?: { source?: string }): unknown {
  if (key !== 'limit' || typeof value !== 'number' || context?.source === undefined) return value;
  // JSON.parse can otherwise round a decimal into a safe integer.
  const [, whole = '', fraction = '', exponent = '0'] = /^-?(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(context.source) ?? [];
  const decimalPlaces = fraction.length - Number(exponent);
  if (decimalPlaces > 0 && /[1-9]/.test((whole + fraction).slice(-decimalPlaces))) {
    throw new SyntaxError('Tool search limit must be an integer');
  }
  return value;
}

export function parseToolSearchArguments(value: unknown): JsonObject | undefined {
  if (!isJsonObject(value) || Object.keys(value).some((key) => key !== 'query' && key !== 'limit')) return;
  const { query, limit } = value;
  if (typeof query !== 'string' || query.trim().length === 0) return;
  if (Object.hasOwn(value, 'limit') && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0)) return;
  return value;
}
