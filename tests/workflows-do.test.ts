import { describe, expect, it } from 'vitest';
import { InMemoryMySQL57Driver } from '../src/driver/memory.js';
import type { EmbedderClient, GenerateJsonOptions, LLMClient } from '../src/llm/types.js';
import {
  type CfSqlStorageLike,
  DEFAULT_STALE_RUNNING_MS,
  DurableObjectSqlQueueStore,
  GroupSerialQueueController,
  InMemoryQueueStore,
} from '../src/runtime/group-queue.js';
import {
  buildEngineDeps,
  runCommunityWorkflowSteps,
  runEpisodeWorkflowSteps,
} from '../src/runtime/workflows.js';
import type { EpisodeIngestionJobParams } from '../src/types/env.js';
import type { z } from 'zod';

class SimpleLLM implements LLMClient {
  readonly model = 'test-llm';
  readonly smallModel = 'test-small';
  async generateJson<T extends z.ZodTypeAny>(options: GenerateJsonOptions<T>): Promise<z.infer<T>> {
    if (options.schemaName === 'ExtractedEntities') {
      return options.schema.parse({
        extracted_entities: [
          { name: 'Neo', entity_type_id: 0 },
          { name: 'Matrix', entity_type_id: 0 },
        ],
      });
    }
    if (options.schemaName === 'ExtractedEdges') {
      return options.schema.parse({
        edges: [
          {
            source_entity_name: 'Neo',
            target_entity_name: 'Matrix',
            relation_type: 'NAVIGATES',
            fact: 'Neo navigates the Matrix',
            valid_at: '2026-11-27T00:00:00Z',
            invalid_at: null,
          },
        ],
      });
    }
    if (options.schemaName === 'SummarizedEntities') {
      return options.schema.parse({
        summaries: [
          { name: 'Neo', summary: 'Neo navigates the Matrix.' },
          { name: 'Matrix', summary: 'The Matrix is navigated by Neo.' },
        ],
      });
    }
    if (options.schemaName === 'Summary') return options.schema.parse({ summary: 'Matrix cluster' });
    if (options.schemaName === 'SummaryDescription') {
      return options.schema.parse({ description: 'Matrix Entities' });
    }
    return options.schema.parse({});
  }
}

class SimpleEmbedder implements EmbedderClient {
  readonly model = 'test-emb';
  readonly dim = 4;
  async create(): Promise<number[]> {
    return [1, 0, 0, 0];
  }
  async createBatch(inputs: string[]): Promise<number[][]> {
    return inputs.map(() => [1, 0, 0, 0]);
  }
}

function makeJobParams(jobId: string, groupId: string): EpisodeIngestionJobParams {
  return {
    jobId,
    groupId,
    name: `Episode ${jobId}`,
    content: 'Neo enters the Matrix.',
    source: 'text',
    sourceDescription: 'test',
    referenceTime: '2026-11-27T00:00:00.000Z',
    updateCommunities: false,
  };
}

describe('Durable Object Group Serial Queue & Workflows Orchestration', () => {
  it('strictly serializes jobs per group_id in FIFO order and advances on completion', async () => {
    const dispatched: string[] = [];
    const controller = new GroupSerialQueueController(new InMemoryQueueStore(), {
      startEpisodeWorkflow: async (params) => {
        dispatched.push(params.jobId);
        return `wf-${params.jobId}`;
      },
    });

    const r1 = await controller.enqueue(makeJobParams('job-1', 'g-serial'));
    const r2 = await controller.enqueue(makeJobParams('job-2', 'g-serial'));
    const r3 = await controller.enqueue(makeJobParams('job-3', 'g-serial'));

    expect(r1.startedImmediately).toBe(true);
    expect(r2.startedImmediately).toBe(false);
    expect(r3.startedImmediately).toBe(false);
    expect(dispatched).toEqual(['job-1']);
    expect(controller.getState().runningJobId).toBe('job-1');
    expect(controller.getState().queuedCount).toBe(2);

    const c1 = await controller.complete('job-1');
    expect(c1.nextStartedJobId).toBe('job-2');
    expect(dispatched).toEqual(['job-1', 'job-2']);

    const c2 = await controller.complete('job-2');
    expect(c2.nextStartedJobId).toBe('job-3');

    const c3 = await controller.complete('job-3');
    expect(c3.nextStartedJobId).toBeNull();
    expect(c3.remainingDepth).toBe(0);
  });

  it('executes all EpisodeIngestionWorkflow and CommunityBuildWorkflow durable steps and notifies DO', async () => {
    const driver = new InMemoryMySQL57Driver();
    const llm = new SimpleLLM();
    const embedder = new SimpleEmbedder();
    const stepsExecuted: string[] = [];
    const completedNotifications: Array<{ groupId: string; jobId: string }> = [];

    const durableStep = {
      async do<T>(name: string, fn: () => Promise<T>): Promise<T> {
        stepsExecuted.push(name);
        // Simulate Cloudflare Workflow JSON persistence boundary between every step
        const result = await fn();
        return JSON.parse(JSON.stringify(result)) as T;
      },
    };

    const params = makeJobParams('wf-job-001', 'g-wf');
    await driver.createIngestionJob({
      job_id: params.jobId,
      group_id: params.groupId,
      job_type: 'episode',
      status: 'queued',
      workflow_instance_id: 'wf-inst-1',
      payload: {},
      result: null,
      error_message: null,
      created_at: new Date(),
      started_at: null,
      completed_at: null,
    });

    const wfRes = await runEpisodeWorkflowSteps(params, durableStep, {
      createEngine: buildEngineDeps(() => ({ driver, llmClient: llm, embedder })),
      notifyQueueComplete: async (groupId, jobId) => {
        completedNotifications.push({ groupId, jobId });
      },
    });

    expect(wfRes.nodeCount).toBe(2);
    expect(wfRes.edgeCount).toBe(1);
    expect(stepsExecuted).toContain('persist-mysql57-graph');
    expect(stepsExecuted).toContain('advance-group-serial-queue');
    expect(completedNotifications).toEqual([{ groupId: 'g-wf', jobId: 'wf-job-001' }]);

    const jobRow = await driver.getIngestionJob('wf-job-001');
    expect(jobRow?.status).toBe('completed');

    // Verify Base64 vector packing roundtrips cleanly across Workflow JSON persistence
    const savedNodes = await driver.getEntityNodesByGroupIds(['g-wf'], 20, undefined, true);
    const savedEdges = await driver.getEntityEdgesByGroupIds(['g-wf'], 20, undefined, true);
    expect(savedNodes).toHaveLength(2);
    expect(savedNodes.every((n) => Array.isArray(n.name_embedding) && n.name_embedding.length === 4)).toBe(true);
    expect(savedNodes[0]?.name_embedding).toEqual([1, 0, 0, 0]);
    expect(savedEdges[0]?.fact_embedding).toEqual([1, 0, 0, 0]);

    // Run CommunityBuildWorkflow
    const commJobId = 'wf-comm-001';
    await driver.createIngestionJob({
      job_id: commJobId,
      group_id: 'g-wf',
      job_type: 'communities',
      status: 'queued',
      workflow_instance_id: 'wf-inst-2',
      payload: {},
      result: null,
      error_message: null,
      created_at: new Date(),
      started_at: null,
      completed_at: null,
    });
    const commRes = await runCommunityWorkflowSteps(
      { jobId: commJobId, groupIds: ['g-wf'] },
      durableStep,
      {
        createEngine: buildEngineDeps(() => ({ driver, llmClient: llm, embedder })),
      },
    );
    expect(commRes.communityCount).toBe(1);
    expect((await driver.getIngestionJob(commJobId))?.status).toBe('completed');
  });

  it('automatically recovers stale running DO queue locks via reconcileStaleRunning when workflow instance is no longer active', async () => {
    const dispatched: string[] = [];
    let firstActive = true;
    const controller = new GroupSerialQueueController(new InMemoryQueueStore(), {
      startEpisodeWorkflow: async (params) => {
        dispatched.push(params.jobId);
        return `wf-${params.jobId}`;
      },
      isWorkflowActive: async (wfId) => (wfId === 'wf-stuck-1' ? firstActive : true),
    });

    await controller.enqueue(makeJobParams('stuck-1', 'g-rec'));
    await controller.enqueue(makeJobParams('next-2', 'g-rec'));
    expect(controller.getState().runningJobId).toBe('stuck-1');
    expect(dispatched).toEqual(['stuck-1']);

    // Simulate Workflow crashing before notifyQueueComplete could fire
    firstActive = false;
    const recovered = await controller.reconcileStaleRunning();
    expect(recovered.releasedJobId).toBe('stuck-1');
    expect(recovered.nextStartedJobId).toBe('next-2');
    expect(dispatched).toEqual(['stuck-1', 'next-2']);
  });

  it('preserves custom EdgeAttributes across durable Workflow JSON boundaries and enforces strictEdgeTypes with camelCase edgeTypes', async () => {
    const driver = new InMemoryMySQL57Driver();
    await driver.saveOntologyConfig({
      group_id: 'g-strict-wf',
      entity_types: [
        { name: 'Person', description: 'Individual' },
        { name: 'Company', description: 'Organization' },
      ],
      edge_types: [
        {
          name: 'WorksAt',
          description: 'Employment relationship',
          attributes: [{ name: 'role_level', type: 'string', description: 'Job seniority' }],
        },
      ],
      edge_type_map: [
        { source: 'Person', target: 'Company', edge_types: ['WorksAt'] },
      ],
      updated_at: new Date(),
    });

    const edgeAttrLLM: LLMClient = {
      model: 'test-llm',
      smallModel: 'test-small',
      async generateJson<T extends z.ZodTypeAny>(options: GenerateJsonOptions<T>): Promise<z.infer<T>> {
        if (options.schemaName === 'ExtractedEntities') {
          return options.schema.parse({
            extracted_entities: [
              { name: 'Alice', entity_type_id: 1 },
              { name: 'Cloudflare', entity_type_id: 2 },
            ],
          });
        }
        if (options.schemaName === 'ExtractedEdges') {
          return options.schema.parse({
            edges: [
              {
                source_entity_name: 'Alice',
                target_entity_name: 'Cloudflare',
                relation_type: 'WORKS_AT',
                fact: 'Alice works at Cloudflare',
                valid_at: '2026-06-01T00:00:00Z',
                invalid_at: null,
              },
              {
                source_entity_name: 'Alice',
                target_entity_name: 'Cloudflare',
                relation_type: 'UNLISTED_RELATION',
                fact: 'Should be filtered by strictEdgeTypes',
                valid_at: '2026-06-01T00:00:00Z',
                invalid_at: null,
              },
            ],
          });
        }
        if (options.schemaName === 'EdgeAttributes') {
          return options.schema.parse({
            attributes: { role_level: 'Staff Engineer', unapproved_extra: 'should-be-stripped' },
          });
        }
        if (options.schemaName === 'SummarizedEntities') {
          return options.schema.parse({
            summaries: [
              { name: 'Alice', summary: 'Engineer at Cloudflare.' },
              { name: 'Cloudflare', summary: 'Cloud platform.' },
            ],
          });
        }
        return options.schema.parse({});
      },
    };

    const durableStep = {
      async do<T>(_name: string, fn: () => Promise<T>): Promise<T> {
        const result = await fn();
        return JSON.parse(JSON.stringify(result)) as T;
      },
    };

    const params: EpisodeIngestionJobParams = {
      ...makeJobParams('wf-strict-attr-1', 'g-strict-wf'),
      content: 'Alice works at Cloudflare as Staff Engineer.',
      strictEdgeTypes: true,
    };
    await driver.createIngestionJob({
      job_id: params.jobId,
      group_id: params.groupId,
      job_type: 'episode',
      status: 'queued',
      workflow_instance_id: 'wf-strict-inst',
      payload: {},
      result: null,
      error_message: null,
      created_at: new Date(),
      started_at: null,
      completed_at: null,
    });

    const wfRes = await runEpisodeWorkflowSteps(params, durableStep, {
      createEngine: buildEngineDeps(() => ({ driver, llmClient: edgeAttrLLM, embedder: new SimpleEmbedder() })),
    });
    expect(wfRes.edgeCount).toBe(1);

    const savedEdges = await driver.getEntityEdgesByGroupIds(['g-strict-wf'], 20);
    expect(savedEdges).toHaveLength(1);
    expect(savedEdges[0]?.name).toBe('WorksAt');
    expect(savedEdges[0]?.attributes).toEqual({ role_level: 'Staff Engineer' });
  });

  it('protects long-running active workflows via started_at ceiling and self-heals corrupt payload_json in pumpNext', async () => {
    const store = new InMemoryQueueStore();
    const dispatched: string[] = [];
    const controller = new GroupSerialQueueController(
      store,
      {
        startEpisodeWorkflow: async (params) => {
          dispatched.push(params.jobId);
          return `wf-${params.jobId}`;
        },
        isWorkflowActive: async () => true,
      },
      1_000,
    );

    const now = Date.now();
    // Created 45m ago in queue, but started_at only 30m ago (< 60m hard ceiling when workflow active)
    store.insertJob({
      job_id: 'long-active-1',
      group_id: 'g-long',
      payload_json: JSON.stringify(makeJobParams('long-active-1', 'g-long')),
      status: 'running',
      workflow_instance_id: 'wf-long-active-1',
      created_at: new Date(now - 45 * 60_000).toISOString(),
      started_at: new Date(now - 30 * 60_000).toISOString(),
    });

    const beforeCeiling = await controller.reconcileStaleRunning(now);
    expect(beforeCeiling.releasedJobId).toBeNull();

    // Past 60m hard ceiling relative to started_at -> force release
    const afterCeiling = await controller.reconcileStaleRunning(now + 31 * 60_000);
    expect(afterCeiling.releasedJobId).toBe('long-active-1');

    // Corrupt payload_json queued ahead of valid job -> self-healed by pumpNext on completion
    await controller.enqueue(makeJobParams('head-1', 'g-corrupt'));
    store.insertJob({
      job_id: 'corrupt-row',
      group_id: 'g-corrupt',
      payload_json: '{bad-json',
      status: 'queued',
      workflow_instance_id: null,
      created_at: new Date().toISOString(),
      started_at: null,
    });
    await controller.enqueue(makeJobParams('tail-valid', 'g-corrupt'));

    const adv = await controller.complete('head-1');
    expect(adv.nextStartedJobId).toBe('tail-valid');
    expect(dispatched).toContain('tail-valid');
    expect(store.listAll().some((r) => r.job_id === 'corrupt-row')).toBe(false);
  });

  it('serializes concurrent enqueue RPCs via instance mutex, re-throws immediate enqueue failure, and supports DurableObjectSqlQueueStore idempotent ALTER migration', async () => {
    // 1. Concurrent enqueue calls during an async startEpisodeWorkflow must not duplicate or delete head job
    let inFlight = 0;
    let maxInFlight = 0;
    const dispatched: string[] = [];
    const concurrentStore = new InMemoryQueueStore();
    const concurrentCtrl = new GroupSerialQueueController(concurrentStore, {
      startEpisodeWorkflow: async (params) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        dispatched.push(params.jobId);
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
        return `wf-${params.jobId}`;
      },
      isWorkflowActive: async () => true,
    });

    const [resA, resB] = await Promise.all([
      concurrentCtrl.enqueue(makeJobParams('conc-1', 'g-conc')),
      concurrentCtrl.enqueue(makeJobParams('conc-2', 'g-conc')),
    ]);
    expect(maxInFlight).toBe(1);
    expect(dispatched).toEqual(['conc-1']);
    expect(resA.startedImmediately).toBe(true);
    expect(resB.startedImmediately).toBe(false);
    expect(concurrentCtrl.getState().runningJobId).toBe('conc-1');
    expect(concurrentCtrl.getState().queuedCount).toBe(1);

    // Default stale timeout keeps a 19-minute active workflow running untouched
    const now = Date.now();
    const defaultStore = new InMemoryQueueStore();
    const defaultCtrl = new GroupSerialQueueController(
      defaultStore,
      {
        startEpisodeWorkflow: async (p) => `wf-${p.jobId}`,
        isWorkflowActive: async () => true,
      },
      DEFAULT_STALE_RUNNING_MS,
    );
    defaultStore.insertJob({
      job_id: 'active-19m',
      group_id: 'g-def',
      payload_json: JSON.stringify(makeJobParams('active-19m', 'g-def')),
      status: 'running',
      workflow_instance_id: 'wf-active-19m',
      created_at: new Date(now - 25 * 60_000).toISOString(),
      started_at: new Date(now - 19 * 60_000).toISOString(),
    });
    expect((await defaultCtrl.reconcileStaleRunning(now)).releasedJobId).toBeNull();

    // Immediate enqueue dispatch failure re-throws and cleans failed head row
    const failFirstStore = new InMemoryQueueStore();
    const failFirstCtrl = new GroupSerialQueueController(failFirstStore, {
      startEpisodeWorkflow: async () => {
        throw new Error('Workflow binding quota exceeded');
      },
    });
    await expect(failFirstCtrl.enqueue(makeJobParams('fail-first', 'g-fail'))).rejects.toThrow(
      'Workflow binding quota exceeded',
    );
    expect(failFirstCtrl.getState().items).toHaveLength(0);

    // 2. DurableObjectSqlQueueStore SQLite test including idempotent ALTER TABLE failure handling
    const rows: Array<Record<string, unknown>> = [];
    let seqCounter = 0;
    let alterCalls = 0;
    const fakeSql: CfSqlStorageLike = {
      exec(query: string, ...bindings: unknown[]) {
        const sql = query.trim();
        if (sql.startsWith('CREATE TABLE IF NOT EXISTS queue_items')) return { toArray: () => [] };
        if (sql.startsWith('ALTER TABLE queue_items ADD COLUMN started_at')) {
          alterCalls++;
          // Throw on duplicate init to verify idempotency guard
          throw new Error('duplicate column name: started_at');
        }
        if (sql.startsWith('INSERT OR IGNORE INTO queue_items')) {
          const jobId = String(bindings[0]);
          if (!rows.some((r) => r.job_id === jobId)) {
            rows.push({
              seq: ++seqCounter,
              job_id: jobId,
              group_id: String(bindings[1]),
              payload_json: String(bindings[2]),
              status: String(bindings[3]),
              workflow_instance_id: bindings[4],
              created_at: String(bindings[5]),
              started_at: bindings[6] ?? null,
            });
          }
          return { toArray: () => [] };
        }
        if (sql.includes("WHERE status = 'running'")) {
          const found = rows.filter((r) => r.status === 'running').sort((a, b) => Number(a.seq) - Number(b.seq));
          return { toArray: () => (found[0] ? [found[0]] : []) };
        }
        if (sql.includes("WHERE status = 'queued'")) {
          const found = rows.filter((r) => r.status === 'queued').sort((a, b) => Number(a.seq) - Number(b.seq));
          return { toArray: () => (found[0] ? [found[0]] : []) };
        }
        if (sql.startsWith("UPDATE queue_items SET status = 'running'")) {
          const target = rows.find((r) => r.job_id === String(bindings[2]));
          if (target) {
            target.status = 'running';
            target.workflow_instance_id = bindings[0];
            target.started_at = bindings[1];
          }
          return { toArray: () => [] };
        }
        if (sql.startsWith('DELETE FROM queue_items WHERE job_id = ?')) {
          const idx = rows.findIndex((r) => r.job_id === String(bindings[0]));
          if (idx >= 0) rows.splice(idx, 1);
          return { toArray: () => [] };
        }
        if (sql.startsWith('DELETE FROM queue_items')) {
          rows.length = 0;
          return { toArray: () => [] };
        }
        if (sql.includes('FROM queue_items ORDER BY seq ASC')) {
          return { toArray: () => [...rows].sort((a, b) => Number(a.seq) - Number(b.seq)) };
        }
        return { toArray: () => [] };
      },
    };

    const sqlStore = new DurableObjectSqlQueueStore(fakeSql);
    const sqlCtrl = new GroupSerialQueueController(sqlStore, {
      startEpisodeWorkflow: async (p) => `wf-sql-${p.jobId}`,
    });
    expect(alterCalls).toBe(1);
    const s1 = await sqlCtrl.enqueue(makeJobParams('sql-1', 'g-sql'));
    expect(s1.startedImmediately).toBe(true);
    expect(sqlCtrl.getState().items[0]?.started_at).toBeTruthy();
    await sqlCtrl.reset();
    expect(sqlCtrl.getState().items).toHaveLength(0);
  });
});
