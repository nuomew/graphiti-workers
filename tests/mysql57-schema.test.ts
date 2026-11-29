import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MYSQL57_SCHEMA_STATEMENTS } from '../src/driver/schema.js';
import {
  buildEdgeFilterSql,
  buildMySqlBooleanQuery,
  lexicalBm25Score,
  parseMySqlDate,
  toMySqlDateTime,
} from '../src/driver/sql-filters.js';

describe('MySQL 5.7 DDL & SQL Filter Builder', () => {
  const ddlPath = path.resolve(process.cwd(), 'migrations/0001_init_mysql57.sql');
  const ddl = readFileSync(ddlPath, 'utf-8');

  it('contains all 16 required Graphiti, learning-loop & engineering-compounding tables in both SQL migration and built-in one-click initializer', () => {
    const requiredTables = [
      'episodic_nodes',
      'entity_nodes',
      'entity_edges',
      'episodic_edges',
      'community_nodes',
      'community_edges',
      'saga_nodes',
      'has_episode_edges',
      'next_episode_edges',
      'ingestion_jobs',
      'ontology_configs',
      'agent_skills',
      'user_profiles',
      'session_digests',
      'pitfall_records',
      'design_blueprints',
    ];
    expect(MYSQL57_SCHEMA_STATEMENTS).toHaveLength(16);
    const builtInAll = MYSQL57_SCHEMA_STATEMENTS.join('\n');
    for (const table of requiredTables) {
      expect(ddl).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      expect(builtInAll).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
  });

  it('strictly forbids MySQL 8+ only features (CTEs, window functions, VECTOR, JSON_TABLE)', () => {
    expect(ddl).not.toMatch(/\bWITH\s+RECURSIVE\b/i);
    expect(ddl).not.toMatch(/\bOVER\s*\(/i);
    expect(ddl).not.toMatch(/\bJSON_TABLE\b/i);
    expect(ddl).not.toMatch(/\bVECTOR\s*\(/i);
  });

  it('keeps all indexed VARCHAR columns <= 191 chars for utf8mb4 767-byte InnoDB index safety', () => {
    const varcharMatches = [...ddl.matchAll(/VARCHAR\((\d+)\)/gi)];
    expect(varcharMatches.length).toBeGreaterThan(0);
    for (const m of varcharMatches) {
      const len = Number.parseInt(m[1]!, 10);
      expect(len).toBeLessThanOrEqual(191);
    }
  });

  it('generates parameterized OR-of-AND date filters safely', () => {
    const d1 = new Date('2025-01-01T00:00:00.000Z');
    const d2 = new Date('2026-01-01T00:00:00.000Z');
    const { clauses, params } = buildEdgeFilterSql(
      {
        edge_types: ['WORKS_AT', 'LEADS'],
        valid_at: [
          [
            { date: d1, comparison_operator: '>=' },
            { date: d2, comparison_operator: '<=' },
          ],
          [{ date: null, comparison_operator: 'IS NULL' }],
        ],
        invalid_at: [[{ date: null, comparison_operator: 'IS NULL' }]],
      },
      ['team-alpha'],
    );

    const where = clauses.join(' AND ');
    expect(where).toContain('e.group_id IN (?)');
    expect(where).toContain('e.name IN (?, ?)');
    expect(where).toContain('((e.valid_at >= ?) AND (e.valid_at <= ?)) OR ((e.valid_at IS NULL))');
    expect(where).toContain('(e.invalid_at IS NULL)');
    expect(params).toEqual([
      'team-alpha',
      'WORKS_AT',
      'LEADS',
      toMySqlDateTime(d1),
      toMySqlDateTime(d2),
    ]);
  });

  it('round-trips MySQL DATETIME(6) UTC timestamps accurately', () => {
    const orig = new Date('2026-11-27T15:30:45.123Z');
    const formatted = toMySqlDateTime(orig);
    expect(formatted).toBe('2026-11-27 15:30:45.123000');
    const parsed = parseMySqlDate(formatted);
    expect(parsed?.toISOString()).toBe(orig.toISOString());
  });

  it('sanitizes boolean fulltext queries and scores both English and CJK text', () => {
    expect(buildMySqlBooleanQuery('+Alice* -Bob@ (Cloudflare)')).toBe('Alice* Bob* Cloudflare*');
    expect(lexicalBm25Score('Cloudflare Workers', 'Deployed Graphiti on Cloudflare Workers')).toBeGreaterThan(2);
    expect(lexicalBm25Score('知识图谱', '基于MySQL 5.7构建时序知识图谱')).toBeGreaterThan(2);
    expect(lexicalBm25Score('unrelated', 'completely different sentence')).toBe(0);
  });
});
