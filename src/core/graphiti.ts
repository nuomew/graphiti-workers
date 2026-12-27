/**
 * Complete TypeScript port of `graphiti_core/graphiti.py` (0.32.1):
 * - Bi-temporal episode ingestion (`addEpisode`, `addEpisodeBulk`) with modular step methods
 *   directly consumable by Cloudflare Workflows `step.do(...)` for durable execution.
 * - Multi-stage entity resolution (identity props -> exact -> MinHash/LSH -> hybrid + LLM dedupe).
 * - Fact edge extraction, endpoint materialization, duplicate merge, and contradiction invalidation.
 * - Entity summary synthesis & structured attribute extraction.
 * - Direct `addTriplet` with node/edge resolution and invalidation.
 * - Cascade `removeEpisode` with reference-counted cleanup and surviving node summary rebuild.
 * - Incremental dual-watermark byte-budgeted `summarizeSaga`.
 * - Full `buildCommunities`, `getNodesAndEdgesByEpisode`, `search`, `search_`.
 */

import type { GraphStorageDriver } from '../driver/interface.js';
import type { CrossEncoderClient, EmbedderClient, LLMClient } from '../llm/types.js';
import type {
  AddBulkEpisodeResults,
  AddEpisodeResults,
  AddTripletResults,
  CommunityEdge,
  CommunityNode,
  EntityEdge,
  EntityNode,
  EntityTypeDef,
  EpisodicEdge,
  EpisodicNode,
  EpisodeType,
  EdgeTypeDef,
  EdgeTypeMapEntry,
  HasEpisodeEdge,
  NextEpisodeEdge,
  RawEpisode,
  SagaNode,
  SearchConfig,
  SearchFilters,
  SearchResults,
} from '../types/graph.js';
import { buildCommunitiesForGroups, updateEntityCommunity } from './communities.js';
import {
  ENTITY_BASE_LABEL,
  identityTypeForNode,
  mergeNonEmptyAttributes,
  normalizeStringExact,
  promoteResolvedNode,
  resolveDeterministicNodes,
} from './dedup.js';
import {
  AttributesResponseSchema,
  buildDedupeNodesPrompt,
  buildExtractAttributesPrompt,
  buildExtractEdgeAttributesPrompt,
  buildExtractEdgesPrompt,
  buildExtractEntitySummariesPrompt,
  buildExtractJsonPrompt,
  buildExtractMessagePrompt,
  buildExtractTextPrompt,
  buildResolveEdgePrompt,
  buildSummarizeSagaPrompt,
  EdgeDuplicateSchema,
  ExtractedEdgesSchema,
  ExtractedEntitiesSchema,
  MAX_SUMMARY_CHARS,
  NodeResolutionsSchema,
  SAGA_SUMMARY_MAX_CHARS,
  SummarizedEntitiesSchema,
  SummarySchema,
} from './prompts.js';
import { cloneRecipe, executeHybridSearch } from './search.js';
import { applyExtractedTimestamps, truncateAtSentence } from './temporal.js';

const RELEVANT_EPISODE_CONTEXT_LIMIT = 10;
const MAX_SAGA_EPISODES_FOR_SUMMARY = 20;
const SAGA_SUMMARY_MAX_PROMPT_BYTES = 48_000;
const SUMMARY_REBUILD_BATCH_SIZE = 10;

const DEFAULT_LLM_CONCURRENCY = 4;

async function mapInBatches<T, R>(
  items: T[],
  batchSize: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const slice = items.slice(i, i + batchSize);
    const batch = await Promise.all(slice.map(fn));
    results.push(...batch);
  }
  return results;
}

export interface AddEpisodeInput {
  name: string;
  episode_body: string;
  source_description: string;
  reference_time: Date;
  source?: EpisodeType;
  group_id: string;
  uuid?: string | null;
  update_communities?: boolean;
  entity_types?: EntityTypeDef[] | null;
  excluded_entity_types?: string[] | null;
  previous_episode_uuids?: string[] | null;
  edge_types?: EdgeTypeDef[] | null;
  edge_type_map?: EdgeTypeMapEntry[] | null;
  strict_edge_types?: boolean;
  custom_extraction_instructions?: string | null;
  saga?: string | null;
  saga_previous_episode_uuid?: string | null;
}

export interface GraphitiOptions {
  driver: GraphStorageDriver;
  llmClient: LLMClient | null;
  embedder: EmbedderClient | null;
  crossEncoder?: CrossEncoderClient | null;
  storeRawEpisodeContent?: boolean;
}

function buildIdentityPropertyMap(entityTypes: EntityTypeDef[] | null | undefined): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  for (const def of entityTypes ?? []) {
    if (def.identity_properties && def.identity_properties.length > 0) {
      map[def.name] = def.identity_properties;
    }
  }
  return map;
}

function buildEntityTypeCatalog(
  entityTypes: EntityTypeDef[] | null | undefined,
  excluded: string[] | null | undefined,
): Array<{ entity_type_id: number; entity_type_name: string; entity_type_description: string }> {
  const excludedSet = new Set(excluded ?? []);
  const catalog: Array<{
    entity_type_id: number;
    entity_type_name: string;
    entity_type_description: string;
  }> = [
    {
      entity_type_id: 0,
      entity_type_name: ENTITY_BASE_LABEL,
      entity_type_description:
        'Default entity classification. Use this entity type if the entity is not one of the other listed types.',
    },
  ];
  let idx = 1;
  for (const def of entityTypes ?? []) {
    if (excludedSet.has(def.name)) continue;
    catalog.push({
      entity_type_id: idx++,
      entity_type_name: def.name,
      entity_type_description: def.description,
    });
  }
  return catalog;
}

function buildEdgeTypeCatalog(
  edgeTypes: EdgeTypeDef[] | null | undefined,
  edgeTypeMap: EdgeTypeMapEntry[] | null | undefined,
): Array<{ fact_type_name: string; fact_type_description: string; signature?: string[] }> {
  if (!edgeTypes || edgeTypes.length === 0) return [];
  return edgeTypes.map((et) => {
    const sigs = (edgeTypeMap ?? [])
      .filter((m) => m.edge_types.includes(et.name))
      .map((m) => `${m.source}->${m.target}`);
    return {
      fact_type_name: et.name,
      fact_type_description: et.description,
      ...(sigs.length > 0 ? { signature: sigs } : {}),
    };
  });
}

function pairSearchFilter(edge: EntityEdge): SearchFilters {
  const endpoints = Array.from(new Set([edge.source_node_uuid, edge.target_node_uuid]));
  return {
    edge_source_node_uuids: endpoints,
    edge_target_node_uuids: endpoints,
  };
}

function samePairEdges(edge: EntityEdge, candidates: EntityEdge[]): EntityEdge[] {
  return candidates.filter(
    (c) =>
      (c.source_node_uuid === edge.source_node_uuid && c.target_node_uuid === edge.target_node_uuid) ||
      (c.source_node_uuid === edge.target_node_uuid && c.target_node_uuid === edge.source_node_uuid),
  );
}

export class GraphitiEngine {
  readonly driver: GraphStorageDriver;
  readonly llmClient: LLMClient | null;
  readonly embedder: EmbedderClient | null;
  readonly crossEncoder: CrossEncoderClient | null;
  readonly storeRawEpisodeContent: boolean;

  constructor(options: GraphitiOptions) {
    this.driver = options.driver;
    this.llmClient = options.llmClient;
    this.embedder = options.embedder;
    this.crossEncoder = options.crossEncoder ?? null;
    this.storeRawEpisodeContent = options.storeRawEpisodeContent ?? true;
  }

  private requireLLM(): LLMClient {
    if (!this.llmClient) {
      throw new Error('LLM client is not configured (bind Workers AI or configure an OpenAI-compatible API key)');
    }
    return this.llmClient;
  }

  // ---------------------------------------------------------------------------
  // Modular Ingestion Pipeline Steps (usable directly OR via Cloudflare Workflows)
  // ---------------------------------------------------------------------------

  async loadEpisodeContext(input: AddEpisodeInput): Promise<{
    episode: EpisodicNode;
    previousEpisodes: EpisodicNode[];
    entityTypes: EntityTypeDef[];
    edgeTypes: EdgeTypeDef[];
    edgeTypeMap: EdgeTypeMapEntry[];
  }> {
    const now = new Date();
    const source: EpisodeType = input.source ?? 'text';

    // Load persisted per-group ontology if caller did not explicitly pass custom types
    const storedOntology = await this.driver.getOntologyConfig(input.group_id);
    const entityTypes = input.entity_types ?? storedOntology?.entity_types ?? [];
    const edgeTypes = input.edge_types ?? storedOntology?.edge_types ?? [];
    const edgeTypeMap = input.edge_type_map ?? storedOntology?.edge_type_map ?? [];

    if (input.saga && input.saga_previous_episode_uuid) {
      const prevSagaEp = await this.driver.getEpisodicNodeByUuid(
        input.saga_previous_episode_uuid,
        input.group_id,
      );
      if (!prevSagaEp) {
        throw new Error(
          `saga_previous_episode_uuid '${input.saga_previous_episode_uuid}' not found in group '${input.group_id}'`,
        );
      }
    }

    let previousEpisodes: EpisodicNode[];
    if (input.previous_episode_uuids && input.previous_episode_uuids.length > 0) {
      previousEpisodes = await this.driver.getEpisodicNodesByUuids(
        input.previous_episode_uuids,
        input.group_id,
      );
      if (previousEpisodes.length !== input.previous_episode_uuids.length) {
        throw new Error('One or more previous_episode_uuids were not found in this group');
      }
    } else {
      previousEpisodes = await this.driver.retrieveRecentEpisodes(
        input.reference_time,
        RELEVANT_EPISODE_CONTEXT_LIMIT,
        [input.group_id],
        source,
      );
    }

    let episode: EpisodicNode;
    if (input.uuid) {
      const existingAnyGroup = await this.driver.getEpisodicNodeByUuid(input.uuid, null);
      if (existingAnyGroup && existingAnyGroup.group_id !== input.group_id) {
        throw new Error(`Episode UUID '${input.uuid}' already belongs to another group`);
      }
      if (existingAnyGroup) {
        episode = existingAnyGroup;
      } else {
        episode = {
          uuid: input.uuid,
          name: input.name,
          group_id: input.group_id,
          labels: ['Episodic'],
          source,
          content: input.episode_body,
          source_description: input.source_description,
          created_at: now,
          valid_at: input.reference_time,
          entity_edges: [],
          episode_metadata: null,
        };
      }
    } else {
      episode = {
        uuid: crypto.randomUUID(),
        name: input.name,
        group_id: input.group_id,
        labels: ['Episodic'],
        source,
        content: input.episode_body,
        source_description: input.source_description,
        created_at: now,
        valid_at: input.reference_time,
        entity_edges: [],
        episode_metadata: null,
      };
    }

    return { episode, previousEpisodes, entityTypes, edgeTypes, edgeTypeMap };
  }

  async extractNodesStep(params: {
    episode: EpisodicNode;
    previousEpisodes: EpisodicNode[];
    entityTypes: EntityTypeDef[];
    excludedEntityTypes?: string[] | null;
    customInstructions?: string | null;
  }): Promise<EntityNode[]> {
    const llm = this.requireLLM();
    const { episode, previousEpisodes, entityTypes, excludedEntityTypes, customInstructions } = params;
    const excludedSet = new Set(excludedEntityTypes ?? []);
    const catalog = buildEntityTypeCatalog(entityTypes, excludedEntityTypes);
    const idToType = new Map(catalog.map((c) => [c.entity_type_id, c.entity_type_name]));
    const prevTexts = previousEpisodes.map((p) => p.content);
    const customText = customInstructions?.trim() ?? '';

    const messages =
      episode.source === 'json'
        ? buildExtractJsonPrompt({
            entity_types: catalog,
            source_description: episode.source_description,
            episode_content: episode.content,
            custom_extraction_instructions: customText,
          })
        : episode.source === 'message'
          ? buildExtractMessagePrompt({
              entity_types: catalog,
              previous_episodes: prevTexts,
              episode_content: episode.content,
              custom_extraction_instructions: customText,
            })
          : buildExtractTextPrompt({
              entity_types: catalog,
              episode_content: episode.content,
              custom_extraction_instructions: customText,
            });

    const resp = await llm.generateJson({
      schemaName: 'ExtractedEntities',
      schema: ExtractedEntitiesSchema,
      messages,
      modelSize: 'medium',
    });

    const now = new Date();
    const dedupByName = new Map<string, EntityNode>();

    for (const item of resp.extracted_entities) {
      const cleanName = item.name.trim();
      if (!cleanName) continue;
      const typeName = idToType.get(item.entity_type_id) ?? ENTITY_BASE_LABEL;
      if (excludedSet.has(typeName)) continue;

      const labels = typeName === ENTITY_BASE_LABEL ? [ENTITY_BASE_LABEL] : [ENTITY_BASE_LABEL, typeName];
      const key = normalizeStringExact(cleanName);
      if (dedupByName.has(key)) continue;

      dedupByName.set(key, {
        uuid: crypto.randomUUID(),
        name: cleanName,
        group_id: episode.group_id,
        labels,
        summary: '',
        attributes: {},
        name_embedding: null,
        created_at: now,
      });
    }

    const extracted = Array.from(dedupByName.values());

    // Pre-resolution attribute extraction for entity types with identity_properties
    const identityMap = buildIdentityPropertyMap(entityTypes);
    const entityDefMap = new Map(entityTypes.map((t) => [t.name, t]));
    if (Object.keys(identityMap).length > 0) {
      await mapInBatches(extracted, DEFAULT_LLM_CONCURRENCY, async (node) => {
        const idType = identityTypeForNode(node, identityMap);
        if (!idType) return;
        const def = entityDefMap.get(idType);
        if (!def?.attributes || def.attributes.length === 0) return;
        const attrResp = await llm.generateJson({
          schemaName: 'EntityAttributes',
          schema: AttributesResponseSchema,
          messages: buildExtractAttributesPrompt({
            previous_episodes: prevTexts,
            episode_content: episode.content,
            node: { name: node.name, labels: node.labels, attributes: node.attributes },
            schema_fields: def.attributes,
          }),
          modelSize: 'small',
        });
        node.attributes = { ...node.attributes, ...attrResp.attributes };
      });
    }

    return extracted;
  }

  async resolveNodesStep(params: {
    extractedNodes: EntityNode[];
    episode: EpisodicNode;
    previousEpisodes: EpisodicNode[];
    entityTypes: EntityTypeDef[];
  }): Promise<{ nodes: EntityNode[]; uuidMap: Record<string, string> }> {
    const { extractedNodes, episode, previousEpisodes, entityTypes } = params;
    if (extractedNodes.length === 0) return { nodes: [], uuidMap: {} };

    const groupId = episode.group_id;
    const identityMap = buildIdentityPropertyMap(entityTypes);

    // Gather candidate existing nodes via identity lookup + hybrid search (fulltext + cosine)
    const candidateMap = new Map<string, EntityNode>();

    const exactNames = await this.driver.getEntityNodesByNames(
      extractedNodes.map((n) => n.name),
      [groupId],
    );
    for (const c of exactNames) candidateMap.set(c.uuid, c);

    // Identity property lookup
    if (Object.keys(identityMap).length > 0) {
      for (const node of extractedNodes) {
        const idType = identityTypeForNode(node, identityMap);
        if (!idType) continue;
        const propNames = identityMap[idType] ?? [];
        const lookup: Record<string, unknown> = {};
        let complete = true;
        for (const p of propNames) {
          if (node.attributes[p] === undefined || node.attributes[p] === null) {
            complete = false;
            break;
          }
          lookup[p] = node.attributes[p];
        }
        if (complete) {
          const idMatches = await this.driver.getEntityNodesByAttributeValues(
            groupId,
            lookup,
            [idType],
            15,
          );
          for (const c of idMatches) candidateMap.set(c.uuid, c);
        }
      }
    }

    // Hybrid candidate retrieval (fulltext + vector similarity)
    let queryVectors: number[][] = [];
    if (this.embedder) {
      queryVectors = await this.embedder.createBatch(extractedNodes.map((n) => n.name));
      for (let i = 0; i < extractedNodes.length; i++) {
        extractedNodes[i]!.name_embedding = queryVectors[i] ?? null;
      }
    }

    await Promise.all(
      extractedNodes.map(async (node, idx) => {
        const res = await executeHybridSearch({
          driver: this.driver,
          embedder: this.embedder,
          crossEncoder: null,
          query: node.name,
          groupIds: [groupId],
          config: cloneRecipe('NODE_HYBRID_SEARCH_RRF', 10),
          searchFilter: {},
          queryVector: queryVectors[idx] ?? null,
        });
        for (const c of res.nodes) candidateMap.set(c.uuid, c);
      }),
    );

    const existingCandidates = Array.from(candidateMap.values());
    const detState = resolveDeterministicNodes(extractedNodes, existingCandidates, identityMap);

    // LLM semantic disambiguation for remaining unresolved extracted nodes when candidates exist
    if (detState.unresolvedIndices.length > 0 && existingCandidates.length > 0 && this.llmClient) {
      const unresolvedNodes = detState.unresolvedIndices.map((i) => extractedNodes[i]!);
      const llmResp = await this.llmClient.generateJson({
        schemaName: 'NodeResolutions',
        schema: NodeResolutionsSchema,
        messages: buildDedupeNodesPrompt({
          previous_episodes: previousEpisodes.map((p) => p.content),
          episode_content: episode.content,
          extracted_nodes: unresolvedNodes.map((n, id) => ({
            id,
            name: n.name,
            entity_type: n.labels,
          })),
          existing_nodes: existingCandidates.map((c, candidate_id) => ({
            candidate_id,
            name: c.name,
            entity_types: c.labels,
            summary: c.summary,
          })),
        }),
        modelSize: 'medium',
      });

      const resById = new Map(llmResp.entity_resolutions.map((r) => [r.id, r]));
      for (let localIdx = 0; localIdx < detState.unresolvedIndices.length; localIdx++) {
        const origIdx = detState.unresolvedIndices[localIdx]!;
        const node = extractedNodes[origIdx]!;
        const resolution = resById.get(localIdx);
        if (
          resolution &&
          resolution.duplicate_candidate_id >= 0 &&
          resolution.duplicate_candidate_id < existingCandidates.length
        ) {
          const matched = existingCandidates[resolution.duplicate_candidate_id]!;
          const promoted = promoteResolvedNode(node, matched);
          if (resolution.name && resolution.name.trim().length > promoted.name.length) {
            promoted.name = resolution.name.trim();
          }
          detState.resolvedNodes[origIdx] = promoted;
          detState.uuidMap[node.uuid] = promoted.uuid;
        } else {
          detState.resolvedNodes[origIdx] = node;
          detState.uuidMap[node.uuid] = node.uuid;
        }
      }
    } else {
      for (const origIdx of detState.unresolvedIndices) {
        const node = extractedNodes[origIdx]!;
        detState.resolvedNodes[origIdx] = node;
        detState.uuidMap[node.uuid] = node.uuid;
      }
    }

    // Deduplicate resolved nodes list by canonical UUID
    const finalMap = new Map<string, EntityNode>();
    for (const node of detState.resolvedNodes) {
      if (!node) continue;
      const existing = finalMap.get(node.uuid);
      if (existing) {
        promoteResolvedNode(node, existing);
      } else {
        finalMap.set(node.uuid, node);
      }
    }

    return {
      nodes: Array.from(finalMap.values()),
      uuidMap: detState.uuidMap,
    };
  }

  async extractAndResolveEdgesStep(params: {
    episode: EpisodicNode;
    extractedNodes: EntityNode[];
    resolvedNodes: EntityNode[];
    uuidMap: Record<string, string>;
    previousEpisodes: EpisodicNode[];
    entityTypes: EntityTypeDef[];
    edgeTypes: EdgeTypeDef[];
    edgeTypeMap: EdgeTypeMapEntry[];
    strictEdgeTypes?: boolean;
    customInstructions?: string | null;
  }): Promise<{
    nodes: EntityNode[];
    uuidMap: Record<string, string>;
    resolvedEdges: EntityEdge[];
    invalidatedEdges: EntityEdge[];
    newEdges: EntityEdge[];
  }> {
    const llm = this.requireLLM();
    const {
      episode,
      extractedNodes,
      resolvedNodes,
      uuidMap,
      previousEpisodes,
      entityTypes,
      edgeTypes,
      edgeTypeMap,
      strictEdgeTypes,
      customInstructions,
    } = params;

    const nodes = [...resolvedNodes];
    const updatedUuidMap = { ...uuidMap };
    if (extractedNodes.length === 0) {
      return { nodes, uuidMap: updatedUuidMap, resolvedEdges: [], invalidatedEdges: [], newEdges: [] };
    }

    const edgeResp = await llm.generateJson({
      schemaName: 'ExtractedEdges',
      schema: ExtractedEdgesSchema,
      messages: buildExtractEdgesPrompt({
        previous_episodes: previousEpisodes.map((p) => p.content),
        episode_content: episode.content,
        nodes: extractedNodes.map((n) => ({ name: n.name, labels: n.labels })),
        reference_time: episode.valid_at.toISOString(),
        edge_types: buildEdgeTypeCatalog(edgeTypes, edgeTypeMap),
        strict_edge_types: strictEdgeTypes ?? false,
        custom_extraction_instructions: customInstructions?.trim() ?? '',
      }),
      modelSize: 'medium',
    });

    const extractedByName = new Map<string, EntityNode>();
    for (const n of extractedNodes) {
      extractedByName.set(normalizeStringExact(n.name), n);
    }
    const resolvedByName = new Map<string, EntityNode>();
    for (const n of nodes) {
      resolvedByName.set(normalizeStringExact(n.name), n);
    }

    const now = new Date();
    const materialized: EntityNode[] = [];
    const rawEdges: EntityEdge[] = [];
    const normalizeEdgeTypeKey = (raw: string): string =>
      raw
        .trim()
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '_')
        .replace(/^_|_$/g, '');

    const canonicalEdgeByKey = new Map<string, string>(
      edgeTypes.map((e) => [normalizeEdgeTypeKey(e.name), e.name]),
    );
    const allowedEdgeKeys =
      strictEdgeTypes && edgeTypes.length > 0 ? new Set(canonicalEdgeByKey.keys()) : null;

    // Optional label-pair enforcement from configured edgeTypeMap when strict_edge_types=true
    const labelMapByName = new Map<string, string[]>();
    for (const n of extractedNodes) labelMapByName.set(normalizeStringExact(n.name), n.labels);
    for (const n of nodes) labelMapByName.set(normalizeStringExact(n.name), n.labels);
    const hasStrictTypeMap = strictEdgeTypes && edgeTypeMap.length > 0;
    const isEdgeAllowedByMap = (srcName: string, dstName: string, normRel: string): boolean => {
      if (!hasStrictTypeMap) return true;
      const srcLabels = labelMapByName.get(normalizeStringExact(srcName)) ?? [ENTITY_BASE_LABEL];
      const dstLabels = labelMapByName.get(normalizeStringExact(dstName)) ?? [ENTITY_BASE_LABEL];
      const matchingEntries = edgeTypeMap.filter(
        (m) => srcLabels.includes(m.source) && dstLabels.includes(m.target),
      );
      if (matchingEntries.length === 0) return false;
      return matchingEntries.some((m) =>
        m.edge_types.some((et) => normalizeEdgeTypeKey(et) === normRel),
      );
    };

    const ensureEndpoint = (name: string): string | null => {
      const clean = name.trim();
      if (!clean) return null;
      const key = normalizeStringExact(clean);
      const fromExtracted = extractedByName.get(key);
      if (fromExtracted) {
        return updatedUuidMap[fromExtracted.uuid] ?? fromExtracted.uuid;
      }
      const fromResolved = resolvedByName.get(key);
      if (fromResolved) return fromResolved.uuid;

      // Materialize endpoint mentioned by edge extraction (mirrors upstream _merge_materialized_endpoint_nodes)
      const created: EntityNode = {
        uuid: crypto.randomUUID(),
        name: clean,
        group_id: episode.group_id,
        labels: [ENTITY_BASE_LABEL],
        summary: '',
        attributes: {},
        name_embedding: null,
        created_at: now,
      };
      materialized.push(created);
      extractedByName.set(key, created);
      return created.uuid;
    };

    for (const item of edgeResp.edges) {
      const normRel = normalizeEdgeTypeKey(item.relation_type);
      const relation = canonicalEdgeByKey.get(normRel) ?? normRel;
      if (!relation || !item.fact.trim()) continue;
      if (allowedEdgeKeys && !allowedEdgeKeys.has(normRel)) continue;
      if (!isEdgeAllowedByMap(item.source_entity_name, item.target_entity_name, normRel)) continue;

      const srcUuid = ensureEndpoint(item.source_entity_name);
      const dstUuid = ensureEndpoint(item.target_entity_name);
      if (!srcUuid || !dstUuid || srcUuid === dstUuid) continue;

      const edge: EntityEdge = {
        uuid: crypto.randomUUID(),
        group_id: episode.group_id,
        source_node_uuid: srcUuid,
        target_node_uuid: dstUuid,
        name: relation,
        fact: item.fact.trim(),
        fact_embedding: null,
        episodes: [episode.uuid],
        expired_at: null,
        valid_at: null,
        invalid_at: null,
        reference_time: episode.valid_at,
        created_at: now,
        attributes: {},
      };
      applyExtractedTimestamps(edge, item.valid_at, item.invalid_at, episode.valid_at);
      rawEdges.push(edge);
    }

    // Resolve newly materialized endpoint nodes against existing graph
    if (materialized.length > 0) {
      const matRes = await this.resolveNodesStep({
        extractedNodes: materialized,
        episode,
        previousEpisodes,
        entityTypes,
      });
      Object.assign(updatedUuidMap, matRes.uuidMap);
      const known = new Set(nodes.map((n) => n.uuid));
      for (const n of matRes.nodes) {
        if (!known.has(n.uuid)) {
          nodes.push(n);
          known.add(n.uuid);
        }
      }
      for (const e of rawEdges) {
        e.source_node_uuid = updatedUuidMap[e.source_node_uuid] ?? e.source_node_uuid;
        e.target_node_uuid = updatedUuidMap[e.target_node_uuid] ?? e.target_node_uuid;
      }
    }

    // Generate embeddings for extracted edges before duplicate/invalidation search
    if (this.embedder && rawEdges.length > 0) {
      const vecs = await this.embedder.createBatch(rawEdges.map((e) => e.fact));
      for (let i = 0; i < rawEdges.length; i++) {
        rawEdges[i]!.fact_embedding = vecs[i] ?? null;
      }
    }

    const resolvedEdges: EntityEdge[] = [];
    const invalidatedMap = new Map<string, EntityEdge>();
    const newEdges: EntityEdge[] = [];

    for (const edge of rawEdges) {
      const outcome = await this.resolveSingleEdge(edge, episode);
      resolvedEdges.push(outcome.resolvedEdge);
      if (outcome.isNew) newEdges.push(outcome.resolvedEdge);
      for (const inv of outcome.invalidatedEdges) {
        invalidatedMap.set(inv.uuid, inv);
      }
    }

    return {
      nodes,
      uuidMap: updatedUuidMap,
      resolvedEdges,
      invalidatedEdges: Array.from(invalidatedMap.values()),
      newEdges,
    };
  }

  private async resolveSingleEdge(
    edge: EntityEdge,
    episode: EpisodicNode,
  ): Promise<{ resolvedEdge: EntityEdge; invalidatedEdges: EntityEdge[]; isNew: boolean }> {
    const pairSearch = await executeHybridSearch({
      driver: this.driver,
      embedder: this.embedder,
      crossEncoder: null,
      query: edge.fact,
      groupIds: [edge.group_id],
      config: cloneRecipe('EDGE_HYBRID_SEARCH_RRF', 10),
      searchFilter: pairSearchFilter(edge),
      queryVector: edge.fact_embedding,
    });
    const relatedEdges = samePairEdges(edge, pairSearch.edges).filter(
      (c) => c.group_id === edge.group_id,
    );

    const groupSearch = await executeHybridSearch({
      driver: this.driver,
      embedder: this.embedder,
      crossEncoder: null,
      query: edge.fact,
      groupIds: [edge.group_id],
      config: cloneRecipe('EDGE_HYBRID_SEARCH_RRF', 10),
      searchFilter: {},
      queryVector: edge.fact_embedding,
    });
    const relatedSet = new Set(relatedEdges.map((e) => e.uuid));
    const invalidationCandidates = groupSearch.edges.filter(
      (c) => c.group_id === edge.group_id && !relatedSet.has(c.uuid),
    );

    if ((relatedEdges.length === 0 && invalidationCandidates.length === 0) || !this.llmClient) {
      return { resolvedEdge: edge, invalidatedEdges: [], isNew: true };
    }

    const existingPromptList = relatedEdges.map((e, idx) => ({
      idx,
      fact: e.fact,
      valid_at: e.valid_at?.toISOString() ?? null,
      invalid_at: e.invalid_at?.toISOString() ?? null,
    }));
    const offset = relatedEdges.length;
    const invPromptList = invalidationCandidates.map((e, i) => ({
      idx: offset + i,
      fact: e.fact,
      valid_at: e.valid_at?.toISOString() ?? null,
      invalid_at: e.invalid_at?.toISOString() ?? null,
    }));

    const decision = await this.llmClient.generateJson({
      schemaName: 'EdgeDuplicate',
      schema: EdgeDuplicateSchema,
      messages: buildResolveEdgePrompt({
        existing_edges: existingPromptList,
        edge_invalidation_candidates: invPromptList,
        new_edge: {
          fact: edge.fact,
          valid_at: edge.valid_at?.toISOString() ?? null,
          invalid_at: edge.invalid_at?.toISOString() ?? null,
        },
      }),
      modelSize: 'medium',
    });

    const combinedCandidates = [...relatedEdges, ...invalidationCandidates];
    let resolvedEdge = edge;
    let isNew = true;

    // Duplicate merge (strictly within EXISTING FACTS range)
    const firstDupIdx = decision.duplicate_facts.find((idx) => idx >= 0 && idx < relatedEdges.length);
    if (firstDupIdx !== undefined) {
      const existing = relatedEdges[firstDupIdx]!;
      const mergedEpisodes = Array.from(new Set([...existing.episodes, ...edge.episodes]));
      existing.episodes = mergedEpisodes;
      if (!existing.valid_at && edge.valid_at) existing.valid_at = edge.valid_at;
      if (!existing.invalid_at && edge.invalid_at) existing.invalid_at = edge.invalid_at;
      resolvedEdge = existing;
      isNew = false;
    }

    // Bi-temporal contradiction invalidation (across both lists)
    const now = new Date();
    const invalidationTime = edge.valid_at ?? episode.valid_at ?? now;
    const invalidatedEdges: EntityEdge[] = [];

    for (const idx of decision.contradicted_facts) {
      const target = combinedCandidates[idx];
      if (!target || target.uuid === resolvedEdge.uuid) continue;
      // Preserve older invalidation timestamps if already superseded earlier
      if (target.expired_at !== null && target.invalid_at !== null) continue;
      // Only invalidate facts that were valid before or at the new fact's time
      if (target.valid_at && target.valid_at.getTime() > invalidationTime.getTime()) continue;

      target.expired_at = now;
      target.invalid_at = invalidationTime;
      invalidatedEdges.push(target);
    }

    return { resolvedEdge, invalidatedEdges, isNew };
  }

  async hydrateAndEmbedStep(params: {
    nodes: EntityNode[];
    edges: EntityEdge[];
    newEdges: EntityEdge[];
    episode: EpisodicNode;
    previousEpisodes: EpisodicNode[];
    entityTypes: EntityTypeDef[];
    edgeTypes?: EdgeTypeDef[];
  }): Promise<{ nodes: EntityNode[]; edges: EntityEdge[] }> {
    const { nodes, edges, newEdges, episode, previousEpisodes, entityTypes, edgeTypes } = params;
    const prevTexts = previousEpisodes.map((p) => p.content);
    const entityDefMap = new Map(entityTypes.map((t) => [t.name, t]));
    const normalizeEdgeKey = (raw: string): string =>
      raw
        .trim()
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '_')
        .replace(/^_|_$/g, '');
    const edgeDefMap = new Map((edgeTypes ?? []).map((t) => [normalizeEdgeKey(t.name), t]));

    if (this.llmClient && nodes.length > 0) {
      // Batch entity summary update
      const factsByNode = new Map<string, string[]>();
      for (const e of newEdges) {
        const sArr = factsByNode.get(e.source_node_uuid) ?? [];
        sArr.push(e.fact);
        factsByNode.set(e.source_node_uuid, sArr);
        const tArr = factsByNode.get(e.target_node_uuid) ?? [];
        tArr.push(e.fact);
        factsByNode.set(e.target_node_uuid, tArr);
      }

      const typeDescriptions: Record<string, string> = {};
      for (const def of entityTypes) {
        typeDescriptions[def.name] = def.description;
      }

      const sumResp = await this.llmClient.generateJson({
        schemaName: 'SummarizedEntities',
        schema: SummarizedEntitiesSchema,
        messages: buildExtractEntitySummariesPrompt({
          previous_episodes: prevTexts,
          episode_content: episode.content,
          entities: nodes.map((n) => ({
            name: n.name,
            existing_summary: n.summary,
            new_facts: factsByNode.get(n.uuid) ?? [],
          })),
          entity_type_descriptions: typeDescriptions,
        }),
        modelSize: 'small',
      });

      const sumByName = new Map(
        sumResp.summaries.map((s) => [normalizeStringExact(s.name), s.summary]),
      );
      for (const node of nodes) {
        const updated = sumByName.get(normalizeStringExact(node.name));
        if (updated && updated.trim().length > 0) {
          node.summary = truncateAtSentence(updated, MAX_SUMMARY_CHARS);
        }
      }

      // Structured attribute extraction for typed entities
      await mapInBatches(nodes, DEFAULT_LLM_CONCURRENCY, async (node) => {
        const matchedType = node.labels.find((l) => l !== ENTITY_BASE_LABEL && entityDefMap.has(l));
        if (!matchedType) return;
        const def = entityDefMap.get(matchedType);
        if (!def?.attributes || def.attributes.length === 0) return;
        const attrResp = await this.llmClient!.generateJson({
          schemaName: 'EntityAttributes',
          schema: AttributesResponseSchema,
          messages: buildExtractAttributesPrompt({
            previous_episodes: prevTexts,
            episode_content: episode.content,
            node: { name: node.name, labels: node.labels, attributes: node.attributes },
            schema_fields: def.attributes,
          }),
          modelSize: 'small',
        });
        mergeNonEmptyAttributes(node, { ...node, attributes: attrResp.attributes });
      });
    }

    // Structured attribute extraction for typed edges (independent of `nodes.length`)
    if (this.llmClient && edgeDefMap.size > 0 && newEdges.length > 0) {
      await mapInBatches(newEdges, DEFAULT_LLM_CONCURRENCY, async (edge) => {
        const def = edgeDefMap.get(normalizeEdgeKey(edge.name));
        if (!def?.attributes || def.attributes.length === 0) return;
        const attrResp = await this.llmClient!.generateJson({
          schemaName: 'EdgeAttributes',
          schema: AttributesResponseSchema,
          messages: buildExtractEdgeAttributesPrompt({
            previous_episodes: prevTexts,
            episode_content: episode.content,
            edge: { name: edge.name, fact: edge.fact, attributes: edge.attributes },
            schema_fields: def.attributes,
          }),
          modelSize: 'small',
        });
        const allowedKeys = new Set(def.attributes.map((a) => a.name));
        const merged: Record<string, unknown> = { ...(edge.attributes ?? {}) };
        for (const [k, v] of Object.entries(attrResp.attributes)) {
          if (!allowedKeys.has(k)) continue;
          if (v !== null && v !== undefined && !(typeof v === 'string' && v.trim() === '')) {
            merged[k] = v;
          }
        }
        edge.attributes = merged;
      });
      // Propagate extracted attributes to matching entries in `edges` even when caller passes distinct clones
      const newEdgeByUuid = new Map(newEdges.map((e) => [e.uuid, e]));
      for (const edge of edges) {
        const updated = newEdgeByUuid.get(edge.uuid);
        if (updated && updated !== edge) {
          edge.attributes = { ...updated.attributes };
        }
      }
    }

    // Batch generate missing embeddings for nodes and edges
    if (this.embedder) {
      const nodesNeedingEmb = nodes.filter((n) => !n.name_embedding || n.name_embedding.length === 0);
      if (nodesNeedingEmb.length > 0) {
        const vecs = await this.embedder.createBatch(nodesNeedingEmb.map((n) => n.name));
        for (let i = 0; i < nodesNeedingEmb.length; i++) {
          nodesNeedingEmb[i]!.name_embedding = vecs[i] ?? null;
        }
      }

      const edgesNeedingEmb = edges.filter((e) => !e.fact_embedding || e.fact_embedding.length === 0);
      if (edgesNeedingEmb.length > 0) {
        const vecs = await this.embedder.createBatch(edgesNeedingEmb.map((e) => e.fact));
        for (let i = 0; i < edgesNeedingEmb.length; i++) {
          edgesNeedingEmb[i]!.fact_embedding = vecs[i] ?? null;
        }
      }
    }

    return { nodes, edges };
  }

  async persistEpisodeStep(params: {
    episode: EpisodicNode;
    nodes: EntityNode[];
    edges: EntityEdge[];
    saga?: string | null;
    sagaPreviousEpisodeUuid?: string | null;
  }): Promise<{ episode: EpisodicNode; episodicEdges: EpisodicEdge[] }> {
    const { episode, nodes, edges, saga, sagaPreviousEpisodeUuid } = params;
    const now = new Date();

    const episodicEdges: EpisodicEdge[] = nodes.map((node) => ({
      uuid: crypto.randomUUID(),
      group_id: episode.group_id,
      source_node_uuid: episode.uuid,
      target_node_uuid: node.uuid,
      created_at: now,
    }));

    episode.entity_edges = Array.from(new Set(edges.map((e) => e.uuid)));
    if (!this.storeRawEpisodeContent) {
      episode.content = '';
    }

    await this.driver.saveEpisodicNode(episode);
    await this.driver.saveEntityNodesBulk(nodes);
    await this.driver.saveEpisodicEdgesBulk(episodicEdges);
    await this.driver.saveEntityEdgesBulk(edges);

    // Saga association (HAS_EPISODE + NEXT_EPISODE chain)
    if (saga && saga.trim().length > 0) {
      const sagaName = saga.trim();
      const sagas = await this.driver.getSagasByGroupIds([episode.group_id]);
      let sagaNode = sagas.find((s) => s.name === sagaName) ?? null;
      if (!sagaNode) {
        sagaNode = {
          uuid: crypto.randomUUID(),
          name: sagaName,
          group_id: episode.group_id,
          labels: ['Saga'],
          summary: '',
          first_episode_uuid: null,
          last_episode_uuid: null,
          last_summarized_at: null,
          last_summarized_episode_valid_at: null,
          created_at: episode.valid_at ?? now,
        };
        await this.driver.saveSagaNode(sagaNode);
      }

      const prevEpUuid =
        sagaPreviousEpisodeUuid ??
        (await this.driver.getSagaPreviousEpisodeUuid(sagaNode.uuid, episode.uuid, episode.group_id));

      if (prevEpUuid && prevEpUuid !== episode.uuid) {
        const nextEdge: NextEpisodeEdge = {
          uuid: crypto.randomUUID(),
          group_id: episode.group_id,
          source_node_uuid: prevEpUuid,
          target_node_uuid: episode.uuid,
          created_at: now,
        };
        await this.driver.saveNextEpisodeEdge(nextEdge);
      }

      const hasEdge: HasEpisodeEdge = {
        uuid: crypto.randomUUID(),
        group_id: episode.group_id,
        source_node_uuid: sagaNode.uuid,
        target_node_uuid: episode.uuid,
        created_at: now,
      };
      await this.driver.saveHasEpisodeEdge(hasEdge);

      if (!sagaNode.first_episode_uuid) {
        sagaNode.first_episode_uuid = episode.uuid;
      }
      sagaNode.last_episode_uuid = episode.uuid;
      await this.driver.saveSagaNode(sagaNode);
    }

    return { episode, episodicEdges };
  }

  async updateCommunitiesStep(nodes: EntityNode[]): Promise<{
    communities: CommunityNode[];
    communityEdges: CommunityEdge[];
  }> {
    if (!this.llmClient || nodes.length === 0) return { communities: [], communityEdges: [] };
    const updated = await mapInBatches(nodes, DEFAULT_LLM_CONCURRENCY, (node) =>
      updateEntityCommunity(this.driver, this.llmClient!, this.embedder, node),
    );
    return {
      communities: updated.flatMap((u) => u.communities),
      communityEdges: updated.flatMap((u) => u.communityEdges),
    };
  }

  // ---------------------------------------------------------------------------
  // High-level Public Graphiti Methods (Full Upstream Parity)
  // ---------------------------------------------------------------------------

  async addEpisode(input: AddEpisodeInput): Promise<AddEpisodeResults> {
    const ctx = await this.loadEpisodeContext(input);
    const extractedNodes = await this.extractNodesStep({
      episode: ctx.episode,
      previousEpisodes: ctx.previousEpisodes,
      entityTypes: ctx.entityTypes,
      excludedEntityTypes: input.excluded_entity_types,
      customInstructions: input.custom_extraction_instructions,
    });
    const resolvedNodesStep = await this.resolveNodesStep({
      extractedNodes,
      episode: ctx.episode,
      previousEpisodes: ctx.previousEpisodes,
      entityTypes: ctx.entityTypes,
    });
    const edgeStep = await this.extractAndResolveEdgesStep({
      episode: ctx.episode,
      extractedNodes,
      resolvedNodes: resolvedNodesStep.nodes,
      uuidMap: resolvedNodesStep.uuidMap,
      previousEpisodes: ctx.previousEpisodes,
      entityTypes: ctx.entityTypes,
      edgeTypes: ctx.edgeTypes,
      edgeTypeMap: ctx.edgeTypeMap,
      strictEdgeTypes: input.strict_edge_types,
      customInstructions: input.custom_extraction_instructions,
    });

    const allEdges = [...edgeStep.resolvedEdges, ...edgeStep.invalidatedEdges];
    const hydrated = await this.hydrateAndEmbedStep({
      nodes: edgeStep.nodes,
      edges: allEdges,
      newEdges: edgeStep.newEdges,
      episode: ctx.episode,
      previousEpisodes: ctx.previousEpisodes,
      entityTypes: ctx.entityTypes,
      edgeTypes: ctx.edgeTypes,
    });
    const persisted = await this.persistEpisodeStep({
      episode: ctx.episode,
      nodes: hydrated.nodes,
      edges: hydrated.edges,
      saga: input.saga,
      sagaPreviousEpisodeUuid: input.saga_previous_episode_uuid,
    });

    let communities: CommunityNode[] = [];
    let communityEdges: CommunityEdge[] = [];
    if (input.update_communities) {
      const commRes = await this.updateCommunitiesStep(hydrated.nodes);
      communities = commRes.communities;
      communityEdges = commRes.communityEdges;
    }

    return {
      episode: persisted.episode,
      episodic_edges: persisted.episodicEdges,
      nodes: hydrated.nodes,
      edges: hydrated.edges,
      communities,
      community_edges: communityEdges,
    };
  }

  async addEpisodeBulk(params: {
    episodes: RawEpisode[];
    group_id: string;
    entity_types?: EntityTypeDef[] | null;
    excluded_entity_types?: string[] | null;
    edge_types?: EdgeTypeDef[] | null;
    edge_type_map?: EdgeTypeMapEntry[] | null;
    strict_edge_types?: boolean;
    custom_extraction_instructions?: string | null;
    saga?: string | null;
  }): Promise<AddBulkEpisodeResults> {
    const sorted = [...params.episodes].sort(
      (a, b) => a.reference_time.getTime() - b.reference_time.getTime(),
    );
    const episodes: EpisodicNode[] = [];
    const episodicEdges: EpisodicEdge[] = [];
    const nodeMap = new Map<string, EntityNode>();
    const edgeMap = new Map<string, EntityEdge>();
    let prevSagaEp: string | null = null;

    for (const raw of sorted) {
      const res = await this.addEpisode({
        name: raw.name,
        episode_body: raw.content,
        source: raw.source,
        source_description: raw.source_description,
        reference_time: raw.reference_time,
        group_id: params.group_id,
        uuid: raw.uuid ?? null,
        entity_types: params.entity_types,
        excluded_entity_types: params.excluded_entity_types,
        edge_types: params.edge_types,
        edge_type_map: params.edge_type_map,
        strict_edge_types: params.strict_edge_types,
        custom_extraction_instructions: params.custom_extraction_instructions,
        saga: params.saga ?? null,
        saga_previous_episode_uuid: prevSagaEp,
      });
      episodes.push(res.episode);
      episodicEdges.push(...res.episodic_edges);
      for (const n of res.nodes) nodeMap.set(n.uuid, n);
      for (const e of res.edges) edgeMap.set(e.uuid, e);
      prevSagaEp = res.episode.uuid;
    }

    return {
      episodes,
      episodic_edges: episodicEdges,
      nodes: Array.from(nodeMap.values()),
      edges: Array.from(edgeMap.values()),
      communities: [],
      community_edges: [],
    };
  }

  async addTriplet(params: {
    sourceNode: EntityNode;
    edge: EntityEdge;
    targetNode: EntityNode;
    episode?: EpisodicNode | null;
  }): Promise<AddTripletResults> {
    const { sourceNode, edge, targetNode, episode } = params;
    if (sourceNode.group_id !== edge.group_id || targetNode.group_id !== edge.group_id) {
      throw new Error(`Endpoint nodes must belong to edge group '${edge.group_id}'`);
    }

    if (this.embedder) {
      const texts: string[] = [];
      const slots: Array<(v: number[]) => void> = [];
      if (!sourceNode.name_embedding) {
        texts.push(sourceNode.name);
        slots.push((v) => (sourceNode.name_embedding = v));
      }
      if (!targetNode.name_embedding) {
        texts.push(targetNode.name);
        slots.push((v) => (targetNode.name_embedding = v));
      }
      if (!edge.fact_embedding) {
        texts.push(edge.fact);
        slots.push((v) => (edge.fact_embedding = v));
      }
      if (texts.length > 0) {
        const vecs = await this.embedder.createBatch(texts);
        vecs.forEach((v, idx) => slots[idx]?.(v));
      }
    }

    const storedOntology = await this.driver.getOntologyConfig(edge.group_id);
    const configuredEntityTypes = storedOntology?.entity_types ?? [];

    const resolveEndpoint = async (node: EntityNode): Promise<EntityNode> => {
      const byUuid = await this.driver.getEntityNodeByUuid(node.uuid);
      if (byUuid) {
        if (byUuid.group_id !== edge.group_id) {
          throw new Error(`Entity '${node.uuid}' belongs to another group`);
        }
        return byUuid;
      }
      const dummyEp: EpisodicNode = episode ?? {
        uuid: crypto.randomUUID(),
        name: '',
        group_id: edge.group_id,
        labels: ['Episodic'],
        source: 'fact_triple',
        source_description: '',
        content: edge.fact,
        valid_at: edge.valid_at ?? new Date(),
        created_at: new Date(),
        entity_edges: [],
        episode_metadata: null,
      };
      const res = await this.resolveNodesStep({
        extractedNodes: [node],
        episode: dummyEp,
        previousEpisodes: [],
        entityTypes: configuredEntityTypes,
      });
      return res.nodes[0] ?? node;
    };

    const resolvedSource = await resolveEndpoint(sourceNode);
    const resolvedTarget = await resolveEndpoint(targetNode);

    mergeNonEmptyAttributes(resolvedSource, sourceNode);
    mergeNonEmptyAttributes(resolvedTarget, targetNode);
    if (sourceNode.summary) resolvedSource.summary = sourceNode.summary;
    if (targetNode.summary) resolvedTarget.summary = targetNode.summary;
    resolvedSource.labels = Array.from(new Set([...resolvedSource.labels, ...sourceNode.labels]));
    resolvedTarget.labels = Array.from(new Set([...resolvedTarget.labels, ...targetNode.labels]));

    edge.source_node_uuid = resolvedSource.uuid;
    edge.target_node_uuid = resolvedTarget.uuid;

    // Avoid silently overwriting an unrelated edge with the same UUID
    const existingEdge = await this.driver.getEntityEdgeByUuid(edge.uuid);
    if (existingEdge) {
      if (existingEdge.group_id !== edge.group_id) {
        throw new Error(`Edge '${edge.uuid}' belongs to another group`);
      }
      if (
        existingEdge.source_node_uuid !== edge.source_node_uuid ||
        existingEdge.target_node_uuid !== edge.target_node_uuid
      ) {
        edge.uuid = crypto.randomUUID();
      }
    }

    const dedupeEpisode: EpisodicNode = episode ?? {
      uuid: crypto.randomUUID(),
      name: '',
      group_id: edge.group_id,
      labels: ['Episodic'],
      source: 'text',
      source_description: '',
      content: '',
      valid_at: edge.valid_at ?? new Date(),
      created_at: new Date(),
      entity_edges: [],
      episode_metadata: null,
    };

    const { resolvedEdge, invalidatedEdges } = await this.resolveSingleEdge(edge, dedupeEpisode);
    const edges = [resolvedEdge, ...invalidatedEdges];
    const nodes = [resolvedSource, resolvedTarget];

    await this.driver.saveEntityNodesBulk(nodes);
    await this.driver.saveEntityEdgesBulk(edges);

    return { nodes, edges };
  }

  async removeEpisode(episodeUuid: string, groupId?: string | null): Promise<void> {
    const episode = await this.driver.getEpisodicNodeByUuid(episodeUuid, groupId);
    if (!episode) {
      throw new Error(`Episode '${episodeUuid}' not found`);
    }
    const effectiveGroupId = episode.group_id;

    // Update or delete facts supported by this episode
    const edges = await this.driver.getEntityEdgesByUuids(episode.entity_edges, effectiveGroupId);
    const edgesToDelete: string[] = [];
    const edgesToUpdate: EntityEdge[] = [];

    for (const edge of edges) {
      if (edge.episodes.includes(episode.uuid)) {
        edge.episodes = edge.episodes.filter((id) => id !== episode.uuid);
        if (edge.episodes.length > 0) {
          edgesToUpdate.push(edge);
        } else {
          edgesToDelete.push(edge.uuid);
        }
      }
    }

    // Cascade-delete entities mentioned ONLY by this episode
    const mentionedNodes = (await this.driver.getMentionedNodesByEpisodeUuids([episode.uuid])).filter(
      (n) => n.group_id === effectiveGroupId,
    );
    const nodesToDelete: string[] = [];
    const survivingNodes: EntityNode[] = [];

    for (const node of mentionedNodes) {
      const mentionCount = await this.driver.countEpisodeMentionsForEntity(
        node.uuid,
        effectiveGroupId,
      );
      if (mentionCount <= 1) {
        nodesToDelete.push(node.uuid);
      } else {
        survivingNodes.push(node);
      }
    }

    await this.driver.saveEntityEdgesBulk(edgesToUpdate);
    await this.driver.deleteEntityEdgesByUuids(edgesToDelete);
    await this.driver.deleteEntityNodesByUuids(nodesToDelete);
    await this.driver.repairSagaOnEpisodeRemoval(episode.uuid, effectiveGroupId);
    await this.driver.deleteEpisodicNode(episode.uuid);

    // Rebuild summaries for surviving entities using bounded concurrency
    if (this.llmClient && survivingNodes.length > 0) {
      const rebuildConcurrency = 3;
      for (let idx = 0; idx < survivingNodes.length; idx += rebuildConcurrency) {
        const chunk = survivingNodes.slice(idx, idx + rebuildConcurrency);
        await Promise.all(
          chunk.map(async (node) => {
            try {
              const remaining = (await this.driver.getEpisodicNodesByEntityUuid(node.uuid)).filter(
                (ep) => ep.uuid !== episode.uuid && ep.group_id === effectiveGroupId,
              );
              if (remaining.length === 0) return;
              node.summary = '';
              for (let i = 0; i < remaining.length; i += SUMMARY_REBUILD_BATCH_SIZE) {
                const batch = remaining.slice(i, i + SUMMARY_REBUILD_BATCH_SIZE);
                const resp = await this.llmClient!.generateJson({
                  schemaName: 'SummarizedEntities',
                  schema: SummarizedEntitiesSchema,
                  messages: buildExtractEntitySummariesPrompt({
                    previous_episodes: [],
                    episode_content: batch.map((b) => b.content).join('\n---\n'),
                    entities: [{ name: node.name, existing_summary: node.summary }],
                  }),
                  modelSize: 'small',
                });
                const updated = resp.summaries[0]?.summary;
                if (updated) node.summary = truncateAtSentence(updated, MAX_SUMMARY_CHARS);
              }
              await this.driver.saveEntityNode(node);
            } catch {
              // Keep existing summary on non-fatal rebuild failure (matches upstream)
            }
          }),
        );
      }
    }
  }

  async summarizeSaga(sagaUuid: string, groupId?: string | null): Promise<SagaNode> {
    const llm = this.requireLLM();
    const saga = await this.driver.getSagaByUuid(sagaUuid);
    if (!saga || (groupId && saga.group_id !== groupId)) {
      throw new Error(`Saga '${sagaUuid}' not found`);
    }

    const since = saga.last_summarized_at;
    const rows = await this.driver.getSagaEpisodeContents(
      sagaUuid,
      since,
      MAX_SAGA_EPISODES_FOR_SUMMARY,
    );
    if (rows.length === 0) return saga;

    // Enforce UTF-8 byte budget so deferred episodes remain eligible on next watermark pass
    const encoder = new TextEncoder();
    const selected: typeof rows = [];
    let totalBytes = 0;
    for (const row of rows) {
      const bytes = encoder.encode(row.content).byteLength;
      if (selected.length > 0 && totalBytes + bytes > SAGA_SUMMARY_MAX_PROMPT_BYTES) break;
      selected.push(row);
      totalBytes += bytes;
    }

    const orderedForPrompt = [...selected].sort(
      (a, b) =>
        (a.valid_at ?? a.created_at).getTime() - (b.valid_at ?? b.created_at).getTime() ||
        a.created_at.getTime() - b.created_at.getTime(),
    );

    const existingSummary = truncateAtSentence(saga.summary || '', SAGA_SUMMARY_MAX_CHARS);
    const resp = await llm.generateJson({
      schemaName: 'SagaSummary',
      schema: SummarySchema,
      messages: buildSummarizeSagaPrompt({
        saga_name: saga.name,
        existing_summary: existingSummary,
        episodes: orderedForPrompt.map((r) => r.content),
      }),
      modelSize: 'medium',
    });

    saga.summary = truncateAtSentence(resp.summary || existingSummary, SAGA_SUMMARY_MAX_CHARS);

    // Advance ingestion-time watermark strictly to latest episode included in prompt
    const maxCreated = selected.reduce(
      (acc, r) => (r.created_at.getTime() > acc.getTime() ? r.created_at : acc),
      selected[0]!.created_at,
    );
    saga.last_summarized_at = maxCreated;

    // Advance event-time watermark monotonically
    const validDates = selected
      .map((r) => r.valid_at)
      .filter((d): d is Date => d !== null);
    if (validDates.length > 0) {
      const maxValid = validDates.reduce((a, b) => (b.getTime() > a.getTime() ? b : a));
      if (
        !saga.last_summarized_episode_valid_at ||
        maxValid.getTime() > saga.last_summarized_episode_valid_at.getTime()
      ) {
        saga.last_summarized_episode_valid_at = maxValid;
      }
    }

    await this.driver.saveSagaNode(saga);
    return saga;
  }

  async buildCommunities(groupIds?: string[] | null): Promise<{
    communities: CommunityNode[];
    communityEdges: CommunityEdge[];
  }> {
    const llm = this.requireLLM();
    return buildCommunitiesForGroups(this.driver, llm, this.embedder, groupIds ?? null);
  }

  async getNodesAndEdgesByEpisode(
    episodeUuids: string[],
    groupId?: string | null,
  ): Promise<SearchResults> {
    const episodes = await this.driver.getEpisodicNodesByUuids(episodeUuids, groupId);
    if (groupId && episodes.length !== episodeUuids.length) {
      throw new Error('One or more episode UUIDs were not found in the specified group');
    }
    const allowedGroups = new Set(episodes.map((ep) => ep.group_id));
    const edgeUuidSet = new Set<string>();
    for (const ep of episodes) {
      for (const edgeUuid of ep.entity_edges) edgeUuidSet.add(edgeUuid);
    }
    const edges = (
      await this.driver.getEntityEdgesByUuids(Array.from(edgeUuidSet), groupId)
    ).filter((e) => allowedGroups.has(e.group_id));
    const nodes = (await this.driver.getMentionedNodesByEpisodeUuids(episodes.map((e) => e.uuid))).filter(
      (n) => allowedGroups.has(n.group_id),
    );

    return {
      edges,
      edge_reranker_scores: edges.map(() => 1),
      nodes,
      node_reranker_scores: nodes.map(() => 1),
      episodes,
      episode_reranker_scores: episodes.map(() => 1),
      communities: [],
      community_reranker_scores: [],
    };
  }

  async search(params: {
    query: string;
    groupIds?: string[] | null;
    numResults?: number;
    centerNodeUuid?: string | null;
    searchFilter?: SearchFilters | null;
  }): Promise<EntityEdge[]> {
    const recipeName = params.centerNodeUuid
      ? 'EDGE_HYBRID_SEARCH_NODE_DISTANCE'
      : 'EDGE_HYBRID_SEARCH_RRF';
    const config = cloneRecipe(recipeName, params.numResults ?? 10);
    const res = await this.search_({
      query: params.query,
      config,
      groupIds: params.groupIds ?? null,
      centerNodeUuid: params.centerNodeUuid ?? null,
      searchFilter: params.searchFilter ?? {},
    });
    return res.edges;
  }

  async search_(params: {
    query: string;
    config?: SearchConfig;
    groupIds?: string[] | null;
    centerNodeUuid?: string | null;
    bfsOriginNodeUuids?: string[] | null;
    searchFilter?: SearchFilters | null;
    queryVector?: number[] | null;
  }): Promise<SearchResults> {
    const config = params.config ?? cloneRecipe('COMBINED_HYBRID_SEARCH_RRF');
    return executeHybridSearch({
      driver: this.driver,
      embedder: this.embedder,
      crossEncoder: this.crossEncoder,
      query: params.query,
      groupIds: params.groupIds ?? null,
      config,
      searchFilter: params.searchFilter ?? {},
      centerNodeUuid: params.centerNodeUuid ?? null,
      bfsOriginNodeUuids: params.bfsOriginNodeUuids ?? null,
      queryVector: params.queryVector ?? null,
    });
  }
}
