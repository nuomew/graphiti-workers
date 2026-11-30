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
  started_at?: string | null;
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
  isWorkflowActive?(workflowInstanceId: string): Promise<boolean>;
}

export const DEFAULT_STALE_RUNNING_MS = 20 * 60_000;

export interface QueueStateSnapshot {
  runningJobId: string | null;
  queuedCount: number;
  items: Array<{
    job_id: string;
    group_id: string;
    status: 'queued' | 'running';
    workflow_instance_id: string | null;
    created_at: string;
    started_at?: string | null;
  }>;
}

/**
 * Pure controller logic shared by the Cloudflare SQLite Durable Object and unit tests.
 */
export class GroupSerialQueueController {
  private readonly store: QueueStorageAdapter;
  private readonly dispatcher: WorkflowDispatcher;
  private readonly staleTimeoutMs: number;
  private mutex: Promise<void> = Promise.resolve();

  constructor(
    store: QueueStorageAdapter,
    dispatcher: WorkflowDispatcher,
    staleTimeoutMs = DEFAULT_STALE_RUNNING_MS,
  ) {
    this.store = store;
    this.dispatcher = dispatcher;
    this.staleTimeoutMs = staleTimeoutMs;
    this.store.init();
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutex.then(fn, fn);
    this.mutex = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Release orphaned `running` locks when the backing Workflow finished/crashed without delivering
   * `complete()` or exceeded the maximum runtime threshold, preventing permanent per-group deadlocks.
   */
  async reconcileStaleRunning(nowMs = Date.now()): Promise<{
    releasedJobId: string | null;
    nextStartedJobId: string | null;
    nextWorkflowInstanceId: string | null;
  }> {
    return this.withLock(() => this.reconcileStaleRunningUnlocked(nowMs));
  }

  private async reconcileStaleRunningUnlocked(nowMs = Date.now()): Promise<{
    releasedJobId: string | null;
    nextStartedJobId: string | null;
    nextWorkflowInstanceId: string | null;
  }> {
    const running = this.store.getRunning();
    if (!running) {
      return { releasedJobId: null, nextStartedJobId: null, nextWorkflowInstanceId: null };
    }

    const baselineIso = running.started_at || running.created_at;
    const startedMs = Date.parse(baselineIso);
    let isStale = false;
    let activeResult: boolean | null = null;

    if (running.workflow_instance_id && this.dispatcher.isWorkflowActive) {
      try {
        activeResult = await this.dispatcher.isWorkflowActive(running.workflow_instance_id);
        if (!activeResult) isStale = true;
      } catch {
        activeResult = null;
      }
    }

    if (!isStale && Number.isFinite(startedMs)) {
      // Only break an explicitly active workflow lock at a generous hard ceiling (3x timeout or 60m)
      const effectiveThreshold =
        activeResult === true
          ? Math.max(this.staleTimeoutMs * 3, 60 * 60_000)
          : this.staleTimeoutMs;
      if (nowMs - startedMs > effectiveThreshold) {
        isStale = true;
      }
    }

    if (!isStale) {
      return { releasedJobId: null, nextStartedJobId: null, nextWorkflowInstanceId: null };
    }

    this.store.deleteJob(running.job_id);
    const next = await this.pumpNext();
    return {
      releasedJobId: running.job_id,
      nextStartedJobId: next?.jobId ?? null,
      nextWorkflowInstanceId: next?.workflowInstanceId ?? null,
    };
  }

  async enqueue(params: EpisodeIngestionJobParams): Promise<{
    jobId: string;
    startedImmediately: boolean;
    workflowInstanceId: string | null;
    queueDepth: number;
  }> {
    return this.withLock(async () => {
      await this.reconcileStaleRunningUnlocked();
      this.store.insertJob({
        job_id: params.jobId,
        group_id: params.groupId,
        payload_json: JSON.stringify(params),
        status: 'queued',
        workflow_instance_id: null,
        created_at: new Date().toISOString(),
        started_at: null,
      });

      const dispatched = await this.pumpNext(params.jobId);
      const state = this.getState();
      return {
        jobId: params.jobId,
        startedImmediately: dispatched?.jobId === params.jobId,
        workflowInstanceId: dispatched?.jobId === params.jobId ? dispatched.workflowInstanceId : null,
        queueDepth: state.items.length,
      };
    });
  }

  async complete(jobId: string): Promise<{
    nextStartedJobId: string | null;
    nextWorkflowInstanceId: string | null;
    remainingDepth: number;
  }> {
    return this.withLock(async () => {
      this.store.deleteJob(jobId);
      const next = await this.pumpNext();
      const state = this.getState();
      return {
        nextStartedJobId: next?.jobId ?? null,
        nextWorkflowInstanceId: next?.workflowInstanceId ?? null,
        remainingDepth: state.items.length,
      };
    });
  }

  async reset(): Promise<QueueStateSnapshot> {
    return this.withLock(async () => {
      this.store.clearAll();
      return this.getState();
    });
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
        started_at: i.started_at ?? null,
      })),
    };
  }

  private async pumpNext(
    justEnqueuedJobId?: string,
  ): Promise<{ jobId: string; workflowInstanceId: string } | null> {
    if (this.store.getRunning()) {
      return null;
    }

    while (true) {
      const next = this.store.getNextQueued();
      if (!next) return null;
      try {
        const params = JSON.parse(next.payload_json) as EpisodeIngestionJobParams;
        const instanceId = await this.dispatcher.startEpisodeWorkflow(params);
        this.store.markRunning(next.job_id, instanceId);
        return { jobId: next.job_id, workflowInstanceId: instanceId };
      } catch (err) {
        this.store.deleteJob(next.job_id);
        if (justEnqueuedJobId && next.job_id === justEnqueuedJobId) {
          throw err;
        }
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
        created_at TEXT NOT NULL,
        started_at TEXT
      )
    `);
    try {
      this.sql.exec(`ALTER TABLE queue_items ADD COLUMN started_at TEXT`);
    } catch {
      // Column already exists on initialized instances
    }
  }

  insertJob(row: Omit<QueueRow, 'seq'>): void {
    this.sql.exec(
      `INSERT OR IGNORE INTO queue_items (job_id, group_id, payload_json, status, workflow_instance_id, created_at, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      row.job_id,
      row.group_id,
      row.payload_json,
      row.status,
      row.workflow_instance_id,
      row.created_at,
      row.started_at ?? null,
    );
  }

  getRunning(): QueueRow | null {
    const rows = this.sql.exec(
      `SELECT seq, job_id, group_id, payload_json, status, workflow_instance_id, created_at, started_at
       FROM queue_items WHERE status = 'running' ORDER BY seq ASC LIMIT 1`,
    ).toArray();
    return (rows[0] as unknown as QueueRow | undefined) ?? null;
  }

  getNextQueued(): QueueRow | null {
    const rows = this.sql.exec(
      `SELECT seq, job_id, group_id, payload_json, status, workflow_instance_id, created_at, started_at
       FROM queue_items WHERE status = 'queued' ORDER BY seq ASC LIMIT 1`,
    ).toArray();
    return (rows[0] as unknown as QueueRow | undefined) ?? null;
  }

  markRunning(jobId: string, workflowInstanceId: string): void {
    this.sql.exec(
      `UPDATE queue_items SET status = 'running', workflow_instance_id = ?, started_at = ? WHERE job_id = ?`,
      workflowInstanceId,
      new Date().toISOString(),
      jobId,
    );
  }

  deleteJob(jobId: string): void {
    this.sql.exec(`DELETE FROM queue_items WHERE job_id = ?`, jobId);
  }

  listAll(): QueueRow[] {
    return this.sql.exec(
      `SELECT seq, job_id, group_id, payload_json, status, workflow_instance_id, created_at, started_at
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
    this.rows.push({ ...row, started_at: row.started_at ?? null, seq: ++this.seq });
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
      target.started_at = new Date().toISOString();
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
