/**
 * Durable step runners for Cloudflare Workflows (`EpisodeIngestionWorkflow` and
 * `CommunityBuildWorkflow`). Decoupled from `cloudflare:workers` globals so the exact
 * multi-step serialization & hydration flow can be verified end-to-end in Vitest.
 */

import { GraphitiEngine } from '../core/graphiti.js';
import type { GraphStorageDriver } from '../driver/interface.js';
import { decodeVectorToArray, encodeVectorBlob } from '../driver/vector.js';
import type { CrossEncoderClient, EmbedderClient, LLMClient } from '../llm/types.js';
import type { CommunityBuildJobParams, EpisodeIngestionJobParams } from '../types/env.js';
import type {
  EntityEdge,
  EntityNode,
  EntityTypeDef,
  EpisodicNode,
  EdgeTypeDef,
  EdgeTypeMapEntry,
} from '../types/graph.js';
import { redactErrorSecrets } from './config-store.js';

export interface DurableStepRunner {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

export interface WorkflowRuntimeDeps {
  createEngine: () => Promise<{ engine: GraphitiEngine; dispose: () => Promise<void> }>;
  notifyQueueComplete?: (groupId: string, jobId: string) => Promise<void>;
}

interface SerializedEpisodicNode extends Omit<EpisodicNode, 'valid_at' | 'created_at'> {
  valid_at: string;
  created_at: string;
}

interface SerializedEntityNode extends Omit<EntityNode, 'created_at' | 'name_embedding'> {
  name_embedding: string | null;
  created_at: string;
}

interface SerializedEntityEdge
  extends Omit<
    EntityEdge,
    'created_at' | 'valid_at' | 'invalid_at' | 'expired_at' | 'reference_time' | 'fact_embedding'
  > {
  fact_embedding: string | null;
  created_at: string;
  valid_at: string | null;
  invalid_at: string | null;
  expired_at: string | null;
  reference_time: string | null;
}

function packVectorBase64(vec: number[] | null | undefined): string | null {
  const bytes = encodeVectorBlob(vec);
  if (!bytes) return null;
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function unpackVectorBase64(packed: string | number[] | null | undefined): number[] | null {
  if (!packed) return null;
  if (Array.isArray(packed)) return packed;
  try {
    const binary = atob(packed);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return decodeVectorToArray(bytes);
  } catch {
    return null;
  }
}

function serializeEpisode(ep: EpisodicNode): SerializedEpisodicNode {
  return {
    ...ep,
    valid_at: ep.valid_at.toISOString(),
    created_at: ep.created_at.toISOString(),
  };
}

function deserializeEpisode(ep: SerializedEpisodicNode): EpisodicNode {
  return {
    ...ep,
    valid_at: new Date(ep.valid_at),
    created_at: new Date(ep.created_at),
  };
}

function serializeNode(n: EntityNode): SerializedEntityNode {
  return {
    ...n,
    name_embedding: packVectorBase64(n.name_embedding),
    created_at: n.created_at.toISOString(),
  };
}

function deserializeNode(n: SerializedEntityNode): EntityNode {
  return {
    ...n,
    name_embedding: unpackVectorBase64(n.name_embedding),
    created_at: new Date(n.created_at),
  };
}

function serializeEdge(e: EntityEdge): SerializedEntityEdge {
  return {
    ...e,
    fact_embedding: packVectorBase64(e.fact_embedding),
    created_at: e.created_at.toISOString(),
    valid_at: e.valid_at ? e.valid_at.toISOString() : null,
    invalid_at: e.invalid_at ? e.invalid_at.toISOString() : null,
    expired_at: e.expired_at ? e.expired_at.toISOString() : null,
    reference_time: e.reference_time ? e.reference_time.toISOString() : null,
  };
}

function deserializeEdge(e: SerializedEntityEdge): EntityEdge {
  return {
    ...e,
    fact_embedding: unpackVectorBase64(e.fact_embedding),
    created_at: new Date(e.created_at),
    valid_at: e.valid_at ? new Date(e.valid_at) : null,
    invalid_at: e.invalid_at ? new Date(e.invalid_at) : null,
    expired_at: e.expired_at ? new Date(e.expired_at) : null,
    reference_time: e.reference_time ? new Date(e.reference_time) : null,
  };
}

async function withEngine<T>(
  deps: WorkflowRuntimeDeps,
  fn: (engine: GraphitiEngine) => Promise<T>,
): Promise<T> {
  const { engine, dispose } = await deps.createEngine();
  try {
    return await fn(engine);
  } finally {
    await dispose();
  }
}

export interface EpisodeWorkflowResult {
  jobId: string;
  episodeUuid: string;
  nodeCount: number;
  edgeCount: number;
  invalidatedEdgeCount: number;
  communityCount: number;
}

/**
 * Executes the complete Graphiti bi-temporal ingestion pipeline across isolated
 * Cloudflare Workflow durable steps so each LLM phase survives restarts/retries.
 */
export async function runEpisodeWorkflowSteps(
  params: EpisodeIngestionJobParams,
  step: DurableStepRunner,
  deps: WorkflowRuntimeDeps,
): Promise<EpisodeWorkflowResult> {
  try {
    const contextState = await step.do('load-context-and-mark-running', async () =>
      withEngine(deps, async (engine) => {
        await engine.driver.updateIngestionJob(params.jobId, {
          status: 'running',
          started_at: new Date(),
        });
        const ctx = await engine.loadEpisodeContext({
          name: params.name,
          episode_body: params.content,
          source: params.source,
          source_description: params.sourceDescription,
          reference_time: new Date(params.referenceTime),
          group_id: params.groupId,
          uuid: params.uuid ?? null,
          excluded_entity_types: params.excludedEntityTypes ?? null,
          custom_extraction_instructions: params.customExtractionInstructions ?? null,
          previous_episode_uuids: params.previousEpisodeUuids ?? null,
          update_communities: params.updateCommunities,
          saga: params.saga ?? null,
          saga_previous_episode_uuid: params.sagaPreviousEpisodeUuid ?? null,
        });
        return {
          episode: serializeEpisode(ctx.episode),
          previousEpisodes: ctx.previousEpisodes.map(serializeEpisode),
          entityTypes: ctx.entityTypes,
          edgeTypes: ctx.edgeTypes,
          edgeTypeMap: ctx.edgeTypeMap,
        };
      }),
    );

    const extractedNodes = await step.do('extract-nodes', async () =>
      withEngine(deps, async (engine) => {
        const nodes = await engine.extractNodesStep({
          episode: deserializeEpisode(contextState.episode),
          previousEpisodes: contextState.previousEpisodes.map(deserializeEpisode),
          entityTypes: contextState.entityTypes as EntityTypeDef[],
          excludedEntityTypes: params.excludedEntityTypes ?? null,
          customInstructions: params.customExtractionInstructions ?? null,
        });
        return nodes.map(serializeNode);
      }),
    );

    const resolvedNodesState = await step.do('resolve-nodes', async () =>
      withEngine(deps, async (engine) => {
        const res = await engine.resolveNodesStep({
          extractedNodes: extractedNodes.map(deserializeNode),
          episode: deserializeEpisode(contextState.episode),
          previousEpisodes: contextState.previousEpisodes.map(deserializeEpisode),
          entityTypes: contextState.entityTypes as EntityTypeDef[],
        });
        return {
          nodes: res.nodes.map(serializeNode),
          uuidMap: res.uuidMap,
        };
      }),
    );

    const edgeState = await step.do('extract-and-resolve-edges', async () =>
      withEngine(deps, async (engine) => {
        const res = await engine.extractAndResolveEdgesStep({
          episode: deserializeEpisode(contextState.episode),
          extractedNodes: extractedNodes.map(deserializeNode),
          resolvedNodes: resolvedNodesState.nodes.map(deserializeNode),
          uuidMap: resolvedNodesState.uuidMap,
          previousEpisodes: contextState.previousEpisodes.map(deserializeEpisode),
          entityTypes: contextState.entityTypes as EntityTypeDef[],
          edgeTypes: contextState.edgeTypes as EdgeTypeDef[],
          edgeTypeMap: contextState.edgeTypeMap as EdgeTypeMapEntry[],
          strictEdgeTypes: params.strictEdgeTypes ?? false,
          customInstructions: params.customExtractionInstructions ?? null,
        });
        return {
          nodes: res.nodes.map(serializeNode),
          resolvedEdges: res.resolvedEdges.map(serializeEdge),
          invalidatedEdges: res.invalidatedEdges.map(serializeEdge),
          newEdgeUuids: res.newEdges.map((e) => e.uuid),
        };
      }),
    );

    const hydratedState = await step.do('hydrate-summaries-and-embeddings', async () =>
      withEngine(deps, async (engine) => {
        const allEdges = [
          ...edgeState.resolvedEdges.map(deserializeEdge),
          ...edgeState.invalidatedEdges.map(deserializeEdge),
        ];
        const newEdgeUuidSet = new Set(edgeState.newEdgeUuids);
        // Select newEdges directly from allEdges so hydrated custom attributes share object references cleanly
        const newEdges = allEdges.filter((e) => newEdgeUuidSet.has(e.uuid));
        const res = await engine.hydrateAndEmbedStep({
          nodes: edgeState.nodes.map(deserializeNode),
          edges: allEdges,
          newEdges,
          episode: deserializeEpisode(contextState.episode),
          previousEpisodes: contextState.previousEpisodes.map(deserializeEpisode),
          entityTypes: contextState.entityTypes as EntityTypeDef[],
          edgeTypes: contextState.edgeTypes as EdgeTypeDef[],
        });
        return {
          nodes: res.nodes.map(serializeNode),
          edges: res.edges.map(serializeEdge),
        };
      }),
    );

    const persisted = await step.do('persist-mysql57-graph', async () =>
      withEngine(deps, async (engine) => {
        const res = await engine.persistEpisodeStep({
          episode: deserializeEpisode(contextState.episode),
          nodes: hydratedState.nodes.map(deserializeNode),
          edges: hydratedState.edges.map(deserializeEdge),
          saga: params.saga ?? null,
          sagaPreviousEpisodeUuid: params.sagaPreviousEpisodeUuid ?? null,
        });
        return {
          episodeUuid: res.episode.uuid,
          episodicEdgeCount: res.episodicEdges.length,
        };
      }),
    );

    let communityCount = 0;
    if (params.updateCommunities) {
      communityCount = await step.do('update-communities', async () =>
        withEngine(deps, async (engine) => {
          const res = await engine.updateCommunitiesStep(hydratedState.nodes.map(deserializeNode));
          return res.communities.length;
        }),
      );
    }

    const result: EpisodeWorkflowResult = {
      jobId: params.jobId,
      episodeUuid: persisted.episodeUuid,
      nodeCount: hydratedState.nodes.length,
      edgeCount: hydratedState.edges.length,
      invalidatedEdgeCount: edgeState.invalidatedEdges.length,
      communityCount,
    };

    await step.do('mark-job-completed', async () =>
      withEngine(deps, async (engine) => {
        await engine.driver.updateIngestionJob(params.jobId, {
          status: 'completed',
          result: result as unknown as Record<string, unknown>,
          completed_at: new Date(),
        });
        return true;
      }),
    );

    return result;
  } catch (err) {
    const message = redactErrorSecrets(err instanceof Error ? err.message : String(err));
    await step.do('mark-job-failed', async () =>
      withEngine(deps, async (engine) => {
        await engine.driver.updateIngestionJob(params.jobId, {
          status: 'failed',
          error_message: message,
          completed_at: new Date(),
        });
        return true;
      }),
    );
    throw err;
  } finally {
    if (deps.notifyQueueComplete) {
      await step.do('advance-group-serial-queue', async () => {
        await deps.notifyQueueComplete!(params.groupId, params.jobId);
        return true;
      });
    }
  }
}

export async function runCommunityWorkflowSteps(
  params: CommunityBuildJobParams,
  step: DurableStepRunner,
  deps: WorkflowRuntimeDeps,
): Promise<{ jobId: string; communityCount: number; edgeCount: number }> {
  try {
    await step.do('mark-community-job-running', async () =>
      withEngine(deps, async (engine) => {
        await engine.driver.updateIngestionJob(params.jobId, {
          status: 'running',
          started_at: new Date(),
        });
        return true;
      }),
    );

    const summary = await step.do('build-communities', async () =>
      withEngine(deps, async (engine) => {
        const res = await engine.buildCommunities(params.groupIds);
        return {
          communityCount: res.communities.length,
          edgeCount: res.communityEdges.length,
        };
      }),
    );

    await step.do('mark-community-job-completed', async () =>
      withEngine(deps, async (engine) => {
        await engine.driver.updateIngestionJob(params.jobId, {
          status: 'completed',
          result: summary,
          completed_at: new Date(),
        });
        return true;
      }),
    );

    return { jobId: params.jobId, ...summary };
  } catch (err) {
    const message = redactErrorSecrets(err instanceof Error ? err.message : String(err));
    await step.do('mark-community-job-failed', async () =>
      withEngine(deps, async (engine) => {
        await engine.driver.updateIngestionJob(params.jobId, {
          status: 'failed',
          error_message: message,
          completed_at: new Date(),
        });
        return true;
      }),
    );
    throw err;
  }
}

/**
 * Helper for creating an engine directly from provided dependencies (useful in tests & runtime).
 */
export function buildEngineDeps(factory: () => {
  driver: GraphStorageDriver;
  llmClient: LLMClient | null;
  embedder: EmbedderClient | null;
  crossEncoder?: CrossEncoderClient | null;
}): WorkflowRuntimeDeps['createEngine'] {
  return async () => {
    const { driver, llmClient, embedder, crossEncoder } = factory();
    const engine = new GraphitiEngine({ driver, llmClient, embedder, crossEncoder });
    return {
      engine,
      dispose: () => driver.close(),
    };
  };
}
