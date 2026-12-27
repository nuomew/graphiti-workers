/**
 * Full-parity In-Memory GraphStorageDriver sharing exact binary vector encoding,
 * filter matching, BFS traversal, and BM25 scoring with MySQL57GraphDriver.
 * Used for deterministic automated tests and optional local UI preview without live MySQL.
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
import { canRemoveGroup, type RemovalCounts } from '../types/group-removal.js';
import { lexicalBm25Score, matchesEdgeFilters, matchesNodeFilters } from './sql-filters.js';
import {
  decodeVectorBlob,
  decodeVectorToArray,
  dotProductNormalized,
  encodeVectorBlob,
  normalizeL2,
} from './vector.js';

function cloneDate(d: Date | null | undefined): Date | null {
  return d ? new Date(d.getTime()) : null;
}

function compareUuidDesc(aUuid: string, bUuid: string): number {
  return aUuid < bUuid ? 1 : aUuid > bUuid ? -1 : 0;
}

function matchesCreatedAtCursor(
  createdAt: Date,
  uuid: string,
  cursorCreatedAt: Date | null,
  uuidCursor: string | null | undefined,
): boolean {
  if (!uuidCursor) return true;
  if (!cursorCreatedAt) return uuid < uuidCursor;
  const t = createdAt.getTime();
  const c = cursorCreatedAt.getTime();
  return t < c || (t === c && uuid < uuidCursor);
}

export class InMemoryMySQL57Driver implements GraphStorageDriver {
  readonly providerName = 'mysql-5.7-memory';

  private episodicNodes = new Map<string, EpisodicNode>();
  private entityNodes = new Map<string, { node: EntityNode; blob: Uint8Array | null }>();
  private entityEdges = new Map<string, { edge: EntityEdge; blob: Uint8Array | null }>();
  private episodicEdges = new Map<string, EpisodicEdge>();
  private communityNodes = new Map<string, { node: CommunityNode; blob: Uint8Array | null }>();
  private communityEdges = new Map<string, CommunityEdge>();
  private sagaNodes = new Map<string, SagaNode>();
  private hasEpisodeEdges = new Map<string, HasEpisodeEdge>();
  private nextEpisodeEdges = new Map<string, NextEpisodeEdge>();
  private jobs = new Map<string, IngestionJobRecord>();
  private ontologies = new Map<string, OntologyConfig>();
  private skills = new Map<string, { skill: AgentSkill; blob: Uint8Array | null }>();
  private profileTraits = new Map<string, UserProfileTrait>();
  private sessionDigests = new Map<string, SessionDigest>();
  private pitfalls = new Map<string, { pitfall: PitfallRecord; blob: Uint8Array | null }>();
  private blueprints = new Map<string, { blueprint: DesignBlueprint; blob: Uint8Array | null }>();

  async ping(): Promise<boolean> {
    return true;
  }

  async buildIndicesAndConstraints(): Promise<void> {}
  async close(): Promise<void> {}

  // Episodic nodes
  async saveEpisodicNode(node: EpisodicNode): Promise<void> {
    this.episodicNodes.set(node.uuid, {
      ...node,
      labels: [...node.labels],
      entity_edges: [...node.entity_edges],
      valid_at: new Date(node.valid_at.getTime()),
      created_at: new Date(node.created_at.getTime()),
      episode_metadata: node.episode_metadata ? { ...node.episode_metadata } : null,
    });
  }

  async saveEpisodicNodesBulk(nodes: EpisodicNode[]): Promise<void> {
    for (const n of nodes) await this.saveEpisodicNode(n);
  }

  async getEpisodicNodeByUuid(uuid: string, groupId?: string | null): Promise<EpisodicNode | null> {
    const ep = this.episodicNodes.get(uuid);
    if (!ep) return null;
    if (groupId && ep.group_id !== groupId) return null;
    return { ...ep, entity_edges: [...ep.entity_edges], labels: [...ep.labels] };
  }

  async getEpisodicNodesByUuids(uuids: string[], groupId?: string | null): Promise<EpisodicNode[]> {
    const out: EpisodicNode[] = [];
    for (const u of uuids) {
      const ep = await this.getEpisodicNodeByUuid(u, groupId);
      if (ep) out.push(ep);
    }
    return out;
  }

  async getEpisodicNodesByGroupIds(
    groupIds: string[],
    limit?: number | null,
    uuidCursor?: string | null,
    offset?: number,
  ): Promise<EpisodicNode[]> {
    const set = new Set(groupIds);
    const cursorCreatedAt = uuidCursor ? (this.episodicNodes.get(uuidCursor)?.created_at ?? null) : null;
    let list = Array.from(this.episodicNodes.values()).filter(
      (ep) => set.has(ep.group_id) && matchesCreatedAtCursor(ep.created_at, ep.uuid, cursorCreatedAt, uuidCursor),
    );
    list.sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || compareUuidDesc(a.uuid, b.uuid));
    if (limit !== null && limit !== undefined) {
      const start = offset && offset > 0 ? Math.floor(offset) : 0;
      list = list.slice(start, start + limit);
    }
    return list.map((ep) => ({ ...ep, entity_edges: [...ep.entity_edges], labels: [...ep.labels] }));
  }

  async retrieveRecentEpisodes(
    referenceTime: Date,
    lastN: number,
    groupIds?: string[] | null,
    source?: EpisodeType | null,
    offset = 0,
  ): Promise<EpisodicNode[]> {
    const groupSet = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    const safeOffset = Math.max(0, Math.floor(offset));
    return Array.from(this.episodicNodes.values())
      .filter(
        (ep) =>
          ep.valid_at.getTime() <= referenceTime.getTime() &&
          (!groupSet || groupSet.has(ep.group_id)) &&
          (!source || ep.source === source),
      )
      .sort((a, b) => b.valid_at.getTime() - a.valid_at.getTime() || b.created_at.getTime() - a.created_at.getTime())
      .slice(safeOffset, safeOffset + lastN)
      .reverse()
      .map((ep) => ({ ...ep, entity_edges: [...ep.entity_edges], labels: [...ep.labels] }));
  }

  async countEpisodicNodes(
    groupIds?: string[] | null,
    source?: EpisodeType | null,
  ): Promise<number> {
    const groupSet = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    let count = 0;
    for (const ep of this.episodicNodes.values()) {
      if (groupSet && !groupSet.has(ep.group_id)) continue;
      if (source && ep.source !== source) continue;
      count++;
    }
    return count;
  }

  async getEpisodicNodesByEntityUuid(entityUuid: string): Promise<EpisodicNode[]> {
    const epIds = new Set<string>();
    for (const edge of this.episodicEdges.values()) {
      if (edge.target_node_uuid === entityUuid) epIds.add(edge.source_node_uuid);
    }
    return Array.from(epIds)
      .map((id) => this.episodicNodes.get(id))
      .filter((e): e is EpisodicNode => Boolean(e))
      .sort((a, b) => a.valid_at.getTime() - b.valid_at.getTime() || a.created_at.getTime() - b.created_at.getTime());
  }

  async deleteEpisodicNode(uuid: string): Promise<void> {
    this.episodicNodes.delete(uuid);
    for (const [k, e] of this.episodicEdges.entries()) {
      if (e.source_node_uuid === uuid) this.episodicEdges.delete(k);
    }
    for (const [k, e] of this.hasEpisodeEdges.entries()) {
      if (e.target_node_uuid === uuid) this.hasEpisodeEdges.delete(k);
    }
    for (const [k, e] of this.nextEpisodeEdges.entries()) {
      if (e.source_node_uuid === uuid || e.target_node_uuid === uuid) this.nextEpisodeEdges.delete(k);
    }
  }

  // Entity nodes
  async saveEntityNode(node: EntityNode): Promise<void> {
    const existing = this.entityNodes.get(node.uuid);
    const nameChanged = existing && existing.node.name !== node.name;
    const blob =
      encodeVectorBlob(node.name_embedding) ?? (nameChanged ? null : existing?.blob ?? null);
    const labels = Array.from(new Set(['Entity', ...(node.labels ?? [])]));
    this.entityNodes.set(node.uuid, {
      node: {
        ...node,
        labels,
        attributes: { ...(node.attributes ?? {}) },
        name_embedding: null,
        created_at: new Date(node.created_at.getTime()),
      },
      blob,
    });
  }

  async saveEntityNodesBulk(nodes: EntityNode[]): Promise<void> {
    for (const n of nodes) await this.saveEntityNode(n);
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
    const entry = this.entityNodes.get(uuid);
    if (!entry) return null;
    const existing = entry.node;
    const nextName = patch.name !== undefined ? patch.name.trim().slice(0, 191) : existing.name;
    if (!nextName) {
      throw new Error('Entity node name must be non-empty');
    }
    let nextLabels = [...existing.labels];
    if (patch.labels !== undefined) {
      validateNodeLabels(patch.labels);
      nextLabels = Array.from(new Set(['Entity', ...patch.labels]));
    }
    const nextSummary = patch.summary !== undefined ? patch.summary.trim() : existing.summary;
    const nextAttrs = patch.attributes !== undefined ? { ...patch.attributes } : { ...existing.attributes };
    const nextBlob =
      patch.name_embedding !== undefined ? encodeVectorBlob(patch.name_embedding) : entry.blob;

    const updated: EntityNode = {
      ...existing,
      name: nextName,
      labels: nextLabels,
      summary: nextSummary,
      attributes: nextAttrs,
      name_embedding: null,
    };
    this.entityNodes.set(uuid, { node: updated, blob: nextBlob });
    return this.materializeEntity({ node: updated, blob: nextBlob }, false);
  }

  async mergeEntityNodes(
    sourceUuid: string,
    targetUuid: string,
    options?: { groupId?: string | null; mergeSummary?: boolean },
  ): Promise<EntityMergeResult> {
    if (sourceUuid === targetUuid) {
      throw new Error('Cannot merge an entity node into itself');
    }
    const sourceEntry = this.entityNodes.get(sourceUuid);
    const targetEntry = this.entityNodes.get(targetUuid);
    if (!sourceEntry) throw new Error(`Source entity node '${sourceUuid}' not found`);
    if (!targetEntry) throw new Error(`Target entity node '${targetUuid}' not found`);
    const source = sourceEntry.node;
    const target = targetEntry.node;
    if (source.group_id !== target.group_id) {
      throw new Error(
        `Cannot merge nodes across groups ('${source.group_id}' vs '${target.group_id}')`,
      );
    }
    if (options?.groupId && source.group_id !== options.groupId) {
      throw new Error(`Entity nodes do not belong to group '${options.groupId}'`);
    }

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

    const targetEdgeMap = new Map<string, { edge: EntityEdge; blob: Uint8Array | null }>();
    const sourceEdges: Array<{ edge: EntityEdge; blob: Uint8Array | null }> = [];
    for (const entry of this.entityEdges.values()) {
      const e = entry.edge;
      if (e.source_node_uuid === sourceUuid || e.target_node_uuid === sourceUuid) {
        sourceEdges.push(entry);
      } else if (e.source_node_uuid === targetUuid || e.target_node_uuid === targetUuid) {
        targetEdgeMap.set(
          edgeKey(
            e.source_node_uuid,
            e.target_node_uuid,
            e.name,
            e.fact,
            Boolean(e.invalid_at || e.expired_at),
          ),
          entry,
        );
      }
    }

    let movedEdges = 0;
    let deduplicatedEdges = 0;
    let droppedSelfLoops = 0;
    const droppedEdgeUuids = new Set<string>();
    const replacedEdgeMap = new Map<string, string>();
    const affectedEpisodeUuids = new Set<string>();

    for (const entry of sourceEdges) {
      const e = entry.edge;
      const newSrc = e.source_node_uuid === sourceUuid ? targetUuid : e.source_node_uuid;
      const newTgt = e.target_node_uuid === sourceUuid ? targetUuid : e.target_node_uuid;
      for (const epId of e.episodes) affectedEpisodeUuids.add(epId);
      if (newSrc === newTgt) {
        this.entityEdges.delete(e.uuid);
        droppedEdgeUuids.add(e.uuid);
        droppedSelfLoops++;
        continue;
      }
      const key = edgeKey(newSrc, newTgt, e.name, e.fact, Boolean(e.invalid_at || e.expired_at));
      const existing = targetEdgeMap.get(key);
      if (existing) {
        existing.edge.episodes = Array.from(new Set([...existing.edge.episodes, ...e.episodes]));
        existing.edge.attributes = { ...e.attributes, ...existing.edge.attributes };
        if (e.valid_at && (!existing.edge.valid_at || e.valid_at.getTime() < existing.edge.valid_at.getTime())) {
          existing.edge.valid_at = new Date(e.valid_at.getTime());
        }
        this.entityEdges.delete(e.uuid);
        replacedEdgeMap.set(e.uuid, existing.edge.uuid);
        deduplicatedEdges++;
      } else {
        e.source_node_uuid = newSrc;
        e.target_node_uuid = newTgt;
        targetEdgeMap.set(key, entry);
        movedEdges++;
      }
    }

    let movedMentions = 0;
    const mentionEntries = Array.from(this.episodicEdges.entries());
    for (const [key, edge] of mentionEntries) {
      if (edge.target_node_uuid !== sourceUuid || edge.group_id !== source.group_id) continue;
      affectedEpisodeUuids.add(edge.source_node_uuid);
      this.episodicEdges.delete(key);
      const newKey = `${edge.group_id}::${edge.source_node_uuid}::${targetUuid}`;
      if (!this.episodicEdges.has(newKey)) {
        this.episodicEdges.set(newKey, {
          ...edge,
          uuid: crypto.randomUUID(),
          target_node_uuid: targetUuid,
        });
        movedMentions++;
      }
    }

    // Keep episodicNodes.entity_edges synchronized with MySQL driver
    if ((droppedEdgeUuids.size > 0 || replacedEdgeMap.size > 0) && affectedEpisodeUuids.size > 0) {
      for (const epUuid of affectedEpisodeUuids) {
        const ep = this.episodicNodes.get(epUuid);
        if (!ep || ep.group_id !== source.group_id) continue;
        const nextEdges: string[] = [];
        const seen = new Set<string>();
        for (const eid of ep.entity_edges) {
          if (droppedEdgeUuids.has(eid)) continue;
          const mapped = replacedEdgeMap.get(eid) ?? eid;
          if (!seen.has(mapped)) {
            seen.add(mapped);
            nextEdges.push(mapped);
          }
        }
        ep.entity_edges = nextEdges;
      }
    }

    let movedCommunities = 0;
    const commEntries = Array.from(this.communityEdges.entries());
    for (const [key, edge] of commEntries) {
      if (edge.target_node_uuid !== sourceUuid || edge.group_id !== source.group_id) continue;
      this.communityEdges.delete(key);
      const newKey = `${edge.group_id}::${edge.source_node_uuid}::${targetUuid}`;
      if (!this.communityEdges.has(newKey)) {
        this.communityEdges.set(newKey, {
          ...edge,
          uuid: crypto.randomUUID(),
          target_node_uuid: targetUuid,
        });
        movedCommunities++;
      }
    }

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

    targetEntry.node = {
      ...target,
      labels: mergedLabels,
      attributes: mergedAttributes,
      summary: mergedSummary,
    };
    this.entityNodes.delete(sourceUuid);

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

  private materializeEntity(entry: { node: EntityNode; blob: Uint8Array | null }, withEmbedding = false): EntityNode {
    return {
      ...entry.node,
      labels: [...entry.node.labels],
      attributes: { ...entry.node.attributes },
      created_at: new Date(entry.node.created_at.getTime()),
      name_embedding: withEmbedding ? decodeVectorToArray(entry.blob) : null,
    };
  }

  async getEntityNodeByUuid(uuid: string): Promise<EntityNode | null> {
    const entry = this.entityNodes.get(uuid);
    return entry ? this.materializeEntity(entry, false) : null;
  }

  async getEntityNodesByUuids(uuids: string[], groupId?: string | null): Promise<EntityNode[]> {
    const out: EntityNode[] = [];
    for (const u of uuids) {
      const entry = this.entityNodes.get(u);
      if (entry && (!groupId || entry.node.group_id === groupId)) {
        out.push(this.materializeEntity(entry, false));
      }
    }
    return out;
  }

  async getEntityNodesByNames(names: string[], groupIds: string[]): Promise<EntityNode[]> {
    const nameSet = new Set(names);
    const groupSet = new Set(groupIds);
    return Array.from(this.entityNodes.values())
      .filter((e) => groupSet.has(e.node.group_id) && nameSet.has(e.node.name))
      .map((e) => this.materializeEntity(e, false));
  }

  async getEntityNodesByAttributeValues(
    groupId: string,
    attributes: Record<string, unknown>,
    labels?: string[] | null,
    limit = 15,
  ): Promise<EntityNode[]> {
    const entries = Object.entries(attributes);
    if (entries.length === 0) return [];
    const reqLabels = (labels ?? []).filter((l) => l !== 'Entity');
    return Array.from(this.entityNodes.values())
      .filter((e) => {
        if (e.node.group_id !== groupId) return false;
        if (reqLabels.length > 0 && !reqLabels.every((l) => e.node.labels.includes(l))) return false;
        return entries.every(([k, v]) => e.node.attributes[k] === v);
      })
      .sort((a, b) => a.node.created_at.getTime() - b.node.created_at.getTime())
      .slice(0, limit)
      .map((e) => this.materializeEntity(e, false));
  }

  async getEntityNodesByGroupIds(
    groupIds: string[],
    limit?: number | null,
    uuidCursor?: string | null,
    withEmbeddings = false,
  ): Promise<EntityNode[]> {
    const set = new Set(groupIds);
    const cursorCreatedAt = uuidCursor ? (this.entityNodes.get(uuidCursor)?.node.created_at ?? null) : null;
    let list = Array.from(this.entityNodes.values()).filter(
      (e) => set.has(e.node.group_id) && matchesCreatedAtCursor(e.node.created_at, e.node.uuid, cursorCreatedAt, uuidCursor),
    );
    list.sort((a, b) => b.node.created_at.getTime() - a.node.created_at.getTime() || compareUuidDesc(a.node.uuid, b.node.uuid));
    if (limit !== null && limit !== undefined) list = list.slice(0, limit);
    return list.map((e) => this.materializeEntity(e, withEmbeddings));
  }

  async loadEntityEmbeddingsBulk(uuids: string[]): Promise<Record<string, number[]>> {
    const out: Record<string, number[]> = {};
    for (const u of uuids) {
      const entry = this.entityNodes.get(u);
      const vec = decodeVectorToArray(entry?.blob);
      if (vec) out[u] = vec;
    }
    return out;
  }

  async deleteEntityNodesByUuids(uuids: string[]): Promise<void> {
    const set = new Set(uuids);
    for (const u of uuids) this.entityNodes.delete(u);
    for (const [k, e] of this.entityEdges.entries()) {
      if (set.has(e.edge.source_node_uuid) || set.has(e.edge.target_node_uuid)) this.entityEdges.delete(k);
    }
    for (const [k, e] of this.episodicEdges.entries()) {
      if (set.has(e.target_node_uuid)) this.episodicEdges.delete(k);
    }
    for (const [k, e] of this.communityEdges.entries()) {
      if (set.has(e.target_node_uuid)) this.communityEdges.delete(k);
    }
  }

  // Entity edges
  async saveEntityEdge(edge: EntityEdge): Promise<void> {
    const existing = this.entityEdges.get(edge.uuid);
    const factChanged = existing && existing.edge.fact !== edge.fact;
    const blob =
      encodeVectorBlob(edge.fact_embedding) ?? (factChanged ? null : existing?.blob ?? null);
    this.entityEdges.set(edge.uuid, {
      edge: {
        ...edge,
        episodes: [...(edge.episodes ?? [])],
        attributes: { ...(edge.attributes ?? {}) },
        fact_embedding: null,
        created_at: new Date(edge.created_at.getTime()),
        valid_at: cloneDate(edge.valid_at),
        invalid_at: cloneDate(edge.invalid_at),
        expired_at: cloneDate(edge.expired_at),
        reference_time: cloneDate(edge.reference_time),
      },
      blob,
    });
  }

  async saveEntityEdgesBulk(edges: EntityEdge[]): Promise<void> {
    for (const e of edges) await this.saveEntityEdge(e);
  }

  private materializeEdge(entry: { edge: EntityEdge; blob: Uint8Array | null }, withEmbedding = false): EntityEdge {
    return {
      ...entry.edge,
      episodes: [...entry.edge.episodes],
      attributes: { ...entry.edge.attributes },
      created_at: new Date(entry.edge.created_at.getTime()),
      valid_at: cloneDate(entry.edge.valid_at),
      invalid_at: cloneDate(entry.edge.invalid_at),
      expired_at: cloneDate(entry.edge.expired_at),
      reference_time: cloneDate(entry.edge.reference_time),
      fact_embedding: withEmbedding ? decodeVectorToArray(entry.blob) : null,
    };
  }

  async getEntityEdgeByUuid(uuid: string, groupId?: string | null): Promise<EntityEdge | null> {
    const entry = this.entityEdges.get(uuid);
    if (!entry) return null;
    if (groupId && entry.edge.group_id !== groupId) return null;
    return this.materializeEdge(entry, false);
  }

  async getEntityEdgesByUuids(uuids: string[], groupId?: string | null): Promise<EntityEdge[]> {
    const out: EntityEdge[] = [];
    for (const u of uuids) {
      const e = await this.getEntityEdgeByUuid(u, groupId);
      if (e) out.push(e);
    }
    return out;
  }

  async getEntityEdgesBetweenNodes(sourceUuid: string, targetUuid: string): Promise<EntityEdge[]> {
    return Array.from(this.entityEdges.values())
      .filter((e) => e.edge.source_node_uuid === sourceUuid && e.edge.target_node_uuid === targetUuid)
      .map((e) => this.materializeEdge(e, false));
  }

  async getEntityEdgesByNodeUuid(nodeUuid: string): Promise<EntityEdge[]> {
    return Array.from(this.entityEdges.values())
      .filter((e) => e.edge.source_node_uuid === nodeUuid || e.edge.target_node_uuid === nodeUuid)
      .map((e) => this.materializeEdge(e, false));
  }

  async getEntityEdgesByGroupIds(
    groupIds: string[],
    limit?: number | null,
    uuidCursor?: string | null,
    withEmbeddings = false,
  ): Promise<EntityEdge[]> {
    const set = new Set(groupIds);
    const cursorCreatedAt = uuidCursor ? (this.entityEdges.get(uuidCursor)?.edge.created_at ?? null) : null;
    let list = Array.from(this.entityEdges.values()).filter(
      (e) => set.has(e.edge.group_id) && matchesCreatedAtCursor(e.edge.created_at, e.edge.uuid, cursorCreatedAt, uuidCursor),
    );
    list.sort((a, b) => b.edge.created_at.getTime() - a.edge.created_at.getTime() || compareUuidDesc(a.edge.uuid, b.edge.uuid));
    if (limit !== null && limit !== undefined) list = list.slice(0, limit);
    return list.map((e) => this.materializeEdge(e, withEmbeddings));
  }

  async loadEdgeEmbeddingsBulk(uuids: string[]): Promise<Record<string, number[]>> {
    const out: Record<string, number[]> = {};
    for (const u of uuids) {
      const vec = decodeVectorToArray(this.entityEdges.get(u)?.blob);
      if (vec) out[u] = vec;
    }
    return out;
  }

  async deleteEntityEdge(uuid: string): Promise<void> {
    this.entityEdges.delete(uuid);
  }

  async deleteEntityEdgesByUuids(uuids: string[]): Promise<void> {
    for (const u of uuids) this.entityEdges.delete(u);
  }

  // Episodic edges
  async saveEpisodicEdgesBulk(edges: EpisodicEdge[]): Promise<void> {
    for (const edge of edges) {
      const key = `${edge.group_id}::${edge.source_node_uuid}::${edge.target_node_uuid}`;
      this.episodicEdges.set(key, { ...edge, created_at: new Date(edge.created_at.getTime()) });
    }
  }

  async getEpisodicEdgesByGroupIds(groupIds?: string[] | null): Promise<EpisodicEdge[]> {
    const set = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    return Array.from(this.episodicEdges.values())
      .filter((e) => !set || set.has(e.group_id))
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
      .map((e) => ({ ...e, created_at: new Date(e.created_at.getTime()) }));
  }

  async getMentionedNodesByEpisodeUuids(episodeUuids: string[]): Promise<EntityNode[]> {
    const epSet = new Set(episodeUuids);
    const nodeIds = new Set<string>();
    for (const edge of this.episodicEdges.values()) {
      if (epSet.has(edge.source_node_uuid)) nodeIds.add(edge.target_node_uuid);
    }
    return this.getEntityNodesByUuids(Array.from(nodeIds));
  }

  async countEpisodeMentionsForEntity(entityUuid: string, groupId: string): Promise<number> {
    let count = 0;
    for (const edge of this.episodicEdges.values()) {
      if (edge.target_node_uuid === entityUuid && edge.group_id === groupId) count++;
    }
    return count;
  }

  // Communities
  async saveCommunityNode(node: CommunityNode): Promise<void> {
    const existing = this.communityNodes.get(node.uuid);
    const nameChanged = existing && existing.node.name !== node.name;
    const blob =
      encodeVectorBlob(node.name_embedding) ?? (nameChanged ? null : existing?.blob ?? null);
    this.communityNodes.set(node.uuid, {
      node: {
        ...node,
        labels: node.labels.length > 0 ? [...node.labels] : ['Community'],
        name_embedding: null,
        created_at: new Date(node.created_at.getTime()),
      },
      blob,
    });
  }

  async saveCommunityNodesBulk(nodes: CommunityNode[]): Promise<void> {
    for (const n of nodes) await this.saveCommunityNode(n);
  }

  async saveCommunityEdgesBulk(edges: CommunityEdge[]): Promise<void> {
    for (const e of edges) {
      const key = `${e.group_id}::${e.source_node_uuid}::${e.target_node_uuid}`;
      this.communityEdges.set(key, { ...e, created_at: new Date(e.created_at.getTime()) });
    }
  }

  async getCommunityNodesByGroupIds(groupIds: string[], limit?: number | null): Promise<CommunityNode[]> {
    const set = new Set(groupIds);
    let list = Array.from(this.communityNodes.values())
      .filter((c) => set.has(c.node.group_id))
      .sort((a, b) => b.node.created_at.getTime() - a.node.created_at.getTime());
    if (limit !== null && limit !== undefined) list = list.slice(0, limit);
    return list.map((c) => ({ ...c.node, labels: [...c.node.labels] }));
  }

  async getCommunityEdgesByGroupIds(groupIds?: string[] | null): Promise<CommunityEdge[]> {
    const set = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    return Array.from(this.communityEdges.values())
      .filter((e) => !set || set.has(e.group_id))
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
      .map((e) => ({ ...e, created_at: new Date(e.created_at.getTime()) }));
  }

  async getCommunitiesByEntityUuids(entityUuids: string[]): Promise<CommunityNode[]> {
    const entSet = new Set(entityUuids);
    const commIds = new Set<string>();
    for (const e of this.communityEdges.values()) {
      if (entSet.has(e.target_node_uuid)) commIds.add(e.source_node_uuid);
    }
    return Array.from(commIds)
      .map((id) => this.communityNodes.get(id)?.node)
      .filter((c): c is CommunityNode => Boolean(c))
      .map((c) => ({ ...c, labels: [...c.labels] }));
  }

  async loadCommunityEmbeddingsBulk(uuids: string[]): Promise<Record<string, number[]>> {
    const out: Record<string, number[]> = {};
    for (const u of uuids) {
      const vec = decodeVectorToArray(this.communityNodes.get(u)?.blob);
      if (vec) out[u] = vec;
    }
    return out;
  }

  async removeCommunities(groupIds?: string[] | null): Promise<void> {
    if (!groupIds || groupIds.length === 0) {
      this.communityEdges.clear();
      this.communityNodes.clear();
      return;
    }
    const set = new Set(groupIds);
    for (const [k, e] of this.communityEdges.entries()) {
      if (set.has(e.group_id)) this.communityEdges.delete(k);
    }
    for (const [k, c] of this.communityNodes.entries()) {
      if (set.has(c.node.group_id)) this.communityNodes.delete(k);
    }
  }

  async determineEntityCommunity(
    entity: EntityNode,
  ): Promise<{ community: CommunityNode | null; isNew: boolean }> {
    for (const edge of this.communityEdges.values()) {
      if (edge.target_node_uuid === entity.uuid) {
        const comm = this.communityNodes.get(edge.source_node_uuid)?.node ?? null;
        if (comm) return { community: { ...comm, labels: [...comm.labels] }, isNew: false };
      }
    }
    const neighbors = new Set<string>();
    for (const { edge } of this.entityEdges.values()) {
      if (edge.group_id !== entity.group_id) continue;
      if (edge.source_node_uuid === entity.uuid) neighbors.add(edge.target_node_uuid);
      if (edge.target_node_uuid === entity.uuid) neighbors.add(edge.source_node_uuid);
    }
    const counts = new Map<string, number>();
    for (const ce of this.communityEdges.values()) {
      if (neighbors.has(ce.target_node_uuid)) {
        counts.set(ce.source_node_uuid, (counts.get(ce.source_node_uuid) ?? 0) + 1);
      }
    }
    let bestId: string | null = null;
    let bestCount = 0;
    for (const [cid, cnt] of counts.entries()) {
      if (cnt > bestCount) {
        bestCount = cnt;
        bestId = cid;
      }
    }
    if (!bestId) return { community: null, isNew: false };
    const comm = this.communityNodes.get(bestId)?.node ?? null;
    return { community: comm ? { ...comm, labels: [...comm.labels] } : null, isNew: comm !== null };
  }

  async getEntityNeighborProjection(groupId: string): Promise<Record<string, NeighborCount[]>> {
    const adj = new Map<string, Map<string, number>>();
    for (const { node } of this.entityNodes.values()) {
      if (node.group_id === groupId) adj.set(node.uuid, new Map());
    }
    for (const { edge } of this.entityEdges.values()) {
      if (edge.group_id !== groupId || edge.source_node_uuid === edge.target_node_uuid) continue;
      const ms = adj.get(edge.source_node_uuid);
      const mt = adj.get(edge.target_node_uuid);
      if (ms && mt) {
        ms.set(edge.target_node_uuid, (ms.get(edge.target_node_uuid) ?? 0) + 1);
        mt.set(edge.source_node_uuid, (mt.get(edge.source_node_uuid) ?? 0) + 1);
      }
    }
    const out: Record<string, NeighborCount[]> = {};
    for (const [uuid, map] of adj.entries()) {
      out[uuid] = Array.from(map.entries()).map(([node_uuid, edge_count]) => ({ node_uuid, edge_count }));
    }
    return out;
  }

  // Sagas
  async saveSagaNode(node: SagaNode): Promise<void> {
    this.sagaNodes.set(node.uuid, {
      ...node,
      labels: node.labels.length > 0 ? [...node.labels] : ['Saga'],
      created_at: new Date(node.created_at.getTime()),
      last_summarized_at: cloneDate(node.last_summarized_at),
      last_summarized_episode_valid_at: cloneDate(node.last_summarized_episode_valid_at),
    });
  }

  async getSagaByUuid(uuid: string): Promise<SagaNode | null> {
    const s = this.sagaNodes.get(uuid);
    return s ? { ...s, labels: [...s.labels] } : null;
  }

  async getSagasByGroupIds(groupIds: string[]): Promise<SagaNode[]> {
    const set = new Set(groupIds);
    return Array.from(this.sagaNodes.values())
      .filter((s) => set.has(s.group_id))
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
      .map((s) => ({ ...s, labels: [...s.labels] }));
  }

  async saveHasEpisodeEdge(edge: HasEpisodeEdge): Promise<void> {
    const key = `${edge.group_id}::${edge.source_node_uuid}::${edge.target_node_uuid}`;
    this.hasEpisodeEdges.set(key, { ...edge, created_at: new Date(edge.created_at.getTime()) });
  }

  async getHasEpisodeEdgesByGroupIds(groupIds?: string[] | null): Promise<HasEpisodeEdge[]> {
    const set = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    return Array.from(this.hasEpisodeEdges.values())
      .filter((e) => !set || set.has(e.group_id))
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
      .map((e) => ({ ...e, created_at: new Date(e.created_at.getTime()) }));
  }

  async saveNextEpisodeEdge(edge: NextEpisodeEdge): Promise<void> {
    const key = `${edge.group_id}::${edge.source_node_uuid}::${edge.target_node_uuid}`;
    this.nextEpisodeEdges.set(key, { ...edge, created_at: new Date(edge.created_at.getTime()) });
  }

  async getNextEpisodeEdgesByGroupIds(groupIds?: string[] | null): Promise<NextEpisodeEdge[]> {
    const set = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    return Array.from(this.nextEpisodeEdges.values())
      .filter((e) => !set || set.has(e.group_id))
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
      .map((e) => ({ ...e, created_at: new Date(e.created_at.getTime()) }));
  }

  async repairSagaOnEpisodeRemoval(episodeUuid: string, groupId: string): Promise<void> {
    const prevIds: string[] = [];
    const nextIds: string[] = [];
    for (const edge of this.nextEpisodeEdges.values()) {
      if (edge.group_id !== groupId) continue;
      if (edge.target_node_uuid === episodeUuid) prevIds.push(edge.source_node_uuid);
      if (edge.source_node_uuid === episodeUuid) nextIds.push(edge.target_node_uuid);
    }

    if (prevIds.length > 0 && nextIds.length > 0) {
      const now = new Date();
      for (const prev of prevIds) {
        for (const next of nextIds) {
          if (prev === next) continue;
          const key = `${groupId}::${prev}::${next}`;
          if (!this.nextEpisodeEdges.has(key)) {
            this.nextEpisodeEdges.set(key, {
              uuid: crypto.randomUUID(),
              group_id: groupId,
              source_node_uuid: prev,
              target_node_uuid: next,
              created_at: now,
            });
          }
        }
      }
    }

    for (const saga of this.sagaNodes.values()) {
      if (saga.group_id !== groupId) continue;
      if (saga.first_episode_uuid !== episodeUuid && saga.last_episode_uuid !== episodeUuid) {
        continue;
      }

      const remainingEps: EpisodicNode[] = [];
      for (const he of this.hasEpisodeEdges.values()) {
        if (he.source_node_uuid !== saga.uuid || he.target_node_uuid === episodeUuid) continue;
        const ep = this.episodicNodes.get(he.target_node_uuid);
        if (ep && ep.group_id === groupId) remainingEps.push(ep);
      }
      remainingEps.sort(
        (a, b) =>
          a.valid_at.getTime() - b.valid_at.getTime() ||
          a.created_at.getTime() - b.created_at.getTime(),
      );

      if (saga.first_episode_uuid === episodeUuid) {
        saga.first_episode_uuid = nextIds[0] ?? remainingEps[0]?.uuid ?? null;
      }
      if (saga.last_episode_uuid === episodeUuid) {
        saga.last_episode_uuid =
          prevIds[0] ?? remainingEps[remainingEps.length - 1]?.uuid ?? null;
      }
    }
  }

  async getSagaPreviousEpisodeUuid(
    sagaUuid: string,
    excludeEpisodeUuid: string,
    groupId: string,
  ): Promise<string | null> {
    const eps: EpisodicNode[] = [];
    for (const he of this.hasEpisodeEdges.values()) {
      if (he.source_node_uuid === sagaUuid && he.target_node_uuid !== excludeEpisodeUuid) {
        const ep = this.episodicNodes.get(he.target_node_uuid);
        if (ep && ep.group_id === groupId) eps.push(ep);
      }
    }
    eps.sort((a, b) => b.valid_at.getTime() - a.valid_at.getTime() || b.created_at.getTime() - a.created_at.getTime());
    return eps[0]?.uuid ?? null;
  }

  async getSagaEpisodeContents(
    sagaUuid: string,
    since: Date | null,
    limit: number,
  ): Promise<SagaEpisodeContentRow[]> {
    const saga = this.sagaNodes.get(sagaUuid);
    if (!saga) return [];
    const rows: SagaEpisodeContentRow[] = [];
    for (const he of this.hasEpisodeEdges.values()) {
      if (he.source_node_uuid !== sagaUuid) continue;
      const ep = this.episodicNodes.get(he.target_node_uuid);
      if (!ep || ep.group_id !== saga.group_id || !ep.content) continue;
      if (since && ep.created_at.getTime() <= since.getTime()) continue;
      rows.push({
        content: ep.content,
        valid_at: ep.valid_at,
        created_at: ep.created_at,
      });
    }
    rows.sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || (a.valid_at?.getTime() ?? 0) - (b.valid_at?.getTime() ?? 0));
    return rows.slice(0, limit);
  }

  // Search
  async nodeFulltextSearch(
    query: string,
    searchFilter: SearchFilters,
    groupIds: string[] | null,
    limit: number,
  ): Promise<EntityNode[]> {
    return Array.from(this.entityNodes.values())
      .map((e) => this.materializeEntity(e, false))
      .filter((n) => matchesNodeFilters(n, searchFilter, groupIds))
      .map((n) => ({ n, score: lexicalBm25Score(query, `${n.name} ${n.summary}`) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.n);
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
    const scored: Array<{ node: EntityNode; score: number }> = [];
    for (const entry of this.entityNodes.values()) {
      const node = this.materializeEntity(entry, false);
      if (!matchesNodeFilters(node, searchFilter, groupIds)) continue;
      const vec = decodeVectorBlob(entry.blob);
      if (!vec || vec.length !== queryNorm.length) continue;
      const score = dotProductNormalized(queryNorm, vec);
      if (score > minScore) scored.push({ node, score });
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
    const groupSet = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    const visited = new Set<string>(originNodeUuids);
    const discovered = new Set<string>();
    let frontier = Array.from(new Set(originNodeUuids));

    for (let depth = 0; depth < bfsMaxDepth && frontier.length > 0; depth++) {
      const next = new Set<string>();
      const fSet = new Set(frontier);
      for (const { edge } of this.entityEdges.values()) {
        if (groupSet && !groupSet.has(edge.group_id)) continue;
        if (fSet.has(edge.source_node_uuid) && !visited.has(edge.target_node_uuid)) {
          visited.add(edge.target_node_uuid);
          discovered.add(edge.target_node_uuid);
          next.add(edge.target_node_uuid);
        }
        if (fSet.has(edge.target_node_uuid) && !visited.has(edge.source_node_uuid)) {
          visited.add(edge.source_node_uuid);
          discovered.add(edge.source_node_uuid);
          next.add(edge.source_node_uuid);
        }
      }
      if (depth === 0) {
        for (const edge of this.episodicEdges.values()) {
          if (groupSet && !groupSet.has(edge.group_id)) continue;
          if (fSet.has(edge.source_node_uuid) && !visited.has(edge.target_node_uuid)) {
            visited.add(edge.target_node_uuid);
            discovered.add(edge.target_node_uuid);
            next.add(edge.target_node_uuid);
          }
        }
      }
      frontier = Array.from(next);
    }

    const nodes = await this.getEntityNodesByUuids(Array.from(discovered));
    return nodes.filter((n) => matchesNodeFilters(n, searchFilter, groupIds)).slice(0, limit);
  }

  private buildNodeMap(): Map<string, EntityNode> {
    const map = new Map<string, EntityNode>();
    for (const [u, entry] of this.entityNodes.entries()) {
      map.set(u, this.materializeEntity(entry, false));
    }
    return map;
  }

  async edgeFulltextSearch(
    query: string,
    searchFilter: SearchFilters,
    groupIds: string[] | null,
    limit: number,
  ): Promise<EntityEdge[]> {
    const nodeMap = this.buildNodeMap();
    return Array.from(this.entityEdges.values())
      .map((e) => this.materializeEdge(e, false))
      .filter((e) => matchesEdgeFilters(e, searchFilter, groupIds, nodeMap))
      .map((e) => ({ e, score: lexicalBm25Score(query, `${e.name} ${e.fact}`) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.e);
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
    const nodeMap = this.buildNodeMap();
    const scored: Array<{ edge: EntityEdge; score: number }> = [];
    for (const entry of this.entityEdges.values()) {
      const edge = this.materializeEdge(entry, false);
      if (sourceNodeUuid && edge.source_node_uuid !== sourceNodeUuid) continue;
      if (targetNodeUuid && edge.target_node_uuid !== targetNodeUuid) continue;
      if (!matchesEdgeFilters(edge, searchFilter, groupIds, nodeMap)) continue;
      const vec = decodeVectorBlob(entry.blob);
      if (!vec || vec.length !== queryNorm.length) continue;
      const score = dotProductNormalized(queryNorm, vec);
      if (score > minScore) scored.push({ edge, score });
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
    const groupSet = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    const nodeMap = this.buildNodeMap();
    const visitedNodes = new Set<string>(originNodeUuids);
    const collected = new Map<string, EntityEdge>();
    let frontier = Array.from(new Set(originNodeUuids));

    for (let depth = 0; depth < bfsMaxDepth && frontier.length > 0 && collected.size < limit * 3; depth++) {
      const next = new Set<string>();
      const fSet = new Set(frontier);
      for (const entry of this.entityEdges.values()) {
        const edge = this.materializeEdge(entry, false);
        if (
          (fSet.has(edge.source_node_uuid) || fSet.has(edge.target_node_uuid)) &&
          matchesEdgeFilters(edge, searchFilter, groupIds, nodeMap)
        ) {
          collected.set(edge.uuid, edge);
          if (!visitedNodes.has(edge.source_node_uuid)) {
            visitedNodes.add(edge.source_node_uuid);
            next.add(edge.source_node_uuid);
          }
          if (!visitedNodes.has(edge.target_node_uuid)) {
            visitedNodes.add(edge.target_node_uuid);
            next.add(edge.target_node_uuid);
          }
        }
      }
      if (depth === 0) {
        for (const edge of this.episodicEdges.values()) {
          if (groupSet && !groupSet.has(edge.group_id)) continue;
          if (fSet.has(edge.source_node_uuid) && !visitedNodes.has(edge.target_node_uuid)) {
            visitedNodes.add(edge.target_node_uuid);
            next.add(edge.target_node_uuid);
          }
        }
      }
      frontier = Array.from(next);
    }

    return Array.from(collected.values()).slice(0, limit);
  }

  async episodeFulltextSearch(
    query: string,
    _searchFilter: SearchFilters,
    groupIds: string[] | null,
    limit: number,
  ): Promise<EpisodicNode[]> {
    const groupSet = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    return Array.from(this.episodicNodes.values())
      .filter((ep) => !groupSet || groupSet.has(ep.group_id))
      .map((ep) => ({ ep, score: lexicalBm25Score(query, `${ep.name} ${ep.source_description} ${ep.content}`) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.ep);
  }

  async communityFulltextSearch(
    query: string,
    groupIds: string[] | null,
    limit: number,
  ): Promise<CommunityNode[]> {
    const groupSet = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    return Array.from(this.communityNodes.values())
      .map((c) => ({ ...c.node, labels: [...c.node.labels] }))
      .filter((c) => !groupSet || groupSet.has(c.group_id))
      .map((c) => ({ c, score: lexicalBm25Score(query, `${c.name} ${c.summary}`) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.c);
  }

  async communitySimilaritySearch(
    searchVector: number[],
    groupIds: string[] | null,
    limit: number,
    minScore: number,
  ): Promise<CommunityNode[]> {
    if (searchVector.length === 0) return [];
    const queryNorm = normalizeL2(searchVector);
    const groupSet = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    const scored: Array<{ comm: CommunityNode; score: number }> = [];
    for (const entry of this.communityNodes.values()) {
      if (groupSet && !groupSet.has(entry.node.group_id)) continue;
      const vec = decodeVectorBlob(entry.blob);
      if (!vec || vec.length !== queryNorm.length) continue;
      const score = dotProductNormalized(queryNorm, vec);
      if (score > minScore) scored.push({ comm: { ...entry.node, labels: [...entry.node.labels] }, score });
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
    const filteredSet = new Set(filtered);
    const distances = new Map<string, number>();

    for (const { edge } of this.entityEdges.values()) {
      if (edge.source_node_uuid === centerNodeUuid && filteredSet.has(edge.target_node_uuid)) {
        distances.set(edge.target_node_uuid, 1);
      } else if (edge.target_node_uuid === centerNodeUuid && filteredSet.has(edge.source_node_uuid)) {
        distances.set(edge.source_node_uuid, 1);
      }
    }
    for (const u of filtered) {
      if (!distances.has(u)) distances.set(u, Number.POSITIVE_INFINITY);
    }
    filtered.sort((a, b) => (distances.get(a) ?? Infinity) - (distances.get(b) ?? Infinity));

    const ordered = [...filtered];
    if (nodeUuids.includes(centerNodeUuid)) {
      distances.set(centerNodeUuid, 0.1);
      ordered.unshift(centerNodeUuid);
    }

    const uuids: string[] = [];
    const scores: number[] = [];
    for (const u of ordered) {
      const dist = distances.get(u) ?? Infinity;
      const score = dist === Infinity ? 0 : 1 / dist;
      if (score >= minScore) {
        uuids.push(u);
        scores.push(score);
      }
    }
    return { uuids, scores };
  }

  async episodeMentionsCounts(nodeUuids: string[]): Promise<Record<string, number>> {
    const set = new Set(nodeUuids);
    const counts: Record<string, number> = {};
    for (const edge of this.episodicEdges.values()) {
      if (set.has(edge.target_node_uuid)) {
        counts[edge.target_node_uuid] = (counts[edge.target_node_uuid] ?? 0) + 1;
      }
    }
    return counts;
  }

  async inspectGroup(groupId: string): Promise<RemovalCounts> {
    const count = <T>(items: Map<string, T>, matches: (item: T) => boolean) => {
      let total = 0;
      for (const item of items.values()) if (matches(item)) total++;
      return total;
    };
    const belongs = (row: { group_id: string }) => row.group_id === groupId;
    return {
      graph: count(this.entityNodes, v => belongs(v.node)) + count(this.entityEdges, v => belongs(v.edge)) +
        count(this.episodicNodes, belongs) + count(this.episodicEdges, belongs) +
        count(this.communityNodes, v => belongs(v.node)) + count(this.communityEdges, belongs) +
        count(this.sagaNodes, belongs) + count(this.hasEpisodeEdges, belongs) + count(this.nextEpisodeEdges, belongs),
      skills: count(this.skills, v => belongs(v.skill)),
      profiles: count(this.profileTraits, belongs),
      sessions: count(this.sessionDigests, belongs),
      pitfalls: count(this.pitfalls, v => belongs(v.pitfall)),
      blueprints: count(this.blueprints, v => belongs(v.blueprint)),
      ontologies: Number(this.ontologies.has(groupId)),
      jobs: count(this.jobs, belongs),
      active_jobs: count(this.jobs, v => belongs(v) && v.status !== 'completed' && v.status !== 'failed'),
    };
  }

  async removeGroup(groupId: string, expected: RemovalCounts): Promise<boolean> {
    if (!groupId || !canRemoveGroup(await this.inspectGroup(groupId), expected)) return false;
    await this.clearData([groupId]);
    await this.clearGroupLearningAndOntology([groupId]);
    for (const [id, job] of this.jobs) if (job.group_id === groupId) this.jobs.delete(id);
    return true;
  }

  async clearData(groupIds?: string[] | null): Promise<void> {
    if (!groupIds || groupIds.length === 0) {
      this.episodicNodes.clear();
      this.entityNodes.clear();
      this.entityEdges.clear();
      this.episodicEdges.clear();
      this.communityNodes.clear();
      this.communityEdges.clear();
      this.sagaNodes.clear();
      this.hasEpisodeEdges.clear();
      this.nextEpisodeEdges.clear();
      return;
    }
    const set = new Set(groupIds);
    for (const [k, v] of this.episodicNodes.entries()) if (set.has(v.group_id)) this.episodicNodes.delete(k);
    for (const [k, v] of this.entityNodes.entries()) if (set.has(v.node.group_id)) this.entityNodes.delete(k);
    for (const [k, v] of this.entityEdges.entries()) if (set.has(v.edge.group_id)) this.entityEdges.delete(k);
    for (const [k, v] of this.episodicEdges.entries()) if (set.has(v.group_id)) this.episodicEdges.delete(k);
    for (const [k, v] of this.communityNodes.entries()) if (set.has(v.node.group_id)) this.communityNodes.delete(k);
    for (const [k, v] of this.communityEdges.entries()) if (set.has(v.group_id)) this.communityEdges.delete(k);
    for (const [k, v] of this.sagaNodes.entries()) if (set.has(v.group_id)) this.sagaNodes.delete(k);
    for (const [k, v] of this.hasEpisodeEdges.entries()) if (set.has(v.group_id)) this.hasEpisodeEdges.delete(k);
    for (const [k, v] of this.nextEpisodeEdges.entries()) if (set.has(v.group_id)) this.nextEpisodeEdges.delete(k);
  }

  async clearGroupLearningAndOntology(groupIds: string[]): Promise<void> {
    if (groupIds.length === 0) return;
    const set = new Set(groupIds);
    for (const gid of groupIds) this.ontologies.delete(gid);
    for (const [k, v] of this.skills.entries()) if (set.has(v.skill.group_id)) this.skills.delete(k);
    for (const [k, v] of this.profileTraits.entries()) if (set.has(v.group_id)) this.profileTraits.delete(k);
    for (const [k, v] of this.sessionDigests.entries()) if (set.has(v.group_id)) this.sessionDigests.delete(k);
    for (const [k, v] of this.pitfalls.entries()) if (set.has(v.pitfall.group_id)) this.pitfalls.delete(k);
    for (const [k, v] of this.blueprints.entries()) if (set.has(v.blueprint.group_id)) this.blueprints.delete(k);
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
    const lookupGroup = (table: string, uuid: string): string | null => {
      switch (table) {
        case 'episodic_nodes':
          return this.episodicNodes.get(uuid)?.group_id ?? null;
        case 'entity_nodes':
          return this.entityNodes.get(uuid)?.node.group_id ?? null;
        case 'entity_edges':
          return this.entityEdges.get(uuid)?.edge.group_id ?? null;
        case 'episodic_edges':
          for (const e of this.episodicEdges.values()) if (e.uuid === uuid) return e.group_id;
          return null;
        case 'community_nodes':
          return this.communityNodes.get(uuid)?.node.group_id ?? null;
        case 'community_edges':
          for (const e of this.communityEdges.values()) if (e.uuid === uuid) return e.group_id;
          return null;
        case 'saga_nodes':
          return this.sagaNodes.get(uuid)?.group_id ?? null;
        case 'has_episode_edges':
          for (const e of this.hasEpisodeEdges.values()) if (e.uuid === uuid) return e.group_id;
          return null;
        case 'next_episode_edges':
          for (const e of this.nextEpisodeEdges.values()) if (e.uuid === uuid) return e.group_id;
          return null;
        case 'agent_skills':
          return this.skills.get(uuid)?.skill.group_id ?? null;
        case 'user_profiles':
          return this.profileTraits.get(uuid)?.group_id ?? null;
        case 'session_digests':
          return this.sessionDigests.get(uuid)?.group_id ?? null;
        case 'pitfall_records':
          return this.pitfalls.get(uuid)?.pitfall.group_id ?? null;
        case 'design_blueprints':
          return this.blueprints.get(uuid)?.blueprint.group_id ?? null;
        default:
          return null;
      }
    };

    const conflicts: Array<{ table: string; uuid: string }> = [];
    for (const check of checks) {
      const seen = new Map<string, string>();
      for (const item of check.items) {
        const prev = seen.get(item.uuid);
        if (prev && prev !== item.group_id) {
          conflicts.push({ table: check.table, uuid: item.uuid });
        }
        seen.set(item.uuid, item.group_id);
        const existingGroup = lookupGroup(check.table, item.uuid);
        if (existingGroup && existingGroup !== item.group_id) {
          conflicts.push({ table: check.table, uuid: item.uuid });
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
    const nodes = await this.getEntityNodesByUuids(uuids, null);
    if (allowedGroups && allowedGroups.length > 0) {
      const allowedSet = new Set(allowedGroups);
      if (nodes.some((n) => !allowedSet.has(n.group_id))) {
        return { deletedCount: 0, forbiddenGroup: true };
      }
    }
    const connected = new Set<string>();
    for (const { edge } of this.entityEdges.values()) {
      connected.add(`${edge.group_id}::${edge.source_node_uuid}`);
      connected.add(`${edge.group_id}::${edge.target_node_uuid}`);
    }
    for (const ee of this.episodicEdges.values()) {
      connected.add(`${ee.group_id}::${ee.target_node_uuid}`);
    }
    const orphanUuids = nodes
      .filter((n) => !connected.has(`${n.group_id}::${n.uuid}`))
      .map((n) => n.uuid);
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
    const edges = await this.getEntityEdgesByUuids(uuids, null);
    if (allowedGroups && allowedGroups.length > 0) {
      const allowedSet = new Set(allowedGroups);
      if (edges.some((e) => !allowedSet.has(e.group_id))) {
        return { deletedCount: 0, forbiddenGroup: true };
      }
    }
    const invalidUuids = edges
      .filter((e) => e.invalid_at !== null || e.expired_at !== null)
      .map((e) => e.uuid);
    if (invalidUuids.length > 0) {
      await this.deleteEntityEdgesByUuids(invalidUuids);
    }
    return { deletedCount: invalidUuids.length, forbiddenGroup: false };
  }

  async listGroupIds(): Promise<string[]> {
    const groups = new Set<string>();
    for (const v of this.entityNodes.values()) groups.add(v.node.group_id);
    for (const v of this.episodicNodes.values()) groups.add(v.group_id);
    for (const v of this.communityNodes.values()) groups.add(v.node.group_id);
    for (const v of this.sagaNodes.values()) groups.add(v.group_id);
    for (const v of this.skills.values()) groups.add(v.skill.group_id);
    for (const v of this.profileTraits.values()) groups.add(v.group_id);
    for (const v of this.sessionDigests.values()) groups.add(v.group_id);
    for (const v of this.pitfalls.values()) groups.add(v.pitfall.group_id);
    for (const v of this.blueprints.values()) groups.add(v.blueprint.group_id);
    return Array.from(groups).sort();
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
    const allKnownGroups = hasExplicitFilter
      ? resolvedGroups
      : Array.from(
          new Set([
            ...resolvedGroups,
            ...Array.from(this.entityNodes.values()).map((e) => e.node.group_id),
            ...Array.from(this.entityEdges.values()).map((e) => e.edge.group_id),
            ...Array.from(this.episodicNodes.values()).map((e) => e.group_id),
            ...Array.from(this.communityNodes.values()).map((e) => e.node.group_id),
            ...Array.from(this.sagaNodes.values()).map((e) => e.group_id),
          ]),
        );
    const groupSet = hasExplicitFilter ? new Set(resolvedGroups) : null;
    const inGroup = (gid: string) => !groupSet || groupSet.has(gid);

    const initialNodes = await this.getEntityNodesByGroupIds(allKnownGroups, safeLimit);
    const edges = await this.getEntityEdgesByGroupIds(allKnownGroups, safeLimit * 2);
    const episodes =
      episodeLimit > 0 ? await this.getEpisodicNodesByGroupIds(allKnownGroups, episodeLimit) : [];
    const communities = await this.getCommunityNodesByGroupIds(allKnownGroups, safeLimit);
    const sagas = await this.getSagasByGroupIds(allKnownGroups);
    const community_edges = Array.from(this.communityEdges.values())
      .filter((ce) => inGroup(ce.group_id))
      .slice(0, safeLimit * 4);

    const nodeMap = new Map(initialNodes.map((n) => [n.uuid, n]));
    for (const edge of edges) {
      if (!nodeMap.has(edge.source_node_uuid)) {
        const src = this.entityNodes.get(edge.source_node_uuid);
        if (src && inGroup(src.node.group_id)) {
          nodeMap.set(src.node.uuid, this.materializeEntity(src, false));
        }
      }
      if (!nodeMap.has(edge.target_node_uuid)) {
        const dst = this.entityNodes.get(edge.target_node_uuid);
        if (dst && inGroup(dst.node.group_id)) {
          nodeMap.set(dst.node.uuid, this.materializeEntity(dst, false));
        }
      }
    }

    const totalEntities = Array.from(this.entityNodes.values()).filter((n) =>
      inGroup(n.node.group_id),
    ).length;
    const allEdgesInGroups = Array.from(this.entityEdges.values()).filter((e) =>
      inGroup(e.edge.group_id),
    );
    const totalEpisodes = Array.from(this.episodicNodes.values()).filter((ep) =>
      inGroup(ep.group_id),
    ).length;
    const totalCommunities = Array.from(this.communityNodes.values()).filter((c) =>
      inGroup(c.node.group_id),
    ).length;

    return {
      group_ids: resolvedGroups,
      nodes: Array.from(nodeMap.values()),
      edges,
      episodes,
      communities,
      community_edges,
      sagas,
      counts: {
        entities: totalEntities,
        edges: allEdgesInGroups.length,
        episodes: totalEpisodes,
        communities: totalCommunities,
        sagas: sagas.length,
        invalidated_edges: allEdgesInGroups.filter(
          (e) => e.edge.invalid_at !== null || e.edge.expired_at !== null,
        ).length,
      },
    };
  }

  async createIngestionJob(job: IngestionJobRecord): Promise<void> {
    this.jobs.set(job.job_id, {
      ...job,
      payload: { ...job.payload },
      result: job.result ? { ...job.result } : null,
      created_at: new Date(job.created_at.getTime()),
      started_at: cloneDate(job.started_at),
      completed_at: cloneDate(job.completed_at),
    });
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
    const existing = this.jobs.get(jobId);
    if (!existing) return;
    this.jobs.set(jobId, {
      ...existing,
      status: patch.status,
      workflow_instance_id:
        patch.workflow_instance_id !== undefined ? patch.workflow_instance_id : existing.workflow_instance_id,
      result: patch.result !== undefined ? patch.result : existing.result,
      error_message: patch.error_message !== undefined ? patch.error_message : existing.error_message,
      started_at: patch.started_at !== undefined ? cloneDate(patch.started_at) : existing.started_at,
      completed_at: patch.completed_at !== undefined ? cloneDate(patch.completed_at) : existing.completed_at,
    });
  }

  async getIngestionJob(jobId: string): Promise<IngestionJobRecord | null> {
    const j = this.jobs.get(jobId);
    return j ? { ...j } : null;
  }

  async listIngestionJobs(
    groupId?: string | null,
    limit = 50,
    allowedGroups?: string[] | null,
  ): Promise<IngestionJobRecord[]> {
    const allowedSet = allowedGroups && allowedGroups.length > 0 ? new Set(allowedGroups) : null;
    return Array.from(this.jobs.values())
      .filter((j) => (!groupId || j.group_id === groupId) && (!allowedSet || allowedSet.has(j.group_id)))
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
      .slice(0, Math.max(1, Math.floor(limit || 50)));
  }

  async getOntologyConfig(groupId: string): Promise<OntologyConfig | null> {
    const cfg = this.ontologies.get(groupId);
    return cfg ? structuredClone(cfg) : null;
  }

  async listOntologyConfigs(groupIds?: string[] | null): Promise<OntologyConfig[]> {
    const set = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    return Array.from(this.ontologies.values())
      .filter((cfg) => !set || set.has(cfg.group_id))
      .map((cfg) => structuredClone(cfg));
  }

  async saveOntologyConfig(config: OntologyConfig): Promise<void> {
    this.ontologies.set(config.group_id, structuredClone({ ...config, updated_at: new Date() }));
  }

  // -------------------------------------------------------------------------
  // Learning Loop storage (exact parity with MySQL57GraphDriver)
  // -------------------------------------------------------------------------

  private cloneSkill(entry: { skill: AgentSkill; blob: Uint8Array | null }): AgentSkill {
    return {
      ...entry.skill,
      triggers: [...entry.skill.triggers],
      tags: [...entry.skill.tags],
      history: entry.skill.history.map((h) => ({ ...h })),
      last_used_at: cloneDate(entry.skill.last_used_at),
      created_at: new Date(entry.skill.created_at.getTime()),
      updated_at: new Date(entry.skill.updated_at.getTime()),
      embedding: null,
    };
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
    const groupId = input.group_id.trim().slice(0, 128) || 'main';
    const slug = normalizeSkillSlug(input.slug);
    const name = input.name.trim().slice(0, 191);
    const description = input.description.trim();
    const triggers = sanitizeStringList(input.triggers);
    const tags = sanitizeStringList(input.tags);
    const content = input.content.trim();
    const status: SkillStatus = input.status === 'deprecated' ? 'deprecated' : 'active';
    const now = new Date();

    let existingEntry: { skill: AgentSkill; blob: Uint8Array | null } | undefined;
    for (const entry of this.skills.values()) {
      if (entry.skill.group_id === groupId && entry.skill.slug === slug) {
        existingEntry = entry;
        break;
      }
    }

    if (existingEntry) {
      const existing = existingEntry.skill;
      const contentChanged = existing.content !== content;
      const nextHistory = contentChanged ? pushSkillHistory(existing) : [...existing.history];
      const nextVersion = existing.version + 1;
      const changelog =
        input.changelog?.trim() || (contentChanged ? 'Refined skill procedure' : 'Updated metadata');
      const nextBlob =
        input.embedding !== undefined ? encodeVectorBlob(input.embedding) : existingEntry.blob;
      const updated: AgentSkill = {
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
        failure_count: contentChanged ? 0 : existing.failure_count,
        embedding: null,
        updated_at: now,
      };
      this.skills.set(existing.uuid, { skill: updated, blob: nextBlob });
      return { created: false, skill: this.cloneSkill({ skill: updated, blob: nextBlob }) };
    }

    const uuid = crypto.randomUUID();
    const blob = encodeVectorBlob(input.embedding ?? null);
    const createdSkill: AgentSkill = {
      uuid,
      group_id: groupId,
      slug,
      name,
      description,
      triggers,
      tags,
      content,
      version: 1,
      changelog: input.changelog?.trim() || 'Initial skill captured from practice',
      history: [],
      status,
      use_count: 0,
      success_count: 0,
      failure_count: 0,
      last_used_at: null,
      embedding: null,
      created_at: now,
      updated_at: now,
    };
    this.skills.set(uuid, { skill: createdSkill, blob });
    return { created: true, skill: this.cloneSkill({ skill: createdSkill, blob }) };
  }

  async restoreSkillSnapshot(skill: AgentSkill): Promise<void> {
    const groupId = skill.group_id.trim().slice(0, 128) || 'main';
    const slug = normalizeSkillSlug(skill.slug);
    const byUuid = this.skills.get(skill.uuid);
    let bySlugUuid: string | null = null;
    for (const [uuid, entry] of this.skills.entries()) {
      if (entry.skill.group_id === groupId && entry.skill.slug === slug) {
        bySlugUuid = uuid;
        break;
      }
    }
    // Enforce MySQL 5.7 uq_skill_group_slug uniqueness without leaving duplicate entries
    if (byUuid && bySlugUuid && bySlugUuid !== skill.uuid) {
      this.skills.delete(bySlugUuid);
    }
    const existingEntry = byUuid ?? (bySlugUuid ? this.skills.get(bySlugUuid) : undefined);
    const targetUuid = byUuid ? skill.uuid : bySlugUuid ?? skill.uuid;
    const textChanged =
      existingEntry &&
      (existingEntry.skill.content !== skill.content.trim() ||
        existingEntry.skill.name !== skill.name.trim().slice(0, 191));
    const nextBlob =
      encodeVectorBlob(skill.embedding) ?? (textChanged ? null : existingEntry?.blob ?? null);
    const stored: AgentSkill = {
      ...skill,
      uuid: targetUuid,
      group_id: groupId,
      slug,
      name: skill.name.trim().slice(0, 191),
      description: skill.description.trim(),
      triggers: sanitizeStringList(skill.triggers),
      tags: sanitizeStringList(skill.tags),
      content: skill.content.trim(),
      version: Math.max(1, Math.floor(skill.version || 1)),
      changelog: skill.changelog ?? '',
      history: (skill.history ?? []).map((h) => ({ ...h })),
      status: skill.status === 'deprecated' ? 'deprecated' : 'active',
      use_count: Math.max(0, Math.floor(skill.use_count || 0)),
      success_count: Math.max(0, Math.floor(skill.success_count || 0)),
      failure_count: Math.max(0, Math.floor(skill.failure_count || 0)),
      last_used_at: cloneDate(skill.last_used_at),
      embedding: null,
      created_at: new Date(skill.created_at.getTime()),
      updated_at: new Date(skill.updated_at.getTime()),
    };
    this.skills.set(targetUuid, { skill: stored, blob: nextBlob });
  }

  async getSkillBySlugOrUuid(
    identifier: string,
    groupIds?: string[] | null,
  ): Promise<AgentSkill | null> {
    const trimmed = identifier.trim();
    if (!trimmed) return null;
    const byUuid = this.skills.get(trimmed);
    if (byUuid && (!groupIds || groupIds.length === 0 || groupIds.includes(byUuid.skill.group_id))) {
      return this.cloneSkill(byUuid);
    }

    const slug = normalizeSkillSlug(trimmed);
    const matches = Array.from(this.skills.values()).filter((e) => e.skill.slug === slug);
    if (matches.length === 0) return null;
    if (groupIds && groupIds.length > 0) {
      for (const gid of groupIds) {
        const hit = matches.find((m) => m.skill.group_id === gid);
        if (hit) return this.cloneSkill(hit);
      }
      return null;
    }
    matches.sort((a, b) => b.skill.updated_at.getTime() - a.skill.updated_at.getTime());
    return this.cloneSkill(matches[0]!);
  }

  async listSkills(
    groupIds?: string[] | null,
    status: SkillStatus | 'all' = 'active',
    limit = 100,
    offset = 0,
    includeHistory = true,
  ): Promise<AgentSkill[]> {
    const groupSet = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    const safeLimit = Math.max(0, Math.floor(limit));
    const safeOffset = Math.max(0, Math.floor(offset));
    return Array.from(this.skills.values())
      .filter((e) => (!groupSet || groupSet.has(e.skill.group_id)) && (status === 'all' || e.skill.status === status))
      .sort(
        (a, b) =>
          b.skill.updated_at.getTime() - a.skill.updated_at.getTime() ||
          b.skill.uuid.localeCompare(a.skill.uuid),
      )
      .slice(safeOffset, safeOffset + safeLimit)
      .map((e) => {
        const cloned = this.cloneSkill(e);
        if (!includeHistory) cloned.history = [];
        return cloned;
      });
  }

  async countSkills(
    groupIds?: string[] | null,
    status: SkillStatus | 'all' = 'active',
    tags?: string[] | null,
  ): Promise<number> {
    const groupSet = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    const requiredTags = sanitizeStringList(tags).map((t) => t.toLowerCase());
    let count = 0;
    for (const entry of this.skills.values()) {
      const s = entry.skill;
      if (groupSet && !groupSet.has(s.group_id)) continue;
      if (status !== 'all' && s.status !== status) continue;
      if (requiredTags.length > 0) {
        const tagSet = new Set(s.tags.map((t) => t.toLowerCase()));
        if (!requiredTags.some((t) => tagSet.has(t))) continue;
      }
      count++;
    }
    return count;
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
    const limit = Math.min(Math.max(options?.limit ?? 10, 1), 100);
    const offset = Math.max(0, Math.floor(options?.offset ?? 0));
    const groupSet = options?.groupIds && options.groupIds.length > 0 ? new Set(options.groupIds) : null;
    const requiredTags = sanitizeStringList(options?.tags).map((t) => t.toLowerCase());
    const trimmedQuery = query.trim();
    const queryNorm =
      options?.queryVector && options.queryVector.length > 0
        ? normalizeL2(options.queryVector)
        : null;

    const hits: SkillSearchHit[] = [];
    for (const entry of this.skills.values()) {
      const skill = this.cloneSkill(entry);
      if (groupSet && !groupSet.has(skill.group_id)) continue;
      if (!options?.includeDeprecated && skill.status !== 'active') continue;
      if (requiredTags.length > 0) {
        const tagSet = new Set(skill.tags.map((t) => t.toLowerCase()));
        if (!requiredTags.some((t) => tagSet.has(t))) continue;
      }

      const feedbackBoost = computeSkillFeedbackBoost(skill);

      if (!trimmedQuery) {
        hits.push({ skill, score: Math.max(0.1, 1 + feedbackBoost) });
        continue;
      }

      const lexScore = lexicalBm25Score(trimmedQuery, buildSkillSearchDocument(skill));
      let vecScore = 0;
      if (queryNorm) {
        const vec = decodeVectorBlob(entry.blob);
        if (vec && vec.length === queryNorm.length) {
          vecScore = Math.max(0, dotProductNormalized(queryNorm, vec));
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
    let updated = 0;
    const now = new Date();
    for (const uuid of uuids) {
      const entry = this.skills.get(uuid);
      if (entry && entry.skill.status !== 'deprecated') {
        entry.skill.status = 'deprecated';
        entry.skill.updated_at = now;
        updated++;
      }
    }
    return updated;
  }

  async recordSkillFeedback(
    identifier: string,
    outcome: SkillFeedbackOutcome,
    groupIds?: string[] | null,
  ): Promise<AgentSkill | null> {
    const found = await this.getSkillBySlugOrUuid(identifier, groupIds);
    if (!found) return null;
    const entry = this.skills.get(found.uuid);
    if (!entry) return null;
    const now = new Date();
    const updated: AgentSkill = {
      ...entry.skill,
      use_count: entry.skill.use_count + 1,
      success_count: entry.skill.success_count + (outcome === 'success' ? 1 : 0),
      failure_count:
        entry.skill.failure_count + (outcome === 'failure' || outcome === 'needs_update' ? 1 : 0),
      last_used_at: now,
      updated_at: now,
    };
    this.skills.set(found.uuid, { skill: updated, blob: entry.blob });
    return this.cloneSkill({ skill: updated, blob: entry.blob });
  }

  async deleteSkill(uuid: string): Promise<boolean> {
    return this.skills.delete(uuid);
  }

  async upsertUserProfileTrait(input: {
    group_id: string;
    category: ProfileCategory;
    trait_key: string;
    trait_value: string;
    confidence?: number;
    source_note?: string;
  }): Promise<{ trait: UserProfileTrait; created: boolean }> {
    const groupId = input.group_id.trim().slice(0, 128) || 'main';
    const category = input.category;
    const traitKey = input.trait_key.trim().slice(0, 128);
    const traitValue = input.trait_value.trim();
    const confidence = Math.min(100, Math.max(1, Math.round(input.confidence ?? 85)));
    const sourceNote = (input.source_note ?? '').trim().slice(0, 191);
    const now = new Date();

    for (const existing of this.profileTraits.values()) {
      if (
        existing.group_id === groupId &&
        existing.category === category &&
        existing.trait_key === traitKey
      ) {
        const updated: UserProfileTrait = {
          ...existing,
          trait_value: traitValue,
          confidence,
          evidence_count: existing.evidence_count + 1,
          source_note: sourceNote || existing.source_note,
          updated_at: now,
        };
        this.profileTraits.set(existing.uuid, updated);
        return { created: false, trait: { ...updated } };
      }
    }

    const uuid = crypto.randomUUID();
    const trait: UserProfileTrait = {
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
    };
    this.profileTraits.set(uuid, trait);
    return { created: true, trait: { ...trait } };
  }

  async restoreUserProfileSnapshot(trait: UserProfileTrait): Promise<void> {
    const groupId = trait.group_id.trim().slice(0, 128) || 'main';
    const traitKey = trait.trait_key.trim().slice(0, 128);
    let targetUuid = trait.uuid;
    for (const [uuid, existing] of this.profileTraits.entries()) {
      if (
        existing.group_id === groupId &&
        existing.category === trait.category &&
        existing.trait_key === traitKey
      ) {
        if (uuid !== trait.uuid && this.profileTraits.has(trait.uuid)) {
          this.profileTraits.delete(uuid);
        } else {
          targetUuid = uuid;
        }
        break;
      }
    }
    this.profileTraits.set(targetUuid, {
      uuid: targetUuid,
      group_id: groupId,
      category: trait.category,
      trait_key: traitKey,
      trait_value: trait.trait_value.trim(),
      confidence: Math.min(100, Math.max(1, Math.round(trait.confidence ?? 85))),
      evidence_count: Math.max(1, Math.floor(trait.evidence_count || 1)),
      source_note: (trait.source_note ?? '').trim().slice(0, 191),
      created_at: new Date(trait.created_at.getTime()),
      updated_at: new Date(trait.updated_at.getTime()),
    });
  }

  async getUserProfileTraitByUuid(uuid: string): Promise<UserProfileTrait | null> {
    const found = this.profileTraits.get(uuid);
    return found ? { ...found } : null;
  }

  async listUserProfileTraits(
    groupIds?: string[] | null,
    category?: ProfileCategory | null,
    limit = 200,
  ): Promise<UserProfileTrait[]> {
    const groupSet = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    const safeLimit = Math.max(1, Math.floor(limit || 200));
    return Array.from(this.profileTraits.values())
      .filter((t) => (!groupSet || groupSet.has(t.group_id)) && (!category || t.category === category))
      .sort((a, b) => b.confidence - a.confidence || b.updated_at.getTime() - a.updated_at.getTime())
      .slice(0, safeLimit)
      .map((t) => ({ ...t }));
  }

  async deleteUserProfileTrait(identifier: {
    uuid?: string;
    group_id?: string;
    category?: ProfileCategory;
    trait_key?: string;
  }): Promise<boolean> {
    if (identifier.uuid) {
      return this.profileTraits.delete(identifier.uuid);
    }
    if (identifier.group_id && identifier.category && identifier.trait_key) {
      for (const [uuid, t] of this.profileTraits.entries()) {
        if (
          t.group_id === identifier.group_id &&
          t.category === identifier.category &&
          t.trait_key === identifier.trait_key
        ) {
          this.profileTraits.delete(uuid);
          return true;
        }
      }
    }
    return false;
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
    const groupId = input.group_id.trim().slice(0, 128) || 'main';
    const sessionId = input.session_id.trim().slice(0, 128);
    const title = input.title.trim().slice(0, 191);
    const summary = input.summary.trim();
    const excerpt = (input.transcript_excerpt ?? '').trim();
    const keyDecisions = sanitizeStringList(input.key_decisions);
    const skillsUsed = sanitizeStringList(input.skills_used).map(normalizeSkillSlug);
    const now = new Date();

    for (const existing of this.sessionDigests.values()) {
      if (existing.group_id === groupId && existing.session_id === sessionId) {
        const updated: SessionDigest = {
          ...existing,
          title,
          summary,
          transcript_excerpt: excerpt,
          key_decisions: keyDecisions,
          skills_used: skillsUsed,
          updated_at: now,
        };
        this.sessionDigests.set(existing.uuid, updated);
        return {
          created: false,
          session: { ...updated, key_decisions: [...keyDecisions], skills_used: [...skillsUsed] },
        };
      }
    }

    const uuid = crypto.randomUUID();
    const session: SessionDigest = {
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
    };
    this.sessionDigests.set(uuid, session);
    return {
      created: true,
      session: { ...session, key_decisions: [...keyDecisions], skills_used: [...skillsUsed] },
    };
  }

  async restoreSessionDigestSnapshot(session: SessionDigest): Promise<void> {
    const groupId = session.group_id.trim().slice(0, 128) || 'main';
    const sessionId = session.session_id.trim().slice(0, 128);
    let targetUuid = session.uuid;
    for (const [uuid, existing] of this.sessionDigests.entries()) {
      if (existing.group_id === groupId && existing.session_id === sessionId) {
        if (uuid !== session.uuid && this.sessionDigests.has(session.uuid)) {
          this.sessionDigests.delete(uuid);
        } else {
          targetUuid = uuid;
        }
        break;
      }
    }
    this.sessionDigests.set(targetUuid, {
      uuid: targetUuid,
      group_id: groupId,
      session_id: sessionId,
      title: session.title.trim().slice(0, 191),
      summary: session.summary.trim(),
      transcript_excerpt: (session.transcript_excerpt ?? '').trim(),
      key_decisions: sanitizeStringList(session.key_decisions),
      skills_used: sanitizeStringList(session.skills_used).map(normalizeSkillSlug),
      created_at: new Date(session.created_at.getTime()),
      updated_at: new Date(session.updated_at.getTime()),
    });
  }

  async listSessionDigests(groupIds?: string[] | null, limit = 30): Promise<SessionDigest[]> {
    const groupSet = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    return Array.from(this.sessionDigests.values())
      .filter((s) => !groupSet || groupSet.has(s.group_id))
      .sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime())
      .slice(0, limit)
      .map((s) => ({ ...s, key_decisions: [...s.key_decisions], skills_used: [...s.skills_used] }));
  }

  async searchSessionDigests(
    query: string,
    groupIds?: string[] | null,
    limit = 10,
  ): Promise<SessionSearchHit[]> {
    const groupSet = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    return Array.from(this.sessionDigests.values())
      .filter((s) => !groupSet || groupSet.has(s.group_id))
      .map((session) => ({
        session: {
          ...session,
          key_decisions: [...session.key_decisions],
          skills_used: [...session.skills_used],
        },
        score: lexicalBm25Score(
          query,
          `${session.title} ${session.summary} ${session.key_decisions.join(' ')} ${session.transcript_excerpt}`,
        ),
      }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  async deleteSessionDigest(uuid: string): Promise<boolean> {
    return this.sessionDigests.delete(uuid);
  }

  private clonePitfall(entry: { pitfall: PitfallRecord; blob: Uint8Array | null }): PitfallRecord {
    return {
      ...entry.pitfall,
      tags: [...entry.pitfall.tags],
      created_at: new Date(entry.pitfall.created_at.getTime()),
      updated_at: new Date(entry.pitfall.updated_at.getTime()),
      embedding: null,
    };
  }

  private cloneBlueprint(entry: {
    blueprint: DesignBlueprint;
    blob: Uint8Array | null;
  }): DesignBlueprint {
    return {
      ...entry.blueprint,
      tags: [...entry.blueprint.tags],
      created_at: new Date(entry.blueprint.created_at.getTime()),
      updated_at: new Date(entry.blueprint.updated_at.getTime()),
      embedding: null,
    };
  }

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

    for (const entry of this.pitfalls.values()) {
      if (entry.pitfall.group_id === groupId && entry.pitfall.slug === slug) {
        const nextBlob =
          input.embedding !== undefined ? encodeVectorBlob(input.embedding) : entry.blob;
        const updated: PitfallRecord = {
          ...entry.pitfall,
          title,
          severity,
          symptom,
          root_cause: rootCause,
          anti_pattern: antiPattern,
          correct_pattern: correctPattern,
          verify_command: verifyCommand,
          tags,
          status,
          hit_count: entry.pitfall.hit_count + 1,
          embedding: null,
          updated_at: now,
        };
        this.pitfalls.set(entry.pitfall.uuid, { pitfall: updated, blob: nextBlob });
        return { created: false, pitfall: this.clonePitfall({ pitfall: updated, blob: nextBlob }) };
      }
    }

    const uuid = crypto.randomUUID();
    const blob = encodeVectorBlob(input.embedding ?? null);
    const created: PitfallRecord = {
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
    };
    this.pitfalls.set(uuid, { pitfall: created, blob });
    return { created: true, pitfall: this.clonePitfall({ pitfall: created, blob }) };
  }

  async restorePitfallSnapshot(pitfall: PitfallRecord): Promise<void> {
    const groupId = pitfall.group_id.trim().slice(0, 128) || 'main';
    const slug = normalizeSkillSlug(pitfall.slug);
    const byUuid = this.pitfalls.get(pitfall.uuid);
    let bySlugUuid: string | null = null;
    for (const [uuid, entry] of this.pitfalls.entries()) {
      if (entry.pitfall.group_id === groupId && entry.pitfall.slug === slug) {
        bySlugUuid = uuid;
        break;
      }
    }
    if (byUuid && bySlugUuid && bySlugUuid !== pitfall.uuid) {
      this.pitfalls.delete(bySlugUuid);
    }
    const existingEntry = byUuid ?? (bySlugUuid ? this.pitfalls.get(bySlugUuid) : undefined);
    const targetUuid = byUuid ? pitfall.uuid : bySlugUuid ?? pitfall.uuid;
    const textChanged =
      existingEntry &&
      (existingEntry.pitfall.title !== pitfall.title.trim().slice(0, 191) ||
        existingEntry.pitfall.symptom !== pitfall.symptom.trim());
    const nextBlob =
      encodeVectorBlob(pitfall.embedding) ?? (textChanged ? null : existingEntry?.blob ?? null);
    this.pitfalls.set(targetUuid, {
      pitfall: {
        uuid: targetUuid,
        group_id: groupId,
        slug,
        title: pitfall.title.trim().slice(0, 191),
        severity:
          pitfall.severity === 'critical' || pitfall.severity === 'medium'
            ? pitfall.severity
            : 'high',
        symptom: pitfall.symptom.trim(),
        root_cause: pitfall.root_cause.trim(),
        anti_pattern: pitfall.anti_pattern.trim(),
        correct_pattern: pitfall.correct_pattern.trim(),
        verify_command: (pitfall.verify_command ?? '').trim().slice(0, 191),
        tags: sanitizeStringList(pitfall.tags),
        status: pitfall.status === 'resolved' ? 'resolved' : 'active',
        hit_count: Math.max(1, Math.floor(pitfall.hit_count || 1)),
        embedding: null,
        created_at: new Date(pitfall.created_at.getTime()),
        updated_at: new Date(pitfall.updated_at.getTime()),
      },
      blob: nextBlob,
    });
  }

  async listPitfalls(
    groupIds?: string[] | null,
    status: PitfallStatus | 'all' = 'active',
    limit = 100,
  ): Promise<PitfallRecord[]> {
    const groupSet = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    return Array.from(this.pitfalls.values())
      .filter(
        (e) =>
          (!groupSet || groupSet.has(e.pitfall.group_id)) &&
          (status === 'all' || e.pitfall.status === status),
      )
      .sort(
        (a, b) =>
          PITFALL_SEVERITY_WEIGHT[b.pitfall.severity] - PITFALL_SEVERITY_WEIGHT[a.pitfall.severity] ||
          b.pitfall.hit_count - a.pitfall.hit_count ||
          b.pitfall.updated_at.getTime() - a.pitfall.updated_at.getTime(),
      )
      .slice(0, limit)
      .map((e) => this.clonePitfall(e));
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
    const limit = Math.min(Math.max(options?.limit ?? 10, 1), 50);
    const groupSet = options?.groupIds && options.groupIds.length > 0 ? new Set(options.groupIds) : null;
    const requiredTags = sanitizeStringList(options?.tags).map((t) => t.toLowerCase());
    const trimmedQuery = query.trim();
    const queryNorm =
      options?.queryVector && options.queryVector.length > 0
        ? normalizeL2(options.queryVector)
        : null;

    const hits: PitfallSearchHit[] = [];
    for (const entry of this.pitfalls.values()) {
      const pitfall = this.clonePitfall(entry);
      if (groupSet && !groupSet.has(pitfall.group_id)) continue;
      if (!options?.includeResolved && pitfall.status !== 'active') continue;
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
        const vec = decodeVectorBlob(entry.blob);
        if (vec && vec.length === queryNorm.length) {
          vecScore = Math.max(0, dotProductNormalized(queryNorm, vec));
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
  }

  async deletePitfall(uuid: string): Promise<boolean> {
    return this.pitfalls.delete(uuid);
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
    const supersededBy = input.superseded_by?.trim() ? normalizeSkillSlug(input.superseded_by) : '';
    const now = new Date();

    for (const entry of this.blueprints.values()) {
      if (entry.blueprint.group_id === groupId && entry.blueprint.slug === slug) {
        const nextBlob =
          input.embedding !== undefined ? encodeVectorBlob(input.embedding) : entry.blob;
        const updated: DesignBlueprint = {
          ...entry.blueprint,
          title,
          context,
          options_considered: optionsConsidered,
          decision,
          guardrails,
          tags,
          status,
          superseded_by: supersededBy,
          version: entry.blueprint.version + 1,
          embedding: null,
          updated_at: now,
        };
        this.blueprints.set(entry.blueprint.uuid, { blueprint: updated, blob: nextBlob });
        return {
          created: false,
          blueprint: this.cloneBlueprint({ blueprint: updated, blob: nextBlob }),
        };
      }
    }

    const uuid = crypto.randomUUID();
    const blob = encodeVectorBlob(input.embedding ?? null);
    const created: DesignBlueprint = {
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
    };
    this.blueprints.set(uuid, { blueprint: created, blob });
    return { created: true, blueprint: this.cloneBlueprint({ blueprint: created, blob }) };
  }

  async restoreDesignBlueprintSnapshot(blueprint: DesignBlueprint): Promise<void> {
    const groupId = blueprint.group_id.trim().slice(0, 128) || 'main';
    const slug = normalizeSkillSlug(blueprint.slug);
    const byUuid = this.blueprints.get(blueprint.uuid);
    let bySlugUuid: string | null = null;
    for (const [uuid, entry] of this.blueprints.entries()) {
      if (entry.blueprint.group_id === groupId && entry.blueprint.slug === slug) {
        bySlugUuid = uuid;
        break;
      }
    }
    if (byUuid && bySlugUuid && bySlugUuid !== blueprint.uuid) {
      this.blueprints.delete(bySlugUuid);
    }
    const existingEntry = byUuid ?? (bySlugUuid ? this.blueprints.get(bySlugUuid) : undefined);
    const targetUuid = byUuid ? blueprint.uuid : bySlugUuid ?? blueprint.uuid;
    const textChanged =
      existingEntry &&
      (existingEntry.blueprint.title !== blueprint.title.trim().slice(0, 191) ||
        existingEntry.blueprint.decision !== blueprint.decision.trim());
    const nextBlob =
      encodeVectorBlob(blueprint.embedding) ?? (textChanged ? null : existingEntry?.blob ?? null);
    this.blueprints.set(targetUuid, {
      blueprint: {
        uuid: targetUuid,
        group_id: groupId,
        slug,
        title: blueprint.title.trim().slice(0, 191),
        context: blueprint.context.trim(),
        options_considered: (blueprint.options_considered ?? '').trim(),
        decision: blueprint.decision.trim(),
        guardrails: (blueprint.guardrails ?? '').trim(),
        tags: sanitizeStringList(blueprint.tags),
        status:
          blueprint.status === 'superseded' || blueprint.status === 'draft'
            ? blueprint.status
            : 'active',
        superseded_by: blueprint.superseded_by?.trim()
          ? normalizeSkillSlug(blueprint.superseded_by)
          : '',
        version: Math.max(1, Math.floor(blueprint.version || 1)),
        embedding: null,
        created_at: new Date(blueprint.created_at.getTime()),
        updated_at: new Date(blueprint.updated_at.getTime()),
      },
      blob: nextBlob,
    });
  }

  async listDesignBlueprints(
    groupIds?: string[] | null,
    status: BlueprintStatus | 'all' = 'active',
    limit = 100,
  ): Promise<DesignBlueprint[]> {
    const groupSet = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    return Array.from(this.blueprints.values())
      .filter(
        (e) =>
          (!groupSet || groupSet.has(e.blueprint.group_id)) &&
          (status === 'all' || e.blueprint.status === status),
      )
      .sort((a, b) => b.blueprint.updated_at.getTime() - a.blueprint.updated_at.getTime())
      .slice(0, limit)
      .map((e) => this.cloneBlueprint(e));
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
    const limit = Math.min(Math.max(options?.limit ?? 10, 1), 50);
    const groupSet = options?.groupIds && options.groupIds.length > 0 ? new Set(options.groupIds) : null;
    const requiredTags = sanitizeStringList(options?.tags).map((t) => t.toLowerCase());
    const trimmedQuery = query.trim();
    const queryNorm =
      options?.queryVector && options.queryVector.length > 0
        ? normalizeL2(options.queryVector)
        : null;

    const hits: BlueprintSearchHit[] = [];
    for (const entry of this.blueprints.values()) {
      const blueprint = this.cloneBlueprint(entry);
      if (groupSet && !groupSet.has(blueprint.group_id)) continue;
      if (!options?.includeSuperseded && blueprint.status !== 'active') continue;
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
        const vec = decodeVectorBlob(entry.blob);
        if (vec && vec.length === queryNorm.length) {
          vecScore = Math.max(0, dotProductNormalized(queryNorm, vec));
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
  }

  async deleteDesignBlueprint(uuid: string): Promise<boolean> {
    return this.blueprints.delete(uuid);
  }

  async scanVectorsNeedingRefresh(
    expectedDim: number,
    groupIds?: string[] | null,
    limit = 50,
  ): Promise<VectorRefreshScanResult> {
    const groupSet = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    const safeLimit = Math.max(0, limit);
    let mismatched_count = 0;
    let missing_count = 0;
    const candidates: VectorRefreshCandidate[] = [];

    const checkEntry = (
      kind: VectorTargetKind,
      uuid: string,
      groupId: string,
      blob: Uint8Array | null,
      text: string,
    ) => {
      if (groupSet && !groupSet.has(groupId)) return;
      const cleanText = text.trim();
      if (!cleanText) return;
      const dim = blob ? (decodeVectorBlob(blob)?.length ?? 0) : 0;
      if (dim === 0) {
        missing_count++;
      } else if (dim !== expectedDim) {
        mismatched_count++;
      }
      if ((dim === 0 || dim !== expectedDim) && candidates.length < safeLimit) {
        candidates.push({ kind, uuid, group_id: groupId, text: cleanText, current_dim: dim });
      }
    };

    for (const entry of this.entityNodes.values()) {
      checkEntry('entity', entry.node.uuid, entry.node.group_id, entry.blob, entry.node.name);
    }
    for (const entry of this.entityEdges.values()) {
      checkEntry('edge', entry.edge.uuid, entry.edge.group_id, entry.blob, entry.edge.fact);
    }
    for (const entry of this.communityNodes.values()) {
      checkEntry('community', entry.node.uuid, entry.node.group_id, entry.blob, entry.node.name);
    }
    for (const entry of this.skills.values()) {
      checkEntry('skill', entry.skill.uuid, entry.skill.group_id, entry.blob, buildSkillSearchDocument(entry.skill));
    }
    for (const entry of this.pitfalls.values()) {
      checkEntry(
        'pitfall',
        entry.pitfall.uuid,
        entry.pitfall.group_id,
        entry.blob,
        buildPitfallSearchDocument(entry.pitfall),
      );
    }
    for (const entry of this.blueprints.values()) {
      checkEntry(
        'blueprint',
        entry.blueprint.uuid,
        entry.blueprint.group_id,
        entry.blob,
        buildBlueprintSearchDocument(entry.blueprint),
      );
    }

    return {
      expected_dim: expectedDim,
      mismatched_count,
      missing_count,
      candidates,
    };
  }

  async updateTargetEmbedding(kind: VectorTargetKind, uuid: string, embedding: number[]): Promise<void> {
    const blob = encodeVectorBlob(embedding);
    if (kind === 'entity') {
      const entry = this.entityNodes.get(uuid);
      if (entry) entry.blob = blob;
    } else if (kind === 'edge') {
      const entry = this.entityEdges.get(uuid);
      if (entry) entry.blob = blob;
    } else if (kind === 'community') {
      const entry = this.communityNodes.get(uuid);
      if (entry) entry.blob = blob;
    } else if (kind === 'skill') {
      const entry = this.skills.get(uuid);
      if (entry) {
        entry.blob = blob;
        entry.skill.updated_at = new Date();
      }
    } else if (kind === 'pitfall') {
      const entry = this.pitfalls.get(uuid);
      if (entry) {
        entry.blob = blob;
        entry.pitfall.updated_at = new Date();
      }
    } else if (kind === 'blueprint') {
      const entry = this.blueprints.get(uuid);
      if (entry) {
        entry.blob = blob;
        entry.blueprint.updated_at = new Date();
      }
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
    const uuid = opts.uuid?.trim() || '';
    const groupId = opts.groupId?.trim() || '';
    const rawId = opts.identifier?.trim() || '';

    const entries: Array<{ uuid: string; group_id: string; key: string; updatedAt: number }> = [];
    if (kind === 'skill') {
      for (const e of this.skills.values()) {
        entries.push({
          uuid: e.skill.uuid,
          group_id: e.skill.group_id,
          key: e.skill.slug,
          updatedAt: e.skill.updated_at.getTime(),
        });
      }
    } else if (kind === 'pitfall') {
      for (const e of this.pitfalls.values()) {
        entries.push({
          uuid: e.pitfall.uuid,
          group_id: e.pitfall.group_id,
          key: e.pitfall.slug,
          updatedAt: e.pitfall.updated_at.getTime(),
        });
      }
    } else if (kind === 'blueprint') {
      for (const e of this.blueprints.values()) {
        entries.push({
          uuid: e.blueprint.uuid,
          group_id: e.blueprint.group_id,
          key: e.blueprint.slug,
          updatedAt: e.blueprint.updated_at.getTime(),
        });
      }
    } else {
      for (const s of this.sessionDigests.values()) {
        entries.push({
          uuid: s.uuid,
          group_id: s.group_id,
          key: s.session_id,
          updatedAt: s.updated_at.getTime(),
        });
      }
    }

    if (uuid) {
      const hit = entries.find((e) => e.uuid === uuid);
      if (!hit) return null;
      if (groupId && hit.group_id !== groupId) return null;
      return { uuid: hit.uuid, group_id: hit.group_id };
    }

    if (!rawId) return null;
    const lookupKey = kind === 'session_digest' ? rawId : normalizeSkillSlug(rawId);
    const matches = entries
      .filter((e) => e.key === lookupKey && (!groupId || e.group_id === groupId))
      .sort((a, b) => b.updatedAt - a.updatedAt);

    if (matches.length === 0) return null;
    if (!groupId && matches.length > 1) {
      throw new Error(
        `Multiple ${kind} records share identifier '${lookupKey}'; provide group_id to disambiguate`,
      );
    }
    return { uuid: matches[0]!.uuid, group_id: matches[0]!.group_id };
  }

  async getLearningStats(
    groupIds?: string[] | null,
    _options?: { autoCreateTables?: boolean },
  ): Promise<LearningStats> {
    const groupSet = groupIds && groupIds.length > 0 ? new Set(groupIds) : null;
    const inGroup = (gid: string) => !groupSet || groupSet.has(gid);

    const skills = Array.from(this.skills.values())
      .map((e) => e.skill)
      .filter((s) => inGroup(s.group_id));
    const activeSkills = skills.filter((s) => s.status === 'active');
    const traits = Array.from(this.profileTraits.values()).filter((t) => inGroup(t.group_id));
    const sessions = Array.from(this.sessionDigests.values()).filter((s) => inGroup(s.group_id));
    const activePitfalls = Array.from(this.pitfalls.values())
      .map((e) => e.pitfall)
      .filter((p) => inGroup(p.group_id) && p.status === 'active');
    const activeBlueprints = Array.from(this.blueprints.values())
      .map((e) => e.blueprint)
      .filter((b) => inGroup(b.group_id) && b.status === 'active');

    return {
      total_skills: skills.length,
      active_skills: activeSkills.length,
      profile_traits: traits.length,
      session_digests: sessions.length,
      active_pitfalls: activePitfalls.length,
      critical_pitfalls: activePitfalls.filter((p) => p.severity === 'critical').length,
      active_blueprints: activeBlueprints.length,
      skills_needing_attention: activeSkills
        .filter(skillNeedsAttention)
        .sort(
          (a, b) =>
            b.failure_count - a.failure_count ||
            (b.updated_at?.getTime() ?? 0) - (a.updated_at?.getTime() ?? 0),
        )
        .slice(0, 200)
        .map((s) => ({
          uuid: s.uuid,
          group_id: s.group_id,
          slug: s.slug,
          name: s.name,
          version: s.version,
          use_count: s.use_count,
          failure_count: s.failure_count,
          success_rate: computeSkillSuccessRate(s) ?? 0,
        })),
    };
  }

  async getMemoryHealthReport(
    groupIds?: string[] | null,
    staleDays = 90,
  ): Promise<MemoryHealthReport> {
    const safeStaleDays = Math.min(Math.max(Math.round(staleDays || 90), 1), 3650);
    const cutoffMs = Date.now() - safeStaleDays * 86400 * 1000;
    const hasGroups = Boolean(groupIds && groupIds.length > 0);
    const resolvedGroups = hasGroups ? [...groupIds!] : await this.listGroupIds();
    const groupSet = hasGroups ? new Set(groupIds!) : null;
    const inGroup = (gid: string) => !groupSet || groupSet.has(gid);

    const connectedEntityUuids = new Set<string>();
    for (const { edge } of this.entityEdges.values()) {
      connectedEntityUuids.add(edge.source_node_uuid);
      connectedEntityUuids.add(edge.target_node_uuid);
    }
    for (const ee of this.episodicEdges.values()) {
      connectedEntityUuids.add(ee.target_node_uuid);
    }

    const allOrphans = Array.from(this.entityNodes.values())
      .map((e) => e.node)
      .filter((n) => inGroup(n.group_id) && !connectedEntityUuids.has(n.uuid))
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime());

    const allInvalidEdges = Array.from(this.entityEdges.values())
      .map((e) => e.edge)
      .filter((e) => inGroup(e.group_id) && (e.invalid_at !== null || e.expired_at !== null))
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime());

    const activeSkills = Array.from(this.skills.values())
      .map((e) => e.skill)
      .filter((s) => inGroup(s.group_id) && s.status === 'active');

    const allLowSuccessSkills = activeSkills
      .filter(skillNeedsAttention)
      .sort((a, b) => b.failure_count - a.failure_count || b.updated_at.getTime() - a.updated_at.getTime());

    const lowSuccessSkills = allLowSuccessSkills.slice(0, 200).map((s) => ({
      uuid: s.uuid,
      group_id: s.group_id,
      slug: s.slug,
      name: s.name,
      version: s.version,
      use_count: s.use_count,
      failure_count: s.failure_count,
      success_rate: computeSkillSuccessRate(s) ?? 0,
    }));

    const effectiveLastActivity = (s: AgentSkill) =>
      Math.max(s.last_used_at ? s.last_used_at.getTime() : 0, s.updated_at.getTime());

    const allStaleSkills = activeSkills
      .filter((s) => effectiveLastActivity(s) < cutoffMs)
      .sort((a, b) => effectiveLastActivity(a) - effectiveLastActivity(b));

    return {
      group_ids: resolvedGroups,
      stale_days: safeStaleDays,
      orphan_nodes: allOrphans.slice(0, 200).map((n) => ({
        uuid: n.uuid,
        group_id: n.group_id,
        name: n.name,
        created_at: n.created_at.toISOString(),
      })),
      invalidated_edges: allInvalidEdges.slice(0, 200).map((e) => ({
        uuid: e.uuid,
        group_id: e.group_id,
        name: e.name,
        fact: e.fact,
        invalid_at: e.invalid_at ? e.invalid_at.toISOString() : null,
        expired_at: e.expired_at ? e.expired_at.toISOString() : null,
      })),
      low_success_skills: lowSuccessSkills,
      stale_skills: allStaleSkills.slice(0, 200).map((s) => ({
        uuid: s.uuid,
        group_id: s.group_id,
        slug: s.slug,
        name: s.name,
        version: s.version,
        use_count: s.use_count,
        last_used_at: s.last_used_at ? s.last_used_at.toISOString() : null,
        updated_at: s.updated_at.toISOString(),
      })),
      counts: {
        orphan_nodes: allOrphans.length,
        invalidated_edges: allInvalidEdges.length,
        low_success_skills: allLowSuccessSkills.length,
        stale_skills: allStaleSkills.length,
      },
    };
  }
}
