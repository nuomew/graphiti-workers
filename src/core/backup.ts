/**
 * Portable, secret-free JSON backup export & idempotent restore for Graphiti Workers.
 *
 * Design invariants:
 * - Never includes runtime credentials, API keys, DB URIs, or passcode hashes.
 * - Omits bulky binary embeddings so exports remain human-auditable & compact;
 *   call `/api/vectors/reindex` after restore to recompute embeddings cleanly.
 * - Strictly validates MySQL 5.7 index limits (group_id/slug <= 128, name/title <= 191)
 *   and SAFE_IDENTIFIER_PATTERN labels before mutating storage.
 */

import { z } from 'zod';
import type { GraphStorageDriver } from '../driver/interface.js';
import type {
  AgentSkill,
  CommunityEdge,
  CommunityNode,
  DesignBlueprint,
  EntityEdge,
  EntityNode,
  EpisodicEdge,
  EpisodicNode,
  HasEpisodeEdge,
  NextEpisodeEdge,
  OntologyConfig,
  PitfallRecord,
  SagaNode,
  SessionDigest,
  UserProfileTrait,
} from '../types/graph.js';
import { SAFE_IDENTIFIER_PATTERN, validateGroupIds, validateNodeLabels } from '../types/graph.js';

export const BACKUP_FORMAT_VERSION = 'graphiti-workers-backup/v1';

const IsoDateSchema = z.string().min(1).max(64);

const BackupEpisodeSchema = z.object({
  uuid: z.string().min(1).max(36),
  group_id: z.string().min(1).max(128),
  name: z.string().min(1).max(191),
  labels: z.array(z.string()).default([]),
  source: z.enum(['message', 'json', 'text', 'fact_triple']).default('text'),
  source_description: z.string().default(''),
  content: z.string(),
  valid_at: IsoDateSchema,
  created_at: IsoDateSchema,
  entity_edges: z.array(z.string()).default([]),
  episode_metadata: z.record(z.unknown()).nullable().optional(),
});

const BackupEntitySchema = z.object({
  uuid: z.string().min(1).max(36),
  group_id: z.string().min(1).max(128),
  name: z.string().min(1).max(191),
  labels: z.array(z.string()).default(['Entity']),
  summary: z.string().default(''),
  attributes: z.record(z.unknown()).default({}),
  created_at: IsoDateSchema,
});

const BackupEntityEdgeSchema = z.object({
  uuid: z.string().min(1).max(36),
  group_id: z.string().min(1).max(128),
  source_node_uuid: z.string().min(1).max(36),
  target_node_uuid: z.string().min(1).max(36),
  name: z.string().min(1).max(191),
  fact: z.string(),
  episodes: z.array(z.string()).default([]),
  attributes: z.record(z.unknown()).default({}),
  created_at: IsoDateSchema,
  valid_at: IsoDateSchema.nullable().optional(),
  invalid_at: IsoDateSchema.nullable().optional(),
  expired_at: IsoDateSchema.nullable().optional(),
  reference_time: IsoDateSchema.nullable().optional(),
});

const BackupLinkEdgeSchema = z.object({
  uuid: z.string().min(1).max(36),
  group_id: z.string().min(1).max(128),
  source_node_uuid: z.string().min(1).max(36),
  target_node_uuid: z.string().min(1).max(36),
  created_at: IsoDateSchema,
});

const BackupCommunitySchema = z.object({
  uuid: z.string().min(1).max(36),
  group_id: z.string().min(1).max(128),
  name: z.string().min(1).max(191),
  labels: z.array(z.string()).default(['Community']),
  summary: z.string().default(''),
  created_at: IsoDateSchema,
});

const BackupSagaSchema = z.object({
  uuid: z.string().min(1).max(36),
  group_id: z.string().min(1).max(128),
  name: z.string().min(1).max(191),
  labels: z.array(z.string()).default(['Saga']),
  summary: z.string().default(''),
  first_episode_uuid: z.string().max(36).nullable().optional(),
  last_episode_uuid: z.string().max(36).nullable().optional(),
  last_summarized_at: IsoDateSchema.nullable().optional(),
  last_summarized_episode_valid_at: IsoDateSchema.nullable().optional(),
  created_at: IsoDateSchema,
});

const BackupSkillSchema = z.object({
  uuid: z.string().min(1).max(36),
  group_id: z.string().min(1).max(128),
  slug: z.string().min(1).max(128),
  name: z.string().min(1).max(191),
  description: z.string(),
  triggers: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  content: z.string(),
  version: z.number().int().min(1).default(1),
  changelog: z.string().default(''),
  history: z
    .array(
      z.object({
        version: z.number().int().min(1),
        changelog: z.string().default(''),
        updated_at: z.string(),
        content: z.string(),
      }),
    )
    .default([]),
  status: z.enum(['active', 'deprecated']).default('active'),
  use_count: z.number().int().min(0).default(0),
  success_count: z.number().int().min(0).default(0),
  failure_count: z.number().int().min(0).default(0),
  last_used_at: IsoDateSchema.nullable().optional(),
  created_at: IsoDateSchema,
  updated_at: IsoDateSchema,
});

const BackupProfileSchema = z.object({
  uuid: z.string().min(1).max(36).optional(),
  group_id: z.string().min(1).max(128),
  category: z.enum(['preference', 'constraint', 'environment', 'workflow', 'persona', 'fact']),
  trait_key: z.string().min(1).max(128),
  trait_value: z.string().min(1),
  confidence: z.number().int().min(1).max(100).default(80),
  evidence_count: z.number().int().min(1).optional(),
  source_note: z.string().max(191).default(''),
  created_at: IsoDateSchema.optional(),
  updated_at: IsoDateSchema.optional(),
});

const BackupSessionSchema = z.object({
  uuid: z.string().min(1).max(36).optional(),
  group_id: z.string().min(1).max(128),
  session_id: z.string().min(1).max(128),
  title: z.string().min(1).max(191),
  summary: z.string().min(1),
  transcript_excerpt: z.string().default(''),
  key_decisions: z.array(z.string()).default([]),
  skills_used: z.array(z.string()).default([]),
  created_at: IsoDateSchema.optional(),
  updated_at: IsoDateSchema.optional(),
});

const BackupPitfallSchema = z.object({
  uuid: z.string().min(1).max(36).optional(),
  group_id: z.string().min(1).max(128),
  slug: z.string().min(1).max(128),
  title: z.string().min(1).max(191),
  severity: z.enum(['critical', 'high', 'medium']).default('high'),
  symptom: z.string().min(1),
  root_cause: z.string().default(''),
  anti_pattern: z.string().min(1),
  correct_pattern: z.string().min(1),
  verify_command: z.string().max(191).default(''),
  tags: z.array(z.string()).default([]),
  hit_count: z.number().int().min(1).optional(),
  status: z.enum(['active', 'resolved']).default('active'),
  created_at: IsoDateSchema.optional(),
  updated_at: IsoDateSchema.optional(),
});

const BackupBlueprintSchema = z.object({
  uuid: z.string().min(1).max(36).optional(),
  group_id: z.string().min(1).max(128),
  slug: z.string().min(1).max(128),
  title: z.string().min(1).max(191),
  context: z.string().min(1),
  options_considered: z.string().default(''),
  decision: z.string().min(1),
  guardrails: z.string().default(''),
  tags: z.array(z.string()).default([]),
  status: z.enum(['active', 'superseded', 'draft']).default('active'),
  superseded_by: z.string().max(128).default(''),
  version: z.number().int().min(1).optional(),
  created_at: IsoDateSchema.optional(),
  updated_at: IsoDateSchema.optional(),
});

const BackupOntologyAttributeSchema = z.object({
  name: z.string().regex(SAFE_IDENTIFIER_PATTERN),
  type: z.enum(['string', 'number', 'boolean']),
  description: z.string(),
});

const BackupOntologySchema = z.object({
  group_id: z.string().min(1).max(128),
  entity_types: z
    .array(
      z.object({
        name: z.string().regex(SAFE_IDENTIFIER_PATTERN),
        description: z.string(),
        attributes: z.array(BackupOntologyAttributeSchema).optional(),
        identity_properties: z.array(z.string().regex(SAFE_IDENTIFIER_PATTERN)).optional(),
      }),
    )
    .default([]),
  edge_types: z
    .array(
      z.object({
        name: z.string().regex(SAFE_IDENTIFIER_PATTERN),
        description: z.string(),
        attributes: z.array(BackupOntologyAttributeSchema).optional(),
      }),
    )
    .default([]),
  edge_type_map: z
    .array(
      z.object({
        source: z.string().min(1).max(128),
        target: z.string().min(1).max(128),
        edge_types: z.array(z.string().min(1).max(128)),
      }),
    )
    .default([]),
});

export const GraphitiBackupV1Schema = z.object({
  format: z.literal(BACKUP_FORMAT_VERSION),
  exported_at: IsoDateSchema,
  group_ids: z.array(z.string().max(128)).default([]),
  graph: z
    .object({
      episodes: z.array(BackupEpisodeSchema).max(5000).default([]),
      entities: z.array(BackupEntitySchema).max(10000).default([]),
      edges: z.array(BackupEntityEdgeSchema).max(20000).default([]),
      episodic_edges: z.array(BackupLinkEdgeSchema).max(20000).default([]),
      communities: z.array(BackupCommunitySchema).max(2000).default([]),
      community_edges: z.array(BackupLinkEdgeSchema).max(20000).default([]),
      sagas: z.array(BackupSagaSchema).max(1000).default([]),
      has_episode_edges: z.array(BackupLinkEdgeSchema).max(20000).default([]),
      next_episode_edges: z.array(BackupLinkEdgeSchema).max(20000).default([]),
      ontologies: z.array(BackupOntologySchema).max(500).default([]),
    })
    .default({}),
  learning: z
    .object({
      skills: z.array(BackupSkillSchema).max(2000).default([]),
      user_profiles: z.array(BackupProfileSchema).max(2000).default([]),
      session_digests: z.array(BackupSessionSchema).max(2000).default([]),
      pitfalls: z.array(BackupPitfallSchema).max(2000).default([]),
      blueprints: z.array(BackupBlueprintSchema).max(2000).default([]),
    })
    .default({}),
});

export type GraphitiBackupV1 = z.infer<typeof GraphitiBackupV1Schema>;

export interface BackupImportSummary {
  mode: 'merge' | 'replace_groups';
  affected_groups: string[];
  imported: {
    episodes: number;
    entities: number;
    edges: number;
    episodic_edges: number;
    communities: number;
    community_edges: number;
    sagas: number;
    has_episode_edges: number;
    next_episode_edges: number;
    ontologies: number;
    skills: number;
    user_profiles: number;
    session_digests: number;
    pitfalls: number;
    blueprints: number;
  };
  note: string;
}

function parseSafeDate(raw: string | null | undefined, fallback: Date = new Date()): Date {
  if (!raw) return fallback;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? fallback : d;
}

function stripEmbeddingKeys(attrs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (k.toLowerCase().includes('embedding')) continue;
    out[k] = v;
  }
  return out;
}

export async function exportBackupSnapshot(
  driver: GraphStorageDriver,
  groupIds?: string[] | null,
): Promise<GraphitiBackupV1 & { counts: Record<string, number>; truncated: boolean }> {
  const effectiveGroups =
    groupIds && groupIds.length > 0 ? groupIds : await driver.listGroupIds();
  validateGroupIds(effectiveGroups);

  const [
    episodes,
    entities,
    edges,
    episodicEdges,
    communities,
    communityEdges,
    sagas,
    hasEpisodeEdges,
    nextEpisodeEdges,
    ontologies,
    skills,
    profiles,
    sessions,
    pitfalls,
    blueprints,
  ] = await Promise.all([
    effectiveGroups.length > 0 ? driver.getEpisodicNodesByGroupIds(effectiveGroups, 5000) : Promise.resolve([]),
    effectiveGroups.length > 0 ? driver.getEntityNodesByGroupIds(effectiveGroups, 10000, null, false) : Promise.resolve([]),
    effectiveGroups.length > 0 ? driver.getEntityEdgesByGroupIds(effectiveGroups, 20000, null, false) : Promise.resolve([]),
    effectiveGroups.length > 0 ? driver.getEpisodicEdgesByGroupIds(effectiveGroups) : Promise.resolve([]),
    effectiveGroups.length > 0 ? driver.getCommunityNodesByGroupIds(effectiveGroups, 2000) : Promise.resolve([]),
    effectiveGroups.length > 0 ? driver.getCommunityEdgesByGroupIds(effectiveGroups) : Promise.resolve([]),
    effectiveGroups.length > 0 ? driver.getSagasByGroupIds(effectiveGroups) : Promise.resolve([]),
    effectiveGroups.length > 0 ? driver.getHasEpisodeEdgesByGroupIds(effectiveGroups) : Promise.resolve([]),
    effectiveGroups.length > 0 ? driver.getNextEpisodeEdgesByGroupIds(effectiveGroups) : Promise.resolve([]),
    effectiveGroups.length > 0 ? driver.listOntologyConfigs(effectiveGroups) : Promise.resolve([]),
    effectiveGroups.length > 0 ? driver.listSkills(effectiveGroups, 'all', 2000, 0) : Promise.resolve([]),
    effectiveGroups.length > 0 ? driver.listUserProfileTraits(effectiveGroups, null, 2000) : Promise.resolve([]),
    effectiveGroups.length > 0 ? driver.listSessionDigests(effectiveGroups, 2000) : Promise.resolve([]),
    effectiveGroups.length > 0 ? driver.listPitfalls(effectiveGroups, 'all', 2000) : Promise.resolve([]),
    effectiveGroups.length > 0 ? driver.listDesignBlueprints(effectiveGroups, 'all', 2000) : Promise.resolve([]),
  ]);

  const payload: GraphitiBackupV1 = {
    format: BACKUP_FORMAT_VERSION,
    exported_at: new Date().toISOString(),
    group_ids: effectiveGroups,
    graph: {
      episodes: episodes.map((e) => ({
        uuid: e.uuid,
        group_id: e.group_id,
        name: e.name,
        labels: e.labels,
        source: e.source,
        source_description: e.source_description,
        content: e.content,
        valid_at: e.valid_at.toISOString(),
        created_at: e.created_at.toISOString(),
        entity_edges: e.entity_edges,
        episode_metadata: e.episode_metadata,
      })),
      entities: entities.map((n) => ({
        uuid: n.uuid,
        group_id: n.group_id,
        name: n.name,
        labels: n.labels,
        summary: n.summary,
        attributes: stripEmbeddingKeys(n.attributes),
        created_at: n.created_at.toISOString(),
      })),
      edges: edges.map((e) => ({
        uuid: e.uuid,
        group_id: e.group_id,
        source_node_uuid: e.source_node_uuid,
        target_node_uuid: e.target_node_uuid,
        name: e.name,
        fact: e.fact,
        episodes: e.episodes,
        attributes: stripEmbeddingKeys(e.attributes),
        created_at: e.created_at.toISOString(),
        valid_at: e.valid_at ? e.valid_at.toISOString() : null,
        invalid_at: e.invalid_at ? e.invalid_at.toISOString() : null,
        expired_at: e.expired_at ? e.expired_at.toISOString() : null,
        reference_time: e.reference_time ? e.reference_time.toISOString() : null,
      })),
      episodic_edges: episodicEdges.map((e) => ({
        uuid: e.uuid,
        group_id: e.group_id,
        source_node_uuid: e.source_node_uuid,
        target_node_uuid: e.target_node_uuid,
        created_at: e.created_at.toISOString(),
      })),
      communities: communities.map((c) => ({
        uuid: c.uuid,
        group_id: c.group_id,
        name: c.name,
        labels: c.labels,
        summary: c.summary,
        created_at: c.created_at.toISOString(),
      })),
      community_edges: communityEdges.map((e) => ({
        uuid: e.uuid,
        group_id: e.group_id,
        source_node_uuid: e.source_node_uuid,
        target_node_uuid: e.target_node_uuid,
        created_at: e.created_at.toISOString(),
      })),
      sagas: sagas.map((s) => ({
        uuid: s.uuid,
        group_id: s.group_id,
        name: s.name,
        labels: s.labels,
        summary: s.summary,
        first_episode_uuid: s.first_episode_uuid,
        last_episode_uuid: s.last_episode_uuid,
        last_summarized_at: s.last_summarized_at ? s.last_summarized_at.toISOString() : null,
        last_summarized_episode_valid_at: s.last_summarized_episode_valid_at
          ? s.last_summarized_episode_valid_at.toISOString()
          : null,
        created_at: s.created_at.toISOString(),
      })),
      has_episode_edges: hasEpisodeEdges.map((e) => ({
        uuid: e.uuid,
        group_id: e.group_id,
        source_node_uuid: e.source_node_uuid,
        target_node_uuid: e.target_node_uuid,
        created_at: e.created_at.toISOString(),
      })),
      next_episode_edges: nextEpisodeEdges.map((e) => ({
        uuid: e.uuid,
        group_id: e.group_id,
        source_node_uuid: e.source_node_uuid,
        target_node_uuid: e.target_node_uuid,
        created_at: e.created_at.toISOString(),
      })),
      ontologies: ontologies.map((o) => ({
        group_id: o.group_id,
        entity_types: o.entity_types,
        edge_types: o.edge_types,
        edge_type_map: o.edge_type_map,
      })),
    },
    learning: {
      skills: skills.map((s) => ({
        uuid: s.uuid,
        group_id: s.group_id,
        slug: s.slug,
        name: s.name,
        description: s.description,
        triggers: s.triggers,
        tags: s.tags,
        content: s.content,
        version: s.version,
        changelog: s.changelog,
        history: s.history,
        status: s.status,
        use_count: s.use_count,
        success_count: s.success_count,
        failure_count: s.failure_count,
        last_used_at: s.last_used_at ? s.last_used_at.toISOString() : null,
        created_at: s.created_at.toISOString(),
        updated_at: s.updated_at.toISOString(),
      })),
      user_profiles: profiles.map((p) => ({
        uuid: p.uuid,
        group_id: p.group_id,
        category: p.category,
        trait_key: p.trait_key,
        trait_value: p.trait_value,
        confidence: p.confidence,
        evidence_count: p.evidence_count,
        source_note: p.source_note,
        created_at: p.created_at.toISOString(),
        updated_at: p.updated_at.toISOString(),
      })),
      session_digests: sessions.map((s) => ({
        uuid: s.uuid,
        group_id: s.group_id,
        session_id: s.session_id,
        title: s.title,
        summary: s.summary,
        transcript_excerpt: s.transcript_excerpt,
        key_decisions: s.key_decisions,
        skills_used: s.skills_used,
        created_at: s.created_at.toISOString(),
        updated_at: s.updated_at.toISOString(),
      })),
      pitfalls: pitfalls.map((p) => ({
        uuid: p.uuid,
        group_id: p.group_id,
        slug: p.slug,
        title: p.title,
        severity: p.severity,
        symptom: p.symptom,
        root_cause: p.root_cause,
        anti_pattern: p.anti_pattern,
        correct_pattern: p.correct_pattern,
        verify_command: p.verify_command,
        tags: p.tags,
        hit_count: p.hit_count,
        status: p.status,
        created_at: p.created_at.toISOString(),
        updated_at: p.updated_at.toISOString(),
      })),
      blueprints: blueprints.map((b) => ({
        uuid: b.uuid,
        group_id: b.group_id,
        slug: b.slug,
        title: b.title,
        context: b.context,
        options_considered: b.options_considered,
        decision: b.decision,
        guardrails: b.guardrails,
        tags: b.tags,
        status: b.status,
        superseded_by: b.superseded_by,
        version: b.version,
        created_at: b.created_at.toISOString(),
        updated_at: b.updated_at.toISOString(),
      })),
    },
  };

  const truncated =
    episodes.length >= 5000 ||
    entities.length >= 10000 ||
    edges.length >= 20000 ||
    episodicEdges.length >= 20000 ||
    communities.length >= 2000 ||
    communityEdges.length >= 20000 ||
    hasEpisodeEdges.length >= 20000 ||
    nextEpisodeEdges.length >= 20000 ||
    ontologies.length >= 500 ||
    skills.length >= 2000 ||
    profiles.length >= 2000 ||
    sessions.length >= 2000 ||
    pitfalls.length >= 2000 ||
    blueprints.length >= 2000;

  return {
    ...payload,
    truncated,
    counts: {
      episodes: payload.graph.episodes.length,
      entities: payload.graph.entities.length,
      edges: payload.graph.edges.length,
      episodic_edges: payload.graph.episodic_edges.length,
      communities: payload.graph.communities.length,
      community_edges: payload.graph.community_edges.length,
      sagas: payload.graph.sagas.length,
      has_episode_edges: payload.graph.has_episode_edges.length,
      next_episode_edges: payload.graph.next_episode_edges.length,
      ontologies: payload.graph.ontologies.length,
      skills: payload.learning.skills.length,
      user_profiles: payload.learning.user_profiles.length,
      session_digests: payload.learning.session_digests.length,
      pitfalls: payload.learning.pitfalls.length,
      blueprints: payload.learning.blueprints.length,
    },
  };
}

export async function importBackupSnapshot(
  driver: GraphStorageDriver,
  rawPayload: unknown,
  options?: {
    mode?: 'merge' | 'replace_groups';
    allowedGroups?: string[] | null;
  },
): Promise<BackupImportSummary> {
  const parsed = GraphitiBackupV1Schema.parse(rawPayload);
  const mode = options?.mode ?? 'merge';

  const affectedGroupSet = new Set<string>(parsed.group_ids.filter(Boolean));
  for (const item of [
    ...parsed.graph.episodes,
    ...parsed.graph.entities,
    ...parsed.graph.edges,
    ...parsed.graph.episodic_edges,
    ...parsed.graph.communities,
    ...parsed.graph.community_edges,
    ...parsed.graph.sagas,
    ...parsed.graph.has_episode_edges,
    ...parsed.graph.next_episode_edges,
    ...parsed.graph.ontologies,
    ...parsed.learning.skills,
    ...parsed.learning.user_profiles,
    ...parsed.learning.session_digests,
    ...parsed.learning.pitfalls,
    ...parsed.learning.blueprints,
  ]) {
    affectedGroupSet.add(item.group_id);
  }
  const affectedGroups = Array.from(affectedGroupSet);
  validateGroupIds(affectedGroups);

  if (options?.allowedGroups && options.allowedGroups.length > 0) {
    const allowedSet = new Set(options.allowedGroups);
    const forbidden = affectedGroups.filter((g) => !allowedSet.has(g));
    if (forbidden.length > 0) {
      throw new Error(`Backup contains group(s) outside token scope: ${forbidden.join(', ')}`);
    }
  }

  for (const entity of parsed.graph.entities) {
    validateNodeLabels(entity.labels);
  }
  for (const ep of parsed.graph.episodes) {
    validateNodeLabels(ep.labels);
  }
  for (const comm of parsed.graph.communities) {
    validateNodeLabels(comm.labels);
  }
  for (const saga of parsed.graph.sagas) {
    validateNodeLabels(saga.labels);
  }

  // Prevent cross-group primary-key UUID overwrite/hijacking across all 14 UUID-keyed tables
  const uuidConflicts = await driver.findCrossGroupUuidConflicts([
    { table: 'episodic_nodes', items: parsed.graph.episodes },
    { table: 'entity_nodes', items: parsed.graph.entities },
    { table: 'entity_edges', items: parsed.graph.edges },
    { table: 'episodic_edges', items: parsed.graph.episodic_edges },
    {
      table: 'community_nodes',
      items: [
        ...parsed.graph.communities,
        ...parsed.graph.community_edges.map((e) => ({ uuid: e.source_node_uuid, group_id: e.group_id })),
      ],
    },
    { table: 'community_edges', items: parsed.graph.community_edges },
    {
      table: 'saga_nodes',
      items: [
        ...parsed.graph.sagas,
        ...parsed.graph.has_episode_edges.map((e) => ({ uuid: e.source_node_uuid, group_id: e.group_id })),
      ],
    },
    { table: 'has_episode_edges', items: parsed.graph.has_episode_edges },
    { table: 'next_episode_edges', items: parsed.graph.next_episode_edges },
    { table: 'agent_skills', items: parsed.learning.skills },
    {
      table: 'user_profiles',
      items: parsed.learning.user_profiles
        .filter((p): p is typeof p & { uuid: string } => Boolean(p.uuid))
        .map((p) => ({ uuid: p.uuid, group_id: p.group_id })),
    },
    {
      table: 'session_digests',
      items: parsed.learning.session_digests
        .filter((s): s is typeof s & { uuid: string } => Boolean(s.uuid))
        .map((s) => ({ uuid: s.uuid, group_id: s.group_id })),
    },
    {
      table: 'pitfall_records',
      items: parsed.learning.pitfalls
        .filter((p): p is typeof p & { uuid: string } => Boolean(p.uuid))
        .map((p) => ({ uuid: p.uuid, group_id: p.group_id })),
    },
    {
      table: 'design_blueprints',
      items: parsed.learning.blueprints
        .filter((b): b is typeof b & { uuid: string } => Boolean(b.uuid))
        .map((b) => ({ uuid: b.uuid, group_id: b.group_id })),
    },
  ]);
  if (uuidConflicts.length > 0) {
    throw new Error(
      `Backup contains ${uuidConflicts.length} cross-group UUID conflict(s) (first: ${uuidConflicts[0]!.table}:${uuidConflicts[0]!.uuid})`,
    );
  }

  // When scoped to allowedGroups, also ensure edge endpoints do not link to foreign-group nodes
  if (options?.allowedGroups && options.allowedGroups.length > 0) {
    const allowedSet = new Set(options.allowedGroups);
    const entityEndpointIds = new Set<string>();
    const episodeEndpointIds = new Set<string>();
    for (const e of parsed.graph.edges) {
      entityEndpointIds.add(e.source_node_uuid);
      entityEndpointIds.add(e.target_node_uuid);
    }
    for (const e of parsed.graph.episodic_edges) {
      episodeEndpointIds.add(e.source_node_uuid);
      entityEndpointIds.add(e.target_node_uuid);
    }
    for (const e of parsed.graph.community_edges) {
      entityEndpointIds.add(e.target_node_uuid);
    }
    for (const e of parsed.graph.has_episode_edges) {
      episodeEndpointIds.add(e.target_node_uuid);
    }
    for (const e of parsed.graph.next_episode_edges) {
      episodeEndpointIds.add(e.source_node_uuid);
      episodeEndpointIds.add(e.target_node_uuid);
    }
    for (const saga of parsed.graph.sagas) {
      if (saga.first_episode_uuid) episodeEndpointIds.add(saga.first_episode_uuid);
      if (saga.last_episode_uuid) episodeEndpointIds.add(saga.last_episode_uuid);
    }
    const entityIdList = Array.from(entityEndpointIds);
    for (let i = 0; i < entityIdList.length; i += 500) {
      const existingNodes = await driver.getEntityNodesByUuids(entityIdList.slice(i, i + 500), null);
      if (existingNodes.some((n) => !allowedSet.has(n.group_id))) {
        throw new Error('Backup edges reference entity node(s) outside token scope');
      }
    }
    const episodeIdList = Array.from(episodeEndpointIds);
    for (let i = 0; i < episodeIdList.length; i += 500) {
      const existingEps = await driver.getEpisodicNodesByUuids(episodeIdList.slice(i, i + 500), null);
      if (existingEps.some((ep) => !allowedSet.has(ep.group_id))) {
        throw new Error('Backup edges reference episode(s) outside token scope');
      }
    }
  }

  if (mode === 'replace_groups' && affectedGroups.length > 0) {
    await driver.clearData(affectedGroups);
    await driver.clearGroupLearningAndOntology(affectedGroups);
  }

  const episodeNodes: EpisodicNode[] = parsed.graph.episodes.map((e) => ({
    uuid: e.uuid,
    group_id: e.group_id,
    name: e.name,
    labels: e.labels,
    source: e.source,
    source_description: e.source_description,
    content: e.content,
    valid_at: parseSafeDate(e.valid_at),
    created_at: parseSafeDate(e.created_at),
    entity_edges: e.entity_edges,
    episode_metadata: e.episode_metadata ?? null,
  }));
  if (episodeNodes.length > 0) await driver.saveEpisodicNodesBulk(episodeNodes);

  const entityNodes: EntityNode[] = parsed.graph.entities.map((n) => ({
    uuid: n.uuid,
    group_id: n.group_id,
    name: n.name,
    labels: n.labels,
    summary: n.summary,
    attributes: n.attributes,
    name_embedding: null,
    created_at: parseSafeDate(n.created_at),
  }));
  if (entityNodes.length > 0) await driver.saveEntityNodesBulk(entityNodes);

  const entityEdges: EntityEdge[] = parsed.graph.edges.map((e) => ({
    uuid: e.uuid,
    group_id: e.group_id,
    source_node_uuid: e.source_node_uuid,
    target_node_uuid: e.target_node_uuid,
    name: e.name,
    fact: e.fact,
    fact_embedding: null,
    episodes: e.episodes,
    attributes: e.attributes,
    created_at: parseSafeDate(e.created_at),
    valid_at: e.valid_at ? parseSafeDate(e.valid_at) : null,
    invalid_at: e.invalid_at ? parseSafeDate(e.invalid_at) : null,
    expired_at: e.expired_at ? parseSafeDate(e.expired_at) : null,
    reference_time: e.reference_time ? parseSafeDate(e.reference_time) : null,
  }));
  if (entityEdges.length > 0) await driver.saveEntityEdgesBulk(entityEdges);

  const episodicEdges: EpisodicEdge[] = parsed.graph.episodic_edges.map((e) => ({
    uuid: e.uuid,
    group_id: e.group_id,
    source_node_uuid: e.source_node_uuid,
    target_node_uuid: e.target_node_uuid,
    created_at: parseSafeDate(e.created_at),
  }));
  if (episodicEdges.length > 0) await driver.saveEpisodicEdgesBulk(episodicEdges);

  const communities: CommunityNode[] = parsed.graph.communities.map((c) => ({
    uuid: c.uuid,
    group_id: c.group_id,
    name: c.name,
    labels: c.labels,
    summary: c.summary,
    name_embedding: null,
    created_at: parseSafeDate(c.created_at),
  }));
  if (communities.length > 0) await driver.saveCommunityNodesBulk(communities);

  const communityEdges: CommunityEdge[] = parsed.graph.community_edges.map((e) => ({
    uuid: e.uuid,
    group_id: e.group_id,
    source_node_uuid: e.source_node_uuid,
    target_node_uuid: e.target_node_uuid,
    created_at: parseSafeDate(e.created_at),
  }));
  if (communityEdges.length > 0) await driver.saveCommunityEdgesBulk(communityEdges);

  for (const s of parsed.graph.sagas) {
    const saga: SagaNode = {
      uuid: s.uuid,
      group_id: s.group_id,
      name: s.name,
      labels: s.labels,
      summary: s.summary,
      first_episode_uuid: s.first_episode_uuid ?? null,
      last_episode_uuid: s.last_episode_uuid ?? null,
      last_summarized_at: s.last_summarized_at ? parseSafeDate(s.last_summarized_at) : null,
      last_summarized_episode_valid_at: s.last_summarized_episode_valid_at
        ? parseSafeDate(s.last_summarized_episode_valid_at)
        : null,
      created_at: parseSafeDate(s.created_at),
    };
    await driver.saveSagaNode(saga);
  }

  for (const e of parsed.graph.has_episode_edges) {
    const edge: HasEpisodeEdge = {
      uuid: e.uuid,
      group_id: e.group_id,
      source_node_uuid: e.source_node_uuid,
      target_node_uuid: e.target_node_uuid,
      created_at: parseSafeDate(e.created_at),
    };
    await driver.saveHasEpisodeEdge(edge);
  }

  for (const e of parsed.graph.next_episode_edges) {
    const edge: NextEpisodeEdge = {
      uuid: e.uuid,
      group_id: e.group_id,
      source_node_uuid: e.source_node_uuid,
      target_node_uuid: e.target_node_uuid,
      created_at: parseSafeDate(e.created_at),
    };
    await driver.saveNextEpisodeEdge(edge);
  }

  for (const o of parsed.graph.ontologies) {
    const cfg: OntologyConfig = {
      group_id: o.group_id,
      entity_types: o.entity_types as OntologyConfig['entity_types'],
      edge_types: o.edge_types as OntologyConfig['edge_types'],
      edge_type_map: o.edge_type_map as OntologyConfig['edge_type_map'],
      updated_at: new Date(),
    };
    await driver.saveOntologyConfig(cfg);
  }

  for (const s of parsed.learning.skills) {
    const skill: AgentSkill = {
      uuid: s.uuid,
      group_id: s.group_id,
      slug: s.slug,
      name: s.name,
      description: s.description,
      triggers: s.triggers,
      tags: s.tags,
      content: s.content,
      version: s.version,
      changelog: s.changelog,
      history: s.history,
      status: s.status,
      use_count: s.use_count,
      success_count: s.success_count,
      failure_count: s.failure_count,
      last_used_at: s.last_used_at ? parseSafeDate(s.last_used_at) : null,
      embedding: null,
      created_at: parseSafeDate(s.created_at),
      updated_at: parseSafeDate(s.updated_at),
    };
    await driver.restoreSkillSnapshot(skill);
  }

  const restoreNow = new Date();
  for (const p of parsed.learning.user_profiles) {
    const trait: UserProfileTrait = {
      uuid: p.uuid || crypto.randomUUID(),
      group_id: p.group_id,
      category: p.category,
      trait_key: p.trait_key,
      trait_value: p.trait_value,
      confidence: p.confidence,
      evidence_count: p.evidence_count ?? 1,
      source_note: p.source_note,
      created_at: parseSafeDate(p.created_at, restoreNow),
      updated_at: parseSafeDate(p.updated_at, restoreNow),
    };
    await driver.restoreUserProfileSnapshot(trait);
  }
  for (const s of parsed.learning.session_digests) {
    const session: SessionDigest = {
      uuid: s.uuid || crypto.randomUUID(),
      group_id: s.group_id,
      session_id: s.session_id,
      title: s.title,
      summary: s.summary,
      transcript_excerpt: s.transcript_excerpt,
      key_decisions: s.key_decisions,
      skills_used: s.skills_used,
      created_at: parseSafeDate(s.created_at, restoreNow),
      updated_at: parseSafeDate(s.updated_at, restoreNow),
    };
    await driver.restoreSessionDigestSnapshot(session);
  }
  for (const pf of parsed.learning.pitfalls) {
    const pitfall: PitfallRecord = {
      uuid: pf.uuid || crypto.randomUUID(),
      group_id: pf.group_id,
      slug: pf.slug,
      title: pf.title,
      severity: pf.severity,
      symptom: pf.symptom,
      root_cause: pf.root_cause,
      anti_pattern: pf.anti_pattern,
      correct_pattern: pf.correct_pattern,
      verify_command: pf.verify_command,
      tags: pf.tags,
      hit_count: pf.hit_count ?? 1,
      status: pf.status,
      embedding: null,
      created_at: parseSafeDate(pf.created_at, restoreNow),
      updated_at: parseSafeDate(pf.updated_at, restoreNow),
    };
    await driver.restorePitfallSnapshot(pitfall);
  }
  for (const bp of parsed.learning.blueprints) {
    const blueprint: DesignBlueprint = {
      uuid: bp.uuid || crypto.randomUUID(),
      group_id: bp.group_id,
      slug: bp.slug,
      title: bp.title,
      context: bp.context,
      options_considered: bp.options_considered,
      decision: bp.decision,
      guardrails: bp.guardrails,
      tags: bp.tags,
      status: bp.status,
      superseded_by: bp.superseded_by,
      version: bp.version ?? 1,
      embedding: null,
      created_at: parseSafeDate(bp.created_at, restoreNow),
      updated_at: parseSafeDate(bp.updated_at, restoreNow),
    };
    await driver.restoreDesignBlueprintSnapshot(blueprint);
  }

  return {
    mode,
    affected_groups: affectedGroups,
    imported: {
      episodes: episodeNodes.length,
      entities: entityNodes.length,
      edges: entityEdges.length,
      episodic_edges: episodicEdges.length,
      communities: communities.length,
      community_edges: communityEdges.length,
      sagas: parsed.graph.sagas.length,
      has_episode_edges: parsed.graph.has_episode_edges.length,
      next_episode_edges: parsed.graph.next_episode_edges.length,
      ontologies: parsed.graph.ontologies.length,
      skills: parsed.learning.skills.length,
      user_profiles: parsed.learning.user_profiles.length,
      session_digests: parsed.learning.session_digests.length,
      pitfalls: parsed.learning.pitfalls.length,
      blueprints: parsed.learning.blueprints.length,
    },
    note: 'Embeddings are omitted from portable JSON backups. Run POST /api/vectors/reindex if semantic search vectors need rebuilding.',
  };
}
