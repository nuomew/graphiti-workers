/**
 * Cloudflare Workers runtime class bindings:
 * - `GroupSerialQueueDO`: SQLite-backed Durable Object guaranteeing strict per-group_id FIFO ingestion
 *   and also hosting the singleton `__runtime_config__` persistent settings store.
 * - `EpisodeIngestionWorkflow`: Multi-step durable Cloudflare Workflow for bi-temporal episode ingestion.
 * - `CommunityBuildWorkflow`: Multi-step durable Cloudflare Workflow for Label Propagation community builds.
 */

import {
  DurableObject,
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from 'cloudflare:workers';
import { GraphitiEngine } from '../core/graphiti.js';
import { accountQuota, AccountQuotaStore } from './account-quota.js';
import { createDriverFromEnv } from '../driver/index.js';
import { createEmbedderFromEnv, hasEmbedder } from '../llm/embedder.js';
import { createLLMClientFromEnv, hasLLM } from '../llm/openai-llm.js';
import { createRerankerFromEnv } from '../llm/reranker.js';
import type {
  CommunityBuildJobParams,
  Env,
  EpisodeIngestionJobParams,
} from '../types/env.js';
import {
  AiUsageDeltaSchema,
  analyticsCredentials,
  DurableObjectSqlConfigStore,
  getCurrentUtcDate,
  PasscodeConfigPatchSchema,
  PasscodeRateLimitRequestSchema,
  redactErrorSecrets,
  resolveEffectiveEnv,
  RuntimeConfigPatchSchema,
  StoredRuntimeConfigSnapshotSchema,
} from './config-store.js';
import {
  type CfSqlStorageLike,
  DurableObjectSqlQueueStore,
  GroupSerialQueueController,
} from './group-queue.js';
import {
  DurableObjectSqlOAuthStore,
  type OAuthDoRpcPayload,
} from './oauth.js';
import {
  runCommunityWorkflowSteps,
  runEpisodeWorkflowSteps,
  type WorkflowRuntimeDeps,
} from './workflows.js';

export class GroupSerialQueueDO extends DurableObject<Env> {
  private readonly controller: GroupSerialQueueController;
  private readonly configStore: DurableObjectSqlConfigStore;
  private readonly oauthStore: DurableObjectSqlOAuthStore;
  private readonly quota: AccountQuotaStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.quota = new AccountQuotaStore(ctx.storage.kv);
    const sql = ctx.storage.sql as unknown as CfSqlStorageLike;
    const store = new DurableObjectSqlQueueStore(sql);
    this.configStore = new DurableObjectSqlConfigStore(sql);
    this.oauthStore = new DurableObjectSqlOAuthStore(sql);
    this.controller = new GroupSerialQueueController(store, {
      startEpisodeWorkflow: async (params: EpisodeIngestionJobParams) => {
        if (!env.EPISODE_WORKFLOW) {
          throw new Error('EPISODE_WORKFLOW binding is not configured');
        }
        const instance = await env.EPISODE_WORKFLOW.create({
          id: params.jobId,
          params,
        });
        return instance.id;
      },
      isWorkflowActive: async (workflowInstanceId: string) => {
        if (!env.EPISODE_WORKFLOW) return true;
        try {
          const inst = await env.EPISODE_WORKFLOW.get(workflowInstanceId);
          const st = await inst.status();
          return (
            st.status === 'queued' ||
            st.status === 'running' ||
            st.status === 'waiting' ||
            st.status === 'waitingForPause'
          );
        } catch {
          return true;
        }
      },
    });
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (request.method === 'POST' && ['/account-quota/sync', '/account-quota/read'].includes(url.pathname)) {
        const credentials = analyticsCredentials.parse(await request.json());
        return Response.json(await this.quota.load(credentials, url.pathname.endsWith('/sync')));
      }

      if (request.method === 'GET' && url.pathname === '/runtime-config') {
        return Response.json({ config: this.configStore.getSync() });
      }

      if (request.method === 'PUT' && url.pathname === '/runtime-config') {
        const patch = RuntimeConfigPatchSchema.parse(await request.json());
        const saved = this.configStore.saveSync(patch);
        return Response.json({ ok: true, config: saved });
      }

      if (request.method === 'PUT' && url.pathname === '/passcode-config') {
        const patch = PasscodeConfigPatchSchema.parse(await request.json());
        const saved = this.configStore.savePasscodeSync(patch);
        return Response.json({ ok: true, config: saved });
      }

      if (request.method === 'PUT' && url.pathname === '/runtime-config-snapshot') {
        const snapshot = StoredRuntimeConfigSnapshotSchema.parse(await request.json());
        const saved = this.configStore.replaceSnapshotSync(snapshot);
        return Response.json({ ok: true, config: saved });
      }

      if (request.method === 'GET' && url.pathname === '/ai-usage') {
        const date = url.searchParams.get('date') || getCurrentUtcDate();
        return Response.json({ usage: this.configStore.getAiUsageSync(date) });
      }

      if (request.method === 'POST' && url.pathname === '/ai-usage') {
        const delta = AiUsageDeltaSchema.parse(await request.json());
        const usage = this.configStore.recordAiUsageSync(delta);
        return Response.json({ ok: true, usage });
      }

      if (request.method === 'POST' && url.pathname === '/passcode-rate-limit') {
        const payload = PasscodeRateLimitRequestSchema.parse(await request.json());
        const result = this.configStore.handlePasscodeRateLimitSync(
          payload.action,
          payload.key,
          payload.maxAttempts,
        );
        return Response.json(result);
      }

      if (request.method === 'POST' && url.pathname === '/oauth-store') {
        const payload = (await request.json()) as OAuthDoRpcPayload;
        return Response.json(this.oauthStore.handleRpcSync(payload));
      }

      if (request.method === 'POST' && url.pathname === '/enqueue') {
        const params = (await request.json()) as EpisodeIngestionJobParams;
        const result = await this.controller.enqueue(params);
        return Response.json(result);
      }

      if (request.method === 'POST' && url.pathname === '/complete') {
        const body = (await request.json()) as { jobId: string };
        const result = await this.controller.complete(body.jobId);
        return Response.json(result);
      }

      if (request.method === 'POST' && url.pathname === '/reset') {
        return Response.json(await this.controller.reset());
      }

      if (request.method === 'GET' && url.pathname === '/state') {
        await this.controller.reconcileStaleRunning();
        return Response.json(this.controller.getState());
      }

      return Response.json({ error: 'Not found' }, { status: 404 });
    } catch (err) {
      return Response.json(
        { error: redactErrorSecrets(err instanceof Error ? err.message : String(err)) },
        { status: 500 },
      );
    }
  }
}

function buildWorkflowDeps(baseEnv: Env): WorkflowRuntimeDeps {
  return {
    createEngine: async () => {
      const resolved = await resolveEffectiveEnv(baseEnv);
      const env = resolved.env;
      const driver = createDriverFromEnv(env);
      const llmClient = hasLLM(env) ? createLLMClientFromEnv(env) : null;
      const embedder = hasEmbedder(env) ? createEmbedderFromEnv(env) : null;
      const crossEncoder = llmClient ? createRerankerFromEnv(env, llmClient) : null;
      const engine = new GraphitiEngine({ driver, llmClient, embedder, crossEncoder });
      return {
        engine,
        dispose: () => driver.close(),
      };
    },
    notifyQueueComplete: async (groupId: string, jobId: string) => {
      if (!baseEnv.GROUP_QUEUE_DO) return;
      const stub = baseEnv.GROUP_QUEUE_DO.get(baseEnv.GROUP_QUEUE_DO.idFromName(groupId));
      await stub.fetch('https://group-queue.internal/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId }),
      });
    },
  };
}

async function syncCompletedUsage(step: WorkflowStep, env: Env) {
  await step.do('sync-account-usage', { retries: { limit: 0, delay: '1 second' } }, async () => {
    const resolved = await resolveEffectiveEnv(env);
    await accountQuota(resolved.env, 'sync');
    return true;
  }).catch(() => undefined);
}

export class EpisodeIngestionWorkflow extends WorkflowEntrypoint<Env, EpisodeIngestionJobParams> {
  override async run(
    event: WorkflowEvent<EpisodeIngestionJobParams>,
    step: WorkflowStep,
  ): Promise<unknown> {
    return runEpisodeWorkflowSteps(
      event.payload,
      {
        do: <T>(name: string, fn: () => Promise<T>) =>
          step.do(name, fn as unknown as () => Promise<Rpc.Serializable<T>>) as Promise<T>,
      },
      buildWorkflowDeps(this.env),
    ).finally(() => syncCompletedUsage(step, this.env));
  }
}

export class CommunityBuildWorkflow extends WorkflowEntrypoint<Env, CommunityBuildJobParams> {
  override async run(
    event: WorkflowEvent<CommunityBuildJobParams>,
    step: WorkflowStep,
  ): Promise<unknown> {
    return runCommunityWorkflowSteps(
      event.payload,
      {
        do: <T>(name: string, fn: () => Promise<T>) =>
          step.do(name, fn as unknown as () => Promise<Rpc.Serializable<T>>) as Promise<T>,
      },
      buildWorkflowDeps(this.env),
    ).finally(() => syncCompletedUsage(step, this.env));
  }
}
