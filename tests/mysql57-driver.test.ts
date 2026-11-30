import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  createCalls: 0,
  connections: [] as Array<{
    queries: Array<{ sql: string; params: unknown[] }>;
    ended: boolean;
    destroyed: boolean;
    failNextTransientOnce?: boolean;
    throwOnEnd?: boolean;
    listeners: Map<string, Array<(arg?: unknown) => void>>;
    emit: (event: string, arg?: unknown) => void;
    handler?: (sql: string, params: unknown[]) => unknown[];
  }>,
  nextHandler: undefined as ((sql: string, params: unknown[]) => unknown[]) | undefined,
  failNextOnce: false,
  failConnectOnce: false,
  throwOnEnd: false,
}));

vi.mock('mysql2/promise', () => ({
  default: {
    createConnection: vi.fn(async () => {
      mockState.createCalls++;
      if (mockState.failConnectOnce) {
        mockState.failConnectOnce = false;
        throw new Error('ECONNREFUSED initial handshake');
      }
      const listeners = new Map<string, Array<(arg?: unknown) => void>>();
      const record = {
        queries: [] as Array<{ sql: string; params: unknown[] }>,
        ended: false,
        destroyed: false,
        failNextTransientOnce: mockState.failNextOnce,
        throwOnEnd: mockState.throwOnEnd,
        listeners,
        emit: (event: string, arg?: unknown) => {
          for (const fn of listeners.get(event) ?? []) {
            fn(arg);
          }
        },
        handler: mockState.nextHandler,
      };
      mockState.failNextOnce = false;
      mockState.throwOnEnd = false;
      mockState.connections.push(record);
      return {
        on(event: string, listener: (arg?: unknown) => void) {
          const arr = listeners.get(event) ?? [];
          arr.push(listener);
          listeners.set(event, arr);
        },
        async query(sql: string, params: unknown[] = []) {
          record.queries.push({ sql, params });
          if (record.failNextTransientOnce) {
            record.failNextTransientOnce = false;
            const err = Object.assign(new Error('Connection lost: The server closed the connection.'), {
              code: 'PROTOCOL_CONNECTION_LOST',
              fatal: true,
            });
            throw err;
          }
          const rows = record.handler ? record.handler(sql, params) : [];
          return [rows, []];
        },
        async end() {
          record.ended = true;
          if (record.throwOnEnd) {
            throw new Error('socket already half-closed');
          }
        },
        destroy() {
          record.destroyed = true;
        },
      };
    }),
  },
}));

import { MySQL57GraphDriver } from '../src/driver/mysql57.js';
import { encodeVectorBlob } from '../src/driver/vector.js';

describe('MySQL57GraphDriver SQL, Concurrency Lock, Recovery & Parity', () => {
  beforeEach(() => {
    mockState.createCalls = 0;
    mockState.connections = [];
    mockState.nextHandler = undefined;
    mockState.failNextOnce = false;
    mockState.failConnectOnce = false;
    mockState.throwOnEnd = false;
  });

  it('deduplicates concurrent getConn() calls with an in-flight connection lock', async () => {
    mockState.nextHandler = () => [{ ok: 1 }];
    const driver = new MySQL57GraphDriver({ connectionString: 'mysql://u:p@localhost:3306/db' });

    const results = await Promise.all(Array.from({ length: 10 }, () => driver.ping()));
    expect(results.every(Boolean)).toBe(true);
    expect(mockState.createCalls).toBe(1);
    expect(mockState.connections[0]?.queries).toHaveLength(10);
    await driver.close();
  });

  it('recovers from transient PROTOCOL_CONNECTION_LOST errors by reconnecting once', async () => {
    mockState.failNextOnce = true;
    mockState.nextHandler = () => [{ ok: 1 }];
    const driver = new MySQL57GraphDriver({ connectionString: 'mysql://u:p@localhost:3306/db' });

    const ok = await driver.ping();
    expect(ok).toBe(true);
    expect(mockState.createCalls).toBe(2);
    expect(mockState.connections[0]?.ended).toBe(true);
  });

  it('falls back to CJK 2-gram escaped LIKE terms and skips mismatched-dim vectors', async () => {
    const dim4Blob = Buffer.from(encodeVectorBlob([1, 0, 0, 0])!);
    const dim2Blob = Buffer.from(encodeVectorBlob([1, 0])!);
    const nowStr = '2026-11-30 10:00:00.000';

    mockState.nextHandler = (sql) => {
      if (sql.includes('MATCH(n.name, n.summary)')) {
        throw new Error('ft_min_word_len fallback');
      }
      if (sql.includes('n.name LIKE ?')) {
        return [
          {
            uuid: 'node-zh-1',
            group_id: 'g1',
            name: '异步工作流引擎',
            labels_json: '["Entity"]',
            summary: '用于任务编排',
            attributes_json: '{}',
            created_at: nowStr,
          },
        ];
      }
      if (sql.includes('n.name_embedding IS NOT NULL')) {
        return [
          {
            uuid: 'node-match-2d',
            group_id: 'g1',
            name: 'Matched',
            labels_json: '["Entity"]',
            summary: '',
            attributes_json: '{}',
            name_embedding: dim2Blob,
            created_at: nowStr,
          },
          {
            uuid: 'node-mismatch-4d',
            group_id: 'g1',
            name: 'Mismatched',
            labels_json: '["Entity"]',
            summary: '',
            attributes_json: '{}',
            name_embedding: dim4Blob,
            created_at: nowStr,
          },
        ];
      }
      return [];
    };

    const driver = new MySQL57GraphDriver({ connectionString: 'mysql://u:p@localhost:3306/db' });
    const textHits = await driver.nodeFulltextSearch('异步工作流引擎', {}, ['g1'], 5);
    expect(textHits).toHaveLength(1);
    const likeQuery = mockState.connections[0]!.queries.find((q) => q.sql.includes('n.name LIKE ?'))!;
    expect(likeQuery.params.some((p) => typeof p === 'string' && p.includes('异步'))).toBe(true);
    expect(likeQuery.params.some((p) => typeof p === 'string' && p.includes('作流'))).toBe(true);

    const simHits = await driver.nodeSimilaritySearch([1, 0], {}, ['g1'], 10, 0.1);
    expect(simHits.map((n) => n.uuid)).toEqual(['node-match-2d']);
  });

  it('uses keyset (created_at, uuid) pagination, SQL attribute pushdown, bidirectional BFS, and COUNT(*) stats', async () => {
    const nowStr = '2026-11-30 10:00:00.000';
    mockState.nextHandler = (sql) => {
      if (sql.startsWith('SELECT created_at FROM entity_nodes WHERE uuid = ?')) {
        return [{ created_at: nowStr }];
      }
      if (sql.includes('attributes_json LIKE ?')) {
        return [
          {
            uuid: 'svc-auth-1',
            group_id: 'g1',
            name: 'AuthService',
            labels_json: '["Entity","Service"]',
            summary: 'Handles gateway auth',
            attributes_json: '{"service_key%1":"auth","tier":"core"}',
            created_at: nowStr,
          },
          {
            uuid: 'svc-mismatch-2',
            group_id: 'g1',
            name: 'FalsePositive',
            labels_json: '["Entity","Service"]',
            summary: '',
            attributes_json: '{"service_key%1":"other"}',
            created_at: nowStr,
          },
        ];
      }
      if (sql.includes('FROM entity_edges e') && sql.includes('e.source_node_uuid IN')) {
        return [
          {
            uuid: 'edge-bfs-1',
            group_id: 'g1',
            source_node_uuid: 'origin-1',
            target_node_uuid: 'svc-auth-1',
            name: 'CALLS',
            fact: 'origin-1 calls svc-auth-1',
            episodes_json: '[]',
            attributes_json: '{}',
            created_at: nowStr,
            valid_at: nowStr,
            invalid_at: null,
            expired_at: null,
            reference_time: nowStr,
          },
        ];
      }
      if (sql.includes('FROM entity_nodes') && sql.includes('uuid IN')) {
        return [
          {
            uuid: 'origin-1',
            group_id: 'g1',
            name: 'OriginService',
            labels_json: '["Entity","Service"]',
            summary: '',
            attributes_json: '{}',
            created_at: nowStr,
          },
          {
            uuid: 'svc-auth-1',
            group_id: 'g1',
            name: 'AuthService',
            labels_json: '["Entity","Service"]',
            summary: '',
            attributes_json: '{}',
            created_at: nowStr,
          },
        ];
      }
      if (sql.includes('SELECT COUNT(*) AS cnt FROM')) {
        return [{ cnt: 999 }];
      }
      if (sql.includes('FROM agent_skills') && sql.includes('SUM(')) {
        return [{ total_skills: 350, active_skills: 300 }];
      }
      if (sql.includes('FROM user_profiles')) return [{ cnt: 12 }];
      if (sql.includes('FROM session_digests')) return [{ cnt: 45 }];
      if (sql.includes('FROM pitfall_records')) return [{ active_pitfalls: 22, critical_pitfalls: 4 }];
      if (sql.includes('FROM design_blueprints')) return [{ active_blueprints: 18 }];
      return [];
    };

    const driver = new MySQL57GraphDriver({ connectionString: 'mysql://u:p@localhost:3306/db' });
    await driver.getEntityNodesByGroupIds(['g1'], 20, 'cursor-uuid-1');
    const attrHits = await driver.getEntityNodesByAttributeValues(
      'g1',
      { 'service_key%1': 'auth' },
      ['Service'],
      10,
    );
    await driver.nodeBfsSearch(['origin-1'], {}, 1, ['g1'], 10);
    const edgeBfsHits = await driver.edgeBfsSearch(['origin-1'], 2, { node_labels: ['Service'] }, ['g1'], 10);
    const snap = await driver.getGraphSnapshot(['g1'], 10);
    const stats = await driver.getLearningStats(['g1']);

    const queries = mockState.connections[0]!.queries;
    const cursorQuery = queries.find((q) =>
      q.sql.includes('(created_at < ? OR (created_at = ? AND uuid < ?))'),
    )!;
    expect(cursorQuery).toBeTruthy();
    expect(cursorQuery.params.slice(1, 4)).toEqual([nowStr, nowStr, 'cursor-uuid-1']);

    const attrQuery = queries.find(
      (q) => q.sql.includes('attributes_json LIKE ?') && q.sql.includes('LIMIT ?'),
    )!;
    expect(attrQuery).toBeTruthy();
    expect(attrHits.map((n) => n.uuid)).toEqual(['svc-auth-1']);
    expect(
      attrQuery.params.some(
        (p) => typeof p === 'string' && p.includes('%"service\\_key\\%1":"auth"%'),
      ),
    ).toBe(true);
    expect(attrQuery.params.some((p) => typeof p === 'string' && p.includes('%"Service"%'))).toBe(true);

    expect(
      queries.some((q) => q.sql.includes('(source_node_uuid IN (?) OR target_node_uuid IN (?))')),
    ).toBe(true);
    expect(
      queries.some((q) => q.sql.includes('(e.source_node_uuid IN (?) OR e.target_node_uuid IN (?))')),
    ).toBe(true);
    const epMentionsQuery = queries.find((q) =>
      q.sql.includes('SELECT target_node_uuid FROM episodic_edges'),
    )!;
    expect(epMentionsQuery.sql).toContain('group_id IN (?)');
    expect(epMentionsQuery.params).toContain('g1');
    expect(edgeBfsHits.map((e) => e.uuid)).toEqual(['edge-bfs-1']);

    expect(snap.counts.entities).toBe(999);
    expect(stats.total_skills).toBe(350);
    expect(stats.critical_pitfalls).toBe(4);
  });

  it('clears failed connPromise on connect error, detaches conn on error/end, and falls back to destroy() when end() throws', async () => {
    mockState.failConnectOnce = true;
    mockState.nextHandler = () => [{ ok: 1 }];
    const driver = new MySQL57GraphDriver({ connectionString: 'mysql://u:p@localhost:3306/db' });

    await expect(driver.ping()).rejects.toThrow('ECONNREFUSED');
    // Subsequent call clears prior rejected connPromise and succeeds on fresh connect
    expect(await driver.ping()).toBe(true);
    expect(mockState.createCalls).toBe(2);

    // Emit 'error' on active connection -> clears active conn so next ping reconnects cleanly
    mockState.connections[0]!.emit('error', new Error('unexpected socket reset'));
    expect(await driver.ping()).toBe(true);
    expect(mockState.createCalls).toBe(3);

    // Emit 'end' on new active connection -> clears active conn too
    mockState.connections[1]!.emit('end');
    expect(await driver.ping()).toBe(true);
    expect(mockState.createCalls).toBe(4);

    // When end() throws during close(), closeRawConn invokes destroy() fallback
    const failingCloseDriver = new MySQL57GraphDriver({ connectionString: 'mysql://u:p@localhost:3306/db' });
    mockState.throwOnEnd = true;
    await failingCloseDriver.ping();
    await failingCloseDriver.close();
    const lastConn = mockState.connections[mockState.connections.length - 1]!;
    expect(lastConn.ended).toBe(true);
    expect(lastConn.destroyed).toBe(true);
  });

  it('repairs saga head/tail pointers idempotently and backfills only resolvedGroupSet snapshot endpoints', async () => {
    const nowStr = '2026-11-30 10:00:00.000';
    mockState.nextHandler = (sql, params) => {
      if (sql.startsWith('SELECT source_node_uuid FROM next_episode_edges')) {
        return [{ source_node_uuid: 'ep-prev' }];
      }
      if (sql.startsWith('SELECT target_node_uuid FROM next_episode_edges')) {
        return [{ target_node_uuid: 'ep-next' }];
      }
      if (sql.includes('FROM saga_nodes WHERE group_id = ? AND (first_episode_uuid = ? OR last_episode_uuid = ?)')) {
        return [{ uuid: 'saga-1', first_episode_uuid: 'ep-target', last_episode_uuid: 'ep-target' }];
      }
      // Snapshot queries
      if (sql.includes('FROM entity_nodes WHERE group_id IN') && !sql.includes('COUNT(*)')) {
        return [
          {
            uuid: 'n-existing',
            group_id: 'g1',
            name: 'ExistingNode',
            labels_json: '["Entity"]',
            summary: '',
            attributes_json: '{}',
            created_at: nowStr,
          },
        ];
      }
      if (sql.includes('FROM entity_edges WHERE group_id IN') && !sql.includes('COUNT(*)')) {
        return [
          {
            uuid: 'e-1',
            group_id: 'g1',
            source_node_uuid: 'n-existing',
            target_node_uuid: 'n-missing-g1',
            name: 'LINKS',
            fact: 'Links missing endpoint',
            episodes_json: '[]',
            attributes_json: '{}',
            created_at: nowStr,
            valid_at: nowStr,
            invalid_at: null,
            expired_at: null,
            reference_time: nowStr,
          },
        ];
      }
      if (sql.includes('FROM entity_nodes') && sql.includes('WHERE uuid IN')) {
        expect(params).toEqual(['n-missing-g1']);
        return [
          {
            uuid: 'n-missing-g1',
            group_id: 'g1',
            name: 'BackfilledEndpoint',
            labels_json: '["Entity"]',
            summary: '',
            attributes_json: '{}',
            created_at: nowStr,
          },
          {
            uuid: 'n-alien-leak',
            group_id: 'g-other',
            name: 'AlienLeak',
            labels_json: '["Entity"]',
            summary: '',
            attributes_json: '{}',
            created_at: nowStr,
          },
        ];
      }
      if (sql.includes('SELECT COUNT(*) AS cnt FROM')) {
        return [{ cnt: 2 }];
      }
      return [];
    };

    const driver = new MySQL57GraphDriver({ connectionString: 'mysql://u:p@localhost:3306/db' });
    await driver.repairSagaOnEpisodeRemoval('ep-target', 'g1');
    const snap = await driver.getGraphSnapshot(['g1'], 10);

    const queries = mockState.connections[0]!.queries;
    const stitchInsert = queries.find((q) =>
      q.sql.includes('INSERT INTO next_episode_edges') && q.sql.includes('ON DUPLICATE KEY UPDATE'),
    );
    expect(stitchInsert).toBeTruthy();
    expect(stitchInsert!.params.slice(1, 4)).toEqual(['g1', 'ep-prev', 'ep-next']);

    const sagaUpdate = queries.find((q) =>
      q.sql.includes('UPDATE saga_nodes SET first_episode_uuid = ?, last_episode_uuid = ?'),
    );
    expect(sagaUpdate).toBeTruthy();
    expect(sagaUpdate!.params).toEqual(['ep-next', 'ep-prev', 'saga-1']);

    // Snapshot backfill keeps only resolvedGroupSet ('g1') and drops foreign-group rows
    expect(snap.nodes.map((n) => n.uuid)).toEqual(['n-existing', 'n-missing-g1']);
  });

  it('scans all 6 tables with non-empty SQL prefilters, updates target embeddings, and resolves learning records with isolation', async () => {
    const nowStr = '2026-11-30 10:00:00.000';
    mockState.nextHandler = (sql, params) => {
      if (sql.includes('SHOW TABLES LIKE')) return [{ t: 'ok' }];
      if (sql.includes('SUM(CASE WHEN')) {
        return [{ missing_cnt: 1, mismatch_cnt: 1 }];
      }
      if (sql.includes('ORDER BY created_at DESC LIMIT ?')) {
        if (sql.includes('FROM entity_nodes')) {
          return [{ uuid: 'ent-1', group_id: 'g1', name: 'Ent1', embedding_dim: 0 }];
        }
        if (sql.includes('FROM entity_edges')) {
          return [{ uuid: 'edge-1', group_id: 'g1', fact: 'Fact1', embedding_dim: 8 }];
        }
        if (sql.includes('FROM community_nodes')) {
          return [{ uuid: 'comm-1', group_id: 'g1', name: 'Comm1', embedding_dim: 0 }];
        }
        if (sql.includes('FROM agent_skills')) {
          return [
            {
              uuid: 'sk-1',
              group_id: 'g1',
              slug: 'my-skill',
              name: 'My Skill',
              description: 'Desc',
              content: 'Body',
              tags_json: '[]',
              triggers_json: '[]',
              embedding_dim: 0,
              created_at: nowStr,
              updated_at: nowStr,
            },
          ];
        }
        if (sql.includes('FROM pitfall_records')) {
          return [
            {
              uuid: 'pf-1',
              group_id: 'g1',
              slug: 'pit-1',
              title: 'Pit1',
              symptom: 'Sym',
              root_cause: 'Cause',
              tags_json: '[]',
              embedding_dim: 0,
              created_at: nowStr,
              updated_at: nowStr,
            },
          ];
        }
        if (sql.includes('FROM design_blueprints')) {
          return [
            {
              uuid: 'bp-1',
              group_id: 'g1',
              slug: 'bp-1',
              title: 'BP1',
              context: 'Ctx',
              decision: 'Dec',
              tags_json: '[]',
              embedding_dim: 0,
              created_at: nowStr,
              updated_at: nowStr,
            },
          ];
        }
      }
      if (sql.startsWith('SELECT uuid, group_id FROM agent_skills WHERE uuid = ?')) {
        return [{ uuid: 'sk-uuid-1', group_id: 'g1' }];
      }
      if (sql.startsWith('SELECT uuid, group_id FROM agent_skills WHERE slug = ? AND group_id = ?')) {
        expect(params).toEqual(['my-skill', 'g1']);
        return [{ uuid: 'sk-uuid-1', group_id: 'g1' }];
      }
      if (sql.startsWith('SELECT uuid, group_id FROM pitfall_records WHERE slug = ? ORDER BY')) {
        expect(params[0]).toBe('ambiguous-slug');
        return [
          { uuid: 'pf-a', group_id: 'g1' },
          { uuid: 'pf-b', group_id: 'g2' },
        ];
      }
      return [];
    };

    const driver = new MySQL57GraphDriver({ connectionString: 'mysql://u:p@localhost:3306/db' });
    const scan = await driver.scanVectorsNeedingRefresh(4, ['g1'], 20);
    expect(scan.missing_count).toBe(6);
    expect(scan.mismatched_count).toBe(6);
    expect(scan.candidates.map((c) => c.kind)).toEqual([
      'entity',
      'edge',
      'community',
      'skill',
      'pitfall',
      'blueprint',
    ]);

    const queries = mockState.connections[0]!.queries;
    expect(queries.some((q) => q.sql.includes("TRIM(name) <> ''"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("TRIM(fact) <> ''"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("(TRIM(slug) <> '' OR TRIM(title) <> '')"))).toBe(true);

    await driver.updateTargetEmbedding('skill', 'sk-1', [1, 0, 0, 0]);
    const updQuery = queries.find((q) => q.sql.startsWith('UPDATE agent_skills SET embedding = ?'));
    expect(updQuery).toBeTruthy();
    expect(updQuery!.params[1]).toBe(4);
    expect(updQuery!.params[3]).toBe('sk-1');

    // Non-learning entity update omits updated_at column cleanly
    await driver.updateTargetEmbedding('entity', 'ent-1', [1, 0, 0, 0]);
    const entUpd = queries.find((q) => q.sql.startsWith('UPDATE entity_nodes SET name_embedding = ?'));
    expect(entUpd).toBeTruthy();
    expect(entUpd!.sql).not.toContain('updated_at');
    expect(entUpd!.params[1]).toBe(4);
    expect(entUpd!.params[2]).toBe('ent-1');

    // nodeBfsSearch with post-filter disables discovered < limit * 3 early stop cleanly
    await driver.nodeBfsSearch(['origin-1'], { node_labels: ['Service'] }, 2, ['g1'], 1);

    // Cross-group UUID isolation returns null; slug gets normalized
    expect(
      await driver.resolveLearningRecordUuid('skill', { uuid: 'sk-uuid-1', groupId: 'wrong-g' }),
    ).toBeNull();
    expect(
      await driver.resolveLearningRecordUuid('skill', { groupId: 'g1', identifier: 'My Skill' }),
    ).toEqual({ uuid: 'sk-uuid-1', group_id: 'g1' });
    await expect(
      driver.resolveLearningRecordUuid('pitfall', { identifier: 'Ambiguous Slug' }),
    ).rejects.toThrow(/disambiguate/);
  });
});
