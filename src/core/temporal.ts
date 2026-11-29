/**
 * Exact 1:1 port of Graphiti bi-temporal date parsing, future-tense/soft-deadline
 * normalization (`temporal_edge_utils.py`), MCP date filter builders, and sentence truncation.
 */

import type { DateFilter, EntityEdge, SearchFilters } from '../types/graph.js';

const FUTURE_ASSERTION_RE =
  /\b(will|shall|is going to|are going to|going to|plans? to|planned to|planning to|intends? to|intended to|expects? to|expected to|promises? to|promised to|scheduled to|is scheduled to|are scheduled to|set to|aims? to|aimed to|committed to)\b|[a-z]+'ll\b/i;

const DEADLINE_RE = /\b(by|before|no later than|deadline|due by|due on)\b/i;

const ONGOING_STATE_END_RE =
  /\b(until|through|thru|expires?|expired|ends?|ended|ending|stops?|stopped|ceases?|ceased|no longer)\b/i;

export function parseIsoTimestamp(value: string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  // Treat timezone-naive ISO strings as UTC (matching upstream parse_reference_time)
  let normalized = trimmed;
  if (/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    normalized = `${normalized}T00:00:00Z`;
  } else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(normalized)) {
    normalized = `${normalized.replace(' ', 'T')}Z`;
  }

  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid ISO-8601 timestamp: "${value}"`);
  }
  return date;
}

export function coerceGroupIds(groupIds: string | string[] | null | undefined): string[] | null {
  if (groupIds === null || groupIds === undefined) return null;
  if (typeof groupIds === 'string') {
    const trimmed = groupIds.trim();
    return trimmed ? [trimmed] : null;
  }
  const filtered = groupIds.map((g) => g.trim()).filter(Boolean);
  return filtered.length > 0 ? filtered : null;
}

/**
 * Normalize temporal bounds for future-tense assertions (exact upstream semantics):
 * - Planned/promised future facts anchor `valid_at` to `referenceTime`.
 * - Soft deadlines ("by March 2026") do NOT become `invalid_at` unless ongoing state explicitly ends.
 */
export function normalizeFutureTemporalBounds(
  fact: string,
  referenceTime: Date | null,
  validAt: Date | null,
  invalidAt: Date | null,
): { valid_at: Date | null; invalid_at: Date | null } {
  let outValid = validAt;
  let outInvalid = invalidAt;

  if (!referenceTime || !FUTURE_ASSERTION_RE.test(fact)) {
    return { valid_at: outValid, invalid_at: outInvalid };
  }

  if (outValid === null || outValid.getTime() > referenceTime.getTime()) {
    outValid = new Date(referenceTime.getTime());
  }

  if (
    outInvalid !== null &&
    outInvalid.getTime() > referenceTime.getTime() &&
    DEADLINE_RE.test(fact) &&
    !ONGOING_STATE_END_RE.test(fact)
  ) {
    outInvalid = null;
  }

  return { valid_at: outValid, invalid_at: outInvalid };
}

export function applyExtractedTimestamps(
  edge: EntityEdge,
  validAtStr: string | null | undefined,
  invalidAtStr: string | null | undefined,
  referenceTime: Date | null,
): void {
  if (validAtStr) {
    try {
      edge.valid_at = parseIsoTimestamp(validAtStr);
    } catch {
      // Ignore malformed LLM date strings safely
    }
  }
  if (invalidAtStr) {
    try {
      edge.invalid_at = parseIsoTimestamp(invalidAtStr);
    } catch {
      // Ignore malformed LLM date strings safely
    }
  }

  const normalized = normalizeFutureTemporalBounds(
    edge.fact,
    referenceTime,
    edge.valid_at,
    edge.invalid_at,
  );
  edge.valid_at = normalized.valid_at;
  edge.invalid_at = normalized.invalid_at;
}

function buildDateRangeOrGroup(after: Date | null, before: Date | null): DateFilter[][] | null {
  const conditions: DateFilter[] = [];
  if (after) {
    conditions.push({ date: after, comparison_operator: '>=' });
  }
  if (before) {
    conditions.push({ date: before, comparison_operator: '<=' });
  }
  return conditions.length > 0 ? [conditions] : null;
}

export function buildFactSearchFilters(params: {
  edge_types?: string[] | null;
  valid_at_after?: string | null;
  valid_at_before?: string | null;
  invalid_at_after?: string | null;
  invalid_at_before?: string | null;
}): SearchFilters {
  const validAfter = parseIsoTimestamp(params.valid_at_after);
  const validBefore = parseIsoTimestamp(params.valid_at_before);
  const invalidAfter = parseIsoTimestamp(params.invalid_at_after);
  const invalidBefore = parseIsoTimestamp(params.invalid_at_before);

  const filters: SearchFilters = {};
  if (params.edge_types && params.edge_types.length > 0) {
    filters.edge_types = params.edge_types;
  }
  const validAt = buildDateRangeOrGroup(validAfter, validBefore);
  if (validAt) filters.valid_at = validAt;
  const invalidAt = buildDateRangeOrGroup(invalidAfter, invalidBefore);
  if (invalidAt) filters.invalid_at = invalidAt;
  return filters;
}

export function truncateAtSentence(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const slice = trimmed.slice(0, maxChars);
  const lastPeriod = Math.max(slice.lastIndexOf('.'), slice.lastIndexOf('。'), slice.lastIndexOf('!'), slice.lastIndexOf('?'));
  if (lastPeriod > maxChars * 0.5) {
    return slice.slice(0, lastPeriod + 1).trim();
  }
  return slice.trim();
}
