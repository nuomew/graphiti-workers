/**
 * Runtime service wiring connecting Worker `Env` bindings to:
 * - MySQL 5.7 Driver (Hyperdrive or explicit in-memory fallback)
 * - OpenAI-compatible LLM / Embedder / Reranker
 * - GraphitiEngine
 * - Durable Object per-group_id serial queue + Cloudflare Workflows
 */

import { GraphitiEngine } from '../core/graphiti.js';
import { createDriverFromEnv } from '../driver/index.js';
import type { GraphStorageDriver } from '../driver/interface.js';
import { createEmbedderFromEnv, hasEmbedder } from '../llm/embedder.js';
import { createLLMClientFromEnv, hasLLM } from '../llm/openai-llm.js';
import { createRerankerFromEnv } from '../llm/reranker.js';
import type { CrossEncoderClient, EmbedderClient, LLMClient } from '../llm/types.js';
import type { Env, EpisodeIngestionJobParams } from '../types/env.js';
import { getDefaultGroupId } from '../types/env.js';
import type { IngestionJobRecord } from '../types/graph.js';
import { type AuthCheckResult, DEFAULT_ADMIN_AUTH } from './auth.js';
import {
  redactErrorSecrets,
  type RuntimeConfigStore,
  type StoredRuntimeConfig,
} from './config-store.js';
import type { McpOAuthStore } from './oauth.js';

export interface RequestServiceContext {
  env: Env;
  storedConfig?: StoredRuntimeConfig;
  driver: GraphStorageDriver;
  engine: GraphitiEngine;
  defaultGroupId: string;
  auth: AuthCheckResult;
  imageFetch?: typeof fetch;
  imageSleep?: (ms: number) => Promise<void>;
  allowInsecureImageUrl?: boolean;
  enqueueEpisodeJob(params: Omit<EpisodeIngestionJobParams, 'jobId'>): Promise<{
    jobId: string;
    mode: 'workflow-do' | 'direct-sync';
    workflowInstanceId: string | null;
  }>;
  dispose(): Promise<void>;
}

export interface ServiceOverrides {
  driver?: GraphStorageDriver;
  llmClient?: LLMClient | null;
  embedder?: EmbedderClient | null;
  crossEncoder?: CrossEncoderClient | null;
  configStore?: RuntimeConfigStore;
  oauthStore?: McpOAuthStore;
  imageFetch?: typeof fetch;
  imageSleep?: (ms: number) => Promise<void>;
  allowInsecureImageUrl?: boolean;
  enqueueOverride?: (params: EpisodeIngestionJobParams) => Promise<{
    mode: 'workflow-do' | 'direct-sync';
    workflowInstanceId: string | null;
  }>;
}

export function createRequestService(
  env: Env,
  overrides?: ServiceOverrides,
  auth: AuthCheckResult = DEFAULT_ADMIN_AUTH,
  storedConfig?: StoredRuntimeConfig,
): RequestServiceContext {
  const driver = overrides?.driver ?? createDriverFromEnv(env);

  let llmClient: LLMClient | null = null;
  if (overrides && 'llmClient' in overrides) {
    llmClient = overrides.llmClient ?? null;
  } else if (hasLLM(env)) {
    llmClient = createLLMClientFromEnv(env);
  }

  let embedder: EmbedderClient | null = null;
  if (overrides && 'embedder' in overrides) {
    embedder = overrides.embedder ?? null;
  } else if (hasEmbedder(env)) {
    embedder = createEmbedderFromEnv(env);
  }

  let crossEncoder: CrossEncoderClient | null = null;
  if (overrides && 'crossEncoder' in overrides) {
    crossEncoder = overrides.crossEncoder ?? null;
  } else if (llmClient) {
    crossEncoder = createRerankerFromEnv(env, llmClient);
  }

  const engine = new GraphitiEngine({ driver, llmClient, embedder, crossEncoder });
  const defaultGroupId = getDefaultGroupId(env);

  return {
    env,
    storedConfig,
    driver,
    engine,
    defaultGroupId,
    auth,
    imageFetch: overrides?.imageFetch,
    imageSleep: overrides?.imageSleep,
    allowInsecureImageUrl: overrides?.allowInsecureImageUrl,
    async enqueueEpisodeJob(input) {
      if (input.uuid) {
        const existingEp = await driver.getEpisodicNodeByUuid(input.uuid, null);
        if (existingEp && existingEp.group_id !== input.groupId) {
          throw new Error(`Episode UUID '${input.uuid}' already belongs to another group`);
        }
      }
      const jobId = crypto.randomUUID();
      const params: EpisodeIngestionJobParams = { jobId, ...input };
      const now = new Date();
      const jobRecord: IngestionJobRecord = {
        job_id: jobId,
        group_id: params.groupId,
        job_type: 'episode',
        status: 'queued',
        workflow_instance_id: null,
        payload: {
          name: params.name,
          content: params.content,
          source: params.source,
          source_description: params.sourceDescription,
          uuid: params.uuid ?? null,
          reference_time: params.referenceTime,
          excluded_entity_types: params.excludedEntityTypes ?? null,
          custom_extraction_instructions: params.customExtractionInstructions ?? null,
          previous_episode_uuids: params.previousEpisodeUuids ?? null,
          update_communities: params.updateCommunities,
          strict_edge_types: params.strictEdgeTypes ?? false,
          saga: params.saga ?? null,
          saga_previous_episode_uuid: params.sagaPreviousEpisodeUuid ?? null,
        },
        result: null,
        error_message: null,
        created_at: now,
        started_at: null,
        completed_at: null,
      };
      await driver.createIngestionJob(jobRecord);

      if (overrides?.enqueueOverride) {
        const res = await overrides.enqueueOverride(params);
        if (res.workflowInstanceId) {
          await driver.updateIngestionJob(jobId, {
            status: 'queued',
            workflow_instance_id: res.workflowInstanceId,
          });
        }
        return { jobId, ...res };
      }

      // Production Cloudflare path: Durable Object per-group_id FIFO lock -> Workflow
      if (env.GROUP_QUEUE_DO && env.EPISODE_WORKFLOW) {
        const doId = env.GROUP_QUEUE_DO.idFromName(params.groupId);
        const stub = env.GROUP_QUEUE_DO.get(doId);
        const res = await stub.fetch('https://group-queue.internal/enqueue', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
        });
        if (!res.ok) {
          const rawText = await res.text();
          const safeText = redactErrorSecrets(rawText);
          await driver.updateIngestionJob(jobId, {
            status: 'failed',
            error_message: `DO enqueue failed (${res.status}): ${safeText}`,
            completed_at: new Date(),
          });
          throw new Error(`Failed to enqueue episode in GroupSerialQueueDO: ${safeText}`);
        }
        const data = (await res.json()) as { workflowInstanceId?: string | null };
        if (data.workflowInstanceId) {
          await driver.updateIngestionJob(jobId, {
            status: 'queued',
            workflow_instance_id: data.workflowInstanceId,
          });
        }
        return {
          jobId,
          mode: 'workflow-do',
          workflowInstanceId: data.workflowInstanceId ?? null,
        };
      }

      // Fallback when DO/Workflow bindings are not attached (e.g. direct local execution / tests)
      await driver.updateIngestionJob(jobId, { status: 'running', started_at: new Date() });
      try {
        const result = await engine.addEpisode({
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
          strict_edge_types: params.strictEdgeTypes ?? false,
          saga: params.saga ?? null,
          saga_previous_episode_uuid: params.sagaPreviousEpisodeUuid ?? null,
        });
        await driver.updateIngestionJob(jobId, {
          status: 'completed',
          result: {
            episodeUuid: result.episode.uuid,
            nodeCount: result.nodes.length,
            edgeCount: result.edges.length,
            communityCount: result.communities.length,
          },
          completed_at: new Date(),
        });
        return { jobId, mode: 'direct-sync', workflowInstanceId: null };
      } catch (err) {
        await driver.updateIngestionJob(jobId, {
          status: 'failed',
          error_message: redactErrorSecrets(err instanceof Error ? err.message : String(err)),
          completed_at: new Date(),
        });
        throw err;
      }
    },
    async dispose() {
      // Do not close injected test driver owned by caller
      if (!overrides?.driver) {
        await driver.close();
      }
    },
  };
}

const DB_NOT_CONFIGURED_MSG =
  'MySQL 5.7 database is not configured. Please configure MySQL in Web Console -> Settings before invoking memory graph tools (image generation & R2 tools remain available).';

/**
 * Lightweight RequestServiceContext used when MySQL 5.7 is not yet configured so stateless
 * `/mcp` (`GET/DELETE -> 405`, `tools/list`, and DB-independent SophNet/R2 image tools)
 * stays operational while DB-backed memory tools return a clear actionable error.
 */
export function createDbLessRequestService(
  env: Env,
  overrides?: ServiceOverrides,
  auth: AuthCheckResult = DEFAULT_ADMIN_AUTH,
  storedConfig?: StoredRuntimeConfig,
): RequestServiceContext {
  const throwNotConfigured = () => {
    throw new Error(DB_NOT_CONFIGURED_MSG);
  };
  const driverProxy = new Proxy({} as GraphStorageDriver, {
    get(_target, prop) {
      if (prop === 'then' || prop === Symbol.toStringTag) return undefined;
      if (prop === 'providerName') return 'mysql-5.7 (unconfigured)';
      return throwNotConfigured;
    },
  });

  // Expose GraphitiEngine non-method fields accurately so tools that probe
  // `svc.engine.embedder` / `svc.engine.llmClient` (e.g. recall_guardrails, search_skills)
  // fall through cleanly to the DB call and report DB_NOT_CONFIGURED_MSG instead of TypeError.
  const engineProxy = new Proxy({} as GraphitiEngine, {
    get(_target, prop) {
      if (prop === 'then' || prop === Symbol.toStringTag) return undefined;
      if (prop === 'llmClient' || prop === 'embedder' || prop === 'crossEncoder') return null;
      if (prop === 'driver') return driverProxy;
      if (prop === 'storeRawEpisodeContent') return false;
      return throwNotConfigured;
    },
  });

  return {
    env,
    storedConfig,
    driver: driverProxy,
    engine: engineProxy,
    defaultGroupId: getDefaultGroupId(env),
    auth,
    imageFetch: overrides?.imageFetch,
    imageSleep: overrides?.imageSleep,
    allowInsecureImageUrl: overrides?.allowInsecureImageUrl,
    async enqueueEpisodeJob() {
      throw new Error(DB_NOT_CONFIGURED_MSG);
    },
    async dispose() {
      // Nothing to close when MySQL driver is not initialized
    },
  };
}
