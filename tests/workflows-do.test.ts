import { describe, expect, it } from 'vitest';
import { InMemoryMySQL57Driver } from '../src/driver/memory.js';
import type { EmbedderClient, GenerateJsonOptions, LLMClient } from '../src/llm/types.js';
import {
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
});
