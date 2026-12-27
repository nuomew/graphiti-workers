/**
 * Unified storage contract matching all 11 Graphiti 0.32.1 driver operation groups
 * plus job queue and ontology persistence for Workers + MySQL 5.7.
 */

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
  UserProfileTrait,
} from '../types/graph.js';

export interface SagaEpisodeContentRow {
  content: string;
  valid_at: Date | null;
  created_at: Date;
}

export type VectorTargetKind = 'entity' | 'edge' | 'community' | 'skill' | 'pitfall' | 'blueprint';
export type LearningRecordKind = 'skill' | 'pitfall' | 'blueprint' | 'session_digest';

export interface VectorRefreshCandidate {
  kind: VectorTargetKind;
  uuid: string;
  group_id: string;
  text: string;
  current_dim: number;
}

export interface VectorRefreshScanResult {
  expected_dim: number;
  mismatched_count: number;
  missing_count: number;
  candidates: VectorRefreshCandidate[];
}

export interface GraphStorageDriver {
  readonly providerName: string;

  // Lifecycle & health
  ping(): Promise<boolean>;
  buildIndicesAndConstraints(): Promise<void>;
  close(): Promise<void>;

  // Episodic nodes
  saveEpisodicNode(node: EpisodicNode): Promise<void>;
  saveEpisodicNodesBulk(nodes: EpisodicNode[]): Promise<void>;
  getEpisodicNodeByUuid(uuid: string, groupId?: string | null): Promise<EpisodicNode | null>;
  getEpisodicNodesByUuids(uuids: string[], groupId?: string | null): Promise<EpisodicNode[]>;
  getEpisodicNodesByGroupIds(
    groupIds: string[],
    limit?: number | null,
    uuidCursor?: string | null,
    offset?: number,
  ): Promise<EpisodicNode[]>;
  retrieveRecentEpisodes(
    referenceTime: Date,
    lastN: number,
    groupIds?: string[] | null,
    source?: EpisodeType | null,
    offset?: number,
  ): Promise<EpisodicNode[]>;
  countEpisodicNodes(groupIds?: string[] | null, source?: EpisodeType | null): Promise<number>;
  getEpisodicNodesByEntityUuid(entityUuid: string): Promise<EpisodicNode[]>;
  deleteEpisodicNode(uuid: string): Promise<void>;

  // Entity nodes
  saveEntityNode(node: EntityNode): Promise<void>;
  saveEntityNodesBulk(nodes: EntityNode[]): Promise<void>;
  updateEntityNode(
    uuid: string,
    patch: {
      name?: string;
      summary?: string;
      labels?: string[];
      attributes?: Record<string, unknown>;
      name_embedding?: number[] | null;
    },
  ): Promise<EntityNode | null>;
  mergeEntityNodes(
    sourceUuid: string,
    targetUuid: string,
    options?: { groupId?: string | null; mergeSummary?: boolean },
  ): Promise<EntityMergeResult>;
  getEntityNodeByUuid(uuid: string): Promise<EntityNode | null>;
  getEntityNodesByUuids(uuids: string[], groupId?: string | null): Promise<EntityNode[]>;
  getEntityNodesByNames(names: string[], groupIds: string[]): Promise<EntityNode[]>;
  getEntityNodesByAttributeValues(
    groupId: string,
    attributes: Record<string, unknown>,
    labels?: string[] | null,
    limit?: number,
  ): Promise<EntityNode[]>;
  getEntityNodesByGroupIds(
    groupIds: string[],
    limit?: number | null,
    uuidCursor?: string | null,
    withEmbeddings?: boolean,
  ): Promise<EntityNode[]>;
  loadEntityEmbeddingsBulk(uuids: string[]): Promise<Record<string, number[]>>;
  deleteEntityNodesByUuids(uuids: string[]): Promise<void>;

  // Entity edges
  saveEntityEdge(edge: EntityEdge): Promise<void>;
  saveEntityEdgesBulk(edges: EntityEdge[]): Promise<void>;
  getEntityEdgeByUuid(uuid: string, groupId?: string | null): Promise<EntityEdge | null>;
  getEntityEdgesByUuids(uuids: string[], groupId?: string | null): Promise<EntityEdge[]>;
  getEntityEdgesBetweenNodes(sourceUuid: string, targetUuid: string): Promise<EntityEdge[]>;
  getEntityEdgesByNodeUuid(nodeUuid: string): Promise<EntityEdge[]>;
  getEntityEdgesByGroupIds(
    groupIds: string[],
    limit?: number | null,
    uuidCursor?: string | null,
    withEmbeddings?: boolean,
  ): Promise<EntityEdge[]>;
  loadEdgeEmbeddingsBulk(uuids: string[]): Promise<Record<string, number[]>>;
  deleteEntityEdge(uuid: string): Promise<void>;
  deleteEntityEdgesByUuids(uuids: string[]): Promise<void>;

  // Episodic edges (MENTIONS)
  saveEpisodicEdgesBulk(edges: EpisodicEdge[]): Promise<void>;
  getEpisodicEdgesByGroupIds(groupIds?: string[] | null): Promise<EpisodicEdge[]>;
  getMentionedNodesByEpisodeUuids(episodeUuids: string[]): Promise<EntityNode[]>;
  countEpisodeMentionsForEntity(entityUuid: string, groupId: string): Promise<number>;

  // Community nodes & edges
  saveCommunityNode(node: CommunityNode): Promise<void>;
  saveCommunityNodesBulk(nodes: CommunityNode[]): Promise<void>;
  saveCommunityEdgesBulk(edges: CommunityEdge[]): Promise<void>;
  getCommunityNodesByGroupIds(groupIds: string[], limit?: number | null): Promise<CommunityNode[]>;
  getCommunityEdgesByGroupIds(groupIds?: string[] | null): Promise<CommunityEdge[]>;
  getCommunitiesByEntityUuids(entityUuids: string[]): Promise<CommunityNode[]>;
  loadCommunityEmbeddingsBulk(uuids: string[]): Promise<Record<string, number[]>>;
  removeCommunities(groupIds?: string[] | null): Promise<void>;
  determineEntityCommunity(entity: EntityNode): Promise<{ community: CommunityNode | null; isNew: boolean }>;
  getEntityNeighborProjection(groupId: string): Promise<Record<string, NeighborCount[]>>;

  // Saga nodes & edges
  saveSagaNode(node: SagaNode): Promise<void>;
  getSagaByUuid(uuid: string): Promise<SagaNode | null>;
  getSagasByGroupIds(groupIds: string[]): Promise<SagaNode[]>;
  saveHasEpisodeEdge(edge: HasEpisodeEdge): Promise<void>;
  getHasEpisodeEdgesByGroupIds(groupIds?: string[] | null): Promise<HasEpisodeEdge[]>;
  saveNextEpisodeEdge(edge: NextEpisodeEdge): Promise<void>;
  getNextEpisodeEdgesByGroupIds(groupIds?: string[] | null): Promise<NextEpisodeEdge[]>;
  getSagaPreviousEpisodeUuid(sagaUuid: string, excludeEpisodeUuid: string, groupId: string): Promise<string | null>;
  getSagaEpisodeContents(
    sagaUuid: string,
    since: Date | null,
    limit: number,
  ): Promise<SagaEpisodeContentRow[]>;
  repairSagaOnEpisodeRemoval(episodeUuid: string, groupId: string): Promise<void>;

  // Search operations (MySQL 5.7 fulltext, binary cosine, iterative BFS, rerankers)
  nodeFulltextSearch(
    query: string,
    searchFilter: SearchFilters,
    groupIds: string[] | null,
    limit: number,
  ): Promise<EntityNode[]>;
  nodeSimilaritySearch(
    searchVector: number[],
    searchFilter: SearchFilters,
    groupIds: string[] | null,
    limit: number,
    minScore: number,
  ): Promise<EntityNode[]>;
  nodeBfsSearch(
    originNodeUuids: string[],
    searchFilter: SearchFilters,
    bfsMaxDepth: number,
    groupIds: string[] | null,
    limit: number,
  ): Promise<EntityNode[]>;

  edgeFulltextSearch(
    query: string,
    searchFilter: SearchFilters,
    groupIds: string[] | null,
    limit: number,
  ): Promise<EntityEdge[]>;
  edgeSimilaritySearch(
    searchVector: number[],
    sourceNodeUuid: string | null,
    targetNodeUuid: string | null,
    searchFilter: SearchFilters,
    groupIds: string[] | null,
    limit: number,
    minScore: number,
  ): Promise<EntityEdge[]>;
  edgeBfsSearch(
    originNodeUuids: string[],
    bfsMaxDepth: number,
    searchFilter: SearchFilters,
    groupIds: string[] | null,
    limit: number,
  ): Promise<EntityEdge[]>;

  episodeFulltextSearch(
    query: string,
    searchFilter: SearchFilters,
    groupIds: string[] | null,
    limit: number,
  ): Promise<EpisodicNode[]>;

  communityFulltextSearch(
    query: string,
    groupIds: string[] | null,
    limit: number,
  ): Promise<CommunityNode[]>;
  communitySimilaritySearch(
    searchVector: number[],
    groupIds: string[] | null,
    limit: number,
    minScore: number,
  ): Promise<CommunityNode[]>;

  nodeDistanceReranker(
    nodeUuids: string[],
    centerNodeUuid: string,
    minScore: number,
  ): Promise<{ uuids: string[]; scores: number[] }>;
  episodeMentionsCounts(nodeUuids: string[]): Promise<Record<string, number>>;

  // Maintenance & bulk graph admin
  inspectGroup(groupId: string): Promise<import('../types/group-removal.js').RemovalCounts>;
  removeGroup(groupId: string, expected: import('../types/group-removal.js').RemovalCounts): Promise<boolean>;
  clearData(groupIds?: string[] | null): Promise<void>;
  clearGroupLearningAndOntology(groupIds: string[]): Promise<void>;
  findCrossGroupUuidConflicts(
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
  ): Promise<Array<{ table: string; uuid: string }>>;
  deleteOrphanEntityNodesByUuids(
    uuids: string[],
    allowedGroups?: string[] | null,
  ): Promise<{ deletedCount: number; forbiddenGroup: boolean }>;
  deleteInvalidatedEntityEdgesByUuids(
    uuids: string[],
    allowedGroups?: string[] | null,
  ): Promise<{ deletedCount: number; forbiddenGroup: boolean }>;
  listGroupIds(): Promise<string[]>;
  /**
   * Fetch a graph snapshot. Pass explicit `groupIds` for tenant/group isolation;
   * `options.resolvedGroupIds` is strictly a pre-fetched full-partition cache used only when
   * `groupIds === null` to avoid a redundant `listGroupIds()` roundtrip (never for auth scoping).
   */
  getGraphSnapshot(
    groupIds: string[] | null,
    limit?: number,
    options?: { episodeLimit?: number; resolvedGroupIds?: string[] },
  ): Promise<GraphSnapshot>;
  scanVectorsNeedingRefresh(
    expectedDim: number,
    groupIds?: string[] | null,
    limit?: number,
  ): Promise<VectorRefreshScanResult>;
  updateTargetEmbedding(kind: VectorTargetKind, uuid: string, embedding: number[]): Promise<void>;

  // Ingestion job queue & ontology persistence
  createIngestionJob(job: IngestionJobRecord): Promise<void>;
  updateIngestionJob(
    jobId: string,
    patch: {
      status: IngestionJobStatus;
      workflow_instance_id?: string | null;
      result?: Record<string, unknown> | null;
      error_message?: string | null;
      started_at?: Date | null;
      completed_at?: Date | null;
    },
  ): Promise<void>;
  getIngestionJob(jobId: string): Promise<IngestionJobRecord | null>;
  listIngestionJobs(
    groupId?: string | null,
    limit?: number,
    allowedGroups?: string[] | null,
  ): Promise<IngestionJobRecord[]>;

  getOntologyConfig(groupId: string): Promise<OntologyConfig | null>;
  listOntologyConfigs(groupIds?: string[] | null): Promise<OntologyConfig[]>;
  saveOntologyConfig(config: OntologyConfig): Promise<void>;

  // Learning Loop: Cloud self-improving skills, structured user profiles, session digests
  upsertSkill(input: {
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
  }): Promise<{ skill: AgentSkill; created: boolean }>;
  restoreSkillSnapshot(skill: AgentSkill): Promise<void>;
  getSkillBySlugOrUuid(identifier: string, groupIds?: string[] | null): Promise<AgentSkill | null>;
  listSkills(
    groupIds?: string[] | null,
    status?: SkillStatus | 'all',
    limit?: number,
    offset?: number,
    includeHistory?: boolean,
  ): Promise<AgentSkill[]>;
  countSkills(
    groupIds?: string[] | null,
    status?: SkillStatus | 'all',
    tags?: string[] | null,
  ): Promise<number>;
  searchSkills(
    query: string,
    options?: {
      groupIds?: string[] | null;
      tags?: string[] | null;
      queryVector?: number[] | null;
      includeDeprecated?: boolean;
      limit?: number;
      offset?: number;
    },
  ): Promise<SkillSearchHit[]>;
  searchSkillsPaged(
    query: string,
    options?: {
      groupIds?: string[] | null;
      tags?: string[] | null;
      queryVector?: number[] | null;
      includeDeprecated?: boolean;
      limit?: number;
      offset?: number;
    },
  ): Promise<{ hits: SkillSearchHit[]; total: number }>;
  deprecateSkillsByUuids(uuids: string[]): Promise<number>;
  recordSkillFeedback(
    identifier: string,
    outcome: SkillFeedbackOutcome,
    groupIds?: string[] | null,
  ): Promise<AgentSkill | null>;
  deleteSkill(uuid: string): Promise<boolean>;

  upsertUserProfileTrait(input: {
    group_id: string;
    category: ProfileCategory;
    trait_key: string;
    trait_value: string;
    confidence?: number;
    source_note?: string;
  }): Promise<{ trait: UserProfileTrait; created: boolean }>;
  restoreUserProfileSnapshot(trait: UserProfileTrait): Promise<void>;
  getUserProfileTraitByUuid(uuid: string): Promise<UserProfileTrait | null>;
  listUserProfileTraits(
    groupIds?: string[] | null,
    category?: ProfileCategory | null,
    limit?: number,
  ): Promise<UserProfileTrait[]>;
  deleteUserProfileTrait(identifier: {
    uuid?: string;
    group_id?: string;
    category?: ProfileCategory;
    trait_key?: string;
  }): Promise<boolean>;

  saveSessionDigest(input: {
    group_id: string;
    session_id: string;
    title: string;
    summary: string;
    transcript_excerpt?: string;
    key_decisions?: string[];
    skills_used?: string[];
  }): Promise<{ session: SessionDigest; created: boolean }>;
  restoreSessionDigestSnapshot(session: SessionDigest): Promise<void>;
  listSessionDigests(groupIds?: string[] | null, limit?: number): Promise<SessionDigest[]>;
  searchSessionDigests(
    query: string,
    groupIds?: string[] | null,
    limit?: number,
  ): Promise<SessionSearchHit[]>;
  deleteSessionDigest(uuid: string): Promise<boolean>;

  // Engineering Compounding: Structured Pitfalls & Architecture Design Blueprints (ADRs)
  upsertPitfall(input: {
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
  }): Promise<{ pitfall: PitfallRecord; created: boolean }>;
  restorePitfallSnapshot(pitfall: PitfallRecord): Promise<void>;
  listPitfalls(
    groupIds?: string[] | null,
    status?: PitfallStatus | 'all',
    limit?: number,
  ): Promise<PitfallRecord[]>;
  searchPitfalls(
    query: string,
    options?: {
      groupIds?: string[] | null;
      tags?: string[] | null;
      queryVector?: number[] | null;
      includeResolved?: boolean;
      limit?: number;
    },
  ): Promise<PitfallSearchHit[]>;
  deletePitfall(uuid: string): Promise<boolean>;

  upsertDesignBlueprint(input: {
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
  }): Promise<{ blueprint: DesignBlueprint; created: boolean }>;
  restoreDesignBlueprintSnapshot(blueprint: DesignBlueprint): Promise<void>;
  listDesignBlueprints(
    groupIds?: string[] | null,
    status?: BlueprintStatus | 'all',
    limit?: number,
  ): Promise<DesignBlueprint[]>;
  searchDesignBlueprints(
    query: string,
    options?: {
      groupIds?: string[] | null;
      tags?: string[] | null;
      queryVector?: number[] | null;
      includeSuperseded?: boolean;
      limit?: number;
    },
  ): Promise<BlueprintSearchHit[]>;
  deleteDesignBlueprint(uuid: string): Promise<boolean>;

  resolveLearningRecordUuid(
    kind: LearningRecordKind,
    opts: {
      uuid?: string | null;
      groupId?: string | null;
      identifier?: string | null;
    },
  ): Promise<{ uuid: string; group_id: string } | null>;

  getLearningStats(
    groupIds?: string[] | null,
    options?: { autoCreateTables?: boolean },
  ): Promise<LearningStats>;
  getMemoryHealthReport(
    groupIds?: string[] | null,
    staleDays?: number,
  ): Promise<MemoryHealthReport>;
}
