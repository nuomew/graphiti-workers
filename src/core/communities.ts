/**
 * Exact 1:1 port of `graphiti_core/utils/maintenance/community_operations.py`:
 * - Label Propagation community clustering
 * - Binary-tree pairwise summary synthesis (`summarize_pair` + `summary_description`)
 * - Full `buildCommunities` and incremental `updateCommunity`
 */

import type { GraphStorageDriver } from '../driver/interface.js';
import type { EmbedderClient, LLMClient } from '../llm/types.js';
import type { CommunityEdge, CommunityNode, EntityNode, NeighborCount } from '../types/graph.js';
import {
  buildSummarizePairPrompt,
  buildSummaryDescriptionPrompt,
  MAX_SUMMARY_CHARS,
  SummaryDescriptionSchema,
  SummarySchema,
} from './prompts.js';
import { truncateAtSentence } from './temporal.js';

/**
 * Label propagation community detection algorithm matching upstream Graphiti:
 * 1. Start with each node in its own integer community.
 * 2. Each node adopts the plurality community among neighbors (weighted by edge_count).
 * 3. Ties break toward the largest community ID; single-weight fallback keeps max(candidate, current).
 * 4. Iterate until convergence (bounded safety max iterations).
 */
export function labelPropagation(projection: Record<string, NeighborCount[]>): string[][] {
  const uuids = Object.keys(projection);
  if (uuids.length === 0) return [];

  const communityMap = new Map<string, number>();
  uuids.forEach((uuid, idx) => communityMap.set(uuid, idx));

  const maxIterations = 100;
  for (let iter = 0; iter < maxIterations; iter++) {
    let noChange = true;

    // Asynchronous (in-place) label propagation eliminates 2-cycle oscillation on bipartite subgraphs.
    for (const uuid of uuids) {
      const curr = communityMap.get(uuid) ?? 0;
      const neighbors = projection[uuid] ?? [];
      const candidateWeights = new Map<number, number>();
      for (const neighbor of neighbors) {
        const comm = communityMap.get(neighbor.node_uuid);
        if (comm === undefined) continue;
        candidateWeights.set(comm, (candidateWeights.get(comm) ?? 0) + neighbor.edge_count);
      }

      const ranked = Array.from(candidateWeights.entries()).sort((a, b) => {
        if (b[1] !== a[1]) return b[1] - a[1];
        return b[0] - a[0];
      });

      const best = ranked[0];
      let nextComm = curr;
      if (best && best[1] > 1) {
        nextComm = best[0];
      } else if (best) {
        nextComm = Math.max(best[0], curr);
      }

      if (nextComm !== curr) {
        communityMap.set(uuid, nextComm);
        noChange = false;
      }
    }

    if (noChange) break;
  }

  const clusterMap = new Map<number, string[]>();
  for (const [uuid, comm] of communityMap.entries()) {
    const arr = clusterMap.get(comm) ?? [];
    arr.push(uuid);
    clusterMap.set(comm, arr);
  }

  return Array.from(clusterMap.values());
}

export async function summarizePair(
  llmClient: LLMClient,
  pair: [string, string],
): Promise<string> {
  const resp = await llmClient.generateJson({
    schemaName: 'Summary',
    schema: SummarySchema,
    messages: buildSummarizePairPrompt(pair),
    modelSize: 'small',
  });
  return truncateAtSentence(resp.summary || '', MAX_SUMMARY_CHARS);
}

export async function generateSummaryDescription(
  llmClient: LLMClient,
  summary: string,
): Promise<string> {
  const resp = await llmClient.generateJson({
    schemaName: 'SummaryDescription',
    schema: SummaryDescriptionSchema,
    messages: buildSummaryDescriptionPrompt(summary),
    modelSize: 'small',
  });
  return (resp.description || summary.slice(0, 100) || 'Community').slice(0, 191);
}

export async function buildCommunityFromCluster(
  llmClient: LLMClient,
  cluster: EntityNode[],
): Promise<{ node: CommunityNode; edges: CommunityEdge[] }> {
  let summaries = cluster.map((entity) => entity.summary || entity.name);

  while (summaries.length > 1) {
    let oddOneOut: string | null = null;
    if (summaries.length % 2 === 1) {
      oddOneOut = summaries.pop() ?? null;
    }
    const half = summaries.length / 2;
    const pairs: Array<[string, string]> = [];
    for (let i = 0; i < half; i++) {
      pairs.push([summaries[i]!, summaries[i + half]!]);
    }
    const nextSummaries = await Promise.all(pairs.map((p) => summarizePair(llmClient, p)));
    if (oddOneOut !== null) {
      nextSummaries.push(oddOneOut);
    }
    summaries = nextSummaries;
  }

  const summary = truncateAtSentence(summaries[0] ?? '', MAX_SUMMARY_CHARS);
  const name = await generateSummaryDescription(llmClient, summary);
  const now = new Date();
  const communityUuid = crypto.randomUUID();
  const groupId = cluster[0]!.group_id;

  const node: CommunityNode = {
    uuid: communityUuid,
    name,
    group_id: groupId,
    labels: ['Community'],
    created_at: now,
    summary,
    name_embedding: null,
  };

  const edges: CommunityEdge[] = cluster.map((entity) => ({
    uuid: crypto.randomUUID(),
    group_id: groupId,
    source_node_uuid: communityUuid,
    target_node_uuid: entity.uuid,
    created_at: now,
  }));

  return { node, edges };
}

export async function buildCommunitiesForGroups(
  driver: GraphStorageDriver,
  llmClient: LLMClient,
  embedder: EmbedderClient | null,
  groupIds: string[] | null,
): Promise<{ communities: CommunityNode[]; communityEdges: CommunityEdge[] }> {
  const targetGroups =
    groupIds && groupIds.length > 0 ? groupIds : await driver.listGroupIds();

  const clusters: EntityNode[][] = [];
  for (const groupId of targetGroups) {
    const projection = await driver.getEntityNeighborProjection(groupId);
    const uuidClusters = labelPropagation(projection);
    for (const clusterUuids of uuidClusters) {
      if (clusterUuids.length === 0) continue;
      const entities = await driver.getEntityNodesByUuids(clusterUuids, groupId);
      if (entities.length > 0) clusters.push(entities);
    }
  }

  // Bound concurrency so large graphs do not exceed Cloudflare subrequest limits;
  // generate all summaries & embeddings before clearing prior communities so failures never lose existing data.
  const built: Array<{ node: CommunityNode; edges: CommunityEdge[] }> = [];
  const batchSize = 4;
  for (let i = 0; i < clusters.length; i += batchSize) {
    const slice = clusters.slice(i, i + batchSize);
    const batchRes = await Promise.all(
      slice.map((cluster) => buildCommunityFromCluster(llmClient, cluster)),
    );
    built.push(...batchRes);
  }

  const communities = built.map((b) => b.node);
  const communityEdges = built.flatMap((b) => b.edges);

  if (embedder && communities.length > 0) {
    const vectors = await embedder.createBatch(communities.map((c) => c.name));
    for (let i = 0; i < communities.length; i++) {
      communities[i]!.name_embedding = vectors[i] ?? null;
    }
  }

  await driver.removeCommunities(targetGroups.length > 0 ? targetGroups : null);
  await driver.saveCommunityNodesBulk(communities);
  await driver.saveCommunityEdgesBulk(communityEdges);

  return { communities, communityEdges };
}

export async function updateEntityCommunity(
  driver: GraphStorageDriver,
  llmClient: LLMClient,
  embedder: EmbedderClient | null,
  entity: EntityNode,
): Promise<{ communities: CommunityNode[]; communityEdges: CommunityEdge[] }> {
  const { community, isNew } = await driver.determineEntityCommunity(entity);
  if (!community) return { communities: [], communityEdges: [] };

  const newSummary = await summarizePair(llmClient, [
    entity.summary || entity.name,
    community.summary || community.name,
  ]);
  const newName = await generateSummaryDescription(llmClient, newSummary);

  community.summary = newSummary;
  community.name = newName;
  if (embedder) {
    community.name_embedding = await embedder.create(community.name);
  }

  const createdEdges: CommunityEdge[] = [];
  if (isNew) {
    const edge: CommunityEdge = {
      uuid: crypto.randomUUID(),
      group_id: entity.group_id,
      source_node_uuid: community.uuid,
      target_node_uuid: entity.uuid,
      created_at: new Date(),
    };
    await driver.saveCommunityEdgesBulk([edge]);
    createdEdges.push(edge);
  }
  await driver.saveCommunityNode(community);

  return { communities: [community], communityEdges: createdEdges };
}
