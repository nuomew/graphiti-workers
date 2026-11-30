/**
 * Complete 1:1 TypeScript port of Graphiti 0.32.1 hybrid search & reranking engine:
 * - All 16 official search recipes (COMBINED_*, EDGE_*, NODE_*, COMMUNITY_*)
 * - Hybrid retrieval across BM25 fulltext, binary cosine similarity, and iterative BFS
 * - All 5 rerankers: RRF, MMR, Node Distance, Episode Mentions, CrossEncoder
 */

import type { GraphStorageDriver } from '../driver/interface.js';
import { dotProductNormalized, normalizeL2 } from '../driver/vector.js';
import type { CrossEncoderClient, EmbedderClient } from '../llm/types.js';
import type {
  CommunityNode,
  CommunitySearchConfig,
  EdgeSearchConfig,
  EntityEdge,
  EntityNode,
  EpisodeSearchConfig,
  EpisodicNode,
  NodeSearchConfig,
  SearchConfig,
  SearchFilters,
  SearchResults,
} from '../types/graph.js';
import { validateGroupIds } from '../types/graph.js';

export const DEFAULT_SEARCH_LIMIT = 10;
export const DEFAULT_MIN_SCORE = 0.6;
export const DEFAULT_MMR_LAMBDA = 0.5;
export const MAX_SEARCH_DEPTH = 3;

export function emptySearchResults(): SearchResults {
  return {
    edges: [],
    edge_reranker_scores: [],
    nodes: [],
    node_reranker_scores: [],
    episodes: [],
    episode_reranker_scores: [],
    communities: [],
    community_reranker_scores: [],
  };
}

// ---------------------------------------------------------------------------
// All 15 Official Graphiti Search Recipes
// ---------------------------------------------------------------------------

export const SEARCH_RECIPES: Record<string, SearchConfig> = {
  COMBINED_HYBRID_SEARCH_RRF: {
    edge_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'reciprocal_rank_fusion' },
    node_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'reciprocal_rank_fusion' },
    episode_config: { search_methods: ['bm25'], reranker: 'reciprocal_rank_fusion' },
    community_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'reciprocal_rank_fusion' },
    limit: DEFAULT_SEARCH_LIMIT,
  },
  COMBINED_HYBRID_SEARCH_MMR: {
    edge_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'mmr', mmr_lambda: 1 },
    node_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'mmr', mmr_lambda: 1 },
    episode_config: { search_methods: ['bm25'], reranker: 'reciprocal_rank_fusion' },
    community_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'mmr', mmr_lambda: 1 },
    limit: DEFAULT_SEARCH_LIMIT,
  },
  COMBINED_HYBRID_SEARCH_CROSS_ENCODER: {
    edge_config: {
      search_methods: ['bm25', 'cosine_similarity', 'breadth_first_search'],
      reranker: 'cross_encoder',
    },
    node_config: {
      search_methods: ['bm25', 'cosine_similarity', 'breadth_first_search'],
      reranker: 'cross_encoder',
    },
    episode_config: { search_methods: ['bm25'], reranker: 'cross_encoder' },
    community_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'cross_encoder' },
    limit: DEFAULT_SEARCH_LIMIT,
  },
  EDGE_HYBRID_SEARCH_RRF: {
    edge_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'reciprocal_rank_fusion' },
    limit: DEFAULT_SEARCH_LIMIT,
  },
  EDGE_HYBRID_SEARCH_MMR: {
    edge_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'mmr' },
    limit: DEFAULT_SEARCH_LIMIT,
  },
  EDGE_HYBRID_SEARCH_NODE_DISTANCE: {
    edge_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'node_distance' },
    limit: DEFAULT_SEARCH_LIMIT,
  },
  EDGE_HYBRID_SEARCH_EPISODE_MENTIONS: {
    edge_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'episode_mentions' },
    limit: DEFAULT_SEARCH_LIMIT,
  },
  EDGE_HYBRID_SEARCH_CROSS_ENCODER: {
    edge_config: {
      search_methods: ['bm25', 'cosine_similarity', 'breadth_first_search'],
      reranker: 'cross_encoder',
    },
    limit: DEFAULT_SEARCH_LIMIT,
  },
  NODE_HYBRID_SEARCH_RRF: {
    node_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'reciprocal_rank_fusion' },
    limit: DEFAULT_SEARCH_LIMIT,
  },
  NODE_HYBRID_SEARCH_MMR: {
    node_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'mmr' },
    limit: DEFAULT_SEARCH_LIMIT,
  },
  NODE_HYBRID_SEARCH_NODE_DISTANCE: {
    node_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'node_distance' },
    limit: DEFAULT_SEARCH_LIMIT,
  },
  NODE_HYBRID_SEARCH_EPISODE_MENTIONS: {
    node_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'episode_mentions' },
    limit: DEFAULT_SEARCH_LIMIT,
  },
  NODE_HYBRID_SEARCH_CROSS_ENCODER: {
    node_config: {
      search_methods: ['bm25', 'cosine_similarity', 'breadth_first_search'],
      reranker: 'cross_encoder',
    },
    limit: DEFAULT_SEARCH_LIMIT,
  },
  COMMUNITY_HYBRID_SEARCH_RRF: {
    community_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'reciprocal_rank_fusion' },
    limit: DEFAULT_SEARCH_LIMIT,
  },
  COMMUNITY_HYBRID_SEARCH_MMR: {
    community_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'mmr' },
    limit: DEFAULT_SEARCH_LIMIT,
  },
  COMMUNITY_HYBRID_SEARCH_CROSS_ENCODER: {
    community_config: { search_methods: ['bm25', 'cosine_similarity'], reranker: 'cross_encoder' },
    limit: 3,
  },
};

export function cloneRecipe(name: keyof typeof SEARCH_RECIPES, limit?: number): SearchConfig {
  const base = SEARCH_RECIPES[name] ?? SEARCH_RECIPES.COMBINED_HYBRID_SEARCH_RRF!;
  const cloned = structuredClone(base);
  if (limit !== undefined) cloned.limit = limit;
  return cloned;
}

// ---------------------------------------------------------------------------
// Rerankers: RRF & MMR (Exact Upstream Equations)
// ---------------------------------------------------------------------------

export function rrf(
  results: string[][],
  rankConst = 1,
  minScore = 0,
): { uuids: string[]; scores: number[] } {
  const scores = new Map<string, number>();
  for (const list of results) {
    for (let i = 0; i < list.length; i++) {
      const uuid = list[i]!;
      scores.set(uuid, (scores.get(uuid) ?? 0) + 1 / (i + rankConst));
    }
  }
  const sorted = Array.from(scores.entries())
    .filter(([, score]) => score >= minScore)
    .sort((a, b) => b[1] - a[1]);

  return {
    uuids: sorted.map(([u]) => u),
    scores: sorted.map(([, s]) => s),
  };
}

export function maximalMarginalRelevance(
  queryVector: number[],
  candidates: Record<string, number[]>,
  mmrLambda = DEFAULT_MMR_LAMBDA,
  minScore = -2.0,
): { uuids: string[]; scores: number[] } {
  const queryArr = normalizeL2(queryVector);
  const uuids = Object.keys(candidates);
  if (uuids.length === 0) return { uuids: [], scores: [] };

  const normalized = uuids.map((u) => normalizeL2(candidates[u]!));
  const n = uuids.length;
  const maxSims = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    let maxSim = 0;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const sim = dotProductNormalized(normalized[i]!, normalized[j]!);
      if (sim > maxSim) maxSim = sim;
    }
    maxSims[i] = maxSim;
  }

  const scored: Array<[string, number]> = [];
  for (let i = 0; i < n; i++) {
    const rel = dotProductNormalized(queryArr, normalized[i]!);
    const mmr = mmrLambda * rel + (mmrLambda - 1) * (maxSims[i] ?? 0);
    if (mmr >= minScore) {
      scored.push([uuids[i]!, mmr]);
    }
  }
  scored.sort((a, b) => b[1] - a[1]);
  return {
    uuids: scored.map(([u]) => u),
    scores: scored.map(([, s]) => s),
  };
}

// ---------------------------------------------------------------------------
// Scoped Search Pipelines
// ---------------------------------------------------------------------------

async function runEdgeSearch(
  driver: GraphStorageDriver,
  crossEncoder: CrossEncoderClient | null,
  query: string,
  queryVector: number[],
  groupIds: string[] | null,
  config: EdgeSearchConfig | null | undefined,
  searchFilter: SearchFilters,
  centerNodeUuid: string | null,
  bfsOriginNodeUuids: string[] | null,
  limit: number,
  rerankerMinScore: number,
): Promise<{ edges: EntityEdge[]; scores: number[] }> {
  if (!config) return { edges: [], scores: [] };

  const minSim = config.sim_min_score ?? DEFAULT_MIN_SCORE;
  const bfsDepth = config.bfs_max_depth ?? MAX_SEARCH_DEPTH;
  const tasks: Array<Promise<EntityEdge[]>> = [];

  if (config.search_methods.includes('bm25')) {
    tasks.push(driver.edgeFulltextSearch(query, searchFilter, groupIds, 2 * limit));
  }
  if (config.search_methods.includes('cosine_similarity') && queryVector.length > 0) {
    tasks.push(
      driver.edgeSimilaritySearch(queryVector, null, null, searchFilter, groupIds, 2 * limit, minSim),
    );
  }
  if (config.search_methods.includes('breadth_first_search') && bfsOriginNodeUuids && bfsOriginNodeUuids.length > 0) {
    tasks.push(driver.edgeBfsSearch(bfsOriginNodeUuids, bfsDepth, searchFilter, groupIds, 2 * limit));
  }

  const searchResults = await Promise.all(tasks);

  if (config.search_methods.includes('breadth_first_search') && !bfsOriginNodeUuids) {
    const origins = Array.from(
      new Set(searchResults.flat().map((edge) => edge.source_node_uuid)),
    );
    if (origins.length > 0) {
      searchResults.push(await driver.edgeBfsSearch(origins, bfsDepth, searchFilter, groupIds, 2 * limit));
    }
  }

  const edgeMap = new Map<string, EntityEdge>();
  for (const list of searchResults) {
    for (const edge of list) edgeMap.set(edge.uuid, edge);
  }

  const uuidLists = searchResults.map((list) => list.map((e) => e.uuid));
  let rerankedUuids: string[] = [];
  let scores: number[] = [];

  if (
    config.reranker === 'reciprocal_rank_fusion' ||
    config.reranker === 'episode_mentions' ||
    (config.reranker === 'mmr' && queryVector.length === 0)
  ) {
    const res = rrf(uuidLists, 1, rerankerMinScore);
    rerankedUuids = res.uuids;
    scores = res.scores;
  } else if (config.reranker === 'mmr') {
    const embeddings = await driver.loadEdgeEmbeddingsBulk(Array.from(edgeMap.keys()));
    const res = maximalMarginalRelevance(
      queryVector,
      embeddings,
      config.mmr_lambda ?? DEFAULT_MMR_LAMBDA,
      rerankerMinScore,
    );
    rerankedUuids = res.uuids;
    scores = res.scores;
  } else if (config.reranker === 'cross_encoder') {
    const seeded = rrf(uuidLists, 1, rerankerMinScore).uuids.slice(0, 2 * limit);
    const factToUuids = new Map<string, string[]>();
    for (const u of seeded) {
      const e = edgeMap.get(u);
      if (!e) continue;
      const bucket = factToUuids.get(e.fact);
      if (bucket) bucket.push(e.uuid);
      else factToUuids.set(e.fact, [e.uuid]);
    }
    if (crossEncoder && factToUuids.size > 0) {
      const ranked = await crossEncoder.rank(query, Array.from(factToUuids.keys()));
      for (const [fact, score] of ranked) {
        if (score >= rerankerMinScore) {
          for (const id of factToUuids.get(fact) ?? []) {
            rerankedUuids.push(id);
            scores.push(score);
          }
        }
      }
    } else {
      const fallback = rrf(uuidLists, 1, rerankerMinScore);
      rerankedUuids = fallback.uuids;
      scores = fallback.scores;
    }
  } else if (config.reranker === 'node_distance') {
    if (!centerNodeUuid) {
      throw new Error('No center_node_uuid provided for node_distance reranker');
    }
    const seeded = rrf(uuidLists, 1, rerankerMinScore).uuids;
    const sourceToEdges = new Map<string, string[]>();
    for (const u of seeded) {
      const e = edgeMap.get(u);
      if (!e) continue;
      const arr = sourceToEdges.get(e.source_node_uuid) ?? [];
      arr.push(e.uuid);
      sourceToEdges.set(e.source_node_uuid, arr);
    }
    const dist = await driver.nodeDistanceReranker(
      Array.from(sourceToEdges.keys()),
      centerNodeUuid,
      rerankerMinScore,
    );
    for (let i = 0; i < dist.uuids.length; i++) {
      const nodeUuid = dist.uuids[i]!;
      const nodeScore = dist.scores[i] ?? 0;
      for (const edgeUuid of sourceToEdges.get(nodeUuid) ?? []) {
        rerankedUuids.push(edgeUuid);
        scores.push(nodeScore);
      }
    }
  }

  let edges = rerankedUuids
    .map((u) => edgeMap.get(u))
    .filter((e): e is EntityEdge => Boolean(e));

  if (config.reranker === 'episode_mentions') {
    const paired = edges.map((e) => ({ edge: e, score: e.episodes.length }));
    paired.sort((a, b) => b.score - a.score);
    edges = paired.map((p) => p.edge);
    scores = paired.map((p) => p.score);
  }

  return { edges: edges.slice(0, limit), scores: scores.slice(0, limit) };
}

async function runNodeSearch(
  driver: GraphStorageDriver,
  crossEncoder: CrossEncoderClient | null,
  query: string,
  queryVector: number[],
  groupIds: string[] | null,
  config: NodeSearchConfig | null | undefined,
  searchFilter: SearchFilters,
  centerNodeUuid: string | null,
  bfsOriginNodeUuids: string[] | null,
  limit: number,
  rerankerMinScore: number,
): Promise<{ nodes: EntityNode[]; scores: number[] }> {
  if (!config) return { nodes: [], scores: [] };

  const minSim = config.sim_min_score ?? DEFAULT_MIN_SCORE;
  const bfsDepth = config.bfs_max_depth ?? MAX_SEARCH_DEPTH;
  const tasks: Array<Promise<EntityNode[]>> = [];

  if (config.search_methods.includes('bm25')) {
    tasks.push(driver.nodeFulltextSearch(query, searchFilter, groupIds, 2 * limit));
  }
  if (config.search_methods.includes('cosine_similarity') && queryVector.length > 0) {
    tasks.push(driver.nodeSimilaritySearch(queryVector, searchFilter, groupIds, 2 * limit, minSim));
  }
  if (config.search_methods.includes('breadth_first_search') && bfsOriginNodeUuids && bfsOriginNodeUuids.length > 0) {
    tasks.push(driver.nodeBfsSearch(bfsOriginNodeUuids, searchFilter, bfsDepth, groupIds, 2 * limit));
  }

  const searchResults = await Promise.all(tasks);

  if (config.search_methods.includes('breadth_first_search') && !bfsOriginNodeUuids) {
    const origins = Array.from(new Set(searchResults.flat().map((n) => n.uuid)));
    if (origins.length > 0) {
      searchResults.push(await driver.nodeBfsSearch(origins, searchFilter, bfsDepth, groupIds, 2 * limit));
    }
  }

  const nodeMap = new Map<string, EntityNode>();
  for (const list of searchResults) {
    for (const node of list) nodeMap.set(node.uuid, node);
  }
  const uuidLists = searchResults.map((list) => list.map((n) => n.uuid));

  let rerankedUuids: string[] = [];
  let scores: number[] = [];

  if (
    config.reranker === 'reciprocal_rank_fusion' ||
    (config.reranker === 'mmr' && queryVector.length === 0)
  ) {
    const res = rrf(uuidLists, 1, rerankerMinScore);
    rerankedUuids = res.uuids;
    scores = res.scores;
  } else if (config.reranker === 'mmr') {
    const embeddings = await driver.loadEntityEmbeddingsBulk(Array.from(nodeMap.keys()));
    const res = maximalMarginalRelevance(
      queryVector,
      embeddings,
      config.mmr_lambda ?? DEFAULT_MMR_LAMBDA,
      rerankerMinScore,
    );
    rerankedUuids = res.uuids;
    scores = res.scores;
  } else if (config.reranker === 'cross_encoder') {
    const nameToUuids = new Map<string, string[]>();
    for (const node of nodeMap.values()) {
      const bucket = nameToUuids.get(node.name);
      if (bucket) bucket.push(node.uuid);
      else nameToUuids.set(node.name, [node.uuid]);
    }
    if (crossEncoder && nameToUuids.size > 0) {
      const ranked = await crossEncoder.rank(query, Array.from(nameToUuids.keys()));
      for (const [name, score] of ranked) {
        if (score >= rerankerMinScore) {
          for (const id of nameToUuids.get(name) ?? []) {
            rerankedUuids.push(id);
            scores.push(score);
          }
        }
      }
    } else {
      const res = rrf(uuidLists, 1, rerankerMinScore);
      rerankedUuids = res.uuids;
      scores = res.scores;
    }
  } else if (config.reranker === 'episode_mentions') {
    const seeded = rrf(uuidLists).uuids;
    const counts = await driver.episodeMentionsCounts(seeded);
    const sorted = seeded
      .map((u) => [u, counts[u] ?? 0] as [string, number])
      .filter(([, cnt]) => cnt >= rerankerMinScore)
      .sort((a, b) => b[1] - a[1]);
    rerankedUuids = sorted.map(([u]) => u);
    scores = sorted.map(([, s]) => s);
  } else if (config.reranker === 'node_distance') {
    if (!centerNodeUuid) {
      throw new Error('No center_node_uuid provided for node_distance reranker');
    }
    const seeded = rrf(uuidLists, 1, rerankerMinScore).uuids;
    const dist = await driver.nodeDistanceReranker(seeded, centerNodeUuid, rerankerMinScore);
    rerankedUuids = dist.uuids;
    scores = dist.scores;
  }

  const nodes = rerankedUuids
    .map((u) => nodeMap.get(u))
    .filter((n): n is EntityNode => Boolean(n));
  return { nodes: nodes.slice(0, limit), scores: scores.slice(0, limit) };
}

async function runEpisodeSearch(
  driver: GraphStorageDriver,
  crossEncoder: CrossEncoderClient | null,
  query: string,
  groupIds: string[] | null,
  config: EpisodeSearchConfig | null | undefined,
  searchFilter: SearchFilters,
  limit: number,
  rerankerMinScore: number,
): Promise<{ episodes: EpisodicNode[]; scores: number[] }> {
  if (!config) return { episodes: [], scores: [] };
  const eps = await driver.episodeFulltextSearch(query, searchFilter, groupIds, 2 * limit);
  const epMap = new Map(eps.map((e) => [e.uuid, e]));
  const uuidLists = [eps.map((e) => e.uuid)];

  if (config.reranker === 'cross_encoder' && crossEncoder && eps.length > 0) {
    const seeded = rrf(uuidLists, 1, rerankerMinScore).uuids.slice(0, limit);
    const contentToUuids = new Map<string, string[]>();
    for (const u of seeded) {
      const ep = epMap.get(u);
      if (!ep) continue;
      const bucket = contentToUuids.get(ep.content);
      if (bucket) bucket.push(ep.uuid);
      else contentToUuids.set(ep.content, [ep.uuid]);
    }
    const ranked = await crossEncoder.rank(query, Array.from(contentToUuids.keys()));
    const outEps: EpisodicNode[] = [];
    const outScores: number[] = [];
    for (const [content, score] of ranked) {
      if (score >= rerankerMinScore) {
        for (const id of contentToUuids.get(content) ?? []) {
          const ep = epMap.get(id);
          if (ep) {
            outEps.push(ep);
            outScores.push(score);
          }
        }
      }
    }
    return { episodes: outEps.slice(0, limit), scores: outScores.slice(0, limit) };
  }

  const res = rrf(uuidLists, 1, rerankerMinScore);
  const episodes = res.uuids
    .map((u) => epMap.get(u))
    .filter((e): e is EpisodicNode => Boolean(e));
  return { episodes: episodes.slice(0, limit), scores: res.scores.slice(0, limit) };
}

async function runCommunitySearch(
  driver: GraphStorageDriver,
  crossEncoder: CrossEncoderClient | null,
  query: string,
  queryVector: number[],
  groupIds: string[] | null,
  config: CommunitySearchConfig | null | undefined,
  limit: number,
  rerankerMinScore: number,
): Promise<{ communities: CommunityNode[]; scores: number[] }> {
  if (!config) return { communities: [], scores: [] };

  const minSim = config.sim_min_score ?? DEFAULT_MIN_SCORE;
  const tasks: Array<Promise<CommunityNode[]>> = [];
  if (config.search_methods.includes('bm25')) {
    tasks.push(driver.communityFulltextSearch(query, groupIds, 2 * limit));
  }
  if (config.search_methods.includes('cosine_similarity') && queryVector.length > 0) {
    tasks.push(driver.communitySimilaritySearch(queryVector, groupIds, 2 * limit, minSim));
  }

  const results = await Promise.all(tasks);
  const commMap = new Map<string, CommunityNode>();
  for (const list of results) {
    for (const c of list) commMap.set(c.uuid, c);
  }
  const uuidLists = results.map((list) => list.map((c) => c.uuid));

  let rerankedUuids: string[] = [];
  let scores: number[] = [];

  if (
    config.reranker === 'reciprocal_rank_fusion' ||
    (config.reranker === 'mmr' && queryVector.length === 0)
  ) {
    const res = rrf(uuidLists, 1, rerankerMinScore);
    rerankedUuids = res.uuids;
    scores = res.scores;
  } else if (config.reranker === 'mmr') {
    const embeddings = await driver.loadCommunityEmbeddingsBulk(Array.from(commMap.keys()));
    const res = maximalMarginalRelevance(
      queryVector,
      embeddings,
      config.mmr_lambda ?? DEFAULT_MMR_LAMBDA,
      rerankerMinScore,
    );
    rerankedUuids = res.uuids;
    scores = res.scores;
  } else if (config.reranker === 'cross_encoder' && crossEncoder && commMap.size > 0) {
    const nameToUuids = new Map<string, string[]>();
    for (const c of commMap.values()) {
      const bucket = nameToUuids.get(c.name);
      if (bucket) bucket.push(c.uuid);
      else nameToUuids.set(c.name, [c.uuid]);
    }
    const ranked = await crossEncoder.rank(query, Array.from(nameToUuids.keys()));
    for (const [name, score] of ranked) {
      if (score >= rerankerMinScore) {
        for (const id of nameToUuids.get(name) ?? []) {
          rerankedUuids.push(id);
          scores.push(score);
        }
      }
    }
  } else if (config.reranker === 'cross_encoder') {
    const res = rrf(uuidLists, 1, rerankerMinScore);
    rerankedUuids = res.uuids;
    scores = res.scores;
  }

  const communities = rerankedUuids
    .map((u) => commMap.get(u))
    .filter((c): c is CommunityNode => Boolean(c));
  return { communities: communities.slice(0, limit), scores: scores.slice(0, limit) };
}

export async function executeHybridSearch(params: {
  driver: GraphStorageDriver;
  embedder: EmbedderClient | null;
  crossEncoder: CrossEncoderClient | null;
  query: string;
  groupIds: string[] | null;
  config: SearchConfig;
  searchFilter: SearchFilters;
  centerNodeUuid?: string | null;
  bfsOriginNodeUuids?: string[] | null;
  queryVector?: number[] | null;
}): Promise<SearchResults> {
  const { driver, embedder, crossEncoder, query, config, searchFilter } = params;
  validateGroupIds(params.groupIds);

  if (!query.trim()) {
    return emptySearchResults();
  }

  const needsVector =
    Boolean(config.edge_config?.search_methods.includes('cosine_similarity')) ||
    config.edge_config?.reranker === 'mmr' ||
    Boolean(config.node_config?.search_methods.includes('cosine_similarity')) ||
    config.node_config?.reranker === 'mmr' ||
    Boolean(config.community_config?.search_methods.includes('cosine_similarity')) ||
    config.community_config?.reranker === 'mmr';

  let searchVector: number[] = [];
  if (needsVector) {
    if (params.queryVector && params.queryVector.length > 0) {
      searchVector = params.queryVector;
    } else if (embedder) {
      // Degrade gracefully to pure BM25 + BFS if embedding provider fails or quota is exhausted
      searchVector = await embedder.create(query.replace(/\n/g, ' ')).catch(() => []);
    }
  }

  const groupIds =
    params.groupIds && params.groupIds.length > 0 && !(params.groupIds.length === 1 && params.groupIds[0] === '')
      ? params.groupIds
      : null;

  const limit = config.limit || DEFAULT_SEARCH_LIMIT;
  const minScore = config.reranker_min_score ?? 0;

  const [edgeRes, nodeRes, epRes, commRes] = await Promise.all([
    runEdgeSearch(
      driver,
      crossEncoder,
      query,
      searchVector,
      groupIds,
      config.edge_config,
      searchFilter,
      params.centerNodeUuid ?? null,
      params.bfsOriginNodeUuids ?? null,
      limit,
      minScore,
    ),
    runNodeSearch(
      driver,
      crossEncoder,
      query,
      searchVector,
      groupIds,
      config.node_config,
      searchFilter,
      params.centerNodeUuid ?? null,
      params.bfsOriginNodeUuids ?? null,
      limit,
      minScore,
    ),
    runEpisodeSearch(
      driver,
      crossEncoder,
      query,
      groupIds,
      config.episode_config,
      searchFilter,
      limit,
      minScore,
    ),
    runCommunitySearch(
      driver,
      crossEncoder,
      query,
      searchVector,
      groupIds,
      config.community_config,
      limit,
      minScore,
    ),
  ]);

  return {
    edges: edgeRes.edges,
    edge_reranker_scores: edgeRes.scores,
    nodes: nodeRes.nodes,
    node_reranker_scores: nodeRes.scores,
    episodes: epRes.episodes,
    episode_reranker_scores: epRes.scores,
    communities: commRes.communities,
    community_reranker_scores: commRes.scores,
  };
}

export function searchResultsToContextString(results: SearchResults): string {
  const facts = results.edges.map((e) => ({
    fact: e.fact,
    valid_at: e.valid_at ? e.valid_at.toISOString() : 'date unknown',
    invalid_at: e.invalid_at ? e.invalid_at.toISOString() : 'Present',
  }));
  const entities = results.nodes.map((n) => ({ entity_name: n.name, summary: n.summary }));
  const episodes = results.episodes.map((ep) => ({
    source_description: ep.source_description,
    content: ep.content,
  }));
  const communities = results.communities.map((c) => ({ community_name: c.name, summary: c.summary }));

  return `<FACTS>\n${JSON.stringify(facts, null, 2)}\n</FACTS>\n<ENTITIES>\n${JSON.stringify(
    entities,
    null,
    2,
  )}\n</ENTITIES>\n<EPISODES>\n${JSON.stringify(episodes, null, 2)}\n</EPISODES>\n<COMMUNITIES>\n${JSON.stringify(
    communities,
    null,
    2,
  )}\n</COMMUNITIES>`;
}
