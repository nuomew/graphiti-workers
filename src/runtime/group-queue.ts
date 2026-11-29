/**
 * Per-group_id FIFO serial queue state machine used by `GroupSerialQueueDO`
 * (Cloudflare Durable Object with SQLite storage) to strictly serialize episode
 * ingestion per graph partition, preventing entity/edge race conditions.
 */

import type { EpisodeIngestionJobParams } from '../types/env.js';

export interface QueueRow {
  seq: number;
  job_id: string;
  group_id: string;
  payload_json: string;
  status: 'queued' | 'running';
  workflow_instance_id: string | null;
  created_at: string;
}

export interface QueueStorageAdapter {
  init(): void;
  insertJob(row: Omit<QueueRow, 'seq'>): void;
  getRunning(): QueueRow | null;
  getNextQueued(): QueueRow | null;
  markRunning(jobId: string, workflowInstanceId: string): void;
  deleteJob(jobId: string): void;
  listAll(): QueueRow[];
  clearAll(): void;
}

export interface WorkflowDispatcher {
  startEpisodeWorkflow(params: EpisodeIngestionJobParams): Promise<string>;
}

export interface QueueStateSnapshot {
  runningJobId: string | null;
  queuedCount: number;
  items: Array<{
    job_id: string;
    group_id: string;
    status: 'queued' | 'running';
    workflow_instance_id: string | null;
    created_at: string;
  }>;
}

/**
 * Pure controller logic shared by the Cloudflare SQLite Durable Object and unit tests.
 */
export class GroupSerialQueueController {
  private readonly store: QueueStorageAdapter;
  private readonly dispatcher: WorkflowDispatcher;

  constructor(store: QueueStorageAdapter, dispatcher: WorkflowDispatcher) {
    this.store = store;
    this.dispatcher = dispatcher;
    this.store.init();
  }

  async enqueue(params: EpisodeIngestionJobParams): Promise<{
    jobId: string;
    startedImmediately: boolean;
    workflowInstanceId: string | null;
    queueDepth: number;
  }> {
    this.store.insertJob({
      job_id: params.jobId,
      group_id: params.groupId,
      payload_json: JSON.stringify(params),
      status: 'queued',
      workflow_instance_id: null,
      created_at: new Date().toISOString(),
    });

    const dispatched = await this.pumpNext();
    const state = this.getState();
    return {
      jobId: params.jobId,
      startedImmediately: dispatched?.jobId === params.jobId,
      workflowInstanceId: dispatched?.jobId === params.jobId ? dispatched.workflowInstanceId : null,
      queueDepth: state.items.length,
    };
  }

  async complete(jobId: string): Promise<{
    nextStartedJobId: string | null;
    nextWorkflowInstanceId: string | null;
    remainingDepth: number;
  }> {
    this.store.deleteJob(jobId);
    const next = await this.pumpNext();
    const state = this.getState();
    return {
      nextStartedJobId: next?.jobId ?? null,
      nextWorkflowInstanceId: next?.workflowInstanceId ?? null,
      remainingDepth: state.items.length,
    };
  }

  reset(): QueueStateSnapshot {
    this.store.clearAll();
    return this.getState();
  }

  getState(): QueueStateSnapshot {
    const items = this.store.listAll();
    const running = items.find((i) => i.status === 'running') ?? null;
    return {
      runningJobId: running?.job_id ?? null,
      queuedCount: items.filter((i) => i.status === 'queued').length,
      items: items.map((i) => ({
        job_id: i.job_id,
        group_id: i.group_id,
        status: i.status,
        workflow_instance_id: i.workflow_instance_id,
        created_at: i.created_at,
      })),
    };
  }

  private async pumpNext(): Promise<{ jobId: string; workflowInstanceId: string } | null> {
    if (this.store.getRunning()) {
      return null;
    }

    while (true) {
      const next = this.store.getNextQueued();
      if (!next) return null;
      const params = JSON.parse(next.payload_json) as EpisodeIngestionJobParams;
      try {
        const instanceId = await this.dispatcher.startEpisodeWorkflow(params);
        this.store.markRunning(next.job_id, instanceId);
        return { jobId: next.job_id, workflowInstanceId: instanceId };
      } catch {
        // Drop broken dispatch entry so subsequent group jobs never deadlock
        this.store.deleteJob(next.job_id);
      }
    }
  }
}

/**
 * Adapter over Cloudflare Durable Object SQLite `ctx.storage.sql`.
 */
export interface CfSqlStorageLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

export class DurableObjectSqlQueueStore implements QueueStorageAdapter {
  private readonly sql: CfSqlStorageLike;

  constructor(sql: CfSqlStorageLike) {
    this.sql = sql;
  }

  init(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS queue_items (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL UNIQUE,
        group_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        workflow_instance_id TEXT,
        created_at TEXT NOT NULL
      )
    `);
  }

  insertJob(row: Omit<QueueRow, 'seq'>): void {
    this.sql.exec(
      `INSERT OR IGNORE INTO queue_items (job_id, group_id, payload_json, status, workflow_instance_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      row.job_id,
      row.group_id,
      row.payload_json,
      row.status,
      row.workflow_instance_id,
      row.created_at,
    );
  }

  getRunning(): QueueRow | null {
    const rows = this.sql.exec(
      `SELECT seq, job_id, group_id, payload_json, status, workflow_instance_id, created_at
       FROM queue_items WHERE status = 'running' ORDER BY seq ASC LIMIT 1`,
    ).toArray();
    return (rows[0] as unknown as QueueRow | undefined) ?? null;
  }

  getNextQueued(): QueueRow | null {
    const rows = this.sql.exec(
      `SELECT seq, job_id, group_id, payload_json, status, workflow_instance_id, created_at
       FROM queue_items WHERE status = 'queued' ORDER BY seq ASC LIMIT 1`,
    ).toArray();
    return (rows[0] as unknown as QueueRow | undefined) ?? null;
  }

  markRunning(jobId: string, workflowInstanceId: string): void {
    this.sql.exec(
      `UPDATE queue_items SET status = 'running', workflow_instance_id = ? WHERE job_id = ?`,
      workflowInstanceId,
      jobId,
    );
  }

  deleteJob(jobId: string): void {
    this.sql.exec(`DELETE FROM queue_items WHERE job_id = ?`, jobId);
  }

  listAll(): QueueRow[] {
    return this.sql.exec(
      `SELECT seq, job_id, group_id, payload_json, status, workflow_instance_id, created_at
       FROM queue_items ORDER BY seq ASC`,
    ).toArray() as unknown as QueueRow[];
  }

  clearAll(): void {
    this.sql.exec(`DELETE FROM queue_items`);
  }
}

/**
 * In-memory queue storage adapter for Vitest unit tests.
 */
export class InMemoryQueueStore implements QueueStorageAdapter {
  private seq = 0;
  private rows: QueueRow[] = [];

  init(): void {}

  insertJob(row: Omit<QueueRow, 'seq'>): void {
    if (this.rows.some((r) => r.job_id === row.job_id)) return;
    this.rows.push({ ...row, seq: ++this.seq });
  }

  getRunning(): QueueRow | null {
    return this.rows.find((r) => r.status === 'running') ?? null;
  }

  getNextQueued(): QueueRow | null {
    return this.rows.find((r) => r.status === 'queued') ?? null;
  }

  markRunning(jobId: string, workflowInstanceId: string): void {
    const target = this.rows.find((r) => r.job_id === jobId);
    if (target) {
      target.status = 'running';
      target.workflow_instance_id = workflowInstanceId;
    }
  }

  deleteJob(jobId: string): void {
    this.rows = this.rows.filter((r) => r.job_id !== jobId);
  }

  listAll(): QueueRow[] {
    return [...this.rows];
  }

  clearAll(): void {
    this.rows = [];
  }
}
