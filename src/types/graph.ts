/**
 * Canonical Graphiti 0.32.1 domain model types (Nodes, Edges, Search, Ontology, Jobs).
 */

export type EpisodeType = 'message' | 'json' | 'text' | 'fact_triple';

export const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function validateNodeLabels(labels: readonly string[] | null | undefined): void {
  if (!labels) return;
  for (const label of labels) {
    if (!SAFE_IDENTIFIER_PATTERN.test(label)) {
      throw new Error(`Invalid node label: ${label}`);
    }
  }
}

export function validateGroupIds(groupIds: readonly string[] | null | undefined): void {
  if (!groupIds) return;
  for (const id of groupIds) {
    if (typeof id !== 'string' || id.length > 128) {
      throw new Error(`Invalid group_id: ${String(id)}`);
    }
  }
}

export interface BaseNode {
  uuid: string;
  name: string;
  group_id: string;
  labels: string[];
  created_at: Date;
}

export interface EpisodicNode extends BaseNode {
  source: EpisodeType;
  source_description: string;
  content: string;
  valid_at: Date;
  entity_edges: string[];
  episode_metadata: Record<string, unknown> | null;
}

export interface EntityNode extends BaseNode {
  name_embedding: number[] | null;
  summary: string;
  attributes: Record<string, unknown>;
}

export interface CommunityNode extends BaseNode {
  name_embedding: number[] | null;
  summary: string;
}

export interface SagaNode extends BaseNode {
  summary: string;
  first_episode_uuid: string | null;
  last_episode_uuid: string | null;
  last_summarized_at: Date | null;
  last_summarized_episode_valid_at: Date | null;
}

export interface BaseEdge {
  uuid: string;
  group_id: string;
  source_node_uuid: string;
  target_node_uuid: string;
  created_at: Date;
}

export interface EpisodicEdge extends BaseEdge {}

export interface EntityEdge extends BaseEdge {
  name: string;
  fact: string;
  fact_embedding: number[] | null;
  episodes: string[];
  expired_at: Date | null;
  valid_at: Date | null;
  invalid_at: Date | null;
  reference_time: Date | null;
  attributes: Record<string, unknown>;
}

export interface CommunityEdge extends BaseEdge {}
export interface HasEpisodeEdge extends BaseEdge {}
export interface NextEpisodeEdge extends BaseEdge {}

export interface RawEpisode {
  name: string;
  content: string;
  source: EpisodeType;
  source_description: string;
  reference_time: Date;
  uuid?: string;
}

export type ComparisonOperator =
  | '='
  | '<>'
  | '>'
  | '<'
  | '>='
  | '<='
  | 'IS NULL'
  | 'IS NOT NULL';

export interface DateFilter {
  date: Date | null;
  comparison_operator: ComparisonOperator;
}

export interface PropertyFilter {
  property_name: string;
  property_value: string | number | boolean | null;
  comparison_operator: ComparisonOperator;
}

export interface SearchFilters {
  node_labels?: string[] | null;
  edge_types?: string[] | null;
  /** Outer array = OR groups, inner array = AND clauses (exact Graphiti 0.32.1 semantics). */
  valid_at?: DateFilter[][] | null;
  invalid_at?: DateFilter[][] | null;
  created_at?: DateFilter[][] | null;
  expired_at?: DateFilter[][] | null;
  edge_uuids?: string[] | null;
  edge_source_node_uuids?: string[] | null;
  edge_target_node_uuids?: string[] | null;
  property_filters?: PropertyFilter[] | null;
}

export type EdgeSearchMethod = 'cosine_similarity' | 'bm25' | 'breadth_first_search';
export type NodeSearchMethod = 'cosine_similarity' | 'bm25' | 'breadth_first_search';
export type EpisodeSearchMethod = 'bm25';
export type CommunitySearchMethod = 'cosine_similarity' | 'bm25';

export type EdgeReranker =
  | 'reciprocal_rank_fusion'
  | 'node_distance'
  | 'episode_mentions'
  | 'mmr'
  | 'cross_encoder';

export type NodeReranker =
  | 'reciprocal_rank_fusion'
  | 'node_distance'
  | 'episode_mentions'
  | 'mmr'
  | 'cross_encoder';

export type EpisodeReranker = 'reciprocal_rank_fusion' | 'cross_encoder';
export type CommunityReranker = 'reciprocal_rank_fusion' | 'mmr' | 'cross_encoder';

export interface EdgeSearchConfig {
  search_methods: EdgeSearchMethod[];
  reranker: EdgeReranker;
  sim_min_score?: number;
  mmr_lambda?: number;
  bfs_max_depth?: number;
}

export interface NodeSearchConfig {
  search_methods: NodeSearchMethod[];
  reranker: NodeReranker;
  sim_min_score?: number;
  mmr_lambda?: number;
  bfs_max_depth?: number;
}

export interface EpisodeSearchConfig {
  search_methods: EpisodeSearchMethod[];
  reranker: EpisodeReranker;
  sim_min_score?: number;
  mmr_lambda?: number;
  bfs_max_depth?: number;
}

export interface CommunitySearchConfig {
  search_methods: CommunitySearchMethod[];
  reranker: CommunityReranker;
  sim_min_score?: number;
  mmr_lambda?: number;
  bfs_max_depth?: number;
}

export interface SearchConfig {
  edge_config?: EdgeSearchConfig | null;
  node_config?: NodeSearchConfig | null;
  episode_config?: EpisodeSearchConfig | null;
  community_config?: CommunitySearchConfig | null;
  limit: number;
  reranker_min_score?: number;
}

export interface SearchResults {
  edges: EntityEdge[];
  edge_reranker_scores: number[];
  nodes: EntityNode[];
  node_reranker_scores: number[];
  episodes: EpisodicNode[];
  episode_reranker_scores: number[];
  communities: CommunityNode[];
  community_reranker_scores: number[];
}

export interface OntologyAttributeField {
  name: string;
  type: 'string' | 'number' | 'boolean';
  description: string;
}

export interface EntityTypeDef {
  name: string;
  description: string;
  attributes?: OntologyAttributeField[];
  identity_properties?: string[];
}

export interface EdgeTypeDef {
  name: string;
  description: string;
  attributes?: OntologyAttributeField[];
}

export interface EdgeTypeMapEntry {
  source: string;
  target: string;
  edge_types: string[];
}

export interface OntologyConfig {
  group_id: string;
  entity_types: EntityTypeDef[];
  edge_types: EdgeTypeDef[];
  edge_type_map: EdgeTypeMapEntry[];
  updated_at?: Date;
}

export interface AddEpisodeResults {
  episode: EpisodicNode;
  episodic_edges: EpisodicEdge[];
  nodes: EntityNode[];
  edges: EntityEdge[];
  communities: CommunityNode[];
  community_edges: CommunityEdge[];
}

export interface AddBulkEpisodeResults {
  episodes: EpisodicNode[];
  episodic_edges: EpisodicEdge[];
  nodes: EntityNode[];
  edges: EntityEdge[];
  communities: CommunityNode[];
  community_edges: CommunityEdge[];
}

export interface AddTripletResults {
  nodes: EntityNode[];
  edges: EntityEdge[];
}

export type IngestionJobStatus = 'queued' | 'running' | 'completed' | 'failed';
export type IngestionJobType = 'episode' | 'communities';

export interface IngestionJobRecord {
  job_id: string;
  group_id: string;
  job_type: IngestionJobType;
  status: IngestionJobStatus;
  workflow_instance_id: string | null;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error_message: string | null;
  created_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
}

export interface NeighborCount {
  node_uuid: string;
  edge_count: number;
}

export interface GraphSnapshot {
  group_ids: string[];
  nodes: EntityNode[];
  edges: EntityEdge[];
  episodes: EpisodicNode[];
  communities: CommunityNode[];
  community_edges: CommunityEdge[];
  sagas: SagaNode[];
  counts: {
    entities: number;
    edges: number;
    episodes: number;
    communities: number;
    sagas: number;
    invalidated_edges: number;
  };
}

// ---------------------------------------------------------------------------
// Hermes-style Learning Loop domain types (Skills, User Profiles, Sessions)
// ---------------------------------------------------------------------------

export type SkillStatus = 'active' | 'deprecated';
export type SkillFeedbackOutcome = 'success' | 'failure' | 'needs_update';

export interface SkillVersionEntry {
  version: number;
  changelog: string;
  updated_at: string;
  content: string;
}

export interface AgentSkill {
  uuid: string;
  group_id: string;
  slug: string;
  name: string;
  description: string;
  triggers: string[];
  tags: string[];
  content: string;
  version: number;
  changelog: string;
  history: SkillVersionEntry[];
  status: SkillStatus;
  use_count: number;
  success_count: number;
  failure_count: number;
  last_used_at: Date | null;
  embedding: number[] | null;
  created_at: Date;
  updated_at: Date;
}

export interface SkillSearchHit {
  skill: AgentSkill;
  score: number;
}

export type ProfileCategory =
  | 'preference'
  | 'constraint'
  | 'environment'
  | 'workflow'
  | 'persona'
  | 'fact';

export interface UserProfileTrait {
  uuid: string;
  group_id: string;
  category: ProfileCategory;
  trait_key: string;
  trait_value: string;
  confidence: number;
  evidence_count: number;
  source_note: string;
  created_at: Date;
  updated_at: Date;
}

export interface SessionDigest {
  uuid: string;
  group_id: string;
  session_id: string;
  title: string;
  summary: string;
  transcript_excerpt: string;
  key_decisions: string[];
  skills_used: string[];
  created_at: Date;
  updated_at: Date;
}

export interface SessionSearchHit {
  session: SessionDigest;
  score: number;
}

export type PitfallSeverity = 'critical' | 'high' | 'medium';
export type PitfallStatus = 'active' | 'resolved';

export interface PitfallRecord {
  uuid: string;
  group_id: string;
  slug: string;
  title: string;
  severity: PitfallSeverity;
  symptom: string;
  root_cause: string;
  anti_pattern: string;
  correct_pattern: string;
  verify_command: string;
  tags: string[];
  status: PitfallStatus;
  hit_count: number;
  embedding: number[] | null;
  created_at: Date;
  updated_at: Date;
}

export interface PitfallSearchHit {
  pitfall: PitfallRecord;
  score: number;
}

export type BlueprintStatus = 'active' | 'superseded' | 'draft';

export interface DesignBlueprint {
  uuid: string;
  group_id: string;
  slug: string;
  title: string;
  context: string;
  options_considered: string;
  decision: string;
  guardrails: string;
  tags: string[];
  status: BlueprintStatus;
  superseded_by: string;
  version: number;
  embedding: number[] | null;
  created_at: Date;
  updated_at: Date;
}

export interface BlueprintSearchHit {
  blueprint: DesignBlueprint;
  score: number;
}

export interface LearningStats {
  total_skills: number;
  active_skills: number;
  profile_traits: number;
  session_digests: number;
  active_pitfalls: number;
  critical_pitfalls: number;
  active_blueprints: number;
  skills_needing_attention: Array<{
    uuid: string;
    group_id: string;
    slug: string;
    name: string;
    version: number;
    use_count: number;
    failure_count: number;
    success_rate: number;
  }>;
}

export interface EntityMergeResult {
  target_uuid: string;
  removed_uuid: string;
  group_id: string;
  moved_edges: number;
  deduplicated_edges: number;
  dropped_self_loops: number;
  moved_mentions: number;
  moved_communities: number;
}

export interface MemoryHealthReport {
  group_ids: string[];
  stale_days: number;
  orphan_nodes: Array<{
    uuid: string;
    group_id: string;
    name: string;
    created_at: string;
  }>;
  invalidated_edges: Array<{
    uuid: string;
    group_id: string;
    name: string;
    fact: string;
    invalid_at: string | null;
    expired_at: string | null;
  }>;
  low_success_skills: Array<{
    uuid: string;
    group_id: string;
    slug: string;
    name: string;
    version: number;
    use_count: number;
    failure_count: number;
    success_rate: number;
  }>;
  stale_skills: Array<{
    uuid: string;
    group_id: string;
    slug: string;
    name: string;
    version: number;
    use_count: number;
    last_used_at: string | null;
    updated_at: string;
  }>;
  counts: {
    orphan_nodes: number;
    invalidated_edges: number;
    low_success_skills: number;
    stale_skills: number;
  };
}
