/**
 * Pure MySQL 5.7 GraphStorageDriver for Cloudflare Workers (Hyperdrive + mysql2/promise).
 *
 * Strict MySQL 5.7 invariants:
 * - Uses `disableEval: true` for Workers V8 runtime safety.
 * - Uses MySQL 5.7 `ON DUPLICATE KEY UPDATE col = VALUES(col)` syntax (no MySQL 8 aliases).
 * - Zero CTEs (`WITH RECURSIVE`), zero window functions, zero native VECTOR columns.
 * - Stores L2-normalized Float32Array embeddings in MEDIUMBLOB and evaluates exact cosine
 *   similarity after SQL filter pushdown.
 * - Executes multi-hop BFS via iterative batched frontier `IN (...)` queries.
 */

import mysql from 'mysql2/promise';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import type {
  AgentSkill,
  BlueprintSearchHit,
  BlueprintStatus,
  CommunityEdge,
  CommunityNode,
  DesignBlueprint,
  EntityEdge,
  EntityMergeResult,
  EntityNode,
  EpisodicEdge,
  EpisodicNode,
  EpisodeType,
  GraphSnapshot,
  HasEpisodeEdge,
  IngestionJobRecord,
  IngestionJobStatus,
  IngestionJobType,
  LearningStats,
  MemoryHealthReport,
  NeighborCount,
  NextEpisodeEdge,
  OntologyConfig,
  PitfallRecord,
  PitfallSearchHit,
  PitfallSeverity,
  PitfallStatus,
  ProfileCategory,
  SagaNode,
  SearchFilters,
  SessionDigest,
  SessionSearchHit,
  SkillFeedbackOutcome,
  SkillSearchHit,
  SkillStatus,
  SkillVersionEntry,
  UserProfileTrait,
} from '../types/graph.js';
import { validateNodeLabels } from '../types/graph.js';
import {
  buildBlueprintSearchDocument,
  buildPitfallSearchDocument,
  buildSkillSearchDocument,
  computeSkillFeedbackBoost,
  normalizeSkillSlug,
  PITFALL_SEVERITY_WEIGHT,
  pushSkillHistory,
  sanitizeStringList,
  skillNeedsAttention,
} from '../core/learning.js';
import { computeSkillSuccessRate } from '../types/mcp.js';
import type {
  GraphStorageDriver,
  LearningRecordKind,
  SagaEpisodeContentRow,
  VectorRefreshCandidate,
  VectorRefreshScanResult,
  VectorTargetKind,
} from './interface.js';
import { canRemoveGroup, RemovalCountsSchema, type RemovalCounts } from '../types/group-removal.js';
import { MYSQL57_SCHEMA_STATEMENTS } from './schema.js';
import {
  buildEdgeFilterSql,
  buildMySqlBooleanQuery,
  buildNodeGroupSql,
  escapeLikePattern,
  extractSqlLikeTerms,
  lexicalBm25Score,
  matchesEdgeFilters,
  matchesNodeFilters,
  parseMySqlDate,
  sanitizeFulltextTokens,
  toMySqlDateTime,
} from './sql-filters.js';
import {
  decodeVectorBlob,
  decodeVectorToArray,
  dotProductNormalized,
  encodeVectorBlob,
  normalizeL2,
} from './vector.js';

export interface MySQL57DriverOptions {
  connectionString?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  ssl?: boolean;
  maxVectorScanRows?: number;
}

const DEFAULT_MAX_VECTOR_SCAN_ROWS = 5000;

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'object') return raw as T;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return fallback;
  }
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

function mapEpisodicRow(row: RowDataPacket): EpisodicNode {
  return {
    uuid: String(row.uuid),
    group_id: String(row.group_id),
    name: String(row.name),
    labels: safeJsonParse<string[]>(row.labels_json, []),
    source: (String(row.source || 'text') as EpisodeType),
    source_description: String(row.source_description ?? ''),
    content: String(row.content ?? ''),
    valid_at: parseMySqlDate(row.valid_at) ?? new Date(0),
    created_at: parseMySqlDate(row.created_at) ?? new Date(0),
    entity_edges: safeJsonParse<string[]>(row.entity_edges_json, []),
    episode_metadata: row.episode_metadata_json
      ? safeJsonParse<Record<string, unknown> | null>(row.episode_metadata_json, null)
      : null,
  };
}

function mapEntityRow(row: RowDataPacket, withEmbedding = false): EntityNode {
  return {
    uuid: String(row.uuid),
    group_id: String(row.group_id),
    name: String(row.name),
    labels: safeJsonParse<string[]>(row.labels_json, ['Entity']),
    summary: String(row.summary ?? ''),
    attributes: safeJsonParse<Record<string, unknown>>(row.attributes_json, {}),
    name_embedding: withEmbedding ? decodeVectorToArray(row.name_embedding as Buffer | null) : null,
    created_at: parseMySqlDate(row.created_at) ?? new Date(0),
  };
}

function mapEntityEdgeRow(row: RowDataPacket, withEmbedding = false): EntityEdge {
  return {
    uuid: String(row.uuid),
    group_id: String(row.group_id),
    source_node_uuid: String(row.source_node_uuid),
    target_node_uuid: String(row.target_node_uuid),
    name: String(row.name),
    fact: String(row.fact ?? ''),
    fact_embedding: withEmbedding ? decodeVectorToArray(row.fact_embedding as Buffer | null) : null,
    episodes: safeJsonParse<string[]>(row.episodes_json, []),
    attributes: safeJsonParse<Record<string, unknown>>(row.attributes_json, {}),
    created_at: parseMySqlDate(row.created_at) ?? new Date(0),
    valid_at: parseMySqlDate(row.valid_at),
    invalid_at: parseMySqlDate(row.invalid_at),
    expired_at: parseMySqlDate(row.expired_at),
    reference_time: parseMySqlDate(row.reference_time),
  };
}

function mapCommunityRow(row: RowDataPacket, withEmbedding = false): CommunityNode {
  return {
    uuid: String(row.uuid),
    group_id: String(row.group_id),
    name: String(row.name),
    labels: safeJsonParse<string[]>(row.labels_json, ['Community']),
    summary: String(row.summary ?? ''),
    name_embedding: withEmbedding ? decodeVectorToArray(row.name_embedding as Buffer | null) : null,
    created_at: parseMySqlDate(row.created_at) ?? new Date(0),
  };
}

function mapCommunityEdgeRow(row: RowDataPacket): CommunityEdge {
  return {
    uuid: String(row.uuid),
    group_id: String(row.group_id),
    source_node_uuid: String(row.source_node_uuid),
    target_node_uuid: String(row.target_node_uuid),
    created_at: parseMySqlDate(row.created_at) ?? new Date(0),
  };
}

function mapSagaRow(row: RowDataPacket): SagaNode {
  return {
    uuid: String(row.uuid),
    group_id: String(row.group_id),
    name: String(row.name),
    labels: safeJsonParse<string[]>(row.labels_json, ['Saga']),
    summary: String(row.summary ?? ''),
    first_episode_uuid: row.first_episode_uuid ? String(row.first_episode_uuid) : null,
    last_episode_uuid: row.last_episode_uuid ? String(row.last_episode_uuid) : null,
    last_summarized_at: parseMySqlDate(row.last_summarized_at),
    last_summarized_episode_valid_at: parseMySqlDate(row.last_summarized_episode_valid_at),
    created_at: parseMySqlDate(row.created_at) ?? new Date(0),
  };
}

function mapJobRow(row: RowDataPacket): IngestionJobRecord {
  return {
    job_id: String(row.job_id),
    group_id: String(row.group_id),
    job_type: String(row.job_type) as IngestionJobType,
    status: String(row.status) as IngestionJobStatus,
    workflow_instance_id: row.workflow_instance_id ? String(row.workflow_instance_id) : null,
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    result: row.result_json ? safeJsonParse<Record<string, unknown> | null>(row.result_json, null) : null,
    error_message: row.error_message ? String(row.error_message) : null,
    created_at: parseMySqlDate(row.created_at) ?? new Date(0),
    started_at: parseMySqlDate(row.started_at),
    completed_at: parseMySqlDate(row.completed_at),
  };
}

function mapSkillRow(row: RowDataPacket, withEmbedding = false): AgentSkill {
  return {
    uuid: String(row.uuid),
    group_id: String(row.group_id),
    slug: String(row.slug),
    name: String(row.name),
    description: String(row.description ?? ''),
    triggers: safeJsonParse<string[]>(row.triggers_json, []),
    tags: safeJsonParse<string[]>(row.tags_json, []),
    content: String(row.content ?? ''),
    version: Number(row.version ?? 1),
    changelog: String(row.changelog ?? ''),
    history: safeJsonParse<SkillVersionEntry[]>(row.history_json, []),
    status: (String(row.status || 'active') === 'deprecated' ? 'deprecated' : 'active') as SkillStatus,
    use_count: Number(row.use_count ?? 0),
    success_count: Number(row.success_count ?? 0),
    failure_count: Number(row.failure_count ?? 0),
    last_used_at: parseMySqlDate(row.last_used_at),
    embedding: withEmbedding ? decodeVectorToArray(row.embedding as Buffer | null) : null,
    created_at: parseMySqlDate(row.created_at) ?? new Date(0),
    updated_at: parseMySqlDate(row.updated_at) ?? new Date(0),
  };
}

function mapProfileRow(row: RowDataPacket): UserProfileTrait {
  return {
    uuid: String(row.uuid),
    group_id: String(row.group_id),
    category: String(row.category || 'preference') as ProfileCategory,
    trait_key: String(row.trait_key),
    trait_value: String(row.trait_value ?? ''),
    confidence: Number(row.confidence ?? 80),
    evidence_count: Number(row.evidence_count ?? 1),
    source_note: String(row.source_note ?? ''),
    created_at: parseMySqlDate(row.created_at) ?? new Date(0),
    updated_at: parseMySqlDate(row.updated_at) ?? new Date(0),
  };
}

function mapSessionDigestRow(row: RowDataPacket): SessionDigest {
  return {
    uuid: String(row.uuid),
    group_id: String(row.group_id),
    session_id: String(row.session_id),
    title: String(row.title),
    summary: String(row.summary ?? ''),
    transcript_excerpt: String(row.transcript_excerpt ?? ''),
    key_decisions: safeJsonParse<string[]>(row.key_decisions_json, []),
    skills_used: safeJsonParse<string[]>(row.skills_used_json, []),
    created_at: parseMySqlDate(row.created_at) ?? new Date(0),
    updated_at: parseMySqlDate(row.updated_at) ?? new Date(0),
  };
}

function mapPitfallRow(row: RowDataPacket, withEmbedding = false): PitfallRecord {
  const sev = String(row.severity || 'high');
  const severity: PitfallSeverity =
    sev === 'critical' || sev === 'high' || sev === 'medium' ? sev : 'high';
  const status: PitfallStatus = String(row.status || 'active') === 'resolved' ? 'resolved' : 'active';
  return {
    uuid: String(row.uuid),
    group_id: String(row.group_id),
    slug: String(row.slug),
    title: String(row.title),
    severity,
    symptom: String(row.symptom ?? ''),
    root_cause: String(row.root_cause ?? ''),
    anti_pattern: String(row.anti_pattern ?? ''),
    correct_pattern: String(row.correct_pattern ?? ''),
    verify_command: String(row.verify_command ?? ''),
    tags: safeJsonParse<string[]>(row.tags_json, []),
    status,
    hit_count: Number(row.hit_count ?? 1),
    embedding: withEmbedding ? decodeVectorToArray(row.embedding as Buffer | null) : null,
    created_at: parseMySqlDate(row.created_at) ?? new Date(0),
    updated_at: parseMySqlDate(row.updated_at) ?? new Date(0),
  };
}

function mapBlueprintRow(row: RowDataPacket, withEmbedding = false): DesignBlueprint {
  const rawStatus = String(row.status || 'active');
  const status: BlueprintStatus =
    rawStatus === 'superseded' || rawStatus === 'draft' ? rawStatus : 'active';
  return {
    uuid: String(row.uuid),
    group_id: String(row.group_id),
    slug: String(row.slug),
    title: String(row.title),
    context: String(row.context ?? ''),
    options_considered: String(row.options_considered ?? ''),
    decision: String(row.decision ?? ''),
    guardrails: String(row.guardrails ?? ''),
    tags: safeJsonParse<string[]>(row.tags_json, []),
    status,
    superseded_by: String(row.superseded_by ?? ''),
    version: Number(row.version ?? 1),
    embedding: withEmbedding ? decodeVectorToArray(row.embedding as Buffer | null) : null,
    created_at: parseMySqlDate(row.created_at) ?? new Date(0),
    updated_at: parseMySqlDate(row.updated_at) ?? new Date(0),
  };
}

const MYSQL_MISSING_TABLE_MSG_RE = /table\b[\s\S]*doesn't exist/i;
const LEARNING_TABLE_NAME_RE =
  /(agent_skills|user_profiles|session_digests|pitfall_records|design_blueprints)/i;

function extractErrorMessages(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 3 && cur; depth++) {
    if (typeof cur === 'string') {
      parts.push(cur);
      break;
    }
    if (typeof cur === 'object') {
      const rec = cur as { message?: unknown; cause?: unknown };
      if (typeof rec.message === 'string') parts.push(rec.message);
      cur = rec.cause;
    } else {
      break;
    }
  }
  return parts.join(' | ');
}

export function isMysqlMissingTableError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 3 && cur && typeof cur === 'object'; depth++) {
    const e = cur as { errno?: number; code?: string; message?: string; cause?: unknown };
    if (e.errno === 1146 || e.code === 'ER_NO_SUCH_TABLE') return true;
    if (typeof e.message === 'string' && MYSQL_MISSING_TABLE_MSG_RE.test(e.message)) return true;
    cur = e.cause;
  }
  return false;
}

function isMissingTableError(err: unknown): boolean {
  return isMysqlMissingTableError(err);
}

const removalTables = {
  jobs: ['ingestion_jobs'],
  graph: ['next_episode_edges', 'has_episode_edges', 'community_edges', 'episodic_edges',
    'entity_edges', 'saga_nodes', 'community_nodes', 'entity_nodes', 'episodic_nodes'],
  skills: ['agent_skills'],
  profiles: ['user_profiles'],
  sessions: ['session_digests'],
  pitfalls: ['pitfall_records'],
  blueprints: ['design_blueprints'],
  ontologies: ['ontology_configs'],
} as const;

// Retain the indexed predicate and require exact bytes under case-insensitive MySQL collations.
const exactGroup = 'group_id = ? AND BINARY group_id = BINARY ?';

export class MySQL57GraphDriver implements GraphStorageDriver {
  readonly providerName = 'mysql-5.7';
  private conn: Connection | null = null;
  private connPromise: Promise<Connection> | null = null;
  private readonly closedConns = new WeakSet<Connection>();
  private readonly options: MySQL57DriverOptions;
  private readonly maxVectorScanRows: number;

  constructor(options: MySQL57DriverOptions) {
    if (!options.connectionString && !options.host) {
      throw new Error('MySQL57GraphDriver requires connectionString or host');
    }
    this.options = options;
    this.maxVectorScanRows = options.maxVectorScanRows ?? DEFAULT_MAX_VECTOR_SCAN_ROWS;
  }

  private async getConn(): Promise<Connection> {
    if (this.conn) return this.conn;
    if (this.connPromise) return this.connPromise;

    this.connPromise = (async () => {
      let conn: Connection;
      if (this.options.host) {
        conn = await mysql.createConnection({
          host: this.options.host,
          port: this.options.port ?? 3306,
          user: this.options.user,
          password: this.options.password,
          database: this.options.database,
          ...(this.options.ssl ? { ssl: { rejectUnauthorized: false } } : {}),
          connectTimeout: 8000,
          disableEval: true,
          dateStrings: true,
          charset: 'utf8mb4',
        });
      } else {
        const uri = this.options.connectionString!;
        const wantsSsl =
          this.options.ssl === true ||
          /[?&](?:ssl=(?:true|1)|ssl-?mode=(?:required?|verify_ca|verify_identity))/i.test(uri);
        conn = await mysql.createConnection({
          uri,
          ...(wantsSsl ? { ssl: { rejectUnauthorized: false } } : {}),
          connectTimeout: 8000,
          disableEval: true,
          dateStrings: true,
          charset: 'utf8mb4',
        });
      }

      const emitter = conn as unknown as { on?: (event: string, listener: (err?: unknown) => void) => void };
      if (typeof emitter.on === 'function') {
        const clearIfActive = () => {
          if (this.conn === conn) {
            this.conn = null;
          }
        };
        emitter.on('error', clearIfActive);
        emitter.on('end', clearIfActive);
      }

      this.conn = conn;
      return conn;
    })();

    try {
      return await this.connPromise;
    } finally {
      this.connPromise = null;
    }
  }

  private isTransientConnectionError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as { code?: unknown; message?: unknown; fatal?: unknown };
    const code = typeof e.code === 'string' ? e.code : '';
    const msg = typeof e.message === 'string' ? e.message.toLowerCase() : '';
    if (
      code === 'PROTOCOL_CONNECTION_LOST' ||
      code === 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR' ||
      code === 'PROTOCOL_ENQUEUE_AFTER_QUIT' ||
      code === 'ECONNRESET' ||
      code === 'ETIMEDOUT' ||
      code === 'EPIPE'
    ) {
      return true;
    }
    return (
      e.fatal === true ||
      msg.includes('connection is in closed state') ||
      msg.includes('connection lost') ||
      msg.includes('closed state')
    );
  }

  private async closeRawConn(target: Connection | null | undefined): Promise<void> {
    if (!target || this.closedConns.has(target)) return;
    this.closedConns.add(target);
    const maybeDestroy = () => {
      try {
        (target as unknown as { destroy?: () => void }).destroy?.();
      } catch {
        // Ignore socket destroy failures
      }
    };
    try {
      await target.end();
    } catch {
      maybeDestroy();
    }
  }

  private async resetConn(staleConn?: Connection | null): Promise<void> {
    const target = staleConn ?? this.conn;
    if (!staleConn || this.conn === staleConn) {
      this.conn = null;
    }
    await this.closeRawConn(target);
  }

  private inTransaction = false;

  private async withConnRecovery<T>(fn: (conn: Connection) => Promise<T>): Promise<T> {
    let conn = await this.getConn();
    try {
      return await fn(conn);
    } catch (err) {
      if (this.inTransaction || !this.isTransientConnectionError(err)) {
        throw err;
      }
      await this.resetConn(conn);
      conn = await this.getConn();
      return await fn(conn);
    }
  }

  private async runInTransaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this.inTransaction) return fn();
    const conn = await this.getConn();
    const txConn = conn as unknown as {
      beginTransaction?: () => Promise<void>;
      commit?: () => Promise<void>;
      rollback?: () => Promise<void>;
    };
    const hasTx = typeof txConn.beginTransaction === 'function' && typeof txConn.commit === 'function';
    if (!hasTx) {
      return fn();
    }
    await txConn.beginTransaction!();
    this.inTransaction = true;
    try {
      const result = await fn();
      await txConn.commit!();
      return result;
    } catch (err) {
      if (typeof txConn.rollback === 'function') {
        await txConn.rollback().catch(() => undefined);
      }
      throw err;
    } finally {
      this.inTransaction = false;
    }
  }

  private async queryRows(sql: string, params: unknown[] = []): Promise<RowDataPacket[]> {
    return this.withConnRecovery(async (conn) => {
      const [rows] = await conn.query<RowDataPacket[]>(sql, params);
      return rows;
    });
  }

  private async exec(sql: string, params: unknown[] = []): Promise<void> {
    await this.withConnRecovery(async (conn) => {
      await conn.query(sql, params);
    });
  }

  private async resolveCreatedAtCursor(
    table: 'episodic_nodes' | 'entity_nodes' | 'entity_edges',
    uuidCursor?: string | null,
  ): Promise<{ clause: string; params: unknown[] }> {
    if (!uuidCursor) return { clause: '', params: [] };
    const rows = await this.queryRows(`SELECT created_at FROM ${table} WHERE uuid = ? LIMIT 1`, [
      uuidCursor,
    ]);
    const cursorCreatedAt = rows[0]?.created_at;
    if (!cursorCreatedAt) {
      return { clause: ' AND uuid < ?', params: [uuidCursor] };
    }
    return {
      clause: ' AND (created_at < ? OR (created_at = ? AND uuid < ?))',
      params: [cursorCreatedAt, cursorCreatedAt, uuidCursor],
    };
  }

  async ping(): Promise<boolean> {
    const rows = await this.queryRows('SELECT 1 AS ok');
    return rows.length > 0;
  }

  async probeConnection(): Promise<{ connected: boolean; version: string | null; latencyMs: number }> {
    const start = Date.now();
    const rows = await this.queryRows('SELECT VERSION() AS version');
    const latencyMs = Date.now() - start;
    const version = rows[0]?.version ? String(rows[0].version) : null;
    return { connected: rows.length > 0, version, latencyMs };
  }

  async buildIndicesAndConstraints(): Promise<void> {
    for (const ddl of MYSQL57_SCHEMA_STATEMENTS) {
      await this.exec(ddl);
    }
  }

  async close(): Promise<void> {
    if (this.connPromise) {
      await this.connPromise.catch(() => null);
    }
    if (this.conn) {
      const active = this.conn;
      this.conn = null;
      await this.closeRawConn(active);
    }
  }

  // ---------------------------------------------------------------------------
  // Episodic nodes
  // ---------------------------------------------------------------------------

  async saveEpisodicNode(node: EpisodicNode): Promise<void> {
    await this.exec(
      `INSERT INTO episodic_nodes (
        uuid, group_id, name, labels_json, source, source_description,
        content, valid_at, created_at, entity_edges_json, episode_metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        name = VALUES(name),
        labels_json = VALUES(labels_json),
        source = VALUES(source),
        source_description = VALUES(source_description),
        content = VALUES(content),
        valid_at = VALUES(valid_at),
        entity_edges_json = VALUES(entity_edges_json),
        episode_metadata_json = VALUES(episode_metadata_json)`,
      [
        node.uuid,
        node.group_id,
        node.name.slice(0, 191),
        JSON.stringify(node.labels ?? []),
        node.source,
        node.source_description,
        node.content,
        toMySqlDateTime(node.valid_at),
        toMySqlDateTime(node.created_at),
        JSON.stringify(node.entity_edges ?? []),
        node.episode_metadata ? JSON.stringify(node.episode_metadata) : null,
      ],
    );
  }

  async saveEpisodicNodesBulk(nodes: EpisodicNode[]): Promise<void> {
    for (const node of nodes) {
      await this.saveEpisodicNode(node);
    }
  }

  async getEpisodicNodeByUuid(uuid: string, groupId?: string | null): Promise<EpisodicNode | null> {
    const sql = groupId
      ? 'SELECT * FROM episodic_nodes WHERE uuid = ? AND group_id = ? LIMIT 1'
      : 'SELECT * FROM episodic_nodes WHERE uuid = ? LIMIT 1';
    const rows = await this.queryRows(sql, groupId ? [uuid, groupId] : [uuid]);
    return rows[0] ? mapEpisodicRow(rows[0]) : null;
  }

  async getEpisodicNodesByUuids(uuids: string[], groupId?: string | null): Promise<EpisodicNode[]> {
    if (uuids.length === 0) return [];
    const params: unknown[] = [...uuids];
    let sql = `SELECT * FROM episodic_nodes WHERE uuid IN (${placeholders(uuids.length)})`;
    if (groupId) {
      sql += ' AND group_id = ?';
      params.push(groupId);
    }
    const rows = await this.queryRows(sql, params);
    return rows.map(mapEpisodicRow);
  }

  async getEpisodicNodesByGroupIds(
    groupIds: string[],
    limit?: number | null,
    uuidCursor?: string | null,
    offset?: number,
  ): Promise<EpisodicNode[]> {
    if (groupIds.length === 0) return [];
    const cursor = await this.resolveCreatedAtCursor('episodic_nodes', uuidCursor);
    const params: unknown[] = [...groupIds, ...cursor.params];
    let sql = `SELECT * FROM episodic_nodes WHERE group_id IN (${placeholders(groupIds.length)})${cursor.clause} ORDER BY created_at DESC, uuid DESC`;
    if (limit !== null && limit !== undefined) {
      const safeLimit = Math.max(0, Math.floor(limit));
      sql += ' LIMIT ?';
      params.push(safeLimit);
      if (offset && offset > 0) {
        sql += ' OFFSET ?';
        params.push(Math.floor(offset));
      }
    }
    const rows = await this.queryRows(sql, params);
    return rows.map(mapEpisodicRow);
  }

  async retrieveRecentEpisodes(
    referenceTime: Date,
    lastN: number,
    groupIds?: string[] | null,
    source?: EpisodeType | null,
    offset = 0,
  ): Promise<EpisodicNode[]> {
    const clauses = ['valid_at <= ?'];
    const params: unknown[] = [toMySqlDateTime(referenceTime)];
    if (groupIds && groupIds.length > 0) {
      clauses.push(`group_id IN (${placeholders(groupIds.length)})`);
      params.push(...groupIds);
    }
    if (source) {
      clauses.push('source = ?');
      params.push(source);
    }
    const safeLimit = Math.max(0, Math.floor(lastN));
    const safeOffset = Math.max(0, Math.floor(offset));
    params.push(safeLimit, safeOffset);
    const rows = await this.queryRows(
      `SELECT * FROM episodic_nodes WHERE ${clauses.join(' AND ')} ORDER BY valid_at DESC, created_at DESC LIMIT ? OFFSET ?`,
      params,
    );
    return rows.map(mapEpisodicRow).reverse();
  }

  async countEpisodicNodes(
    groupIds?: string[] | null,
    source?: EpisodeType | null,
  ): Promise<number> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (groupIds && groupIds.length > 0) {
      clauses.push(`group_id IN (${placeholders(groupIds.length)})`);
      params.push(...groupIds);
    }
    if (source) {
      clauses.push('source = ?');
      params.push(source);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = await this.queryRows(`SELECT COUNT(*) AS cnt FROM episodic_nodes ${where}`, params);
    return Number(rows[0]?.cnt ?? 0);
  }

  async getEpisodicNodesByEntityUuid(entityUuid: string): Promise<EpisodicNode[]> {
    const rows = await this.queryRows(
      `SELECT DISTINCT ep.* FROM episodic_nodes ep
       INNER JOIN episodic_edges ee ON ee.source_node_uuid = ep.uuid
       WHERE ee.target_node_uuid = ?
       ORDER BY ep.valid_at ASC, ep.created_at ASC`,
      [entityUuid],
    );
    return rows.map(mapEpisodicRow);
  }

  async deleteEpisodicNode(uuid: string): Promise<void> {
    await this.exec('DELETE FROM episodic_edges WHERE source_node_uuid = ?', [uuid]);
    await this.exec('DELETE FROM has_episode_edges WHERE target_node_uuid = ?', [uuid]);
    await this.exec(
      'DELETE FROM next_episode_edges WHERE source_node_uuid = ? OR target_node_uuid = ?',
      [uuid, uuid],
    );
    await this.exec('DELETE FROM episodic_nodes WHERE uuid = ?', [uuid]);
  }

  // ---------------------------------------------------------------------------
  // Entity nodes
  // ---------------------------------------------------------------------------

  async saveEntityNode(node: EntityNode): Promise<void> {
    const blob = encodeVectorBlob(node.name_embedding);
    const dim = node.name_embedding ? node.name_embedding.length : 0;
    const labels = Array.from(new Set(['Entity', ...(node.labels ?? [])]));
    await this.exec(
      `INSERT INTO entity_nodes (
        uuid, group_id, name, labels_json, summary, attributes_json,
        name_embedding, embedding_dim, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        name_embedding = IF(VALUES(name_embedding) IS NOT NULL, VALUES(name_embedding), IF(name <> VALUES(name), NULL, name_embedding)),
        embedding_dim = IF(VALUES(embedding_dim) > 0, VALUES(embedding_dim), IF(name <> VALUES(name), 0, embedding_dim)),
        name = VALUES(name),
        labels_json = VALUES(labels_json),
        summary = VALUES(summary),
        attributes_json = VALUES(attributes_json)`,
      [
        node.uuid,
        node.group_id,
        node.name.slice(0, 191),
        JSON.stringify(labels),
        node.summary ?? '',
        JSON.stringify(node.attributes ?? {}),
        blob,
        dim,
        toMySqlDateTime(node.created_at),
      ],
    );
  }

  async saveEntityNodesBulk(nodes: EntityNode[]): Promise<void> {
    for (const node of nodes) {
      await this.saveEntityNode(node);
    }
  }

  async updateEntityNode(
    uuid: string,
    patch: {
      name?: string;
      summary?: string;
      labels?: string[];
      attributes?: Record<string, unknown>;
      name_embedding?: number[] | null;
    },
  ): Promise<EntityNode | null> {
    const existing = await this.getEntityNodeByUuid(uuid);
    if (!existing) return null;

    const nextName = patch.name !== undefined ? patch.name.trim().slice(0, 191) : existing.name;
    if (!nextName) {
      throw new Error('Entity node name must be non-empty');
    }
    let nextLabels = existing.labels;
    if (patch.labels !== undefined) {
      validateNodeLabels(patch.labels);
      nextLabels = Array.from(new Set(['Entity', ...patch.labels]));
    }
    const nextSummary = patch.summary !== undefined ? patch.summary.trim() : existing.summary;
    const nextAttrs = patch.attributes !== undefined ? patch.attributes : existing.attributes;

    const sets = ['name = ?', 'labels_json = ?', 'summary = ?', 'attributes_json = ?'];
    const params: unknown[] = [
      nextName,
      JSON.stringify(nextLabels),
      nextSummary,
      JSON.stringify(nextAttrs),
    ];

    if (patch.name_embedding !== undefined) {
      const blob = encodeVectorBlob(patch.name_embedding);
      const dim = patch.name_embedding ? patch.name_embedding.length : 0;
      sets.push('name_embedding = ?', 'embedding_dim = ?');
      params.push(blob, dim);
    }

    params.push(uuid);
    await this.exec(`UPDATE entity_nodes SET ${sets.join(', ')} WHERE uuid = ?`, params);

    return {
      ...existing,
      name: nextName,
      labels: nextLabels,
      summary: nextSummary,
      attributes: nextAttrs,
      name_embedding: null,
    };
  }

  async mergeEntityNodes(
    sourceUuid: string,
    targetUuid: string,
    options?: { groupId?: string | null; mergeSummary?: boolean },
  ): Promise<EntityMergeResult> {
    if (sourceUuid === targetUuid) {
      throw new Error('Cannot merge an entity node into itself');
    }
    const [source, target] = await Promise.all([
      this.getEntityNodeByUuid(sourceUuid),
      this.getEntityNodeByUuid(targetUuid),
    ]);
    if (!source) throw new Error(`Source entity node '${sourceUuid}' not found`);
    if (!target) throw new Error(`Target entity node '${targetUuid}' not found`);
    if (source.group_id !== target.group_id) {
      throw new Error(
        `Cannot merge nodes across groups ('${source.group_id}' vs '${target.group_id}')`,
      );
    }
    if (options?.groupId && source.group_id !== options.groupId) {
      throw new Error(`Entity nodes do not belong to group '${options.groupId}'`);
    }

    const [sourceEdges, targetEdges] = await Promise.all([
      this.getEntityEdgesByNodeUuid(sourceUuid),
      this.getEntityEdgesByNodeUuid(targetUuid),
    ]);

    const edgeKey = (
      src: string,
      tgt: string,
      name: string,
      fact: string,
      inactive: boolean,
    ) =>
      JSON.stringify([
        src,
        tgt,
        name.trim().toLowerCase(),
        fact.trim().toLowerCase(),
        inactive ? 'inactive' : 'active',
      ]);

    const targetEdgeMap = new Map<string, EntityEdge>();
    for (const te of targetEdges) {
      if (te.source_node_uuid === sourceUuid || te.target_node_uuid === sourceUuid) continue;
      targetEdgeMap.set(
        edgeKey(
          te.source_node_uuid,
          te.target_node_uuid,
          te.name,
          te.fact,
          Boolean(te.invalid_at || te.expired_at),
        ),
        te,
      );
    }

    let movedEdges = 0;
    let deduplicatedEdges = 0;
    let droppedSelfLoops = 0;
    let movedMentions = 0;
    let movedCommunities = 0;

    const droppedEdgeUuids = new Set<string>();
    const replacedEdgeMap = new Map<string, string>();
    const affectedEpisodeUuids = new Set<string>();

    await this.runInTransaction(async () => {
      for (const edge of sourceEdges) {
        const newSrc = edge.source_node_uuid === sourceUuid ? targetUuid : edge.source_node_uuid;
        const newTgt = edge.target_node_uuid === sourceUuid ? targetUuid : edge.target_node_uuid;
        for (const epId of edge.episodes) affectedEpisodeUuids.add(epId);

        if (newSrc === newTgt) {
          await this.exec('DELETE FROM entity_edges WHERE uuid = ?', [edge.uuid]);
          droppedEdgeUuids.add(edge.uuid);
          droppedSelfLoops++;
          continue;
        }

        const inactive = Boolean(edge.invalid_at || edge.expired_at);
        const key = edgeKey(newSrc, newTgt, edge.name, edge.fact, inactive);
        const existing = targetEdgeMap.get(key);
        if (existing) {
          const mergedEpisodes = Array.from(new Set([...existing.episodes, ...edge.episodes]));
          const mergedEdgeAttrs = { ...edge.attributes, ...existing.attributes };
          const earliestValidAt =
            existing.valid_at && edge.valid_at
              ? existing.valid_at.getTime() <= edge.valid_at.getTime()
                ? existing.valid_at
                : edge.valid_at
              : existing.valid_at ?? edge.valid_at;
          existing.episodes = mergedEpisodes;
          existing.attributes = mergedEdgeAttrs;
          existing.valid_at = earliestValidAt;
          await this.exec(
            'UPDATE entity_edges SET episodes_json = ?, attributes_json = ?, valid_at = ? WHERE uuid = ?',
            [
              JSON.stringify(mergedEpisodes),
              JSON.stringify(mergedEdgeAttrs),
              toMySqlDateTime(earliestValidAt),
              existing.uuid,
            ],
          );
          await this.exec('DELETE FROM entity_edges WHERE uuid = ?', [edge.uuid]);
          replacedEdgeMap.set(edge.uuid, existing.uuid);
          deduplicatedEdges++;
        } else {
          await this.exec(
            'UPDATE entity_edges SET source_node_uuid = ?, target_node_uuid = ? WHERE uuid = ?',
            [newSrc, newTgt, edge.uuid],
          );
          targetEdgeMap.set(key, {
            ...edge,
            source_node_uuid: newSrc,
            target_node_uuid: newTgt,
          });
          movedEdges++;
        }
      }

      // Transfer episodic_edges (MENTIONS) safely via INSERT IGNORE respecting uq_episodic_edge_pair & group_id prefix
      const [srcMentions, tgtMentions] = await Promise.all([
        this.queryRows(
          'SELECT group_id, source_node_uuid, created_at FROM episodic_edges WHERE group_id = ? AND target_node_uuid = ?',
          [source.group_id, sourceUuid],
        ),
        this.queryRows(
          'SELECT source_node_uuid FROM episodic_edges WHERE group_id = ? AND target_node_uuid = ?',
          [target.group_id, targetUuid],
        ),
      ]);
      const existingMentionSources = new Set(tgtMentions.map((r) => String(r.source_node_uuid)));
      for (const row of srcMentions) {
        const epUuid = String(row.source_node_uuid);
        affectedEpisodeUuids.add(epUuid);
        if (!existingMentionSources.has(epUuid)) {
          await this.exec(
            `INSERT IGNORE INTO episodic_edges (uuid, group_id, source_node_uuid, target_node_uuid, created_at)
             VALUES (?, ?, ?, ?, ?)`,
            [
              crypto.randomUUID(),
              String(row.group_id),
              epUuid,
              targetUuid,
              toMySqlDateTime(parseMySqlDate(row.created_at) ?? new Date()),
            ],
          );
          existingMentionSources.add(epUuid);
          movedMentions++;
        }
      }
      await this.exec('DELETE FROM episodic_edges WHERE group_id = ? AND target_node_uuid = ?', [
        source.group_id,
        sourceUuid,
      ]);

      // Keep episodic_nodes.entity_edges_json synchronized so provenance & removeEpisode cascade stay intact
      if ((droppedEdgeUuids.size > 0 || replacedEdgeMap.size > 0) && affectedEpisodeUuids.size > 0) {
        const epList = await this.getEpisodicNodesByUuids(
          Array.from(affectedEpisodeUuids),
          source.group_id,
        );
        for (const ep of epList) {
          let changed = false;
          const nextEdges: string[] = [];
          const seen = new Set<string>();
          for (const eid of ep.entity_edges) {
            if (droppedEdgeUuids.has(eid)) {
              changed = true;
              continue;
            }
            const mapped = replacedEdgeMap.get(eid) ?? eid;
            if (mapped !== eid) changed = true;
            if (!seen.has(mapped)) {
              seen.add(mapped);
              nextEdges.push(mapped);
            } else {
              changed = true;
            }
          }
          if (changed) {
            await this.exec('UPDATE episodic_nodes SET entity_edges_json = ? WHERE uuid = ?', [
              JSON.stringify(nextEdges),
              ep.uuid,
            ]);
          }
        }
      }

      // Transfer community_edges safely via INSERT IGNORE respecting uq_community_edge_pair & group_id prefix
      const [srcComms, tgtComms] = await Promise.all([
        this.queryRows(
          'SELECT group_id, source_node_uuid, created_at FROM community_edges WHERE group_id = ? AND target_node_uuid = ?',
          [source.group_id, sourceUuid],
        ),
        this.queryRows(
          'SELECT source_node_uuid FROM community_edges WHERE group_id = ? AND target_node_uuid = ?',
          [target.group_id, targetUuid],
        ),
      ]);
      const existingCommSources = new Set(tgtComms.map((r) => String(r.source_node_uuid)));
      for (const row of srcComms) {
        const commUuid = String(row.source_node_uuid);
        if (!existingCommSources.has(commUuid)) {
          await this.exec(
            `INSERT IGNORE INTO community_edges (uuid, group_id, source_node_uuid, target_node_uuid, created_at)
             VALUES (?, ?, ?, ?, ?)`,
            [
              crypto.randomUUID(),
              String(row.group_id),
              commUuid,
              targetUuid,
              toMySqlDateTime(parseMySqlDate(row.created_at) ?? new Date()),
            ],
          );
          existingCommSources.add(commUuid);
          movedCommunities++;
        }
      }
      await this.exec('DELETE FROM community_edges WHERE group_id = ? AND target_node_uuid = ?', [
        source.group_id,
        sourceUuid,
      ]);

      // Merge metadata into target node & remove source node
      const mergedLabels = Array.from(new Set(['Entity', ...target.labels, ...source.labels]));
      const mergedAttributes = { ...source.attributes, ...target.attributes };
      let mergedSummary = target.summary;
      if (options?.mergeSummary !== false && source.summary.trim()) {
        const srcSum = source.summary.trim();
        if (!mergedSummary.trim()) {
          mergedSummary = srcSum;
        } else if (!mergedSummary.includes(srcSum)) {
          mergedSummary = `${mergedSummary}\n${srcSum}`;
        }
      }

      await this.exec(
        'UPDATE entity_nodes SET labels_json = ?, summary = ?, attributes_json = ? WHERE uuid = ?',
        [JSON.stringify(mergedLabels), mergedSummary, JSON.stringify(mergedAttributes), targetUuid],
      );
      await this.exec('DELETE FROM entity_nodes WHERE uuid = ?', [sourceUuid]);
    });

    return {
      target_uuid: targetUuid,
      removed_uuid: sourceUuid,
      group_id: target.group_id,
      moved_edges: movedEdges,
      deduplicated_edges: deduplicatedEdges,
      dropped_self_loops: droppedSelfLoops,
      moved_mentions: movedMentions,
      moved_communities: movedCommunities,
    };
  }

  async getEntityNodeByUuid(uuid: string): Promise<EntityNode | null> {
    const rows = await this.queryRows(
      'SELECT uuid, group_id, name, labels_json, summary, attributes_json, created_at FROM entity_nodes WHERE uuid = ? LIMIT 1',
      [uuid],
    );
    return rows[0] ? mapEntityRow(rows[0], false) : null;
  }

  async getEntityNodesByUuids(uuids: string[], groupId?: string | null): Promise<EntityNode[]> {
    if (uuids.length === 0) return [];
    const params: unknown[] = [...uuids];
    let sql = `SELECT uuid, group_id, name, labels_json, summary, attributes_json, created_at
      FROM entity_nodes WHERE uuid IN (${placeholders(uuids.length)})`;
    if (groupId) {
      sql += ' AND group_id = ?';
      params.push(groupId);
    }
    const rows = await this.queryRows(sql, params);
    return rows.map((r) => mapEntityRow(r, false));
  }

  async getEntityNodesByNames(names: string[], groupIds: string[]): Promise<EntityNode[]> {
    if (names.length === 0 || groupIds.length === 0) return [];
    const rows = await this.queryRows(
      `SELECT uuid, group_id, name, labels_json, summary, attributes_json, created_at
       FROM entity_nodes
       WHERE group_id IN (${placeholders(groupIds.length)})
         AND name IN (${placeholders(names.length)})`,
      [...groupIds, ...names.map((n) => n.slice(0, 191))],
    );
    return rows.map((r) => mapEntityRow(r, false));
  }

  async getEntityNodesByAttributeValues(
    groupId: string,
    attributes: Record<string, unknown>,
    labels?: string[] | null,
    limit = 15,
  ): Promise<EntityNode[]> {
    const entries = Object.entries(attributes);
    if (entries.length === 0) return [];
    const requiredLabels = (labels ?? []).filter((l) => l !== 'Entity');
    const clauses = ['group_id = ?'];
    const params: unknown[] = [groupId];

    // Push attribute key/scalar-value & label filters into SQL LIKE clauses and cap scanned rows.
    for (const [key, val] of entries.slice(0, 4)) {
      clauses.push('attributes_json LIKE ?');
      const isScalar =
        typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean';
      const fragment = isScalar
        ? `${JSON.stringify(key)}:${JSON.stringify(val)}`
        : JSON.stringify(key);
      params.push(`%${escapeLikePattern(fragment)}%`);
    }
    for (const label of requiredLabels.slice(0, 3)) {
      clauses.push('labels_json LIKE ?');
      params.push(`%${escapeLikePattern(JSON.stringify(label))}%`);
    }

    const scanCap = Math.min(this.maxVectorScanRows, Math.max(limit * 20, 200));
    const rows = await this.queryRows(
      `SELECT uuid, group_id, name, labels_json, summary, attributes_json, created_at
       FROM entity_nodes WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC LIMIT ?`,
      [...params, scanCap],
    );
    const matched: EntityNode[] = [];
    for (const row of rows) {
      const node = mapEntityRow(row, false);
      if (requiredLabels.length > 0 && !requiredLabels.every((l) => node.labels.includes(l))) {
        continue;
      }
      const ok = entries.every(([k, v]) => node.attributes[k] === v);
      if (ok) {
        matched.push(node);
        if (matched.length >= limit) break;
      }
    }
    return matched;
  }

  async getEntityNodesByGroupIds(
    groupIds: string[],
    limit?: number | null,
    uuidCursor?: string | null,
    withEmbeddings = false,
  ): Promise<EntityNode[]> {
    if (groupIds.length === 0) return [];
    const cols = withEmbeddings
      ? 'uuid, group_id, name, labels_json, summary, attributes_json, name_embedding, created_at'
      : 'uuid, group_id, name, labels_json, summary, attributes_json, created_at';
    const cursor = await this.resolveCreatedAtCursor('entity_nodes', uuidCursor);
    const params: unknown[] = [...groupIds, ...cursor.params];
    let sql = `SELECT ${cols} FROM entity_nodes WHERE group_id IN (${placeholders(groupIds.length)})${cursor.clause} ORDER BY created_at DESC, uuid DESC`;
    if (limit !== null && limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(limit);
    }
    const rows = await this.queryRows(sql, params);
    return rows.map((r) => mapEntityRow(r, withEmbeddings));
  }

  async loadEntityEmbeddingsBulk(uuids: string[]): Promise<Record<string, number[]>> {
    if (uuids.length === 0) return {};
    const rows = await this.queryRows(
      `SELECT uuid, name_embedding FROM entity_nodes WHERE uuid IN (${placeholders(uuids.length)}) AND name_embedding IS NOT NULL`,
      uuids,
    );
    const out: Record<string, number[]> = {};
    for (const row of rows) {
      const vec = decodeVectorToArray(row.name_embedding as Buffer | null);
      if (vec) out[String(row.uuid)] = vec;
    }
    return out;
  }

  async deleteEntityNodesByUuids(uuids: string[]): Promise<void> {
    if (uuids.length === 0) return;
    const ph = placeholders(uuids.length);
    await this.exec(
      `DELETE FROM entity_edges WHERE source_node_uuid IN (${ph}) OR target_node_uuid IN (${ph})`,
      [...uuids, ...uuids],
    );
    await this.exec(`DELETE FROM episodic_edges WHERE target_node_uuid IN (${ph})`, uuids);
    await this.exec(`DELETE FROM community_edges WHERE target_node_uuid IN (${ph})`, uuids);
    await this.exec(`DELETE FROM entity_nodes WHERE uuid IN (${ph})`, uuids);
  }

  // ---------------------------------------------------------------------------
  // Entity edges
  // ---------------------------------------------------------------------------

  async saveEntityEdge(edge: EntityEdge): Promise<void> {
    const blob = encodeVectorBlob(edge.fact_embedding);
    const dim = edge.fact_embedding ? edge.fact_embedding.length : 0;
    await this.exec(
      `INSERT INTO entity_edges (
        uuid, group_id, source_node_uuid, target_node_uuid, name, fact,
        fact_embedding, embedding_dim, episodes_json, attributes_json,
        created_at, valid_at, invalid_at, expired_at, reference_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        fact_embedding = IF(VALUES(fact_embedding) IS NOT NULL, VALUES(fact_embedding), IF(fact <> VALUES(fact), NULL, fact_embedding)),
        embedding_dim = IF(VALUES(embedding_dim) > 0, VALUES(embedding_dim), IF(fact <> VALUES(fact), 0, embedding_dim)),
        source_node_uuid = VALUES(source_node_uuid),
        target_node_uuid = VALUES(target_node_uuid),
        name = VALUES(name),
        fact = VALUES(fact),
        episodes_json = VALUES(episodes_json),
        attributes_json = VALUES(attributes_json),
        valid_at = VALUES(valid_at),
        invalid_at = VALUES(invalid_at),
        expired_at = VALUES(expired_at),
        reference_time = VALUES(reference_time)`,
      [
        edge.uuid,
        edge.group_id,
        edge.source_node_uuid,
        edge.target_node_uuid,
        edge.name.slice(0, 191),
        edge.fact,
        blob,
        dim,
        JSON.stringify(edge.episodes ?? []),
        JSON.stringify(edge.attributes ?? {}),
        toMySqlDateTime(edge.created_at),
        toMySqlDateTime(edge.valid_at),
        toMySqlDateTime(edge.invalid_at),
        toMySqlDateTime(edge.expired_at),
        toMySqlDateTime(edge.reference_time),
      ],
    );
  }

  async saveEntityEdgesBulk(edges: EntityEdge[]): Promise<void> {
    for (const edge of edges) {
      await this.saveEntityEdge(edge);
    }
  }

  async getEntityEdgeByUuid(uuid: string, groupId?: string | null): Promise<EntityEdge | null> {
    const sql = groupId
      ? `SELECT uuid, group_id, source_node_uuid, target_node_uuid, name, fact,
          episodes_json, attributes_json, created_at, valid_at, invalid_at, expired_at, reference_time
         FROM entity_edges WHERE uuid = ? AND group_id = ? LIMIT 1`
      : `SELECT uuid, group_id, source_node_uuid, target_node_uuid, name, fact,
          episodes_json, attributes_json, created_at, valid_at, invalid_at, expired_at, reference_time
         FROM entity_edges WHERE uuid = ? LIMIT 1`;
    const rows = await this.queryRows(sql, groupId ? [uuid, groupId] : [uuid]);
    return rows[0] ? mapEntityEdgeRow(rows[0], false) : null;
  }

  async getEntityEdgesByUuids(uuids: string[], groupId?: string | null): Promise<EntityEdge[]> {
    if (uuids.length === 0) return [];
    const params: unknown[] = [...uuids];
    let sql = `SELECT uuid, group_id, source_node_uuid, target_node_uuid, name, fact,
      episodes_json, attributes_json, created_at, valid_at, invalid_at, expired_at, reference_time
      FROM entity_edges WHERE uuid IN (${placeholders(uuids.length)})`;
    if (groupId) {
      sql += ' AND group_id = ?';
      params.push(groupId);
    }
    const rows = await this.queryRows(sql, params);
    return rows.map((r) => mapEntityEdgeRow(r, false));
  }

  async getEntityEdgesBetweenNodes(sourceUuid: string, targetUuid: string): Promise<EntityEdge[]> {
    const rows = await this.queryRows(
      `SELECT uuid, group_id, source_node_uuid, target_node_uuid, name, fact,
        episodes_json, attributes_json, created_at, valid_at, invalid_at, expired_at, reference_time
       FROM entity_edges WHERE source_node_uuid = ? AND target_node_uuid = ?`,
      [sourceUuid, targetUuid],
    );
    return rows.map((r) => mapEntityEdgeRow(r, false));
  }

  async getEntityEdgesByNodeUuid(nodeUuid: string): Promise<EntityEdge[]> {
    const rows = await this.queryRows(
      `SELECT uuid, group_id, source_node_uuid, target_node_uuid, name, fact,
        episodes_json, attributes_json, created_at, valid_at, invalid_at, expired_at, reference_time
       FROM entity_edges WHERE source_node_uuid = ? OR target_node_uuid = ?`,
      [nodeUuid, nodeUuid],
    );
    return rows.map((r) => mapEntityEdgeRow(r, false));
  }

  async getEntityEdgesByGroupIds(
    groupIds: string[],
    limit?: number | null,
    uuidCursor?: string | null,
    withEmbeddings = false,
  ): Promise<EntityEdge[]> {
    if (groupIds.length === 0) return [];
    const cols = withEmbeddings
      ? 'uuid, group_id, source_node_uuid, target_node_uuid, name, fact, fact_embedding, episodes_json, attributes_json, created_at, valid_at, invalid_at, expired_at, reference_time'
      : 'uuid, group_id, source_node_uuid, target_node_uuid, name, fact, episodes_json, attributes_json, created_at, valid_at, invalid_at, expired_at, reference_time';
    const cursor = await this.resolveCreatedAtCursor('entity_edges', uuidCursor);
    const params: unknown[] = [...groupIds, ...cursor.params];
    let sql = `SELECT ${cols} FROM entity_edges WHERE group_id IN (${placeholders(groupIds.length)})${cursor.clause} ORDER BY created_at DESC, uuid DESC`;
    if (limit !== null && limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(limit);
    }
    const rows = await this.queryRows(sql, params);
    return rows.map((r) => mapEntityEdgeRow(r, withEmbeddings));
  }

  async loadEdgeEmbeddingsBulk(uuids: string[]): Promise<Record<string, number[]>> {
    if (uuids.length === 0) return {};
    const rows = await this.queryRows(
      `SELECT uuid, fact_embedding FROM entity_edges WHERE uuid IN (${placeholders(uuids.length)}) AND fact_embedding IS NOT NULL`,
      uuids,
    );
    const out: Record<string, number[]> = {};
    for (const row of rows) {
      const vec = decodeVectorToArray(row.fact_embedding as Buffer | null);
      if (vec) out[String(row.uuid)] = vec;
    }
    return out;
  }

  async deleteEntityEdge(uuid: string): Promise<void> {
    await this.exec('DELETE FROM entity_edges WHERE uuid = ?', [uuid]);
  }

  async deleteEntityEdgesByUuids(uuids: string[]): Promise<void> {
    if (uuids.length === 0) return;
    await this.exec(`DELETE FROM entity_edges WHERE uuid IN (${placeholders(uuids.length)})`, uuids);
  }

  // ---------------------------------------------------------------------------
  // Episodic edges
  // ---------------------------------------------------------------------------

  async saveEpisodicEdgesBulk(edges: EpisodicEdge[]): Promise<void> {
    for (const edge of edges) {
      await this.exec(
        `INSERT INTO episodic_edges (uuid, group_id, source_node_uuid, target_node_uuid, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE created_at = VALUES(created_at)`,
        [edge.uuid, edge.group_id, edge.source_node_uuid, edge.target_node_uuid, toMySqlDateTime(edge.created_at)],
      );
    }
  }

  async getEpisodicEdgesByGroupIds(groupIds?: string[] | null): Promise<EpisodicEdge[]> {
    const hasGroups = Boolean(groupIds && groupIds.length > 0);
    const where = hasGroups ? `WHERE group_id IN (${placeholders(groupIds!.length)})` : '';
    const rows = await this.queryRows(
      `SELECT uuid, group_id, source_node_uuid, target_node_uuid, created_at
       FROM episodic_edges ${where} ORDER BY created_at DESC LIMIT 20000`,
      hasGroups ? groupIds! : [],
    );
    return rows.map((row) => ({
      uuid: String(row.uuid),
      group_id: String(row.group_id),
      source_node_uuid: String(row.source_node_uuid),
      target_node_uuid: String(row.target_node_uuid),
      created_at: parseMySqlDate(row.created_at) ?? new Date(0),
    }));
  }

  async getMentionedNodesByEpisodeUuids(episodeUuids: string[]): Promise<EntityNode[]> {
    if (episodeUuids.length === 0) return [];
    const rows = await this.queryRows(
      `SELECT DISTINCT n.uuid, n.group_id, n.name, n.labels_json, n.summary, n.attributes_json, n.created_at
       FROM entity_nodes n
       INNER JOIN episodic_edges ee ON ee.target_node_uuid = n.uuid
       WHERE ee.source_node_uuid IN (${placeholders(episodeUuids.length)})`,
      episodeUuids,
    );
    return rows.map((r) => mapEntityRow(r, false));
  }

  async countEpisodeMentionsForEntity(entityUuid: string, groupId: string): Promise<number> {
    const rows = await this.queryRows(
      'SELECT COUNT(*) AS cnt FROM episodic_edges WHERE target_node_uuid = ? AND group_id = ?',
      [entityUuid, groupId],
    );
    return Number(rows[0]?.cnt ?? 0);
  }

  // ---------------------------------------------------------------------------
  // Community nodes & edges
  // ---------------------------------------------------------------------------

  async saveCommunityNode(node: CommunityNode): Promise<void> {
    const blob = encodeVectorBlob(node.name_embedding);
    const dim = node.name_embedding ? node.name_embedding.length : 0;
    await this.exec(
      `INSERT INTO community_nodes (
        uuid, group_id, name, labels_json, summary, name_embedding, embedding_dim, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        name_embedding = IF(VALUES(name_embedding) IS NOT NULL, VALUES(name_embedding), IF(name <> VALUES(name), NULL, name_embedding)),
        embedding_dim = IF(VALUES(embedding_dim) > 0, VALUES(embedding_dim), IF(name <> VALUES(name), 0, embedding_dim)),
        name = VALUES(name),
        labels_json = VALUES(labels_json),
        summary = VALUES(summary)`,
      [
        node.uuid,
        node.group_id,
        node.name.slice(0, 191),
        JSON.stringify(node.labels.length > 0 ? node.labels : ['Community']),
        node.summary ?? '',
        blob,
        dim,
        toMySqlDateTime(node.created_at),
      ],
    );
  }

  async saveCommunityNodesBulk(nodes: CommunityNode[]): Promise<void> {
    for (const node of nodes) {
      await this.saveCommunityNode(node);
    }
  }

  async saveCommunityEdgesBulk(edges: CommunityEdge[]): Promise<void> {
    for (const edge of edges) {
      await this.exec(
        `INSERT INTO community_edges (uuid, group_id, source_node_uuid, target_node_uuid, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE created_at = VALUES(created_at)`,
        [edge.uuid, edge.group_id, edge.source_node_uuid, edge.target_node_uuid, toMySqlDateTime(edge.created_at)],
      );
    }
  }

  async getCommunityNodesByGroupIds(groupIds: string[], limit?: number | null): Promise<CommunityNode[]> {
    if (groupIds.length === 0) return [];
    const params: unknown[] = [...groupIds];
    let sql = `SELECT uuid, group_id, name, labels_json, summary, created_at
      FROM community_nodes WHERE group_id IN (${placeholders(groupIds.length)}) ORDER BY created_at DESC`;
    if (limit !== null && limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(limit);
    }
    const rows = await this.queryRows(sql, params);
    return rows.map((r) => mapCommunityRow(r, false));
  }

  async getCommunityEdgesByGroupIds(groupIds?: string[] | null): Promise<CommunityEdge[]> {
    const hasGroups = Boolean(groupIds && groupIds.length > 0);
    const where = hasGroups ? `WHERE group_id IN (${placeholders(groupIds!.length)})` : '';
    const rows = await this.queryRows(
      `SELECT uuid, group_id, source_node_uuid, target_node_uuid, created_at
       FROM community_edges ${where} ORDER BY created_at DESC LIMIT 20000`,
      hasGroups ? groupIds! : [],
    );
    return rows.map(mapCommunityEdgeRow);
  }

  async getCommunitiesByEntityUuids(entityUuids: string[]): Promise<CommunityNode[]> {
    if (entityUuids.length === 0) return [];
    const rows = await this.queryRows(
      `SELECT DISTINCT c.uuid, c.group_id, c.name, c.labels_json, c.summary, c.created_at
       FROM community_nodes c
       INNER JOIN community_edges ce ON ce.source_node_uuid = c.uuid
       WHERE ce.target_node_uuid IN (${placeholders(entityUuids.length)})`,
      entityUuids,
    );
    return rows.map((r) => mapCommunityRow(r, false));
  }

  async loadCommunityEmbeddingsBulk(uuids: string[]): Promise<Record<string, number[]>> {
    if (uuids.length === 0) return {};
    const rows = await this.queryRows(
      `SELECT uuid, name_embedding FROM community_nodes WHERE uuid IN (${placeholders(uuids.length)}) AND name_embedding IS NOT NULL`,
      uuids,
    );
    const out: Record<string, number[]> = {};
    for (const row of rows) {
      const vec = decodeVectorToArray(row.name_embedding as Buffer | null);
      if (vec) out[String(row.uuid)] = vec;
    }
    return out;
  }

  async removeCommunities(groupIds?: string[] | null): Promise<void> {
    if (groupIds && groupIds.length > 0) {
      const ph = placeholders(groupIds.length);
      await this.exec(`DELETE FROM community_edges WHERE group_id IN (${ph})`, groupIds);
      await this.exec(`DELETE FROM community_nodes WHERE group_id IN (${ph})`, groupIds);
    } else {
      await this.exec('DELETE FROM community_edges');
      await this.exec('DELETE FROM community_nodes');
    }
  }

  async determineEntityCommunity(
    entity: EntityNode,
  ): Promise<{ community: CommunityNode | null; isNew: boolean }> {
    const existing = await this.queryRows(
      `SELECT c.uuid, c.group_id, c.name, c.labels_json, c.summary, c.created_at
       FROM community_nodes c
       INNER JOIN community_edges ce ON ce.source_node_uuid = c.uuid
       WHERE ce.target_node_uuid = ? LIMIT 1`,
      [entity.uuid],
    );
    if (existing[0]) {
      return { community: mapCommunityRow(existing[0], false), isNew: false };
    }

    const neighborEdges = await this.queryRows(
      `SELECT source_node_uuid, target_node_uuid FROM entity_edges
       WHERE group_id = ? AND (source_node_uuid = ? OR target_node_uuid = ?)`,
      [entity.group_id, entity.uuid, entity.uuid],
    );
    const neighborUuids = new Set<string>();
    for (const row of neighborEdges) {
      const s = String(row.source_node_uuid);
      const t = String(row.target_node_uuid);
      if (s !== entity.uuid) neighborUuids.add(s);
      if (t !== entity.uuid) neighborUuids.add(t);
    }
    if (neighborUuids.size === 0) return { community: null, isNew: false };

    const neighborList = Array.from(neighborUuids);
    const rows = await this.queryRows(
      `SELECT c.uuid, c.group_id, c.name, c.labels_json, c.summary, c.created_at, COUNT(*) AS cnt
       FROM community_nodes c
       INNER JOIN community_edges ce ON ce.source_node_uuid = c.uuid
       WHERE ce.target_node_uuid IN (${placeholders(neighborList.length)})
       GROUP BY c.uuid, c.group_id, c.name, c.labels_json, c.summary, c.created_at
       ORDER BY cnt DESC LIMIT 1`,
      neighborList,
    );
    if (!rows[0]) return { community: null, isNew: false };
    return { community: mapCommunityRow(rows[0], false), isNew: true };
  }

  async getEntityNeighborProjection(groupId: string): Promise<Record<string, NeighborCount[]>> {
    const entityRows = await this.queryRows(
      'SELECT uuid FROM entity_nodes WHERE group_id = ?',
      [groupId],
    );
    const adj = new Map<string, Map<string, number>>();
    for (const row of entityRows) {
      adj.set(String(row.uuid), new Map());
    }

    const edgeRows = await this.queryRows(
      'SELECT source_node_uuid, target_node_uuid FROM entity_edges WHERE group_id = ?',
      [groupId],
    );
    for (const row of edgeRows) {
      const s = String(row.source_node_uuid);
      const t = String(row.target_node_uuid);
      if (s === t) continue;
      const mapS = adj.get(s);
      const mapT = adj.get(t);
      if (mapS && mapT) {
        mapS.set(t, (mapS.get(t) ?? 0) + 1);
        mapT.set(s, (mapT.get(s) ?? 0) + 1);
      }
    }

    const projection: Record<string, NeighborCount[]> = {};
    for (const [uuid, neighbors] of adj.entries()) {
      projection[uuid] = Array.from(neighbors.entries()).map(([node_uuid, edge_count]) => ({
        node_uuid,
        edge_count,
      }));
    }
    return projection;
  }

  // ---------------------------------------------------------------------------
  // Saga nodes & edges
  // ---------------------------------------------------------------------------

  async saveSagaNode(node: SagaNode): Promise<void> {
    await this.exec(
      `INSERT INTO saga_nodes (
        uuid, group_id, name, labels_json, summary,
        first_episode_uuid, last_episode_uuid,
        last_summarized_at, last_summarized_episode_valid_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        name = VALUES(name),
        labels_json = VALUES(labels_json),
        summary = VALUES(summary),
        first_episode_uuid = VALUES(first_episode_uuid),
        last_episode_uuid = VALUES(last_episode_uuid),
        last_summarized_at = VALUES(last_summarized_at),
        last_summarized_episode_valid_at = VALUES(last_summarized_episode_valid_at)`,
      [
        node.uuid,
        node.group_id,
        node.name.slice(0, 191),
        JSON.stringify(node.labels.length > 0 ? node.labels : ['Saga']),
        node.summary ?? '',
        node.first_episode_uuid,
        node.last_episode_uuid,
        toMySqlDateTime(node.last_summarized_at),
        toMySqlDateTime(node.last_summarized_episode_valid_at),
        toMySqlDateTime(node.created_at),
      ],
    );
  }

  async getSagaByUuid(uuid: string): Promise<SagaNode | null> {
    const rows = await this.queryRows('SELECT * FROM saga_nodes WHERE uuid = ? LIMIT 1', [uuid]);
    return rows[0] ? mapSagaRow(rows[0]) : null;
  }

  async getSagasByGroupIds(groupIds: string[]): Promise<SagaNode[]> {
    if (groupIds.length === 0) return [];
    const rows = await this.queryRows(
      `SELECT * FROM saga_nodes WHERE group_id IN (${placeholders(groupIds.length)}) ORDER BY created_at DESC`,
      groupIds,
    );
    return rows.map(mapSagaRow);
  }

  async saveHasEpisodeEdge(edge: HasEpisodeEdge): Promise<void> {
    await this.exec(
      `INSERT INTO has_episode_edges (uuid, group_id, source_node_uuid, target_node_uuid, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE created_at = VALUES(created_at)`,
      [edge.uuid, edge.group_id, edge.source_node_uuid, edge.target_node_uuid, toMySqlDateTime(edge.created_at)],
    );
  }

  async getHasEpisodeEdgesByGroupIds(groupIds?: string[] | null): Promise<HasEpisodeEdge[]> {
    const hasGroups = Boolean(groupIds && groupIds.length > 0);
    const where = hasGroups ? `WHERE group_id IN (${placeholders(groupIds!.length)})` : '';
    const rows = await this.queryRows(
      `SELECT uuid, group_id, source_node_uuid, target_node_uuid, created_at
       FROM has_episode_edges ${where} ORDER BY created_at DESC LIMIT 20000`,
      hasGroups ? groupIds! : [],
    );
    return rows.map((row) => ({
      uuid: String(row.uuid),
      group_id: String(row.group_id),
      source_node_uuid: String(row.source_node_uuid),
      target_node_uuid: String(row.target_node_uuid),
      created_at: parseMySqlDate(row.created_at) ?? new Date(0),
    }));
  }

  async saveNextEpisodeEdge(edge: NextEpisodeEdge): Promise<void> {
    await this.exec(
      `INSERT INTO next_episode_edges (uuid, group_id, source_node_uuid, target_node_uuid, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE created_at = VALUES(created_at)`,
      [edge.uuid, edge.group_id, edge.source_node_uuid, edge.target_node_uuid, toMySqlDateTime(edge.created_at)],
    );
  }

  async getNextEpisodeEdgesByGroupIds(groupIds?: string[] | null): Promise<NextEpisodeEdge[]> {
    const hasGroups = Boolean(groupIds && groupIds.length > 0);
    const where = hasGroups ? `WHERE group_id IN (${placeholders(groupIds!.length)})` : '';
    const rows = await this.queryRows(
      `SELECT uuid, group_id, source_node_uuid, target_node_uuid, created_at
       FROM next_episode_edges ${where} ORDER BY created_at DESC LIMIT 20000`,
      hasGroups ? groupIds! : [],
    );
    return rows.map((row) => ({
      uuid: String(row.uuid),
      group_id: String(row.group_id),
      source_node_uuid: String(row.source_node_uuid),
      target_node_uuid: String(row.target_node_uuid),
      created_at: parseMySqlDate(row.created_at) ?? new Date(0),
    }));
  }

  async repairSagaOnEpisodeRemoval(episodeUuid: string, groupId: string): Promise<void> {
    const prevRows = await this.queryRows(
      'SELECT source_node_uuid FROM next_episode_edges WHERE target_node_uuid = ? AND group_id = ?',
      [episodeUuid, groupId],
    );
    const nextRows = await this.queryRows(
      'SELECT target_node_uuid FROM next_episode_edges WHERE source_node_uuid = ? AND group_id = ?',
      [episodeUuid, groupId],
    );
    const prevIds = prevRows.map((r) => String(r.source_node_uuid));
    const nextIds = nextRows.map((r) => String(r.target_node_uuid));

    if (prevIds.length > 0 && nextIds.length > 0) {
      const nowStr = toMySqlDateTime(new Date());
      for (const prev of prevIds) {
        for (const next of nextIds) {
          if (prev === next) continue;
          await this.exec(
            `INSERT INTO next_episode_edges (uuid, group_id, source_node_uuid, target_node_uuid, created_at)
             VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE created_at = VALUES(created_at)`,
            [crypto.randomUUID(), groupId, prev, next, nowStr],
          );
        }
      }
    }

    // Repair first_episode_uuid / last_episode_uuid pointers on sagas anchored at this episode
    const affectedSagas = await this.queryRows(
      'SELECT uuid, first_episode_uuid, last_episode_uuid FROM saga_nodes WHERE group_id = ? AND (first_episode_uuid = ? OR last_episode_uuid = ?)',
      [groupId, episodeUuid, episodeUuid],
    );
    for (const sRow of affectedSagas) {
      const sagaUuid = String(sRow.uuid);
      let firstUuid = sRow.first_episode_uuid ? String(sRow.first_episode_uuid) : null;
      let lastUuid = sRow.last_episode_uuid ? String(sRow.last_episode_uuid) : null;

      if (firstUuid === episodeUuid) {
        if (nextIds.length > 0) {
          firstUuid = nextIds[0]!;
        } else {
          const earliest = await this.queryRows(
            `SELECT ep.uuid FROM episodic_nodes ep
             INNER JOIN has_episode_edges he ON he.target_node_uuid = ep.uuid
             WHERE he.source_node_uuid = ? AND ep.group_id = ? AND ep.uuid <> ?
             ORDER BY ep.valid_at ASC, ep.created_at ASC LIMIT 1`,
            [sagaUuid, groupId, episodeUuid],
          );
          firstUuid = earliest[0] ? String(earliest[0].uuid) : null;
        }
      }

      if (lastUuid === episodeUuid) {
        if (prevIds.length > 0) {
          lastUuid = prevIds[0]!;
        } else {
          const latest = await this.queryRows(
            `SELECT ep.uuid FROM episodic_nodes ep
             INNER JOIN has_episode_edges he ON he.target_node_uuid = ep.uuid
             WHERE he.source_node_uuid = ? AND ep.group_id = ? AND ep.uuid <> ?
             ORDER BY ep.valid_at DESC, ep.created_at DESC LIMIT 1`,
            [sagaUuid, groupId, episodeUuid],
          );
          lastUuid = latest[0] ? String(latest[0].uuid) : null;
        }
      }

      await this.exec(
        'UPDATE saga_nodes SET first_episode_uuid = ?, last_episode_uuid = ? WHERE uuid = ?',
        [firstUuid, lastUuid, sagaUuid],
      );
    }
  }

  async getSagaPreviousEpisodeUuid(
    sagaUuid: string,
    excludeEpisodeUuid: string,
    groupId: string,
  ): Promise<string | null> {
    const rows = await this.queryRows(
      `SELECT ep.uuid FROM episodic_nodes ep
       INNER JOIN has_episode_edges he ON he.target_node_uuid = ep.uuid
       WHERE he.source_node_uuid = ? AND ep.group_id = ? AND ep.uuid <> ?
       ORDER BY ep.valid_at DESC, ep.created_at DESC
       LIMIT 1`,
      [sagaUuid, groupId, excludeEpisodeUuid],
    );
    return rows[0] ? String(rows[0].uuid) : null;
  }

  async getSagaEpisodeContents(
    sagaUuid: string,
    since: Date | null,
    limit: number,
  ): Promise<SagaEpisodeContentRow[]> {
    const params: unknown[] = [sagaUuid];
    let sql = `SELECT ep.content, ep.valid_at, ep.created_at
      FROM episodic_nodes ep
      INNER JOIN has_episode_edges he ON he.target_node_uuid = ep.uuid
      INNER JOIN saga_nodes s ON s.uuid = he.source_node_uuid
      WHERE s.uuid = ? AND ep.group_id = s.group_id`;
    if (since) {
      sql += ' AND ep.created_at > ?';
      params.push(toMySqlDateTime(since));
    }
    sql += ' ORDER BY ep.created_at ASC, ep.valid_at ASC LIMIT ?';
    params.push(limit);
    const rows = await this.queryRows(sql, params);
    return rows
      .map((r) => ({
        content: String(r.content ?? ''),
        valid_at: parseMySqlDate(r.valid_at),
        created_at: parseMySqlDate(r.created_at) ?? new Date(0),
      }))
      .filter((r) => r.content.length > 0);
  }

  // ---------------------------------------------------------------------------
  // Search Operations (Pure MySQL 5.7 Fulltext, Binary Cosine, Iterative BFS)
  // ---------------------------------------------------------------------------

  async nodeFulltextSearch(
    query: string,
    searchFilter: SearchFilters,
    groupIds: string[] | null,
    limit: number,
  ): Promise<EntityNode[]> {
    const boolQuery = buildMySqlBooleanQuery(query);
    const likeTokens = extractSqlLikeTerms(query, 10);
    if (!boolQuery && likeTokens.length === 0) return [];

    const { clauses, params } = buildNodeGroupSql(groupIds, 'n');
    const whereBase = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    let candidates: EntityNode[] = [];

    if (boolQuery) {
      try {
        const ftClauses = [...clauses, 'MATCH(n.name, n.summary) AGAINST (? IN BOOLEAN MODE)'];
        const rows = await this.queryRows(
          `SELECT n.uuid, n.group_id, n.name, n.labels_json, n.summary, n.attributes_json, n.created_at,
                  MATCH(n.name, n.summary) AGAINST (? IN BOOLEAN MODE) AS ft_score
           FROM entity_nodes n
           WHERE ${ftClauses.join(' AND ')}
           ORDER BY ft_score DESC
           LIMIT ?`,
          [boolQuery, ...params, boolQuery, limit * 4],
        );
        candidates = rows.map((r) => mapEntityRow(r, false));
      } catch {
        // Fall through to LIKE/BM25 fallback if FULLTEXT index is absent or token length < ft_min_word_len
      }
    }

    if (candidates.length < limit && likeTokens.length > 0) {
      const likeOr = likeTokens.map(() => '(n.name LIKE ? OR n.summary LIKE ?)').join(' OR ');
      const likeParams: unknown[] = [];
      for (const t of likeTokens) {
        const pat = `%${escapeLikePattern(t)}%`;
        likeParams.push(pat, pat);
      }
      const whereSql = whereBase ? `${whereBase} AND (${likeOr})` : `WHERE (${likeOr})`;
      const rows = await this.queryRows(
        `SELECT n.uuid, n.group_id, n.name, n.labels_json, n.summary, n.attributes_json, n.created_at
         FROM entity_nodes n ${whereSql} LIMIT ?`,
        [...params, ...likeParams, Math.min(this.maxVectorScanRows, limit * 8)],
      );
      const seen = new Set(candidates.map((c) => c.uuid));
      for (const r of rows) {
        const node = mapEntityRow(r, false);
        if (!seen.has(node.uuid)) {
          candidates.push(node);
          seen.add(node.uuid);
        }
      }
    }

    return candidates
      .filter((n) => matchesNodeFilters(n, searchFilter, groupIds))
      .map((n) => ({ node: n, score: lexicalBm25Score(query, `${n.name} ${n.summary}`) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((item) => item.node);
  }

  async nodeSimilaritySearch(
    searchVector: number[],
    searchFilter: SearchFilters,
    groupIds: string[] | null,
    limit: number,
    minScore: number,
  ): Promise<EntityNode[]> {
    if (searchVector.length === 0) return [];
    const queryNorm = normalizeL2(searchVector);
    const { clauses, params } = buildNodeGroupSql(groupIds, 'n');
    clauses.push('n.name_embedding IS NOT NULL');

    const rows = await this.queryRows(
      `SELECT n.uuid, n.group_id, n.name, n.labels_json, n.summary, n.attributes_json, n.name_embedding, n.created_at
       FROM entity_nodes n
       WHERE ${clauses.join(' AND ')}
       ORDER BY n.created_at DESC
       LIMIT ?`,
      [...params, this.maxVectorScanRows],
    );

    const scored: Array<{ node: EntityNode; score: number }> = [];
    for (const row of rows) {
      const node = mapEntityRow(row, false);
      if (!matchesNodeFilters(node, searchFilter, groupIds)) continue;
      const vec = decodeVectorBlob(row.name_embedding as Buffer | null);
      if (!vec || vec.length !== queryNorm.length) continue;
      const score = dotProductNormalized(queryNorm, vec);
      if (score > minScore) {
        scored.push({ node, score });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => s.node);
  }

  async nodeBfsSearch(
    originNodeUuids: string[],
    searchFilter: SearchFilters,
    bfsMaxDepth: number,
    groupIds: string[] | null,
    limit: number,
  ): Promise<EntityNode[]> {
    if (originNodeUuids.length === 0 || bfsMaxDepth < 1) return [];
    const visited = new Set<string>(originNodeUuids);
    const discovered = new Set<string>();
    let frontier = Array.from(new Set(originNodeUuids));

    const hasPostFilter = Boolean(
      (searchFilter.node_labels && searchFilter.node_labels.length > 0) ||
        (searchFilter.property_filters && searchFilter.property_filters.length > 0),
    );
    for (
      let depth = 0;
      depth < bfsMaxDepth && frontier.length > 0 && (hasPostFilter || discovered.size < limit * 3);
      depth++
    ) {
      const nextFrontier = new Set<string>();
      const ph = placeholders(frontier.length);
      const groupFilter =
        groupIds && groupIds.length > 0 ? ` AND group_id IN (${placeholders(groupIds.length)})` : '';
      const groupParams = groupIds && groupIds.length > 0 ? groupIds : [];

      const edgeRows = await this.queryRows(
        `SELECT source_node_uuid, target_node_uuid FROM entity_edges WHERE (source_node_uuid IN (${ph}) OR target_node_uuid IN (${ph}))${groupFilter}`,
        [...frontier, ...frontier, ...groupParams],
      );
      for (const row of edgeRows) {
        for (const candidate of [String(row.source_node_uuid), String(row.target_node_uuid)]) {
          if (!visited.has(candidate)) {
            visited.add(candidate);
            discovered.add(candidate);
            nextFrontier.add(candidate);
          }
        }
      }

      if (depth === 0) {
        const mentionRows = await this.queryRows(
          `SELECT target_node_uuid FROM episodic_edges WHERE source_node_uuid IN (${ph})${groupFilter}`,
          [...frontier, ...groupParams],
        );
        for (const row of mentionRows) {
          const target = String(row.target_node_uuid);
          if (!visited.has(target)) {
            visited.add(target);
            discovered.add(target);
            nextFrontier.add(target);
          }
        }
      }

      frontier = Array.from(nextFrontier);
    }

    if (discovered.size === 0) return [];
    const nodes = await this.getEntityNodesByUuids(Array.from(discovered));
    return nodes.filter((n) => matchesNodeFilters(n, searchFilter, groupIds)).slice(0, limit);
  }

  async edgeFulltextSearch(
    query: string,
    searchFilter: SearchFilters,
    groupIds: string[] | null,
    limit: number,
  ): Promise<EntityEdge[]> {
    const boolQuery = buildMySqlBooleanQuery(query);
    const likeTokens = extractSqlLikeTerms(query, 10);
    if (!boolQuery && likeTokens.length === 0) return [];

    const { clauses, params } = buildEdgeFilterSql(searchFilter, groupIds, 'e');
    const whereBase = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    let candidates: EntityEdge[] = [];

    if (boolQuery) {
      try {
        const ftClauses = [...clauses, 'MATCH(e.name, e.fact) AGAINST (? IN BOOLEAN MODE)'];
        const rows = await this.queryRows(
          `SELECT e.uuid, e.group_id, e.source_node_uuid, e.target_node_uuid, e.name, e.fact,
                  e.episodes_json, e.attributes_json, e.created_at, e.valid_at, e.invalid_at, e.expired_at, e.reference_time,
                  MATCH(e.name, e.fact) AGAINST (? IN BOOLEAN MODE) AS ft_score
           FROM entity_edges e
           WHERE ${ftClauses.join(' AND ')}
           ORDER BY ft_score DESC
           LIMIT ?`,
          [boolQuery, ...params, boolQuery, limit * 4],
        );
        candidates = rows.map((r) => mapEntityEdgeRow(r, false));
      } catch {
        // Fallback to LIKE/BM25 below
      }
    }

    if (candidates.length < limit && likeTokens.length > 0) {
      const likeOr = likeTokens.map(() => '(e.name LIKE ? OR e.fact LIKE ?)').join(' OR ');
      const likeParams: unknown[] = [];
      for (const t of likeTokens) {
        const pat = `%${escapeLikePattern(t)}%`;
        likeParams.push(pat, pat);
      }
      const whereSql = whereBase ? `${whereBase} AND (${likeOr})` : `WHERE (${likeOr})`;
      const rows = await this.queryRows(
        `SELECT e.uuid, e.group_id, e.source_node_uuid, e.target_node_uuid, e.name, e.fact,
                e.episodes_json, e.attributes_json, e.created_at, e.valid_at, e.invalid_at, e.expired_at, e.reference_time
         FROM entity_edges e ${whereSql} LIMIT ?`,
        [...params, ...likeParams, Math.min(this.maxVectorScanRows, limit * 8)],
      );
      const seen = new Set(candidates.map((c) => c.uuid));
      for (const r of rows) {
        const edge = mapEntityEdgeRow(r, false);
        if (!seen.has(edge.uuid)) {
          candidates.push(edge);
          seen.add(edge.uuid);
        }
      }
    }

    const nodeLookup = await this.loadEndpointLookupIfLabelFiltered(candidates, searchFilter);
    return candidates
      .filter((e) => matchesEdgeFilters(e, searchFilter, groupIds, nodeLookup))
      .map((e) => ({ edge: e, score: lexicalBm25Score(query, `${e.name} ${e.fact}`) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((item) => item.edge);
  }

  async edgeSimilaritySearch(
    searchVector: number[],
    sourceNodeUuid: string | null,
    targetNodeUuid: string | null,
    searchFilter: SearchFilters,
    groupIds: string[] | null,
    limit: number,
    minScore: number,
  ): Promise<EntityEdge[]> {
    if (searchVector.length === 0) return [];
    const queryNorm = normalizeL2(searchVector);
    const { clauses, params } = buildEdgeFilterSql(searchFilter, groupIds, 'e');
    clauses.push('e.fact_embedding IS NOT NULL');

    if (sourceNodeUuid) {
      clauses.push('e.source_node_uuid = ?');
      params.push(sourceNodeUuid);
    }
    if (targetNodeUuid) {
      clauses.push('e.target_node_uuid = ?');
      params.push(targetNodeUuid);
    }

    const rows = await this.queryRows(
      `SELECT e.uuid, e.group_id, e.source_node_uuid, e.target_node_uuid, e.name, e.fact,
              e.fact_embedding, e.episodes_json, e.attributes_json, e.created_at,
              e.valid_at, e.invalid_at, e.expired_at, e.reference_time
       FROM entity_edges e
       WHERE ${clauses.join(' AND ')}
       ORDER BY e.created_at DESC
       LIMIT ?`,
      [...params, this.maxVectorScanRows],
    );

    const parsed = rows.map((row) => ({
      edge: mapEntityEdgeRow(row, false),
      vec: decodeVectorBlob(row.fact_embedding as Buffer | null),
    }));
    const nodeLookup = await this.loadEndpointLookupIfLabelFiltered(
      parsed.map((p) => p.edge),
      searchFilter,
    );

    const scored: Array<{ edge: EntityEdge; score: number }> = [];
    for (const item of parsed) {
      if (!item.vec || item.vec.length !== queryNorm.length) continue;
      if (!matchesEdgeFilters(item.edge, searchFilter, groupIds, nodeLookup)) continue;
      const score = dotProductNormalized(queryNorm, item.vec);
      if (score > minScore) {
        scored.push({ edge: item.edge, score });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => s.edge);
  }

  async edgeBfsSearch(
    originNodeUuids: string[],
    bfsMaxDepth: number,
    searchFilter: SearchFilters,
    groupIds: string[] | null,
    limit: number,
  ): Promise<EntityEdge[]> {
    if (originNodeUuids.length === 0 || bfsMaxDepth < 1) return [];
    const visitedNodes = new Set<string>(originNodeUuids);
    const collectedEdges = new Map<string, EntityEdge>();
    let frontier = Array.from(new Set(originNodeUuids));

    const hasPostFilter = Boolean(
      (searchFilter.node_labels && searchFilter.node_labels.length > 0) ||
        (searchFilter.property_filters && searchFilter.property_filters.length > 0),
    );
    for (
      let depth = 0;
      depth < bfsMaxDepth && frontier.length > 0 && (hasPostFilter || collectedEdges.size < limit * 3);
      depth++
    ) {
      const nextFrontier = new Set<string>();
      const ph = placeholders(frontier.length);
      const { clauses, params } = buildEdgeFilterSql(searchFilter, groupIds, 'e');
      clauses.push(`(e.source_node_uuid IN (${ph}) OR e.target_node_uuid IN (${ph}))`);

      const rows = await this.queryRows(
        `SELECT e.uuid, e.group_id, e.source_node_uuid, e.target_node_uuid, e.name, e.fact,
                e.episodes_json, e.attributes_json, e.created_at, e.valid_at, e.invalid_at, e.expired_at, e.reference_time
         FROM entity_edges e
         WHERE ${clauses.join(' AND ')}
         LIMIT ?`,
        [...params, ...frontier, ...frontier, limit * 4],
      );

      for (const r of rows) {
        const edge = mapEntityEdgeRow(r, false);
        if (!collectedEdges.has(edge.uuid)) {
          collectedEdges.set(edge.uuid, edge);
        }
        if (!visitedNodes.has(edge.source_node_uuid)) {
          visitedNodes.add(edge.source_node_uuid);
          nextFrontier.add(edge.source_node_uuid);
        }
        if (!visitedNodes.has(edge.target_node_uuid)) {
          visitedNodes.add(edge.target_node_uuid);
          nextFrontier.add(edge.target_node_uuid);
        }
      }

      if (depth === 0) {
        const groupFilter =
          groupIds && groupIds.length > 0 ? ` AND group_id IN (${placeholders(groupIds.length)})` : '';
        const mentionRows = await this.queryRows(
          `SELECT target_node_uuid FROM episodic_edges WHERE source_node_uuid IN (${ph})${groupFilter}`,
          [...frontier, ...(groupIds && groupIds.length > 0 ? groupIds : [])],
        );
        for (const mr of mentionRows) {
          const target = String(mr.target_node_uuid);
          if (!visitedNodes.has(target)) {
            visitedNodes.add(target);
            nextFrontier.add(target);
          }
        }
      }

      frontier = Array.from(nextFrontier);
    }

    const candidates = Array.from(collectedEdges.values());
    const nodeLookup = await this.loadEndpointLookupIfLabelFiltered(candidates, searchFilter);
    return candidates
      .filter((e) => matchesEdgeFilters(e, searchFilter, groupIds, nodeLookup))
      .slice(0, limit);
  }

  async episodeFulltextSearch(
    query: string,
    _searchFilter: SearchFilters,
    groupIds: string[] | null,
    limit: number,
  ): Promise<EpisodicNode[]> {
    const boolQuery = buildMySqlBooleanQuery(query);
    const likeTokens = extractSqlLikeTerms(query, 10);
    if (!boolQuery && likeTokens.length === 0) return [];

    const { clauses, params } = buildNodeGroupSql(groupIds, 'ep');
    const whereBase = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    let candidates: EpisodicNode[] = [];

    if (boolQuery) {
      try {
        const ftClauses = [...clauses, 'MATCH(ep.name, ep.content, ep.source_description) AGAINST (? IN BOOLEAN MODE)'];
        const rows = await this.queryRows(
          `SELECT ep.*, MATCH(ep.name, ep.content, ep.source_description) AGAINST (? IN BOOLEAN MODE) AS ft_score
           FROM episodic_nodes ep
           WHERE ${ftClauses.join(' AND ')}
           ORDER BY ft_score DESC
           LIMIT ?`,
          [boolQuery, ...params, boolQuery, limit * 3],
        );
        candidates = rows.map(mapEpisodicRow);
      } catch {
        // Fallback below
      }
    }

    if (candidates.length < limit && likeTokens.length > 0) {
      const likeOr = likeTokens
        .map(() => '(ep.name LIKE ? OR ep.content LIKE ? OR ep.source_description LIKE ?)')
        .join(' OR ');
      const likeParams: unknown[] = [];
      for (const t of likeTokens) {
        const pat = `%${escapeLikePattern(t)}%`;
        likeParams.push(pat, pat, pat);
      }
      const whereSql = whereBase ? `${whereBase} AND (${likeOr})` : `WHERE (${likeOr})`;
      const rows = await this.queryRows(
        `SELECT ep.* FROM episodic_nodes ep ${whereSql} LIMIT ?`,
        [...params, ...likeParams, Math.min(this.maxVectorScanRows, limit * 8)],
      );
      const seen = new Set(candidates.map((c) => c.uuid));
      for (const r of rows) {
        const ep = mapEpisodicRow(r);
        if (!seen.has(ep.uuid)) {
          candidates.push(ep);
          seen.add(ep.uuid);
        }
      }
    }

    return candidates
      .map((ep) => ({
        ep,
        score: lexicalBm25Score(query, `${ep.name} ${ep.source_description} ${ep.content}`),
      }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((item) => item.ep);
  }

  async communityFulltextSearch(
    query: string,
    groupIds: string[] | null,
    limit: number,
  ): Promise<CommunityNode[]> {
    const boolQuery = buildMySqlBooleanQuery(query);
    const likeTokens = extractSqlLikeTerms(query, 10);
    if (!boolQuery && likeTokens.length === 0) return [];

    const { clauses, params } = buildNodeGroupSql(groupIds, 'c');
    const whereBase = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    let candidates: CommunityNode[] = [];

    if (boolQuery) {
      try {
        const ftClauses = [...clauses, 'MATCH(c.name, c.summary) AGAINST (? IN BOOLEAN MODE)'];
        const rows = await this.queryRows(
          `SELECT c.uuid, c.group_id, c.name, c.labels_json, c.summary, c.created_at,
                  MATCH(c.name, c.summary) AGAINST (? IN BOOLEAN MODE) AS ft_score
           FROM community_nodes c
           WHERE ${ftClauses.join(' AND ')}
           ORDER BY ft_score DESC
           LIMIT ?`,
          [boolQuery, ...params, boolQuery, limit * 3],
        );
        candidates = rows.map((r) => mapCommunityRow(r, false));
      } catch {
        // Fallback below
      }
    }

    if (candidates.length < limit && likeTokens.length > 0) {
      const likeOr = likeTokens.map(() => '(c.name LIKE ? OR c.summary LIKE ?)').join(' OR ');
      const likeParams: unknown[] = [];
      for (const t of likeTokens) {
        const pat = `%${escapeLikePattern(t)}%`;
        likeParams.push(pat, pat);
      }
      const whereSql = whereBase ? `${whereBase} AND (${likeOr})` : `WHERE (${likeOr})`;
      const rows = await this.queryRows(
        `SELECT c.uuid, c.group_id, c.name, c.labels_json, c.summary, c.created_at
         FROM community_nodes c ${whereSql} LIMIT ?`,
        [...params, ...likeParams, limit * 4],
      );
      const seen = new Set(candidates.map((c) => c.uuid));
      for (const r of rows) {
        const comm = mapCommunityRow(r, false);
        if (!seen.has(comm.uuid)) {
          candidates.push(comm);
          seen.add(comm.uuid);
        }
      }
    }

    return candidates
      .map((c) => ({ c, score: lexicalBm25Score(query, `${c.name} ${c.summary}`) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((item) => item.c);
  }

  async communitySimilaritySearch(
    searchVector: number[],
    groupIds: string[] | null,
    limit: number,
    minScore: number,
  ): Promise<CommunityNode[]> {
    if (searchVector.length === 0) return [];
    const queryNorm = normalizeL2(searchVector);
    const { clauses, params } = buildNodeGroupSql(groupIds, 'c');
    clauses.push('c.name_embedding IS NOT NULL');

    const rows = await this.queryRows(
      `SELECT c.uuid, c.group_id, c.name, c.labels_json, c.summary, c.name_embedding, c.created_at
       FROM community_nodes c
       WHERE ${clauses.join(' AND ')}
       ORDER BY c.created_at DESC
       LIMIT ?`,
      [...params, this.maxVectorScanRows],
    );

    const scored: Array<{ comm: CommunityNode; score: number }> = [];
    for (const row of rows) {
      const vec = decodeVectorBlob(row.name_embedding as Buffer | null);
      if (!vec || vec.length !== queryNorm.length) continue;
      const score = dotProductNormalized(queryNorm, vec);
      if (score > minScore) {
        scored.push({ comm: mapCommunityRow(row, false), score });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => s.comm);
  }

  async nodeDistanceReranker(
    nodeUuids: string[],
    centerNodeUuid: string,
    minScore: number,
  ): Promise<{ uuids: string[]; scores: number[] }> {
    const filtered = nodeUuids.filter((u) => u !== centerNodeUuid);
    const distances = new Map<string, number>();

    if (filtered.length > 0) {
      const ph = placeholders(filtered.length);
      // Direct 1-hop adjacency matches upstream Graphiti node_distance_reranker semantics
      const rows = await this.queryRows(
        `SELECT source_node_uuid, target_node_uuid FROM entity_edges
         WHERE (source_node_uuid = ? AND target_node_uuid IN (${ph}))
            OR (target_node_uuid = ? AND source_node_uuid IN (${ph}))`,
        [centerNodeUuid, ...filtered, centerNodeUuid, ...filtered],
      );
      for (const row of rows) {
        const s = String(row.source_node_uuid);
        const t = String(row.target_node_uuid);
        const other = s === centerNodeUuid ? t : s;
        distances.set(other, 1);
      }
    }

    for (const u of filtered) {
      if (!distances.has(u)) {
        distances.set(u, Number.POSITIVE_INFINITY);
      }
    }

    filtered.sort((a, b) => (distances.get(a) ?? Infinity) - (distances.get(b) ?? Infinity));

    const ordered = [...filtered];
    if (nodeUuids.includes(centerNodeUuid)) {
      distances.set(centerNodeUuid, 0.1);
      ordered.unshift(centerNodeUuid);
    }

    const outUuids: string[] = [];
    const outScores: number[] = [];
    for (const u of ordered) {
      const dist = distances.get(u) ?? Infinity;
      const score = dist === Infinity ? 0 : 1 / dist;
      if (score >= minScore) {
        outUuids.push(u);
        outScores.push(score);
      }
    }
    return { uuids: outUuids, scores: outScores };
  }

  async episodeMentionsCounts(nodeUuids: string[]): Promise<Record<string, number>> {
    if (nodeUuids.length === 0) return {};
    const rows = await this.queryRows(
      `SELECT target_node_uuid AS uuid, COUNT(*) AS cnt
       FROM episodic_edges
       WHERE target_node_uuid IN (${placeholders(nodeUuids.length)})
       GROUP BY target_node_uuid`,
      nodeUuids,
    );
    const counts: Record<string, number> = {};
    for (const row of rows) {
      counts[String(row.uuid)] = Number(row.cnt ?? 0);
    }
    return counts;
  }

  private async loadEndpointLookupIfLabelFiltered(
    edges: EntityEdge[],
    searchFilter: SearchFilters,
  ): Promise<Map<string, EntityNode> | undefined> {
    if (!searchFilter.node_labels || searchFilter.node_labels.length === 0 || edges.length === 0) {
      return undefined;
    }
    const ids = new Set<string>();
    for (const e of edges) {
      ids.add(e.source_node_uuid);
      ids.add(e.target_node_uuid);
    }
    const nodes = await this.getEntityNodesByUuids(Array.from(ids));
    return new Map(nodes.map((n) => [n.uuid, n]));
  }

  // ---------------------------------------------------------------------------
  // Maintenance, Admin Snapshot, Jobs & Ontology
  // ---------------------------------------------------------------------------

  async inspectGroup(groupId: string): Promise<RemovalCounts> {
    const params: string[] = [];
    const count = (table: string, filter = '') => {
      params.push(groupId, groupId);
      const lock = this.inTransaction ? ' FOR UPDATE' : '';
      return `(SELECT COUNT(*) FROM ${table} WHERE ${exactGroup}${filter}${lock})`;
    };
    const fields = Object.entries(removalTables).map(([key, tables]) =>
      `${tables.map(table => count(table)).join(' + ')} AS \`${key}\``);
    fields.push(count('ingestion_jobs', " AND status NOT IN ('completed','failed')") + ' AS active_jobs');
    const [row] = await this.queryRows('SELECT ' + fields.join(', '), params);
    return RemovalCountsSchema.parse(Object.fromEntries(
      Object.entries(row ?? {}).map(([key, value]) => [key, Number(value)]),
    ));
  }

  async removeGroup(groupId: string, expected: RemovalCounts): Promise<boolean> {
    if (!groupId) return false;
    return this.runInTransaction(async () => {
      if (!this.inTransaction) throw new Error('Group removal requires a transaction');
      if (!canRemoveGroup(await this.inspectGroup(groupId), expected)) return false;
      // No lazy schema repair here. MySQL DDL would implicitly commit a partial removal.
      for (const table of Object.values(removalTables).flat()) {
        await this.exec(`DELETE FROM ${table} WHERE ${exactGroup}`, [groupId, groupId]);
      }
      return true;
    });
  }

  async clearData(groupIds?: string[] | null): Promise<void> {
    const tables = [
      'next_episode_edges',
      'has_episode_edges',
      'community_edges',
      'episodic_edges',
      'entity_edges',
      'saga_nodes',
      'community_nodes',
      'entity_nodes',
      'episodic_nodes',
    ];
    if (groupIds && groupIds.length > 0) {
      const ph = placeholders(groupIds.length);
      for (const table of tables) {
        await this.exec(`DELETE FROM ${table} WHERE group_id IN (${ph})`, groupIds);
      }
    } else {
      for (const table of tables) {
        await this.exec(`DELETE FROM ${table}`);
      }
    }
  }

  async clearGroupLearningAndOntology(groupIds: string[]): Promise<void> {
    if (groupIds.length === 0) return;
    const ph = placeholders(groupIds.length);
    await this.exec(`DELETE FROM ontology_configs WHERE group_id IN (${ph})`, groupIds);
    await this.withLearningTables(async () => {
      for (const table of [
        'agent_skills',
        'user_profiles',
        'session_digests',
        'pitfall_records',
        'design_blueprints',
      ]) {
        await this.exec(`DELETE FROM ${table} WHERE group_id IN (${ph})`, groupIds);
      }
    });
  }

  async findCrossGroupUuidConflicts(
    checks: Array<{
      table:
        | 'episodic_nodes'
        | 'entity_nodes'
        | 'entity_edges'
        | 'episodic_edges'
        | 'community_nodes'
        | 'community_edges'
        | 'saga_nodes'
        | 'has_episode_edges'
        | 'next_episode_edges'
        | 'agent_skills'
        | 'user_profiles'
        | 'session_digests'
        | 'pitfall_records'
        | 'design_blueprints';
      items: Array<{ uuid: string; group_id: string }>;
    }>,
  ): Promise<Array<{ table: string; uuid: string }>> {
    const learningTables = new Set([
      'agent_skills',
      'user_profiles',
      'session_digests',
      'pitfall_records',
      'design_blueprints',
    ]);
    const conflicts: Array<{ table: string; uuid: string }> = [];
    for (const check of checks) {
      if (check.items.length === 0) continue;
      const expectedGroupByUuid = new Map<string, string>();
      for (const item of check.items) {
        const prev = expectedGroupByUuid.get(item.uuid);
        if (prev && prev !== item.group_id) {
          conflicts.push({ table: check.table, uuid: item.uuid });
        }
        expectedGroupByUuid.set(item.uuid, item.group_id);
      }
      const allUuids = Array.from(expectedGroupByUuid.keys());
      const queryChunk = async (chunk: string[]) => {
        const rows = await this.queryRows(
          `SELECT uuid, group_id FROM ${check.table} WHERE uuid IN (${placeholders(chunk.length)})`,
          chunk,
        );
        for (const r of rows) {
          const uuid = String(r.uuid);
          const existingGroup = String(r.group_id);
          const expectedGroup = expectedGroupByUuid.get(uuid);
          if (expectedGroup && existingGroup !== expectedGroup) {
            conflicts.push({ table: check.table, uuid });
          }
        }
      };
      for (let i = 0; i < allUuids.length; i += 500) {
        const chunk = allUuids.slice(i, i + 500);
        if (learningTables.has(check.table)) {
          await this.withLearningTables(() => queryChunk(chunk));
        } else {
          await queryChunk(chunk);
        }
      }
    }
    return conflicts;
  }

  async deleteOrphanEntityNodesByUuids(
    uuids: string[],
    allowedGroups?: string[] | null,
  ): Promise<{ deletedCount: number; forbiddenGroup: boolean }> {
    if (uuids.length === 0) return { deletedCount: 0, forbiddenGroup: false };
    const existing = await this.getEntityNodesByUuids(uuids, null);
    if (allowedGroups && allowedGroups.length > 0) {
      const allowedSet = new Set(allowedGroups);
      if (existing.some((n) => !allowedSet.has(n.group_id))) {
        return { deletedCount: 0, forbiddenGroup: true };
      }
    }
    const candidateUuids = existing.map((n) => n.uuid);
    if (candidateUuids.length === 0) return { deletedCount: 0, forbiddenGroup: false };
    const orphanRows = await this.queryRows(
      `SELECT n.uuid
       FROM entity_nodes n
       WHERE n.uuid IN (${placeholders(candidateUuids.length)})
         AND NOT EXISTS (SELECT 1 FROM entity_edges e1 WHERE e1.group_id = n.group_id AND e1.source_node_uuid = n.uuid)
         AND NOT EXISTS (SELECT 1 FROM entity_edges e2 WHERE e2.group_id = n.group_id AND e2.target_node_uuid = n.uuid)
         AND NOT EXISTS (SELECT 1 FROM episodic_edges ee WHERE ee.group_id = n.group_id AND ee.target_node_uuid = n.uuid)`,
      candidateUuids,
    );
    const orphanUuids = orphanRows.map((r) => String(r.uuid));
    if (orphanUuids.length > 0) {
      await this.deleteEntityNodesByUuids(orphanUuids);
    }
    return { deletedCount: orphanUuids.length, forbiddenGroup: false };
  }

  async deleteInvalidatedEntityEdgesByUuids(
    uuids: string[],
    allowedGroups?: string[] | null,
  ): Promise<{ deletedCount: number; forbiddenGroup: boolean }> {
    if (uuids.length === 0) return { deletedCount: 0, forbiddenGroup: false };
    const existing = await this.getEntityEdgesByUuids(uuids, null);
    if (allowedGroups && allowedGroups.length > 0) {
      const allowedSet = new Set(allowedGroups);
      if (existing.some((e) => !allowedSet.has(e.group_id))) {
        return { deletedCount: 0, forbiddenGroup: true };
      }
    }
    const invalidUuids = existing
      .filter((e) => e.invalid_at !== null || e.expired_at !== null)
      .map((e) => e.uuid);
    if (invalidUuids.length > 0) {
      await this.deleteEntityEdgesByUuids(invalidUuids);
    }
    return { deletedCount: invalidUuids.length, forbiddenGroup: false };
  }

  async listGroupIds(): Promise<string[]> {
    const fullUnionSql = `SELECT group_id FROM entity_nodes
       UNION SELECT group_id FROM episodic_nodes
       UNION SELECT group_id FROM community_nodes
       UNION SELECT group_id FROM saga_nodes
       UNION SELECT group_id FROM agent_skills
       UNION SELECT group_id FROM user_profiles
       UNION SELECT group_id FROM session_digests
       UNION SELECT group_id FROM pitfall_records
       UNION SELECT group_id FROM design_blueprints`;
    try {
      // Single-roundtrip 9-table UNION saves 1 full RTT on every status/graph/bootstrap request
      const rows = await this.queryRows(fullUnionSql);
      return Array.from(new Set(rows.map((r) => String(r.group_id)))).sort();
    } catch (err) {
      if (!isMissingTableError(err)) throw err;
      // Read-only probe must NEVER trigger CREATE TABLE DDL side-effects on uninitialized databases:
      // if a core table is missing, rethrow immediately (1 RTT) so callers can probe ping();
      // if only a learning table is missing on an older 11-table DB, fall back read-only to the 4 core tables.
      if (!LEARNING_TABLE_NAME_RE.test(extractErrorMessages(err))) {
        throw err;
      }
      const coreRows = await this.queryRows(
        `SELECT group_id FROM entity_nodes
         UNION SELECT group_id FROM episodic_nodes
         UNION SELECT group_id FROM community_nodes
         UNION SELECT group_id FROM saga_nodes`,
      );
      return Array.from(new Set(coreRows.map((r) => String(r.group_id)))).sort();
    }
  }

  async getGraphSnapshot(
    groupIds: string[] | null,
    limit = 200,
    options?: { episodeLimit?: number; resolvedGroupIds?: string[] },
  ): Promise<GraphSnapshot> {
    const hasExplicitFilter = Boolean(groupIds && groupIds.length > 0);
    const resolvedGroups = hasExplicitFilter
      ? [...groupIds!]
      : (options?.resolvedGroupIds ?? (await this.listGroupIds()));

    if (resolvedGroups.length === 0) {
      return {
        group_ids: [],
        nodes: [],
        edges: [],
        episodes: [],
        communities: [],
        community_edges: [],
        sagas: [],
        counts: {
          entities: 0,
          edges: 0,
          episodes: 0,
          communities: 0,
          sagas: 0,
          invalidated_edges: 0,
        },
      };
    }

    const safeLimit = Math.max(1, Math.floor(limit || 200));
    const episodeLimit =
      options?.episodeLimit !== undefined ? Math.max(0, Math.floor(options.episodeLimit)) : safeLimit;
    const ph = hasExplicitFilter ? placeholders(resolvedGroups.length) : '';
    const whereClause = hasExplicitFilter ? `WHERE group_id IN (${ph})` : '';
    const invalidWhereClause = hasExplicitFilter
      ? `WHERE group_id IN (${ph}) AND (invalid_at IS NOT NULL OR expired_at IS NOT NULL)`
      : 'WHERE (invalid_at IS NOT NULL OR expired_at IS NOT NULL)';
    const countParams = hasExplicitFilter
      ? [
          ...resolvedGroups,
          ...resolvedGroups,
          ...resolvedGroups,
          ...resolvedGroups,
          ...resolvedGroups,
          ...resolvedGroups,
        ]
      : [];

    // Collapse all 6 COUNT(*) queries into 1 scalar-subquery roundtrip (strictly MySQL 5.7 safe)
    // and short-circuit empty tables so sparse graphs skip 2–5 unnecessary SQL roundtrips.
    const countRows = await this.queryRows(
      `SELECT
         (SELECT COUNT(*) FROM entity_nodes ${whereClause}) AS entities,
         (SELECT COUNT(*) FROM entity_edges ${whereClause}) AS edges,
         (SELECT COUNT(*) FROM entity_edges ${invalidWhereClause}) AS invalidated_edges,
         (SELECT COUNT(*) FROM episodic_nodes ${whereClause}) AS episodes,
         (SELECT COUNT(*) FROM community_nodes ${whereClause}) AS communities,
         (SELECT COUNT(*) FROM saga_nodes ${whereClause}) AS sagas`,
      countParams,
    );
    const cnt = countRows[0];
    const counts = {
      entities: Number(cnt?.entities ?? 0),
      edges: Number(cnt?.edges ?? 0),
      episodes: Number(cnt?.episodes ?? 0),
      communities: Number(cnt?.communities ?? 0),
      sagas: Number(cnt?.sagas ?? 0),
      invalidated_edges: Number(cnt?.invalidated_edges ?? 0),
    };

    if (
      counts.entities === 0 &&
      counts.edges === 0 &&
      counts.episodes === 0 &&
      counts.communities === 0 &&
      counts.sagas === 0
    ) {
      return {
        group_ids: resolvedGroups,
        nodes: [],
        edges: [],
        episodes: [],
        communities: [],
        community_edges: [],
        sagas: [],
        counts,
      };
    }

    const [initialNodes, edges, episodes, communities, sagas, commEdgeRows] = await Promise.all([
      counts.entities > 0
        ? hasExplicitFilter
          ? this.getEntityNodesByGroupIds(resolvedGroups, safeLimit)
          : this.queryRows(
              `SELECT uuid, group_id, name, labels_json, summary, attributes_json, created_at
               FROM entity_nodes ORDER BY created_at DESC, uuid DESC LIMIT ?`,
              [safeLimit],
            ).then((rows) => rows.map((r) => mapEntityRow(r, false)))
        : Promise.resolve<EntityNode[]>([]),
      counts.edges > 0
        ? hasExplicitFilter
          ? this.getEntityEdgesByGroupIds(resolvedGroups, safeLimit * 2)
          : this.queryRows(
              `SELECT uuid, group_id, source_node_uuid, target_node_uuid, name, fact,
                      episodes_json, attributes_json, created_at, valid_at, invalid_at, expired_at, reference_time
               FROM entity_edges ORDER BY created_at DESC, uuid DESC LIMIT ?`,
              [safeLimit * 2],
            ).then((rows) => rows.map((r) => mapEntityEdgeRow(r, false)))
        : Promise.resolve<EntityEdge[]>([]),
      counts.episodes > 0 && episodeLimit > 0
        ? hasExplicitFilter
          ? this.getEpisodicNodesByGroupIds(resolvedGroups, episodeLimit)
          : this.queryRows(
              'SELECT * FROM episodic_nodes ORDER BY created_at DESC, uuid DESC LIMIT ?',
              [episodeLimit],
            ).then((rows) => rows.map(mapEpisodicRow))
        : Promise.resolve<EpisodicNode[]>([]),
      counts.communities > 0
        ? hasExplicitFilter
          ? this.getCommunityNodesByGroupIds(resolvedGroups, safeLimit)
          : this.queryRows(
              `SELECT uuid, group_id, name, labels_json, summary, created_at
               FROM community_nodes ORDER BY created_at DESC LIMIT ?`,
              [safeLimit],
            ).then((rows) => rows.map((r) => mapCommunityRow(r, false)))
        : Promise.resolve<CommunityNode[]>([]),
      counts.sagas > 0
        ? hasExplicitFilter
          ? this.getSagasByGroupIds(resolvedGroups)
          : this.queryRows('SELECT * FROM saga_nodes ORDER BY created_at DESC').then((rows) =>
              rows.map(mapSagaRow),
            )
        : Promise.resolve<SagaNode[]>([]),
      counts.communities > 0
        ? this.queryRows(
            `SELECT * FROM community_edges ${whereClause} LIMIT ?`,
            hasExplicitFilter ? [...resolvedGroups, safeLimit * 4] : [safeLimit * 4],
          )
        : Promise.resolve<RowDataPacket[]>([]),
    ]);

    const resolvedGroupSet = hasExplicitFilter ? new Set(resolvedGroups) : null;
    const nodeMap = new Map(initialNodes.map((n) => [n.uuid, n]));
    const missingEndpointIds = new Set<string>();
    for (const edge of edges) {
      if (!nodeMap.has(edge.source_node_uuid)) missingEndpointIds.add(edge.source_node_uuid);
      if (!nodeMap.has(edge.target_node_uuid)) missingEndpointIds.add(edge.target_node_uuid);
    }
    if (missingEndpointIds.size > 0) {
      const allMissing = Array.from(missingEndpointIds);
      for (let i = 0; i < allMissing.length; i += 500) {
        const extraNodes = await this.getEntityNodesByUuids(allMissing.slice(i, i + 500));
        for (const node of extraNodes) {
          if ((!resolvedGroupSet || resolvedGroupSet.has(node.group_id)) && !nodeMap.has(node.uuid)) {
            nodeMap.set(node.uuid, node);
          }
        }
      }
    }

    const nodes = Array.from(nodeMap.values());
    const community_edges = commEdgeRows.map(mapCommunityEdgeRow);

    return {
      group_ids: resolvedGroups,
      nodes,
      edges,
      episodes,
      communities,
      community_edges,
      sagas,
      counts,
    };
  }

  async createIngestionJob(job: IngestionJobRecord): Promise<void> {
    await this.exec(
      `INSERT INTO ingestion_jobs (
        job_id, group_id, job_type, status, workflow_instance_id,
        payload_json, result_json, error_message, created_at, started_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        job.job_id,
        job.group_id,
        job.job_type,
        job.status,
        job.workflow_instance_id,
        JSON.stringify(job.payload),
        job.result ? JSON.stringify(job.result) : null,
        job.error_message,
        toMySqlDateTime(job.created_at),
        toMySqlDateTime(job.started_at),
        toMySqlDateTime(job.completed_at),
      ],
    );
  }

  async updateIngestionJob(
    jobId: string,
    patch: {
      status: IngestionJobStatus;
      workflow_instance_id?: string | null;
      result?: Record<string, unknown> | null;
      error_message?: string | null;
      started_at?: Date | null;
      completed_at?: Date | null;
    },
  ): Promise<void> {
    const sets = ['status = ?'];
    const params: unknown[] = [patch.status];
    if (patch.workflow_instance_id !== undefined) {
      sets.push('workflow_instance_id = ?');
      params.push(patch.workflow_instance_id);
    }
    if (patch.result !== undefined) {
      sets.push('result_json = ?');
      params.push(patch.result ? JSON.stringify(patch.result) : null);
    }
    if (patch.error_message !== undefined) {
      sets.push('error_message = ?');
      params.push(patch.error_message);
    }
    if (patch.started_at !== undefined) {
      sets.push('started_at = ?');
      params.push(toMySqlDateTime(patch.started_at));
    }
    if (patch.completed_at !== undefined) {
      sets.push('completed_at = ?');
      params.push(toMySqlDateTime(patch.completed_at));
    }
    params.push(jobId);
    await this.exec(`UPDATE ingestion_jobs SET ${sets.join(', ')} WHERE job_id = ?`, params);
  }

  async getIngestionJob(jobId: string): Promise<IngestionJobRecord | null> {
    const rows = await this.queryRows('SELECT * FROM ingestion_jobs WHERE job_id = ? LIMIT 1', [
      jobId,
    ]);
    return rows[0] ? mapJobRow(rows[0]) : null;
  }

  async listIngestionJobs(
    groupId?: string | null,
    limit = 50,
    allowedGroups?: string[] | null,
  ): Promise<IngestionJobRecord[]> {
    const safeLimit = Math.max(1, Math.floor(limit || 50));
    if (groupId) {
      const rows = await this.queryRows(
        'SELECT * FROM ingestion_jobs WHERE group_id = ? ORDER BY created_at DESC LIMIT ?',
        [groupId, safeLimit],
      );
      return rows.map(mapJobRow);
    }
    if (allowedGroups && allowedGroups.length > 0) {
      const rows = await this.queryRows(
        `SELECT * FROM ingestion_jobs WHERE group_id IN (${placeholders(allowedGroups.length)}) ORDER BY created_at DESC LIMIT ?`,
        [...allowedGroups, safeLimit],
      );
      return rows.map(mapJobRow);
    }
    const rows = await this.queryRows(
      'SELECT * FROM ingestion_jobs ORDER BY created_at DESC LIMIT ?',
      [safeLimit],
    );
    return rows.map(mapJobRow);
  }

  async getOntologyConfig(groupId: string): Promise<OntologyConfig | null> {
    const rows = await this.queryRows(
      'SELECT * FROM ontology_configs WHERE group_id = ? LIMIT 1',
      [groupId],
    );
    if (!rows[0]) return null;
    return {
      group_id: String(rows[0].group_id),
      entity_types: safeJsonParse(rows[0].entity_types_json, []),
      edge_types: safeJsonParse(rows[0].edge_types_json, []),
      edge_type_map: safeJsonParse(rows[0].edge_type_map_json, []),
      updated_at: parseMySqlDate(rows[0].updated_at) ?? undefined,
    };
  }

  async listOntologyConfigs(groupIds?: string[] | null): Promise<OntologyConfig[]> {
    const hasGroups = Boolean(groupIds && groupIds.length > 0);
    const where = hasGroups ? `WHERE group_id IN (${placeholders(groupIds!.length)})` : '';
    const rows = await this.queryRows(
      `SELECT * FROM ontology_configs ${where} ORDER BY updated_at DESC LIMIT 500`,
      hasGroups ? groupIds! : [],
    );
    return rows.map((row) => ({
      group_id: String(row.group_id),
      entity_types: safeJsonParse(row.entity_types_json, []),
      edge_types: safeJsonParse(row.edge_types_json, []),
      edge_type_map: safeJsonParse(row.edge_type_map_json, []),
      updated_at: parseMySqlDate(row.updated_at) ?? undefined,
    }));
  }

  async saveOntologyConfig(config: OntologyConfig): Promise<void> {
    await this.exec(
      `INSERT INTO ontology_configs (group_id, entity_types_json, edge_types_json, edge_type_map_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         entity_types_json = VALUES(entity_types_json),
         edge_types_json = VALUES(edge_types_json),
         edge_type_map_json = VALUES(edge_type_map_json),
         updated_at = VALUES(updated_at)`,
      [
        config.group_id,
        JSON.stringify(config.entity_types ?? []),
        JSON.stringify(config.edge_types ?? []),
        JSON.stringify(config.edge_type_map ?? []),
        toMySqlDateTime(config.updated_at ?? new Date()),
      ],
    );
  }

  // -------------------------------------------------------------------------
  // Learning Loop: auto-heal missing tables on existing deployments
  // -------------------------------------------------------------------------
  private async withLearningTables<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (!isMissingTableError(err)) throw err;
      // Lazily create all 5 learning & engineering compounding tables if upgrading an existing database
      for (const ddl of MYSQL57_SCHEMA_STATEMENTS.slice(-5)) {
        await this.exec(ddl);
      }
      return await fn();
    }
  }

  async upsertSkill(input: {
    group_id: string;
    slug: string;
    name: string;
    description: string;
    triggers?: string[];
    tags?: string[];
    content: string;
    changelog?: string;
    status?: SkillStatus;
    embedding?: number[] | null;
  }): Promise<{ skill: AgentSkill; created: boolean }> {
    return this.withLearningTables(async () => {
      const groupId = input.group_id.trim().slice(0, 128) || 'main';
      const slug = normalizeSkillSlug(input.slug);
      const name = input.name.trim().slice(0, 191);
      const description = input.description.trim();
      const triggers = sanitizeStringList(input.triggers);
      const tags = sanitizeStringList(input.tags);
      const content = input.content.trim();
      const status: SkillStatus = input.status === 'deprecated' ? 'deprecated' : 'active';
      const now = new Date();

      const existingRows = await this.queryRows(
        'SELECT * FROM agent_skills WHERE group_id = ? AND slug = ? LIMIT 1',
        [groupId, slug],
      );

      if (existingRows[0]) {
        const existing = mapSkillRow(existingRows[0], true);
        const contentChanged = existing.content !== content;
        const nextHistory = contentChanged ? pushSkillHistory(existing) : existing.history;
        const nextVersion = existing.version + 1;
        const changelog =
          input.changelog?.trim() || (contentChanged ? 'Refined skill procedure' : 'Updated metadata');
        const nextEmbedding = input.embedding !== undefined ? input.embedding : existing.embedding;
        const blob = encodeVectorBlob(nextEmbedding);
        // Reset failure counter once a revised procedure is published
        const nextFailureCount = contentChanged ? 0 : existing.failure_count;

        await this.exec(
          `UPDATE agent_skills
           SET name = ?, description = ?, triggers_json = ?, tags_json = ?, content = ?,
               version = ?, changelog = ?, history_json = ?, status = ?, failure_count = ?,
               embedding = ?, embedding_dim = ?, updated_at = ?
           WHERE uuid = ?`,
          [
            name,
            description,
            JSON.stringify(triggers),
            JSON.stringify(tags),
            content,
            nextVersion,
            changelog,
            JSON.stringify(nextHistory),
            status,
            nextFailureCount,
            blob ? Buffer.from(blob) : null,
            nextEmbedding ? nextEmbedding.length : 0,
            toMySqlDateTime(now),
            existing.uuid,
          ],
        );

        return {
          created: false,
          skill: {
            ...existing,
            name,
            description,
            triggers,
            tags,
            content,
            version: nextVersion,
            changelog,
            history: nextHistory,
            status,
            failure_count: nextFailureCount,
            embedding: nextEmbedding ?? null,
            updated_at: now,
          },
        };
      }

      const uuid = crypto.randomUUID();
      const changelog = input.changelog?.trim() || 'Initial skill captured from practice';
      const embedding = input.embedding ?? null;
      const blob = encodeVectorBlob(embedding);

      await this.exec(
        `INSERT INTO agent_skills (
          uuid, group_id, slug, name, description, triggers_json, tags_json, content,
          version, changelog, history_json, status, use_count, success_count, failure_count,
          last_used_at, embedding, embedding_dim, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, NULL, ?, ?, ?, ?)`,
        [
          uuid,
          groupId,
          slug,
          name,
          description,
          JSON.stringify(triggers),
          JSON.stringify(tags),
          content,
          1,
          changelog,
          '[]',
          status,
          blob ? Buffer.from(blob) : null,
          embedding ? embedding.length : 0,
          toMySqlDateTime(now),
          toMySqlDateTime(now),
        ],
      );

      return {
        created: true,
        skill: {
          uuid,
          group_id: groupId,
          slug,
          name,
          description,
          triggers,
          tags,
          content,
          version: 1,
          changelog,
          history: [],
          status,
          use_count: 0,
          success_count: 0,
          failure_count: 0,
          last_used_at: null,
          embedding,
          created_at: now,
          updated_at: now,
        },
      };
    });
  }

  async restoreSkillSnapshot(skill: AgentSkill): Promise<void> {
    await this.withLearningTables(async () => {
      const groupId = skill.group_id.trim().slice(0, 128) || 'main';
      const slug = normalizeSkillSlug(skill.slug);
      const name = skill.name.trim().slice(0, 191);
      const description = skill.description.trim();
      const triggers = sanitizeStringList(skill.triggers);
      const tags = sanitizeStringList(skill.tags);
      const content = skill.content.trim();
      const status: SkillStatus = skill.status === 'deprecated' ? 'deprecated' : 'active';
      const blob = encodeVectorBlob(skill.embedding);
      const dim = skill.embedding ? skill.embedding.length : 0;

      await this.exec(
        `INSERT INTO agent_skills (
          uuid, group_id, slug, name, description, triggers_json, tags_json, content,
          version, changelog, history_json, status, use_count, success_count, failure_count,
          last_used_at, embedding, embedding_dim, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          embedding = IF(VALUES(embedding) IS NOT NULL, VALUES(embedding), IF(content <> VALUES(content) OR name <> VALUES(name), NULL, embedding)),
          embedding_dim = IF(VALUES(embedding_dim) > 0, VALUES(embedding_dim), IF(content <> VALUES(content) OR name <> VALUES(name), 0, embedding_dim)),
          name = VALUES(name),
          description = VALUES(description),
          triggers_json = VALUES(triggers_json),
          tags_json = VALUES(tags_json),
          content = VALUES(content),
          version = VALUES(version),
          changelog = VALUES(changelog),
          history_json = VALUES(history_json),
          status = VALUES(status),
          use_count = VALUES(use_count),
          success_count = VALUES(success_count),
          failure_count = VALUES(failure_count),
          last_used_at = VALUES(last_used_at),
          updated_at = VALUES(updated_at)`,
        [
          skill.uuid,
          groupId,
          slug,
          name,
          description,
          JSON.stringify(triggers),
          JSON.stringify(tags),
          content,
          Math.max(1, Math.floor(skill.version || 1)),
          skill.changelog ?? '',
          JSON.stringify(skill.history ?? []),
          status,
          Math.max(0, Math.floor(skill.use_count || 0)),
          Math.max(0, Math.floor(skill.success_count || 0)),
          Math.max(0, Math.floor(skill.failure_count || 0)),
          toMySqlDateTime(skill.last_used_at),
          blob ? Buffer.from(blob) : null,
          dim,
          toMySqlDateTime(skill.created_at),
          toMySqlDateTime(skill.updated_at),
        ],
      );
    });
  }

  async getSkillBySlugOrUuid(
    identifier: string,
    groupIds?: string[] | null,
  ): Promise<AgentSkill | null> {
    return this.withLearningTables(async () => {
      const trimmed = identifier.trim();
      if (!trimmed) return null;

      // Direct UUID match first
      const byUuid = await this.queryRows('SELECT * FROM agent_skills WHERE uuid = ? LIMIT 1', [
        trimmed,
      ]);
      if (byUuid[0]) {
        const skill = mapSkillRow(byUuid[0], false);
        if (!groupIds || groupIds.length === 0 || groupIds.includes(skill.group_id)) {
          return skill;
        }
      }

      const slug = normalizeSkillSlug(trimmed);
      if (groupIds && groupIds.length > 0) {
        const ph = placeholders(groupIds.length);
        const rows = await this.queryRows(
          `SELECT * FROM agent_skills WHERE slug = ? AND group_id IN (${ph})`,
          [slug, ...groupIds],
        );
        if (rows.length === 0) return null;
        // Prefer the first group_id listed (typically project group before global `main`)
        for (const gid of groupIds) {
          const hit = rows.find((r) => String(r.group_id) === gid);
          if (hit) return mapSkillRow(hit, false);
        }
        return mapSkillRow(rows[0]!, false);
      }

      const rows = await this.queryRows(
        'SELECT * FROM agent_skills WHERE slug = ? ORDER BY updated_at DESC LIMIT 1',
        [slug],
      );
      return rows[0] ? mapSkillRow(rows[0], false) : null;
    });
  }

  async listSkills(
    groupIds?: string[] | null,
    status: SkillStatus | 'all' = 'active',
    limit = 100,
    offset = 0,
    includeHistory = true,
  ): Promise<AgentSkill[]> {
    return this.withLearningTables(async () => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (groupIds && groupIds.length > 0) {
        clauses.push(`group_id IN (${placeholders(groupIds.length)})`);
        params.push(...groupIds);
      }
      if (status !== 'all') {
        clauses.push('status = ?');
        params.push(status);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const safeLimit = Math.max(0, Math.floor(limit));
      const safeOffset = Math.max(0, Math.floor(offset));
      // Omit `history_json` (up to 10 full Markdown versions per skill) on lightweight list calls
      const cols = includeHistory
        ? `uuid, group_id, slug, name, description, triggers_json, tags_json, content,
           version, changelog, history_json, status, use_count, success_count, failure_count,
           last_used_at, created_at, updated_at`
        : `uuid, group_id, slug, name, description, triggers_json, tags_json, content,
           version, changelog, status, use_count, success_count, failure_count,
           last_used_at, created_at, updated_at`;
      const rows = await this.queryRows(
        `SELECT ${cols}
         FROM agent_skills ${where}
         ORDER BY updated_at DESC, uuid DESC LIMIT ? OFFSET ?`,
        [...params, safeLimit, safeOffset],
      );
      return rows.map((r) => mapSkillRow(r, false));
    });
  }

  async countSkills(
    groupIds?: string[] | null,
    status: SkillStatus | 'all' = 'active',
    tags?: string[] | null,
  ): Promise<number> {
    return this.withLearningTables(async () => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (groupIds && groupIds.length > 0) {
        clauses.push(`group_id IN (${placeholders(groupIds.length)})`);
        params.push(...groupIds);
      }
      if (status !== 'all') {
        clauses.push('status = ?');
        params.push(status);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const requiredTags = sanitizeStringList(tags).map((t) => t.toLowerCase());
      if (requiredTags.length === 0) {
        const rows = await this.queryRows(
          `SELECT COUNT(*) AS cnt FROM agent_skills ${where}`,
          params,
        );
        return Number(rows[0]?.cnt ?? 0);
      }
      const rows = await this.queryRows(
        `SELECT tags_json FROM agent_skills ${where} LIMIT 2000`,
        params,
      );
      let count = 0;
      for (const row of rows) {
        const skillTags = safeJsonParse<string[]>(row.tags_json, []).map((t) => t.toLowerCase());
        if (requiredTags.some((t) => skillTags.includes(t))) count++;
      }
      return count;
    });
  }

  async searchSkillsPaged(
    query: string,
    options?: {
      groupIds?: string[] | null;
      tags?: string[] | null;
      queryVector?: number[] | null;
      includeDeprecated?: boolean;
      limit?: number;
      offset?: number;
    },
  ): Promise<{ hits: SkillSearchHit[]; total: number }> {
    return this.withLearningTables(async () => {
      const limit = Math.min(Math.max(options?.limit ?? 10, 1), 100);
      const offset = Math.max(0, Math.floor(options?.offset ?? 0));
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (options?.groupIds && options.groupIds.length > 0) {
        clauses.push(`group_id IN (${placeholders(options.groupIds.length)})`);
        params.push(...options.groupIds);
      }
      if (!options?.includeDeprecated) {
        clauses.push("status = 'active'");
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

      const requiredTags = sanitizeStringList(options?.tags).map((t) => t.toLowerCase());
      const trimmedQuery = query.trim();
      const queryNorm =
        options?.queryVector && options.queryVector.length > 0
          ? normalizeL2(options.queryVector)
          : null;

      // Only fetch binary `embedding` column when semantic scoring is actually requested (avoids pulling BLOBs on lexical/list queries)
      const selectCols = queryNorm
        ? 'uuid, group_id, slug, name, description, triggers_json, tags_json, content, version, changelog, status, use_count, success_count, failure_count, last_used_at, embedding, created_at, updated_at'
        : 'uuid, group_id, slug, name, description, triggers_json, tags_json, content, version, changelog, status, use_count, success_count, failure_count, last_used_at, created_at, updated_at';

      // Skills per tenant are compact (tens to hundreds); bounding at 500 keeps Workers CPU tiny
      const rows = await this.queryRows(
        `SELECT ${selectCols} FROM agent_skills ${where} ORDER BY updated_at DESC, uuid DESC LIMIT 500`,
        params,
      );

      const hits: SkillSearchHit[] = [];
      for (const row of rows) {
        const skill = mapSkillRow(row, false);
        if (requiredTags.length > 0) {
          const skillTagSet = new Set(skill.tags.map((t) => t.toLowerCase()));
          if (!requiredTags.some((t) => skillTagSet.has(t))) continue;
        }

        const feedbackBoost = computeSkillFeedbackBoost(skill);

        if (!trimmedQuery) {
          hits.push({ skill, score: Math.max(0.1, 1 + feedbackBoost) });
          continue;
        }

        const doc = buildSkillSearchDocument(skill);
        const lexScore = lexicalBm25Score(trimmedQuery, doc);
        let vecScore = 0;
        if (queryNorm) {
          const blobVec = decodeVectorBlob(row.embedding as Buffer | null);
          if (blobVec && blobVec.length === queryNorm.length) {
            vecScore = Math.max(0, dotProductNormalized(queryNorm, blobVec));
          }
        }
        const rawScore = lexScore + vecScore * 4.0;
        if (rawScore > 0.25) {
          hits.push({ skill, score: Math.max(0.01, rawScore + feedbackBoost) });
        }
      }

      hits.sort(
        (a, b) =>
          b.score - a.score ||
          b.skill.updated_at.getTime() - a.skill.updated_at.getTime() ||
          b.skill.uuid.localeCompare(a.skill.uuid),
      );
      return {
        hits: hits.slice(offset, offset + limit),
        total: hits.length,
      };
    });
  }

  async searchSkills(
    query: string,
    options?: {
      groupIds?: string[] | null;
      tags?: string[] | null;
      queryVector?: number[] | null;
      includeDeprecated?: boolean;
      limit?: number;
      offset?: number;
    },
  ): Promise<SkillSearchHit[]> {
    const res = await this.searchSkillsPaged(query, options);
    return res.hits;
  }

  async deprecateSkillsByUuids(uuids: string[]): Promise<number> {
    if (uuids.length === 0) return 0;
    return this.withLearningTables(async () => {
      const ph = placeholders(uuids.length);
      const existing = await this.queryRows(
        `SELECT uuid FROM agent_skills WHERE uuid IN (${ph}) AND status <> 'deprecated'`,
        uuids,
      );
      if (existing.length === 0) return 0;
      const targetUuids = existing.map((r) => String(r.uuid));
      await this.exec(
        `UPDATE agent_skills SET status = 'deprecated', updated_at = ? WHERE uuid IN (${placeholders(targetUuids.length)})`,
        [toMySqlDateTime(new Date()), ...targetUuids],
      );
      return targetUuids.length;
    });
  }

  async recordSkillFeedback(
    identifier: string,
    outcome: SkillFeedbackOutcome,
    groupIds?: string[] | null,
  ): Promise<AgentSkill | null> {
    return this.withLearningTables(async () => {
      const existing = await this.getSkillBySlugOrUuid(identifier, groupIds);
      if (!existing) return null;
      const now = new Date();
      const useCount = existing.use_count + 1;
      const successCount = existing.success_count + (outcome === 'success' ? 1 : 0);
      const failureCount = existing.failure_count + (outcome === 'failure' || outcome === 'needs_update' ? 1 : 0);

      await this.exec(
        `UPDATE agent_skills
         SET use_count = ?, success_count = ?, failure_count = ?, last_used_at = ?, updated_at = ?
         WHERE uuid = ?`,
        [useCount, successCount, failureCount, toMySqlDateTime(now), toMySqlDateTime(now), existing.uuid],
      );

      return {
        ...existing,
        use_count: useCount,
        success_count: successCount,
        failure_count: failureCount,
        last_used_at: now,
        updated_at: now,
      };
    });
  }

  async deleteSkill(uuid: string): Promise<boolean> {
    return this.withLearningTables(async () => {
      const rows = await this.queryRows('SELECT uuid FROM agent_skills WHERE uuid = ? LIMIT 1', [
        uuid,
      ]);
      if (!rows[0]) return false;
      await this.exec('DELETE FROM agent_skills WHERE uuid = ?', [uuid]);
      return true;
    });
  }

  async upsertUserProfileTrait(input: {
    group_id: string;
    category: ProfileCategory;
    trait_key: string;
    trait_value: string;
    confidence?: number;
    source_note?: string;
  }): Promise<{ trait: UserProfileTrait; created: boolean }> {
    return this.withLearningTables(async () => {
      const groupId = input.group_id.trim().slice(0, 128) || 'main';
      const category = input.category;
      const traitKey = input.trait_key.trim().slice(0, 128);
      const traitValue = input.trait_value.trim();
      const confidence = Math.min(100, Math.max(1, Math.round(input.confidence ?? 85)));
      const sourceNote = (input.source_note ?? '').trim().slice(0, 191);
      const now = new Date();

      const rows = await this.queryRows(
        'SELECT * FROM user_profiles WHERE group_id = ? AND category = ? AND trait_key = ? LIMIT 1',
        [groupId, category, traitKey],
      );

      if (rows[0]) {
        const existing = mapProfileRow(rows[0]);
        const nextEvidence = existing.evidence_count + 1;
        await this.exec(
          `UPDATE user_profiles
           SET trait_value = ?, confidence = ?, evidence_count = ?, source_note = ?, updated_at = ?
           WHERE uuid = ?`,
          [traitValue, confidence, nextEvidence, sourceNote || existing.source_note, toMySqlDateTime(now), existing.uuid],
        );
        return {
          created: false,
          trait: {
            ...existing,
            trait_value: traitValue,
            confidence,
            evidence_count: nextEvidence,
            source_note: sourceNote || existing.source_note,
            updated_at: now,
          },
        };
      }

      const uuid = crypto.randomUUID();
      await this.exec(
        `INSERT INTO user_profiles (
          uuid, group_id, category, trait_key, trait_value, confidence,
          evidence_count, source_note, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        [
          uuid,
          groupId,
          category,
          traitKey,
          traitValue,
          confidence,
          sourceNote,
          toMySqlDateTime(now),
          toMySqlDateTime(now),
        ],
      );

      return {
        created: true,
        trait: {
          uuid,
          group_id: groupId,
          category,
          trait_key: traitKey,
          trait_value: traitValue,
          confidence,
          evidence_count: 1,
          source_note: sourceNote,
          created_at: now,
          updated_at: now,
        },
      };
    });
  }

  async restoreUserProfileSnapshot(trait: UserProfileTrait): Promise<void> {
    return this.withLearningTables(async () => {
      const groupId = trait.group_id.trim().slice(0, 128) || 'main';
      const traitKey = trait.trait_key.trim().slice(0, 128);
      const traitValue = trait.trait_value.trim();
      const confidence = Math.min(100, Math.max(1, Math.round(trait.confidence ?? 85)));
      const evidenceCount = Math.max(1, Math.floor(trait.evidence_count || 1));
      const sourceNote = (trait.source_note ?? '').trim().slice(0, 191);
      await this.exec(
        `INSERT INTO user_profiles (
          uuid, group_id, category, trait_key, trait_value, confidence,
          evidence_count, source_note, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          trait_value = VALUES(trait_value),
          confidence = VALUES(confidence),
          evidence_count = VALUES(evidence_count),
          source_note = VALUES(source_note),
          updated_at = VALUES(updated_at)`,
        [
          trait.uuid,
          groupId,
          trait.category,
          traitKey,
          traitValue,
          confidence,
          evidenceCount,
          sourceNote,
          toMySqlDateTime(trait.created_at),
          toMySqlDateTime(trait.updated_at),
        ],
      );
    });
  }

  async getUserProfileTraitByUuid(uuid: string): Promise<UserProfileTrait | null> {
    return this.withLearningTables(async () => {
      const rows = await this.queryRows('SELECT * FROM user_profiles WHERE uuid = ? LIMIT 1', [
        uuid,
      ]);
      return rows[0] ? mapProfileRow(rows[0]) : null;
    });
  }

  async listUserProfileTraits(
    groupIds?: string[] | null,
    category?: ProfileCategory | null,
    limit = 200,
  ): Promise<UserProfileTrait[]> {
    return this.withLearningTables(async () => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (groupIds && groupIds.length > 0) {
        clauses.push(`group_id IN (${placeholders(groupIds.length)})`);
        params.push(...groupIds);
      }
      if (category) {
        clauses.push('category = ?');
        params.push(category);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const safeLimit = Math.max(1, Math.floor(limit || 200));
      const rows = await this.queryRows(
        `SELECT * FROM user_profiles ${where} ORDER BY confidence DESC, updated_at DESC LIMIT ?`,
        [...params, safeLimit],
      );
      return rows.map(mapProfileRow);
    });
  }

  async deleteUserProfileTrait(identifier: {
    uuid?: string;
    group_id?: string;
    category?: ProfileCategory;
    trait_key?: string;
  }): Promise<boolean> {
    return this.withLearningTables(async () => {
      if (identifier.uuid) {
        const rows = await this.queryRows('SELECT uuid FROM user_profiles WHERE uuid = ? LIMIT 1', [
          identifier.uuid,
        ]);
        if (!rows[0]) return false;
        await this.exec('DELETE FROM user_profiles WHERE uuid = ?', [identifier.uuid]);
        return true;
      }
      if (identifier.group_id && identifier.category && identifier.trait_key) {
        const rows = await this.queryRows(
          'SELECT uuid FROM user_profiles WHERE group_id = ? AND category = ? AND trait_key = ? LIMIT 1',
          [identifier.group_id, identifier.category, identifier.trait_key],
        );
        if (!rows[0]) return false;
        await this.exec('DELETE FROM user_profiles WHERE uuid = ?', [String(rows[0].uuid)]);
        return true;
      }
      return false;
    });
  }

  async saveSessionDigest(input: {
    group_id: string;
    session_id: string;
    title: string;
    summary: string;
    transcript_excerpt?: string;
    key_decisions?: string[];
    skills_used?: string[];
  }): Promise<{ session: SessionDigest; created: boolean }> {
    return this.withLearningTables(async () => {
      const groupId = input.group_id.trim().slice(0, 128) || 'main';
      const sessionId = input.session_id.trim().slice(0, 128);
      const title = input.title.trim().slice(0, 191);
      const summary = input.summary.trim();
      const excerpt = (input.transcript_excerpt ?? '').trim();
      const keyDecisions = sanitizeStringList(input.key_decisions);
      const skillsUsed = sanitizeStringList(input.skills_used).map(normalizeSkillSlug);
      const now = new Date();

      const rows = await this.queryRows(
        'SELECT * FROM session_digests WHERE group_id = ? AND session_id = ? LIMIT 1',
        [groupId, sessionId],
      );

      if (rows[0]) {
        const existing = mapSessionDigestRow(rows[0]);
        await this.exec(
          `UPDATE session_digests
           SET title = ?, summary = ?, transcript_excerpt = ?, key_decisions_json = ?,
               skills_used_json = ?, updated_at = ?
           WHERE uuid = ?`,
          [
            title,
            summary,
            excerpt,
            JSON.stringify(keyDecisions),
            JSON.stringify(skillsUsed),
            toMySqlDateTime(now),
            existing.uuid,
          ],
        );
        return {
          created: false,
          session: {
            ...existing,
            title,
            summary,
            transcript_excerpt: excerpt,
            key_decisions: keyDecisions,
            skills_used: skillsUsed,
            updated_at: now,
          },
        };
      }

      const uuid = crypto.randomUUID();
      await this.exec(
        `INSERT INTO session_digests (
          uuid, group_id, session_id, title, summary, transcript_excerpt,
          key_decisions_json, skills_used_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          uuid,
          groupId,
          sessionId,
          title,
          summary,
          excerpt,
          JSON.stringify(keyDecisions),
          JSON.stringify(skillsUsed),
          toMySqlDateTime(now),
          toMySqlDateTime(now),
        ],
      );

      return {
        created: true,
        session: {
          uuid,
          group_id: groupId,
          session_id: sessionId,
          title,
          summary,
          transcript_excerpt: excerpt,
          key_decisions: keyDecisions,
          skills_used: skillsUsed,
          created_at: now,
          updated_at: now,
        },
      };
    });
  }

  async restoreSessionDigestSnapshot(session: SessionDigest): Promise<void> {
    return this.withLearningTables(async () => {
      const groupId = session.group_id.trim().slice(0, 128) || 'main';
      const sessionId = session.session_id.trim().slice(0, 128);
      const title = session.title.trim().slice(0, 191);
      const summary = session.summary.trim();
      const excerpt = (session.transcript_excerpt ?? '').trim();
      const keyDecisions = sanitizeStringList(session.key_decisions);
      const skillsUsed = sanitizeStringList(session.skills_used).map(normalizeSkillSlug);
      await this.exec(
        `INSERT INTO session_digests (
          uuid, group_id, session_id, title, summary, transcript_excerpt,
          key_decisions_json, skills_used_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          title = VALUES(title),
          summary = VALUES(summary),
          transcript_excerpt = VALUES(transcript_excerpt),
          key_decisions_json = VALUES(key_decisions_json),
          skills_used_json = VALUES(skills_used_json),
          updated_at = VALUES(updated_at)`,
        [
          session.uuid,
          groupId,
          sessionId,
          title,
          summary,
          excerpt,
          JSON.stringify(keyDecisions),
          JSON.stringify(skillsUsed),
          toMySqlDateTime(session.created_at),
          toMySqlDateTime(session.updated_at),
        ],
      );
    });
  }

  async listSessionDigests(groupIds?: string[] | null, limit = 30): Promise<SessionDigest[]> {
    return this.withLearningTables(async () => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (groupIds && groupIds.length > 0) {
        clauses.push(`group_id IN (${placeholders(groupIds.length)})`);
        params.push(...groupIds);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = await this.queryRows(
        `SELECT * FROM session_digests ${where} ORDER BY updated_at DESC LIMIT ?`,
        [...params, limit],
      );
      return rows.map(mapSessionDigestRow);
    });
  }

  async searchSessionDigests(
    query: string,
    groupIds?: string[] | null,
    limit = 10,
  ): Promise<SessionSearchHit[]> {
    return this.withLearningTables(async () => {
      const boolQuery = buildMySqlBooleanQuery(query);
      const likeTokens = extractSqlLikeTerms(query, 10);
      if (!boolQuery && likeTokens.length === 0) return [];

      const { clauses, params } = buildNodeGroupSql(groupIds, 's');
      const whereBase = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      let candidates: SessionDigest[] = [];

      if (boolQuery) {
        try {
          const ftClauses = [
            ...clauses,
            'MATCH(s.title, s.summary, s.transcript_excerpt) AGAINST (? IN BOOLEAN MODE)',
          ];
          const rows = await this.queryRows(
            `SELECT s.*, MATCH(s.title, s.summary, s.transcript_excerpt) AGAINST (? IN BOOLEAN MODE) AS ft_score
             FROM session_digests s
             WHERE ${ftClauses.join(' AND ')}
             ORDER BY ft_score DESC
             LIMIT ?`,
            [boolQuery, ...params, boolQuery, limit * 3],
          );
          candidates = rows.map(mapSessionDigestRow);
        } catch {
          // Fallback to LIKE below
        }
      }

      if (candidates.length < limit && likeTokens.length > 0) {
        const likeOr = likeTokens
          .map(() => '(s.title LIKE ? OR s.summary LIKE ? OR s.transcript_excerpt LIKE ?)')
          .join(' OR ');
        const likeParams: unknown[] = [];
        for (const t of likeTokens) {
          const pat = `%${escapeLikePattern(t)}%`;
          likeParams.push(pat, pat, pat);
        }
        const whereSql = whereBase ? `${whereBase} AND (${likeOr})` : `WHERE (${likeOr})`;
        const rows = await this.queryRows(
          `SELECT s.* FROM session_digests s ${whereSql} ORDER BY s.updated_at DESC LIMIT ?`,
          [...params, ...likeParams, limit * 4],
        );
        const seen = new Set(candidates.map((c) => c.uuid));
        for (const r of rows) {
          const s = mapSessionDigestRow(r);
          if (!seen.has(s.uuid)) {
            candidates.push(s);
            seen.add(s.uuid);
          }
        }
      }

      return candidates
        .map((session) => ({
          session,
          score: lexicalBm25Score(
            query,
            `${session.title} ${session.summary} ${session.key_decisions.join(' ')} ${session.transcript_excerpt}`,
          ),
        }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
    });
  }

  async deleteSessionDigest(uuid: string): Promise<boolean> {
    return this.withLearningTables(async () => {
      const rows = await this.queryRows('SELECT uuid FROM session_digests WHERE uuid = ? LIMIT 1', [
        uuid,
      ]);
      if (!rows[0]) return false;
      await this.exec('DELETE FROM session_digests WHERE uuid = ?', [uuid]);
      return true;
    });
  }

  // -------------------------------------------------------------------------
  // Engineering Compounding: Pitfalls & Architecture Design Blueprints (ADRs)
  // -------------------------------------------------------------------------

  async upsertPitfall(input: {
    group_id: string;
    slug: string;
    title: string;
    severity?: PitfallSeverity;
    symptom: string;
    root_cause: string;
    anti_pattern: string;
    correct_pattern: string;
    verify_command?: string;
    tags?: string[];
    status?: PitfallStatus;
    embedding?: number[] | null;
  }): Promise<{ pitfall: PitfallRecord; created: boolean }> {
    return this.withLearningTables(async () => {
      const groupId = input.group_id.trim().slice(0, 128) || 'main';
      const slug = normalizeSkillSlug(input.slug);
      const title = input.title.trim().slice(0, 191);
      const severity: PitfallSeverity =
        input.severity === 'critical' || input.severity === 'high' || input.severity === 'medium'
          ? input.severity
          : 'high';
      const symptom = input.symptom.trim();
      const rootCause = input.root_cause.trim();
      const antiPattern = input.anti_pattern.trim();
      const correctPattern = input.correct_pattern.trim();
      const verifyCommand = (input.verify_command ?? '').trim().slice(0, 191);
      const tags = sanitizeStringList(input.tags);
      const status: PitfallStatus = input.status === 'resolved' ? 'resolved' : 'active';
      const now = new Date();

      const existingRows = await this.queryRows(
        'SELECT * FROM pitfall_records WHERE group_id = ? AND slug = ? LIMIT 1',
        [groupId, slug],
      );

      if (existingRows[0]) {
        const existing = mapPitfallRow(existingRows[0], true);
        const nextHitCount = existing.hit_count + 1;
        const nextEmbedding = input.embedding !== undefined ? input.embedding : existing.embedding;
        const blob = encodeVectorBlob(nextEmbedding);

        await this.exec(
          `UPDATE pitfall_records
           SET title = ?, severity = ?, symptom = ?, root_cause = ?, anti_pattern = ?,
               correct_pattern = ?, verify_command = ?, tags_json = ?, status = ?,
               hit_count = ?, embedding = ?, embedding_dim = ?, updated_at = ?
           WHERE uuid = ?`,
          [
            title,
            severity,
            symptom,
            rootCause,
            antiPattern,
            correctPattern,
            verifyCommand,
            JSON.stringify(tags),
            status,
            nextHitCount,
            blob ? Buffer.from(blob) : null,
            nextEmbedding ? nextEmbedding.length : 0,
            toMySqlDateTime(now),
            existing.uuid,
          ],
        );

        return {
          created: false,
          pitfall: {
            ...existing,
            title,
            severity,
            symptom,
            root_cause: rootCause,
            anti_pattern: antiPattern,
            correct_pattern: correctPattern,
            verify_command: verifyCommand,
            tags,
            status,
            hit_count: nextHitCount,
            embedding: null,
            updated_at: now,
          },
        };
      }

      const uuid = crypto.randomUUID();
      const embedding = input.embedding ?? null;
      const blob = encodeVectorBlob(embedding);

      await this.exec(
        `INSERT INTO pitfall_records (
          uuid, group_id, slug, title, severity, symptom, root_cause, anti_pattern,
          correct_pattern, verify_command, tags_json, status, hit_count,
          embedding, embedding_dim, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        [
          uuid,
          groupId,
          slug,
          title,
          severity,
          symptom,
          rootCause,
          antiPattern,
          correctPattern,
          verifyCommand,
          JSON.stringify(tags),
          status,
          blob ? Buffer.from(blob) : null,
          embedding ? embedding.length : 0,
          toMySqlDateTime(now),
          toMySqlDateTime(now),
        ],
      );

      return {
        created: true,
        pitfall: {
          uuid,
          group_id: groupId,
          slug,
          title,
          severity,
          symptom,
          root_cause: rootCause,
          anti_pattern: antiPattern,
          correct_pattern: correctPattern,
          verify_command: verifyCommand,
          tags,
          status,
          hit_count: 1,
          embedding: null,
          created_at: now,
          updated_at: now,
        },
      };
    });
  }

  async restorePitfallSnapshot(pitfall: PitfallRecord): Promise<void> {
    return this.withLearningTables(async () => {
      const groupId = pitfall.group_id.trim().slice(0, 128) || 'main';
      const slug = normalizeSkillSlug(pitfall.slug);
      const title = pitfall.title.trim().slice(0, 191);
      const severity: PitfallSeverity =
        pitfall.severity === 'critical' || pitfall.severity === 'medium'
          ? pitfall.severity
          : 'high';
      const status: PitfallStatus = pitfall.status === 'resolved' ? 'resolved' : 'active';
      const blob = encodeVectorBlob(pitfall.embedding);
      const dim = pitfall.embedding ? pitfall.embedding.length : 0;
      await this.exec(
        `INSERT INTO pitfall_records (
          uuid, group_id, slug, title, severity, symptom, root_cause, anti_pattern,
          correct_pattern, verify_command, tags_json, hit_count, status, embedding, embedding_dim,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          embedding = IF(VALUES(embedding) IS NOT NULL, VALUES(embedding), IF(title <> VALUES(title) OR symptom <> VALUES(symptom), NULL, embedding)),
          embedding_dim = IF(VALUES(embedding_dim) > 0, VALUES(embedding_dim), IF(title <> VALUES(title) OR symptom <> VALUES(symptom), 0, embedding_dim)),
          title = VALUES(title),
          severity = VALUES(severity),
          symptom = VALUES(symptom),
          root_cause = VALUES(root_cause),
          anti_pattern = VALUES(anti_pattern),
          correct_pattern = VALUES(correct_pattern),
          verify_command = VALUES(verify_command),
          tags_json = VALUES(tags_json),
          hit_count = VALUES(hit_count),
          status = VALUES(status),
          updated_at = VALUES(updated_at)`,
        [
          pitfall.uuid,
          groupId,
          slug,
          title,
          severity,
          pitfall.symptom.trim(),
          pitfall.root_cause.trim(),
          pitfall.anti_pattern.trim(),
          pitfall.correct_pattern.trim(),
          (pitfall.verify_command ?? '').trim().slice(0, 191),
          JSON.stringify(sanitizeStringList(pitfall.tags)),
          Math.max(1, Math.floor(pitfall.hit_count || 1)),
          status,
          blob ? Buffer.from(blob) : null,
          dim,
          toMySqlDateTime(pitfall.created_at),
          toMySqlDateTime(pitfall.updated_at),
        ],
      );
    });
  }

  async listPitfalls(
    groupIds?: string[] | null,
    status: PitfallStatus | 'all' = 'active',
    limit = 100,
  ): Promise<PitfallRecord[]> {
    return this.withLearningTables(async () => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (groupIds && groupIds.length > 0) {
        clauses.push(`group_id IN (${placeholders(groupIds.length)})`);
        params.push(...groupIds);
      }
      if (status !== 'all') {
        clauses.push('status = ?');
        params.push(status);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = await this.queryRows(
        `SELECT uuid, group_id, slug, title, severity, symptom, root_cause, anti_pattern,
                correct_pattern, verify_command, tags_json, status, hit_count, created_at, updated_at
         FROM pitfall_records ${where}
         ORDER BY FIELD(severity, 'critical', 'high', 'medium') ASC, hit_count DESC, updated_at DESC
         LIMIT ?`,
        [...params, limit],
      );
      return rows.map((r) => mapPitfallRow(r, false));
    });
  }

  async searchPitfalls(
    query: string,
    options?: {
      groupIds?: string[] | null;
      tags?: string[] | null;
      queryVector?: number[] | null;
      includeResolved?: boolean;
      limit?: number;
    },
  ): Promise<PitfallSearchHit[]> {
    return this.withLearningTables(async () => {
      const limit = Math.min(Math.max(options?.limit ?? 10, 1), 50);
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (options?.groupIds && options.groupIds.length > 0) {
        clauses.push(`group_id IN (${placeholders(options.groupIds.length)})`);
        params.push(...options.groupIds);
      }
      if (!options?.includeResolved) {
        clauses.push("status = 'active'");
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const requiredTags = sanitizeStringList(options?.tags).map((t) => t.toLowerCase());
      const trimmedQuery = query.trim();
      const queryNorm =
        options?.queryVector && options.queryVector.length > 0
          ? normalizeL2(options.queryVector)
          : null;
      const pitfallCols = queryNorm
        ? 'uuid, group_id, slug, title, severity, symptom, root_cause, anti_pattern, correct_pattern, verify_command, tags_json, status, hit_count, embedding, created_at, updated_at'
        : 'uuid, group_id, slug, title, severity, symptom, root_cause, anti_pattern, correct_pattern, verify_command, tags_json, status, hit_count, created_at, updated_at';
      const rows = await this.queryRows(
        `SELECT ${pitfallCols} FROM pitfall_records ${where} ORDER BY hit_count DESC, updated_at DESC LIMIT 500`,
        params,
      );

      const hits: PitfallSearchHit[] = [];
      for (const row of rows) {
        const pitfall = mapPitfallRow(row, false);
        if (requiredTags.length > 0) {
          const tagSet = new Set(pitfall.tags.map((t) => t.toLowerCase()));
          if (!requiredTags.some((t) => tagSet.has(t))) continue;
        }
        const priorityBoost =
          PITFALL_SEVERITY_WEIGHT[pitfall.severity] * 0.25 + Math.min(pitfall.hit_count, 5) * 0.1;

        if (!trimmedQuery) {
          hits.push({ pitfall, score: 1 + priorityBoost });
          continue;
        }

        const lexScore = lexicalBm25Score(trimmedQuery, buildPitfallSearchDocument(pitfall));
        let vecScore = 0;
        if (queryNorm) {
          const blobVec = decodeVectorBlob(row.embedding as Buffer | null);
          if (blobVec && blobVec.length === queryNorm.length) {
            vecScore = Math.max(0, dotProductNormalized(queryNorm, blobVec));
          }
        }
        const rawRelevance = lexScore + vecScore * 4.0;
        if (rawRelevance > 0.25) {
          hits.push({ pitfall, score: rawRelevance + priorityBoost });
        }
      }

      hits.sort(
        (a, b) =>
          b.score - a.score ||
          PITFALL_SEVERITY_WEIGHT[b.pitfall.severity] - PITFALL_SEVERITY_WEIGHT[a.pitfall.severity] ||
          b.pitfall.hit_count - a.pitfall.hit_count,
      );
      return hits.slice(0, limit);
    });
  }

  async deletePitfall(uuid: string): Promise<boolean> {
    return this.withLearningTables(async () => {
      const rows = await this.queryRows('SELECT uuid FROM pitfall_records WHERE uuid = ? LIMIT 1', [
        uuid,
      ]);
      if (!rows[0]) return false;
      await this.exec('DELETE FROM pitfall_records WHERE uuid = ?', [uuid]);
      return true;
    });
  }

  async upsertDesignBlueprint(input: {
    group_id: string;
    slug: string;
    title: string;
    context: string;
    options_considered?: string;
    decision: string;
    guardrails?: string;
    tags?: string[];
    status?: BlueprintStatus;
    superseded_by?: string;
    embedding?: number[] | null;
  }): Promise<{ blueprint: DesignBlueprint; created: boolean }> {
    return this.withLearningTables(async () => {
      const groupId = input.group_id.trim().slice(0, 128) || 'main';
      const slug = normalizeSkillSlug(input.slug);
      const title = input.title.trim().slice(0, 191);
      const context = input.context.trim();
      const optionsConsidered = (input.options_considered ?? '').trim();
      const decision = input.decision.trim();
      const guardrails = (input.guardrails ?? '').trim();
      const tags = sanitizeStringList(input.tags);
      const status: BlueprintStatus =
        input.status === 'superseded' || input.status === 'draft' ? input.status : 'active';
      const supersededBy = input.superseded_by?.trim()
        ? normalizeSkillSlug(input.superseded_by)
        : '';
      const now = new Date();

      const existingRows = await this.queryRows(
        'SELECT * FROM design_blueprints WHERE group_id = ? AND slug = ? LIMIT 1',
        [groupId, slug],
      );

      if (existingRows[0]) {
        const existing = mapBlueprintRow(existingRows[0], true);
        const nextVersion = existing.version + 1;
        const nextEmbedding = input.embedding !== undefined ? input.embedding : existing.embedding;
        const blob = encodeVectorBlob(nextEmbedding);

        await this.exec(
          `UPDATE design_blueprints
           SET title = ?, context = ?, options_considered = ?, decision = ?, guardrails = ?,
               tags_json = ?, status = ?, superseded_by = ?, version = ?,
               embedding = ?, embedding_dim = ?, updated_at = ?
           WHERE uuid = ?`,
          [
            title,
            context,
            optionsConsidered,
            decision,
            guardrails,
            JSON.stringify(tags),
            status,
            supersededBy,
            nextVersion,
            blob ? Buffer.from(blob) : null,
            nextEmbedding ? nextEmbedding.length : 0,
            toMySqlDateTime(now),
            existing.uuid,
          ],
        );

        return {
          created: false,
          blueprint: {
            ...existing,
            title,
            context,
            options_considered: optionsConsidered,
            decision,
            guardrails,
            tags,
            status,
            superseded_by: supersededBy,
            version: nextVersion,
            embedding: null,
            updated_at: now,
          },
        };
      }

      const uuid = crypto.randomUUID();
      const embedding = input.embedding ?? null;
      const blob = encodeVectorBlob(embedding);

      await this.exec(
        `INSERT INTO design_blueprints (
          uuid, group_id, slug, title, context, options_considered, decision, guardrails,
          tags_json, status, superseded_by, version, embedding, embedding_dim, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        [
          uuid,
          groupId,
          slug,
          title,
          context,
          optionsConsidered,
          decision,
          guardrails,
          JSON.stringify(tags),
          status,
          supersededBy,
          blob ? Buffer.from(blob) : null,
          embedding ? embedding.length : 0,
          toMySqlDateTime(now),
          toMySqlDateTime(now),
        ],
      );

      return {
        created: true,
        blueprint: {
          uuid,
          group_id: groupId,
          slug,
          title,
          context,
          options_considered: optionsConsidered,
          decision,
          guardrails,
          tags,
          status,
          superseded_by: supersededBy,
          version: 1,
          embedding: null,
          created_at: now,
          updated_at: now,
        },
      };
    });
  }

  async restoreDesignBlueprintSnapshot(blueprint: DesignBlueprint): Promise<void> {
    return this.withLearningTables(async () => {
      const groupId = blueprint.group_id.trim().slice(0, 128) || 'main';
      const slug = normalizeSkillSlug(blueprint.slug);
      const title = blueprint.title.trim().slice(0, 191);
      const status: BlueprintStatus =
        blueprint.status === 'superseded' || blueprint.status === 'draft'
          ? blueprint.status
          : 'active';
      const supersededBy = blueprint.superseded_by?.trim()
        ? normalizeSkillSlug(blueprint.superseded_by)
        : '';
      const blob = encodeVectorBlob(blueprint.embedding);
      const dim = blueprint.embedding ? blueprint.embedding.length : 0;
      await this.exec(
        `INSERT INTO design_blueprints (
          uuid, group_id, slug, title, context, options_considered, decision, guardrails,
          tags_json, status, superseded_by, version, embedding, embedding_dim, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          embedding = IF(VALUES(embedding) IS NOT NULL, VALUES(embedding), IF(title <> VALUES(title) OR decision <> VALUES(decision), NULL, embedding)),
          embedding_dim = IF(VALUES(embedding_dim) > 0, VALUES(embedding_dim), IF(title <> VALUES(title) OR decision <> VALUES(decision), 0, embedding_dim)),
          title = VALUES(title),
          context = VALUES(context),
          options_considered = VALUES(options_considered),
          decision = VALUES(decision),
          guardrails = VALUES(guardrails),
          tags_json = VALUES(tags_json),
          status = VALUES(status),
          superseded_by = VALUES(superseded_by),
          version = VALUES(version),
          updated_at = VALUES(updated_at)`,
        [
          blueprint.uuid,
          groupId,
          slug,
          title,
          blueprint.context.trim(),
          (blueprint.options_considered ?? '').trim(),
          blueprint.decision.trim(),
          (blueprint.guardrails ?? '').trim(),
          JSON.stringify(sanitizeStringList(blueprint.tags)),
          status,
          supersededBy,
          Math.max(1, Math.floor(blueprint.version || 1)),
          blob ? Buffer.from(blob) : null,
          dim,
          toMySqlDateTime(blueprint.created_at),
          toMySqlDateTime(blueprint.updated_at),
        ],
      );
    });
  }

  async listDesignBlueprints(
    groupIds?: string[] | null,
    status: BlueprintStatus | 'all' = 'active',
    limit = 100,
  ): Promise<DesignBlueprint[]> {
    return this.withLearningTables(async () => {
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (groupIds && groupIds.length > 0) {
        clauses.push(`group_id IN (${placeholders(groupIds.length)})`);
        params.push(...groupIds);
      }
      if (status !== 'all') {
        clauses.push('status = ?');
        params.push(status);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = await this.queryRows(
        `SELECT uuid, group_id, slug, title, context, options_considered, decision, guardrails,
                tags_json, status, superseded_by, version, created_at, updated_at
         FROM design_blueprints ${where}
         ORDER BY updated_at DESC LIMIT ?`,
        [...params, limit],
      );
      return rows.map((r) => mapBlueprintRow(r, false));
    });
  }

  async searchDesignBlueprints(
    query: string,
    options?: {
      groupIds?: string[] | null;
      tags?: string[] | null;
      queryVector?: number[] | null;
      includeSuperseded?: boolean;
      limit?: number;
    },
  ): Promise<BlueprintSearchHit[]> {
    return this.withLearningTables(async () => {
      const limit = Math.min(Math.max(options?.limit ?? 10, 1), 50);
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (options?.groupIds && options.groupIds.length > 0) {
        clauses.push(`group_id IN (${placeholders(options.groupIds.length)})`);
        params.push(...options.groupIds);
      }
      if (!options?.includeSuperseded) {
        clauses.push("status = 'active'");
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const requiredTags = sanitizeStringList(options?.tags).map((t) => t.toLowerCase());
      const trimmedQuery = query.trim();
      const queryNorm =
        options?.queryVector && options.queryVector.length > 0
          ? normalizeL2(options.queryVector)
          : null;
      const blueprintCols = queryNorm
        ? 'uuid, group_id, slug, title, context, options_considered, decision, guardrails, tags_json, status, superseded_by, version, embedding, created_at, updated_at'
        : 'uuid, group_id, slug, title, context, options_considered, decision, guardrails, tags_json, status, superseded_by, version, created_at, updated_at';
      const rows = await this.queryRows(
        `SELECT ${blueprintCols} FROM design_blueprints ${where} ORDER BY updated_at DESC LIMIT 500`,
        params,
      );

      const hits: BlueprintSearchHit[] = [];
      for (const row of rows) {
        const blueprint = mapBlueprintRow(row, false);
        if (requiredTags.length > 0) {
          const tagSet = new Set(blueprint.tags.map((t) => t.toLowerCase()));
          if (!requiredTags.some((t) => tagSet.has(t))) continue;
        }
        if (!trimmedQuery) {
          hits.push({ blueprint, score: 1 });
          continue;
        }
        const lexScore = lexicalBm25Score(trimmedQuery, buildBlueprintSearchDocument(blueprint));
        let vecScore = 0;
        if (queryNorm) {
          const blobVec = decodeVectorBlob(row.embedding as Buffer | null);
          if (blobVec && blobVec.length === queryNorm.length) {
            vecScore = Math.max(0, dotProductNormalized(queryNorm, blobVec));
          }
        }
        const combined = lexScore + vecScore * 4.0;
        if (combined > 0.25) {
          hits.push({ blueprint, score: combined });
        }
      }

      hits.sort(
        (a, b) => b.score - a.score || b.blueprint.updated_at.getTime() - a.blueprint.updated_at.getTime(),
      );
      return hits.slice(0, limit);
    });
  }

  async deleteDesignBlueprint(uuid: string): Promise<boolean> {
    return this.withLearningTables(async () => {
      const rows = await this.queryRows('SELECT uuid FROM design_blueprints WHERE uuid = ? LIMIT 1', [
        uuid,
      ]);
      if (!rows[0]) return false;
      await this.exec('DELETE FROM design_blueprints WHERE uuid = ?', [uuid]);
      return true;
    });
  }

  async scanVectorsNeedingRefresh(
    expectedDim: number,
    groupIds?: string[] | null,
    limit = 50,
  ): Promise<VectorRefreshScanResult> {
    const specs: Array<{
      kind: VectorTargetKind;
      table: string;
      col: string;
      nonEmptyClause: string;
      learning: boolean;
      toText: (row: RowDataPacket) => string;
    }> = [
      {
        kind: 'entity',
        table: 'entity_nodes',
        col: 'name_embedding',
        nonEmptyClause: "TRIM(name) <> ''",
        learning: false,
        toText: (r) => String(r.name ?? ''),
      },
      {
        kind: 'edge',
        table: 'entity_edges',
        col: 'fact_embedding',
        nonEmptyClause: "TRIM(fact) <> ''",
        learning: false,
        toText: (r) => String(r.fact ?? ''),
      },
      {
        kind: 'community',
        table: 'community_nodes',
        col: 'name_embedding',
        nonEmptyClause: "TRIM(name) <> ''",
        learning: false,
        toText: (r) => String(r.name ?? ''),
      },
      {
        kind: 'skill',
        table: 'agent_skills',
        col: 'embedding',
        nonEmptyClause: "(TRIM(slug) <> '' OR TRIM(name) <> '')",
        learning: true,
        toText: (r) => buildSkillSearchDocument(mapSkillRow(r, false)),
      },
      {
        kind: 'pitfall',
        table: 'pitfall_records',
        col: 'embedding',
        nonEmptyClause: "(TRIM(slug) <> '' OR TRIM(title) <> '')",
        learning: true,
        toText: (r) => buildPitfallSearchDocument(mapPitfallRow(r, false)),
      },
      {
        kind: 'blueprint',
        table: 'design_blueprints',
        col: 'embedding',
        nonEmptyClause: "(TRIM(slug) <> '' OR TRIM(title) <> '')",
        learning: true,
        toText: (r) => buildBlueprintSearchDocument(mapBlueprintRow(r, false)),
      },
    ];

    const hasGroups = Boolean(groupIds && groupIds.length > 0);
    const groupClause = hasGroups ? `group_id IN (${placeholders(groupIds!.length)})` : '';
    const groupParams = hasGroups ? [...groupIds!] : [];
    const safeLimit = Math.max(0, limit);

    let mismatched_count = 0;
    let missing_count = 0;
    const candidates: VectorRefreshCandidate[] = [];

    for (const spec of specs) {
      const runForSpec = async () => {
        const countWhere = groupClause
          ? `WHERE ${spec.nonEmptyClause} AND ${groupClause}`
          : `WHERE ${spec.nonEmptyClause}`;
        const countRows = await this.queryRows(
          `SELECT
             SUM(CASE WHEN ${spec.col} IS NULL OR embedding_dim = 0 THEN 1 ELSE 0 END) AS missing_cnt,
             SUM(CASE WHEN ${spec.col} IS NOT NULL AND embedding_dim > 0 AND embedding_dim <> ? THEN 1 ELSE 0 END) AS mismatch_cnt
           FROM ${spec.table} ${countWhere}`,
          [expectedDim, ...groupParams],
        );
        missing_count += Number(countRows[0]?.missing_cnt ?? 0);
        mismatched_count += Number(countRows[0]?.mismatch_cnt ?? 0);

        const remaining = safeLimit - candidates.length;
        if (remaining <= 0) return;

        const filterClauses = [
          spec.nonEmptyClause,
          `(${spec.col} IS NULL OR embedding_dim = 0 OR embedding_dim <> ?)`,
        ];
        const filterParams: unknown[] = [expectedDim];
        if (groupClause) {
          filterClauses.push(groupClause);
          filterParams.push(...groupParams);
        }
        const rows = await this.queryRows(
          `SELECT * FROM ${spec.table} WHERE ${filterClauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`,
          [...filterParams, remaining],
        );
        for (const r of rows) {
          const text = spec.toText(r).trim();
          if (!text) continue;
          candidates.push({
            kind: spec.kind,
            uuid: String(r.uuid),
            group_id: String(r.group_id),
            text,
            current_dim: Number(r.embedding_dim ?? 0),
          });
        }
      };

      if (spec.learning) {
        await this.withLearningTables(runForSpec);
      } else {
        await runForSpec();
      }
    }

    return {
      expected_dim: expectedDim,
      mismatched_count,
      missing_count,
      candidates,
    };
  }

  async updateTargetEmbedding(kind: VectorTargetKind, uuid: string, embedding: number[]): Promise<void> {
    const tableMap: Record<VectorTargetKind, { table: string; col: string; learning: boolean }> = {
      entity: { table: 'entity_nodes', col: 'name_embedding', learning: false },
      edge: { table: 'entity_edges', col: 'fact_embedding', learning: false },
      community: { table: 'community_nodes', col: 'name_embedding', learning: false },
      skill: { table: 'agent_skills', col: 'embedding', learning: true },
      pitfall: { table: 'pitfall_records', col: 'embedding', learning: true },
      blueprint: { table: 'design_blueprints', col: 'embedding', learning: true },
    };
    const spec = tableMap[kind];
    const blob = encodeVectorBlob(embedding);
    const dim = embedding.length;

    if (spec.learning) {
      await this.withLearningTables(() =>
        this.exec(
          `UPDATE ${spec.table} SET ${spec.col} = ?, embedding_dim = ?, updated_at = ? WHERE uuid = ?`,
          [blob, dim, toMySqlDateTime(new Date()), uuid],
        ),
      );
    } else {
      await this.exec(
        `UPDATE ${spec.table} SET ${spec.col} = ?, embedding_dim = ? WHERE uuid = ?`,
        [blob, dim, uuid],
      );
    }
  }

  async resolveLearningRecordUuid(
    kind: LearningRecordKind,
    opts: {
      uuid?: string | null;
      groupId?: string | null;
      identifier?: string | null;
    },
  ): Promise<{ uuid: string; group_id: string } | null> {
    return this.withLearningTables(async () => {
      const tableConfig: Record<LearningRecordKind, { table: string; idCol: string; normalize: boolean }> = {
        skill: { table: 'agent_skills', idCol: 'slug', normalize: true },
        pitfall: { table: 'pitfall_records', idCol: 'slug', normalize: true },
        blueprint: { table: 'design_blueprints', idCol: 'slug', normalize: true },
        session_digest: { table: 'session_digests', idCol: 'session_id', normalize: false },
      };
      const spec = tableConfig[kind];
      const uuid = opts.uuid?.trim() || '';
      const groupId = opts.groupId?.trim() || '';
      const rawId = opts.identifier?.trim() || '';

      if (uuid) {
        const rows = await this.queryRows(
          `SELECT uuid, group_id FROM ${spec.table} WHERE uuid = ? LIMIT 1`,
          [uuid],
        );
        const hit = rows[0];
        if (!hit) return null;
        const foundGroup = String(hit.group_id);
        if (groupId && foundGroup !== groupId) return null;
        return { uuid: String(hit.uuid), group_id: foundGroup };
      }

      if (!rawId) return null;
      const lookupVal = spec.normalize ? normalizeSkillSlug(rawId) : rawId;
      if (groupId) {
        const rows = await this.queryRows(
          `SELECT uuid, group_id FROM ${spec.table} WHERE ${spec.idCol} = ? AND group_id = ? LIMIT 1`,
          [lookupVal, groupId],
        );
        if (!rows[0]) return null;
        return { uuid: String(rows[0].uuid), group_id: String(rows[0].group_id) };
      }

      const rows = await this.queryRows(
        `SELECT uuid, group_id FROM ${spec.table} WHERE ${spec.idCol} = ? ORDER BY updated_at DESC LIMIT 2`,
        [lookupVal],
      );
      if (rows.length === 0) return null;
      if (rows.length > 1) {
        throw new Error(
          `Multiple ${kind} records share identifier '${lookupVal}'; provide group_id to disambiguate`,
        );
      }
      return { uuid: String(rows[0]!.uuid), group_id: String(rows[0]!.group_id) };
    });
  }

  async getLearningStats(
    groupIds?: string[] | null,
    options?: { autoCreateTables?: boolean },
  ): Promise<LearningStats> {
    const run = async (): Promise<LearningStats> => {
      const hasGroups = Boolean(groupIds && groupIds.length > 0);
      const groupClause = hasGroups ? `group_id IN (${placeholders(groupIds!.length)})` : '';
      const groupParams = hasGroups ? [...groupIds!] : [];
      const whereAll = groupClause ? `WHERE ${groupClause}` : '';
      const whereActive = groupClause
        ? `WHERE ${groupClause} AND status = 'active'`
        : `WHERE status = 'active'`;
      const aggParams = hasGroups
        ? [
            ...groupParams,
            ...groupParams,
            ...groupParams,
            ...groupParams,
            ...groupParams,
            ...groupParams,
            ...groupParams,
          ]
        : [];

      // Collapse 5 table COUNT(*) queries into 1 scalar-subquery roundtrip and fetch only 8 lightweight
      // scalar columns for low-success skills (never pulling LONGTEXT content/history_json or MEDIUMBLOB embedding).
      const [aggRows, attentionRows] = await Promise.all([
        this.queryRows(
          `SELECT
             (SELECT COUNT(*) FROM agent_skills ${whereAll}) AS total_skills,
             (SELECT COUNT(*) FROM agent_skills ${whereActive}) AS active_skills,
             (SELECT COUNT(*) FROM user_profiles ${whereAll}) AS profile_traits,
             (SELECT COUNT(*) FROM session_digests ${whereAll}) AS session_digests,
             (SELECT COUNT(*) FROM pitfall_records ${whereActive}) AS active_pitfalls,
             (SELECT COUNT(*) FROM pitfall_records ${whereActive} AND severity = 'critical') AS critical_pitfalls,
             (SELECT COUNT(*) FROM design_blueprints ${whereActive}) AS active_blueprints`,
          aggParams,
        ),
        this.queryRows(
          `SELECT uuid, group_id, slug, name, version, use_count, success_count, failure_count
           FROM agent_skills ${whereActive}
             AND (failure_count >= 2 OR (use_count >= 2 AND (success_count + failure_count) > 0 AND success_count * 1000 <= 650 * (success_count + failure_count)))
           ORDER BY failure_count DESC, updated_at DESC LIMIT 200`,
          groupParams,
        ),
      ]);

      const agg = aggRows[0];
      const needsAttention = attentionRows
        .map((r) => ({
          uuid: String(r.uuid),
          group_id: String(r.group_id),
          slug: String(r.slug),
          name: String(r.name),
          version: Number(r.version ?? 1),
          use_count: Number(r.use_count ?? 0),
          success_count: Number(r.success_count ?? 0),
          failure_count: Number(r.failure_count ?? 0),
          status: 'active' as SkillStatus,
        }))
        .filter((s) => skillNeedsAttention(s))
        .map((s) => ({
          uuid: s.uuid,
          group_id: s.group_id,
          slug: s.slug,
          name: s.name,
          version: s.version,
          use_count: s.use_count,
          failure_count: s.failure_count,
          success_rate: computeSkillSuccessRate(s) ?? 0,
        }));

      return {
        total_skills: Number(agg?.total_skills ?? 0),
        active_skills: Number(agg?.active_skills ?? 0),
        profile_traits: Number(agg?.profile_traits ?? 0),
        session_digests: Number(agg?.session_digests ?? 0),
        active_pitfalls: Number(agg?.active_pitfalls ?? 0),
        critical_pitfalls: Number(agg?.critical_pitfalls ?? 0),
        active_blueprints: Number(agg?.active_blueprints ?? 0),
        skills_needing_attention: needsAttention,
      };
    };
    if (options?.autoCreateTables === false) {
      return run();
    }
    return this.withLearningTables(run);
  }

  async getMemoryHealthReport(
    groupIds?: string[] | null,
    staleDays = 90,
  ): Promise<MemoryHealthReport> {
    const safeStaleDays = Math.min(Math.max(Math.round(staleDays || 90), 1), 3650);
    const cutoffStr = toMySqlDateTime(new Date(Date.now() - safeStaleDays * 86400 * 1000))!;
    const hasGroups = Boolean(groupIds && groupIds.length > 0);
    const resolvedGroups = hasGroups ? [...groupIds!] : await this.listGroupIds();
    const groupParams = hasGroups ? [...groupIds!] : [];
    const nodeGroupWhere = hasGroups ? `n.group_id IN (${placeholders(groupIds!.length)}) AND ` : '';
    const edgeGroupWhere = hasGroups ? `group_id IN (${placeholders(groupIds!.length)}) AND ` : '';
    const skillGroupWhere = hasGroups
      ? `WHERE group_id IN (${placeholders(groupIds!.length)}) AND status = 'active'`
      : `WHERE status = 'active'`;

    const [orphanRows, orphanCntRows, invalidEdgeRows, invalidEdgeCntRows] = await Promise.all([
      this.queryRows(
        `SELECT n.uuid, n.group_id, n.name, n.created_at
         FROM entity_nodes n
         WHERE ${nodeGroupWhere}
           NOT EXISTS (SELECT 1 FROM entity_edges e1 WHERE e1.group_id = n.group_id AND e1.source_node_uuid = n.uuid)
           AND NOT EXISTS (SELECT 1 FROM entity_edges e2 WHERE e2.group_id = n.group_id AND e2.target_node_uuid = n.uuid)
           AND NOT EXISTS (SELECT 1 FROM episodic_edges ee WHERE ee.group_id = n.group_id AND ee.target_node_uuid = n.uuid)
         ORDER BY n.created_at DESC
         LIMIT 200`,
        groupParams,
      ),
      this.queryRows(
        `SELECT COUNT(*) AS cnt
         FROM entity_nodes n
         WHERE ${nodeGroupWhere}
           NOT EXISTS (SELECT 1 FROM entity_edges e1 WHERE e1.group_id = n.group_id AND e1.source_node_uuid = n.uuid)
           AND NOT EXISTS (SELECT 1 FROM entity_edges e2 WHERE e2.group_id = n.group_id AND e2.target_node_uuid = n.uuid)
           AND NOT EXISTS (SELECT 1 FROM episodic_edges ee WHERE ee.group_id = n.group_id AND ee.target_node_uuid = n.uuid)`,
        groupParams,
      ),
      this.queryRows(
        `SELECT uuid, group_id, name, fact, invalid_at, expired_at
         FROM entity_edges
         WHERE ${edgeGroupWhere}(invalid_at IS NOT NULL OR expired_at IS NOT NULL)
         ORDER BY created_at DESC
         LIMIT 200`,
        groupParams,
      ),
      this.queryRows(
        `SELECT COUNT(*) AS cnt
         FROM entity_edges
         WHERE ${edgeGroupWhere}(invalid_at IS NOT NULL OR expired_at IS NOT NULL)`,
        groupParams,
      ),
    ]);

    const lowSuccessClause =
      '(failure_count >= 2 OR (use_count >= 2 AND (success_count + failure_count) > 0 AND success_count * 1000 < 650 * (success_count + failure_count)))';

    const { lowSuccessSkills, lowSuccessTotal, staleSkills, staleTotal } = await this.withLearningTables(async () => {
      const [attentionRows, attentionCntRows, staleRows, staleCntRows] = await Promise.all([
        this.queryRows(
          `SELECT uuid, group_id, slug, name, version, use_count, success_count, failure_count, updated_at
           FROM agent_skills ${skillGroupWhere} AND ${lowSuccessClause}
           ORDER BY failure_count DESC, updated_at DESC LIMIT 200`,
          groupParams,
        ),
        this.queryRows(
          `SELECT COUNT(*) AS cnt
           FROM agent_skills ${skillGroupWhere} AND ${lowSuccessClause}`,
          groupParams,
        ),
        this.queryRows(
          `SELECT uuid, group_id, slug, name, version, use_count, last_used_at, updated_at
           FROM agent_skills ${skillGroupWhere}
             AND GREATEST(COALESCE(last_used_at, updated_at), updated_at) < ?
           ORDER BY GREATEST(COALESCE(last_used_at, updated_at), updated_at) ASC
           LIMIT 200`,
          [...groupParams, cutoffStr],
        ),
        this.queryRows(
          `SELECT COUNT(*) AS cnt
           FROM agent_skills ${skillGroupWhere}
             AND GREATEST(COALESCE(last_used_at, updated_at), updated_at) < ?`,
          [...groupParams, cutoffStr],
        ),
      ]);

      const lowSuccess = attentionRows.map((r) => {
        const useCount = Number(r.use_count ?? 0);
        const successCount = Number(r.success_count ?? 0);
        const failureCount = Number(r.failure_count ?? 0);
        return {
          uuid: String(r.uuid),
          group_id: String(r.group_id),
          slug: String(r.slug),
          name: String(r.name),
          version: Number(r.version ?? 1),
          use_count: useCount,
          failure_count: failureCount,
          success_rate:
            computeSkillSuccessRate({
              success_count: successCount,
              failure_count: failureCount,
            }) ?? 0,
        };
      });

      const stale = staleRows.map((r) => ({
        uuid: String(r.uuid),
        group_id: String(r.group_id),
        slug: String(r.slug),
        name: String(r.name),
        version: Number(r.version ?? 1),
        use_count: Number(r.use_count ?? 0),
        last_used_at: parseMySqlDate(r.last_used_at)?.toISOString() ?? null,
        updated_at: (parseMySqlDate(r.updated_at) ?? new Date(0)).toISOString(),
      }));

      return {
        lowSuccessSkills: lowSuccess,
        lowSuccessTotal: Number(attentionCntRows[0]?.cnt ?? lowSuccess.length),
        staleSkills: stale,
        staleTotal: Number(staleCntRows[0]?.cnt ?? stale.length),
      };
    });

    const orphanNodes = orphanRows.map((r) => ({
      uuid: String(r.uuid),
      group_id: String(r.group_id),
      name: String(r.name),
      created_at: (parseMySqlDate(r.created_at) ?? new Date(0)).toISOString(),
    }));
    const invalidatedEdges = invalidEdgeRows.map((r) => ({
      uuid: String(r.uuid),
      group_id: String(r.group_id),
      name: String(r.name),
      fact: String(r.fact ?? ''),
      invalid_at: parseMySqlDate(r.invalid_at)?.toISOString() ?? null,
      expired_at: parseMySqlDate(r.expired_at)?.toISOString() ?? null,
    }));

    return {
      group_ids: resolvedGroups,
      stale_days: safeStaleDays,
      orphan_nodes: orphanNodes,
      invalidated_edges: invalidatedEdges,
      low_success_skills: lowSuccessSkills,
      stale_skills: staleSkills,
      counts: {
        orphan_nodes: Number(orphanCntRows[0]?.cnt ?? orphanNodes.length),
        invalidated_edges: Number(invalidEdgeCntRows[0]?.cnt ?? invalidatedEdges.length),
        low_success_skills: lowSuccessTotal,
        stale_skills: staleTotal,
      },
    };
  }
}
