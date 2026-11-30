/**
 * Strictly parameterized MySQL 5.7 SQL builders for Graphiti SearchFilters,
 * full-text boolean queries, date formatting, and in-memory filter evaluation.
 */

import type {
  ComparisonOperator,
  DateFilter,
  EntityEdge,
  EntityNode,
  PropertyFilter,
  SearchFilters,
} from '../types/graph.js';
import { validateNodeLabels } from '../types/graph.js';

export interface SqlWhereClause {
  clauses: string[];
  params: unknown[];
}

/** Format a Date as UTC MySQL 5.7 DATETIME(6) string: `YYYY-MM-DD HH:MM:SS.mmmmmm`. */
export function toMySqlDateTime(date: Date | null | undefined): string | null {
  if (!date) return null;
  const iso = date.toISOString(); // 2026-11-27T15:30:00.123Z
  return iso.replace('T', ' ').replace('Z', '000');
}

export function parseMySqlDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const raw = String(value).trim();
  if (!raw) return null;
  const normalized = raw.includes('T')
    ? raw.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(raw)
      ? raw
      : `${raw}Z`
    : `${raw.replace(' ', 'T')}Z`;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

const VALID_SQL_OPS: Record<ComparisonOperator, string> = {
  '=': '=',
  '<>': '<>',
  '>': '>',
  '<': '<',
  '>=': '>=',
  '<=': '<=',
  'IS NULL': 'IS NULL',
  'IS NOT NULL': 'IS NOT NULL',
};

function buildDateFilterGroupSql(
  column: string,
  orGroups: DateFilter[][],
  params: unknown[],
): string | null {
  const orSqls: string[] = [];
  for (const andGroup of orGroups) {
    const andSqls: string[] = [];
    for (const df of andGroup) {
      const op = VALID_SQL_OPS[df.comparison_operator];
      if (!op) {
        throw new Error(`Unsupported comparison operator: ${String(df.comparison_operator)}`);
      }
      if (op === 'IS NULL' || op === 'IS NOT NULL') {
        andSqls.push(`(${column} ${op})`);
      } else {
        andSqls.push(`(${column} ${op} ?)`);
        params.push(toMySqlDateTime(df.date));
      }
    }
    if (andSqls.length > 0) {
      orSqls.push(`(${andSqls.join(' AND ')})`);
    }
  }
  if (orSqls.length === 0) return null;
  return `(${orSqls.join(' OR ')})`;
}

export function buildEdgeFilterSql(
  filters: SearchFilters | null | undefined,
  groupIds: string[] | null | undefined,
  alias = 'e',
): SqlWhereClause {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (groupIds && groupIds.length > 0) {
    clauses.push(`${alias}.group_id IN (${groupIds.map(() => '?').join(', ')})`);
    params.push(...groupIds);
  }

  if (!filters) {
    return { clauses, params };
  }

  if (filters.edge_types && filters.edge_types.length > 0) {
    clauses.push(`${alias}.name IN (${filters.edge_types.map(() => '?').join(', ')})`);
    params.push(...filters.edge_types);
  }

  if (filters.edge_uuids && filters.edge_uuids.length > 0) {
    clauses.push(`${alias}.uuid IN (${filters.edge_uuids.map(() => '?').join(', ')})`);
    params.push(...filters.edge_uuids);
  }

  if (filters.edge_source_node_uuids && filters.edge_source_node_uuids.length > 0) {
    clauses.push(
      `${alias}.source_node_uuid IN (${filters.edge_source_node_uuids.map(() => '?').join(', ')})`,
    );
    params.push(...filters.edge_source_node_uuids);
  }

  if (filters.edge_target_node_uuids && filters.edge_target_node_uuids.length > 0) {
    clauses.push(
      `${alias}.target_node_uuid IN (${filters.edge_target_node_uuids.map(() => '?').join(', ')})`,
    );
    params.push(...filters.edge_target_node_uuids);
  }

  const dateCols: Array<[string, DateFilter[][] | null | undefined]> = [
    [`${alias}.valid_at`, filters.valid_at],
    [`${alias}.invalid_at`, filters.invalid_at],
    [`${alias}.created_at`, filters.created_at],
    [`${alias}.expired_at`, filters.expired_at],
  ];

  for (const [col, groups] of dateCols) {
    if (groups && groups.length > 0) {
      const sql = buildDateFilterGroupSql(col, groups, params);
      if (sql) clauses.push(sql);
    }
  }

  return { clauses, params };
}

export function buildNodeGroupSql(
  groupIds: string[] | null | undefined,
  alias = 'n',
): SqlWhereClause {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (groupIds && groupIds.length > 0) {
    clauses.push(`${alias}.group_id IN (${groupIds.map(() => '?').join(', ')})`);
    params.push(...groupIds);
  }
  return { clauses, params };
}

export function sanitizeFulltextTokens(query: string): string[] {
  const cleaned = query
    .replace(/[+\-><()~*"@]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return [];
  return cleaned
    .split(' ')
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .slice(0, 24);
}

/** Escape SQL LIKE wildcard characters (`\`, `%`, `_`). */
export function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Extract bounded LIKE search terms supporting both space-separated Latin tokens and
 * unsegmented CJK bigrams so natural-language Chinese/Japanese queries still retrieve
 * candidates from MySQL 5.7 when the `ngram` FULLTEXT plugin is disabled.
 */
export function extractSqlLikeTerms(query: string, maxTerms = 10): string[] {
  const tokens = sanitizeFulltextTokens(query);
  const terms: string[] = [];
  const seen = new Set<string>();
  const pushTerm = (raw: string) => {
    const t = raw.trim();
    if (!t || seen.has(t.toLowerCase())) return;
    seen.add(t.toLowerCase());
    terms.push(t);
  };

  for (const tok of tokens) {
    const cjkSegments = tok.match(/[\u4e00-\u9fff\u3040-\u30ff]+/g);
    if (!cjkSegments) {
      pushTerm(tok);
      continue;
    }
    const asciiParts = tok
      .split(/[\u4e00-\u9fff\u3040-\u30ff]+/)
      .filter((s) => s.length >= 2 && /[A-Za-z0-9]/.test(s));
    for (const part of asciiParts) pushTerm(part);
    for (const seg of cjkSegments) {
      pushTerm(seg);
      if (seg.length > 2) {
        for (let i = 0; i <= seg.length - 2; i += 1) {
          pushTerm(seg.slice(i, i + 2));
        }
      }
    }
  }
  return terms.slice(0, maxTerms);
}

/**
 * Build a safe MySQL 5.7 `IN BOOLEAN MODE` query string.
 */
export function buildMySqlBooleanQuery(query: string): string {
  const tokens = sanitizeFulltextTokens(query);
  if (tokens.length === 0) return '';
  return tokens.map((token) => `${token}*`).join(' ');
}

function compareValues(
  actual: unknown,
  expected: unknown,
  op: ComparisonOperator,
): boolean {
  if (op === 'IS NULL') return actual === null || actual === undefined;
  if (op === 'IS NOT NULL') return actual !== null && actual !== undefined;
  if (actual === null || actual === undefined || expected === null || expected === undefined) {
    return false;
  }
  const a = actual instanceof Date ? actual.getTime() : actual;
  const b = expected instanceof Date ? expected.getTime() : expected;
  switch (op) {
    case '=':
      return a === b;
    case '<>':
      return a !== b;
    case '>':
      return (a as number | string) > (b as number | string);
    case '<':
      return (a as number | string) < (b as number | string);
    case '>=':
      return (a as number | string) >= (b as number | string);
    case '<=':
      return (a as number | string) <= (b as number | string);
  }
}

function matchesDateGroups(actual: Date | null, groups: DateFilter[][] | null | undefined): boolean {
  if (!groups || groups.length === 0) return true;
  return groups.some((andGroup) =>
    andGroup.every((df) => compareValues(actual, df.date, df.comparison_operator)),
  );
}

function matchesPropertyFilters(
  attrs: Record<string, unknown>,
  propFilters: PropertyFilter[] | null | undefined,
): boolean {
  if (!propFilters || propFilters.length === 0) return true;
  return propFilters.every((pf) =>
    compareValues(attrs[pf.property_name], pf.property_value, pf.comparison_operator),
  );
}

export function matchesNodeFilters(
  node: EntityNode,
  filters: SearchFilters | null | undefined,
  groupIds: string[] | null | undefined,
): boolean {
  if (groupIds && groupIds.length > 0 && !groupIds.includes(node.group_id)) {
    return false;
  }
  if (!filters) return true;
  if (filters.node_labels && filters.node_labels.length > 0) {
    validateNodeLabels(filters.node_labels);
    const hasLabel = filters.node_labels.some((lbl) => node.labels.includes(lbl));
    if (!hasLabel) return false;
  }
  if (!matchesPropertyFilters(node.attributes ?? {}, filters.property_filters)) {
    return false;
  }
  return true;
}

export function matchesEdgeFilters(
  edge: EntityEdge,
  filters: SearchFilters | null | undefined,
  groupIds: string[] | null | undefined,
  nodeLookup?: Map<string, EntityNode>,
): boolean {
  if (groupIds && groupIds.length > 0 && !groupIds.includes(edge.group_id)) {
    return false;
  }
  if (!filters) return true;
  if (filters.edge_types && filters.edge_types.length > 0 && !filters.edge_types.includes(edge.name)) {
    return false;
  }
  if (filters.edge_uuids && filters.edge_uuids.length > 0 && !filters.edge_uuids.includes(edge.uuid)) {
    return false;
  }
  if (
    filters.edge_source_node_uuids &&
    filters.edge_source_node_uuids.length > 0 &&
    !filters.edge_source_node_uuids.includes(edge.source_node_uuid)
  ) {
    return false;
  }
  if (
    filters.edge_target_node_uuids &&
    filters.edge_target_node_uuids.length > 0 &&
    !filters.edge_target_node_uuids.includes(edge.target_node_uuid)
  ) {
    return false;
  }
  if (filters.node_labels && filters.node_labels.length > 0 && nodeLookup) {
    validateNodeLabels(filters.node_labels);
    const src = nodeLookup.get(edge.source_node_uuid);
    const dst = nodeLookup.get(edge.target_node_uuid);
    const srcOk = src ? filters.node_labels.some((l) => src.labels.includes(l)) : false;
    const dstOk = dst ? filters.node_labels.some((l) => dst.labels.includes(l)) : false;
    if (!srcOk || !dstOk) return false;
  }
  if (!matchesDateGroups(edge.valid_at, filters.valid_at)) return false;
  if (!matchesDateGroups(edge.invalid_at, filters.invalid_at)) return false;
  if (!matchesDateGroups(edge.created_at, filters.created_at)) return false;
  if (!matchesDateGroups(edge.expired_at, filters.expired_at)) return false;
  if (!matchesPropertyFilters(edge.attributes ?? {}, filters.property_filters)) return false;
  return true;
}

/**
 * Lightweight BM25-style lexical relevance scoring supporting English tokens and CJK characters/bigrams.
 */
export function lexicalBm25Score(query: string, text: string): number {
  const qNorm = query.toLowerCase().trim();
  const tNorm = text.toLowerCase();
  if (!qNorm || !tNorm) return 0;

  let score = 0;
  if (tNorm.includes(qNorm)) {
    score += 3.0;
  }

  const tokens = sanitizeFulltextTokens(qNorm);
  const terms: string[] = [];
  for (const tok of tokens) {
    terms.push(tok);
    // Add CJK 2-grams so Chinese/Japanese queries score accurately without external tokenizer
    const cjk = tok.match(/[\u4e00-\u9fff\u3040-\u30ff]+/g);
    if (cjk) {
      for (const seg of cjk) {
        for (let i = 0; i < seg.length; i++) {
          terms.push(seg[i]!);
          if (i + 1 < seg.length) {
            terms.push(seg.slice(i, i + 2));
          }
        }
      }
    }
  }

  const uniqueTerms = Array.from(new Set(terms));
  const docLen = Math.max(tNorm.length, 1);
  const avgDocLen = 120;
  const k1 = 1.5;
  const b = 0.75;

  for (const term of uniqueTerms) {
    let tf = 0;
    let idx = tNorm.indexOf(term);
    while (idx !== -1) {
      tf++;
      idx = tNorm.indexOf(term, idx + term.length);
    }
    if (tf > 0) {
      const weight = term.length >= 2 ? 1.2 : 0.4;
      score += (weight * tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (docLen / avgDocLen)));
    }
  }
  return score;
}
