import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  createCalls: 0,
  connections: [] as Array<{
    queries: Array<{ sql: string; params: unknown[] }>;
    ended: boolean;
    destroyed: boolean;
    failNextTransientOnce?: boolean;
    failBeginOnce?: boolean;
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
        failBeginOnce: false,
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
        async beginTransaction() {
          if (record.failBeginOnce) {
            record.failBeginOnce = false;
            throw new Error('simulated beginTransaction disconnect');
          }
          record.queries.push({ sql: 'START TRANSACTION', params: [] });
        },
        async commit() {
          record.queries.push({ sql: 'COMMIT', params: [] });
        },
        async rollback() {
          record.queries.push({ sql: 'ROLLBACK', params: [] });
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

  it('locks exact group counts and rolls back when a learning table fails during removal', async () => {
    const counts = { graph: 1, skills: 1, jobs: 0, active_jobs: 0, profiles: 0,
      sessions: 0, pitfalls: 0, blueprints: 0, ontologies: 0 };
    mockState.nextHandler = sql => {
      if (sql.includes('COUNT(*)')) return [counts];
      if (sql.startsWith('DELETE FROM agent_skills')) throw new Error('write failed');
      return [];
    };
    const driver = new MySQL57GraphDriver({ host: 'db.test' });
    await expect(driver.removeGroup('demo', counts)).rejects.toThrow('write failed');
    const queries = mockState.connections[0]!.queries;
    expect(queries.find(q => q.sql.includes('COUNT(*)'))?.sql).toContain('FOR UPDATE');
    const deletes = queries.filter(q => q.sql.startsWith('DELETE'));
    expect(deletes.some(q => q.sql.includes('entity_nodes'))).toBe(true);
    for (const q of deletes) {
      expect(q.sql).toContain('BINARY group_id = BINARY ?');
      expect(q.params).toEqual(['demo', 'demo']);
    }
    expect(queries.at(-1)?.sql).toBe('ROLLBACK');
    expect(queries.some(q => q.sql === 'COMMIT')).toBe(false);
    await driver.close();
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
      if (sql.includes('AS entities') && sql.includes('AS invalidated_edges')) {
        return [
          {
            entities: 999,
            edges: 999,
            invalidated_edges: 0,
            episodes: 10,
            communities: 0,
            sagas: 0,
          },
        ];
      }
      if (sql.includes('AS total_skills') && sql.includes('AS active_blueprints')) {
        return [
          {
            total_skills: 350,
            active_skills: 300,
            profile_traits: 12,
            session_digests: 45,
            active_pitfalls: 22,
            critical_pitfalls: 4,
            active_blueprints: 18,
          },
        ];
      }
      if (sql.includes('SELECT COUNT(*) AS cnt FROM')) {
        return [{ cnt: 999 }];
      }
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
      if (sql.includes('AS entities') && sql.includes('AS invalidated_edges')) {
        return [{ entities: 2, edges: 2, invalidated_edges: 0, episodes: 1, communities: 0, sagas: 0 }];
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

  it('supports paginated episodes, manual entity update, and same-group entity merge with edge dedup & INSERT IGNORE', async () => {
    const nowStr = '2026-11-30 12:00:00.000';
    mockState.nextHandler = (sql, params) => {
      if (sql.includes('SELECT COUNT(*) AS cnt FROM episodic_nodes')) {
        return [{ cnt: 7 }];
      }
      if (sql.includes('FROM episodic_nodes WHERE group_id IN')) {
        return [
          {
            uuid: 'ep-3',
            group_id: 'g1',
            name: 'Episode 3',
            labels_json: '[]',
            source: 'text',
            source_description: 'desc',
            content: 'body 3',
            valid_at: nowStr,
            created_at: nowStr,
            entity_edges_json: '[]',
            episode_metadata_json: '{}',
          },
        ];
      }
      if (sql.includes('FROM entity_nodes WHERE uuid = ?')) {
        const uuid = String(params[0]);
        if (uuid === 'src-node') {
          return [
            {
              uuid: 'src-node',
              group_id: 'g1',
              name: 'Zeus Alias',
              labels_json: '["Entity","Deity"]',
              summary: 'Alias summary',
              attributes_json: '{"alias":"Jupiter","rank":1}',
              created_at: nowStr,
            },
          ];
        }
        if (uuid === 'tgt-node') {
          return [
            {
              uuid: 'tgt-node',
              group_id: 'g1',
              name: 'Zeus',
              labels_json: '["Entity","Olympian"]',
              summary: 'Primary summary',
              attributes_json: '{"rank":2}',
              created_at: nowStr,
            },
          ];
        }
        if (uuid === 'foreign-node') {
          return [
            {
              uuid: 'foreign-node',
              group_id: 'g2',
              name: 'Odin',
              labels_json: '["Entity"]',
              summary: '',
              attributes_json: '{}',
              created_at: nowStr,
            },
          ];
        }
      }
      if (sql.includes('FROM entity_edges WHERE source_node_uuid = ? OR target_node_uuid = ?')) {
        const nodeId = String(params[0]);
        if (nodeId === 'src-node') {
          return [
            // Self-loop once src -> tgt
            {
              uuid: 'edge-self',
              group_id: 'g1',
              source_node_uuid: 'src-node',
              target_node_uuid: 'tgt-node',
              name: 'SAME_AS',
              fact: 'Alias same as Zeus',
              episodes_json: '["ep-1"]',
              attributes_json: '{}',
              created_at: nowStr,
              valid_at: nowStr,
              invalid_at: null,
              expired_at: null,
              reference_time: nowStr,
            },
            // Duplicate edge with target's existing edge to olympus-node
            {
              uuid: 'edge-dup',
              group_id: 'g1',
              source_node_uuid: 'src-node',
              target_node_uuid: 'olympus-node',
              name: 'RULES',
              fact: 'Rules Olympus',
              episodes_json: '["ep-2"]',
              attributes_json: '{}',
              created_at: nowStr,
              valid_at: nowStr,
              invalid_at: null,
              expired_at: null,
              reference_time: nowStr,
            },
            // Unique edge moved cleanly to tgt-node
            {
              uuid: 'edge-move',
              group_id: 'g1',
              source_node_uuid: 'src-node',
              target_node_uuid: 'hera-node',
              name: 'MARRIED_TO',
              fact: 'Married to Hera',
              episodes_json: '["ep-3"]',
              attributes_json: '{}',
              created_at: nowStr,
              valid_at: nowStr,
              invalid_at: null,
              expired_at: null,
              reference_time: nowStr,
            },
          ];
        }
        if (nodeId === 'tgt-node') {
          return [
            {
              uuid: 'edge-existing',
              group_id: 'g1',
              source_node_uuid: 'tgt-node',
              target_node_uuid: 'olympus-node',
              name: 'RULES',
              fact: 'Rules Olympus',
              episodes_json: '["ep-1"]',
              attributes_json: '{}',
              created_at: nowStr,
              valid_at: nowStr,
              invalid_at: null,
              expired_at: null,
              reference_time: nowStr,
            },
          ];
        }
      }
      if (sql.startsWith('SELECT group_id, source_node_uuid, created_at FROM episodic_edges')) {
        return [{ group_id: 'g1', source_node_uuid: 'ep-9', created_at: nowStr }];
      }
      if (sql.startsWith('SELECT source_node_uuid FROM episodic_edges')) {
        return [];
      }
      if (sql.includes('FROM episodic_nodes WHERE uuid IN')) {
        return [
          {
            uuid: 'ep-1',
            group_id: 'g1',
            name: 'Episode 1',
            labels_json: '[]',
            source: 'text',
            source_description: 'desc',
            content: 'body 1',
            valid_at: nowStr,
            created_at: nowStr,
            entity_edges_json: '["edge-self","edge-dup","edge-move"]',
            episode_metadata_json: '{}',
          },
        ];
      }
      if (sql.startsWith('SELECT group_id, source_node_uuid, created_at FROM community_edges')) {
        return [{ group_id: 'g1', source_node_uuid: 'comm-1', created_at: nowStr }];
      }
      if (sql.startsWith('SELECT source_node_uuid FROM community_edges')) {
        return [];
      }
      return [];
    };

    const driver = new MySQL57GraphDriver({ connectionString: 'mysql://u:p@localhost:3306/db' });
    const eps = await driver.getEpisodicNodesByGroupIds(['g1'], 2, null, 4);
    expect(eps).toHaveLength(1);
    expect(await driver.countEpisodicNodes(['g1'])).toBe(7);

    // Update without embedding leaves name_embedding untouched; update with embedding writes blob + dim
    const updatedMeta = await driver.updateEntityNode('tgt-node', {
      summary: 'Updated Zeus summary',
      labels: ['God'],
    });
    expect(updatedMeta?.labels).toEqual(['Entity', 'God']);
    await driver.updateEntityNode('tgt-node', {
      name: 'Zeus Supreme',
      name_embedding: [0.5, 0.5, 0.5, 0.5],
    });

    // Cross-group merge must reject
    await expect(driver.mergeEntityNodes('src-node', 'foreign-node')).rejects.toThrow(
      /across groups/,
    );

    const mergeRes = await driver.mergeEntityNodes('src-node', 'tgt-node', { mergeSummary: true });
    expect(mergeRes).toEqual({
      removed_uuid: 'src-node',
      target_uuid: 'tgt-node',
      group_id: 'g1',
      moved_edges: 1,
      deduplicated_edges: 1,
      dropped_self_loops: 1,
      moved_mentions: 1,
      moved_communities: 1,
    });

    const queries = mockState.connections[0]!.queries;
    const epPageQuery = queries.find((q) =>
      q.sql.includes('FROM episodic_nodes WHERE group_id IN (?) ORDER BY created_at DESC, uuid DESC LIMIT ? OFFSET ?'),
    );
    expect(epPageQuery?.params).toEqual(['g1', 2, 4]);

    const metaUpd = queries.find(
      (q) => q.sql.startsWith('UPDATE entity_nodes SET name = ?, labels_json = ?, summary = ?, attributes_json = ? WHERE uuid = ?'),
    );
    expect(metaUpd).toBeTruthy();
    const embedUpd = queries.find(
      (q) => q.sql.includes('name_embedding = ?, embedding_dim = ? WHERE uuid = ?'),
    );
    expect(embedUpd).toBeTruthy();

    expect(queries.some((q) => q.sql === 'START TRANSACTION')).toBe(true);
    expect(queries.some((q) => q.sql === 'COMMIT')).toBe(true);
    expect(
      queries.some(
        (q) => q.sql === 'DELETE FROM entity_edges WHERE uuid = ?' && q.params[0] === 'edge-self',
      ),
    ).toBe(true);
    expect(
      queries.some(
        (q) =>
          q.sql === 'UPDATE entity_edges SET episodes_json = ?, attributes_json = ?, valid_at = ? WHERE uuid = ?' &&
          q.params[3] === 'edge-existing' &&
          String(q.params[0]).includes('ep-2'),
      ),
    ).toBe(true);
    expect(
      queries.some(
        (q) =>
          q.sql === 'UPDATE episodic_nodes SET entity_edges_json = ? WHERE uuid = ?' &&
          q.params[1] === 'ep-1' &&
          !String(q.params[0]).includes('edge-self') &&
          String(q.params[0]).includes('edge-existing'),
      ),
    ).toBe(true);
    expect(
      queries.some(
        (q) =>
          q.sql === 'UPDATE entity_edges SET source_node_uuid = ?, target_node_uuid = ? WHERE uuid = ?' &&
          q.params[0] === 'tgt-node' &&
          q.params[2] === 'edge-move',
      ),
    ).toBe(true);
    expect(queries.some((q) => q.sql.includes('WHERE group_id = ? AND target_node_uuid = ?'))).toBe(
      true,
    );
    expect(queries.some((q) => q.sql.includes('INSERT IGNORE INTO episodic_edges'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('INSERT IGNORE INTO community_edges'))).toBe(true);
    expect(
      queries.some(
        (q) => q.sql === 'DELETE FROM entity_nodes WHERE uuid = ?' && q.params[0] === 'src-node',
      ),
    ).toBe(true);
  });

  it('generates MySQL 5.7-safe SQL for skill pagination, snapshot restore, feedback-boosted search, selective cleanup, and memory health audit', async () => {
    const nowStr = '2026-11-30 12:00:00.000';
    const oldStr = '2025-01-01 00:00:00.000';
    mockState.nextHandler = (sql) => {
      if (sql.includes('SHOW TABLES LIKE')) return [{ t: 'ok' }];
      if (sql.includes('SELECT COUNT(*) AS cnt FROM agent_skills') && !sql.includes('GREATEST') && !sql.includes('failure_count >= 2')) {
        return [{ cnt: 12 }];
      }
      if (sql.includes('FROM agent_skills') && sql.includes('LIMIT ? OFFSET ?')) {
        return [
          {
            uuid: 'sk-p1',
            group_id: 'g1',
            slug: 'skill-page-1',
            name: 'Skill Page 1',
            description: 'Desc',
            triggers_json: '[]',
            tags_json: '["步骤记录"]',
            content: 'Body',
            version: 1,
            changelog: '',
            history_json: '[]',
            status: 'active',
            use_count: 2,
            success_count: 2,
            failure_count: 0,
            last_used_at: nowStr,
            created_at: nowStr,
            updated_at: nowStr,
          },
        ];
      }
      if (sql.includes('FROM agent_skills') && sql.includes('LIMIT 500')) {
        return [
          {
            uuid: 'sk-bad',
            group_id: 'g1',
            slug: 'deploy-bad',
            name: 'Deploy Pipeline Checklist',
            description: 'Deploy pipeline steps',
            triggers_json: '["deploy"]',
            tags_json: '["步骤记录"]',
            content: 'Deploy pipeline steps',
            version: 1,
            changelog: '',
            history_json: '[]',
            status: 'active',
            use_count: 5,
            success_count: 0,
            failure_count: 5,
            last_used_at: nowStr,
            created_at: nowStr,
            updated_at: nowStr,
          },
          {
            uuid: 'sk-good',
            group_id: 'g1',
            slug: 'deploy-good',
            name: 'Deploy Pipeline Checklist',
            description: 'Deploy pipeline steps',
            triggers_json: '["deploy"]',
            tags_json: '["步骤记录"]',
            content: 'Deploy pipeline steps',
            version: 2,
            changelog: '',
            history_json: '[]',
            status: 'active',
            use_count: 6,
            success_count: 6,
            failure_count: 0,
            last_used_at: nowStr,
            created_at: nowStr,
            updated_at: nowStr,
          },
        ];
      }
      if (sql.includes("AND status <> 'deprecated'")) {
        return [{ uuid: 'sk-bad' }];
      }
      if (sql.includes('FROM entity_nodes WHERE uuid IN') && !sql.startsWith('SELECT uuid, group_id FROM')) {
        return [
          {
            uuid: 'orphan-1',
            group_id: 'g1',
            name: 'LonelyNode',
            labels_json: '["Entity"]',
            summary: '',
            attributes_json: '{}',
            created_at: oldStr,
          },
          {
            uuid: 'connected-x',
            group_id: 'g1',
            name: 'ConnectedNode',
            labels_json: '["Entity"]',
            summary: '',
            attributes_json: '{}',
            created_at: nowStr,
          },
        ];
      }
      if (sql.includes('FROM entity_edges WHERE uuid IN') && !sql.startsWith('SELECT uuid, group_id FROM')) {
        return [
          {
            uuid: 'inv-e1',
            group_id: 'g1',
            source_node_uuid: 'n1',
            target_node_uuid: 'n2',
            name: 'REPLACED',
            fact: 'Old fact',
            episodes_json: '[]',
            attributes_json: '{}',
            created_at: oldStr,
            valid_at: oldStr,
            invalid_at: nowStr,
            expired_at: nowStr,
            reference_time: oldStr,
          },
          {
            uuid: 'active-x',
            group_id: 'g1',
            source_node_uuid: 'n1',
            target_node_uuid: 'n2',
            name: 'ACTIVE',
            fact: 'Live fact',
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
      if (sql.includes('SELECT n.uuid') && sql.includes('FROM entity_nodes n') && sql.includes('WHERE n.uuid IN')) {
        return [{ uuid: 'orphan-1' }];
      }
      if (sql.includes('SELECT uuid, group_id FROM entity_nodes WHERE uuid IN')) {
        return [{ uuid: 'conflict-u1', group_id: 'other-group' }];
      }
      if (sql.includes('NOT EXISTS (SELECT 1 FROM entity_edges e1') && sql.includes('SELECT COUNT(*)')) {
        return [{ cnt: 1 }];
      }
      if (sql.includes('NOT EXISTS (SELECT 1 FROM entity_edges e1')) {
        return [{ uuid: 'orphan-1', group_id: 'g1', name: 'LonelyNode', created_at: oldStr }];
      }
      if (sql.includes('invalid_at IS NOT NULL OR expired_at IS NOT NULL') && sql.includes('SELECT COUNT(*)')) {
        return [{ cnt: 1 }];
      }
      if (sql.includes('invalid_at IS NOT NULL OR expired_at IS NOT NULL')) {
        return [
          {
            uuid: 'inv-e1',
            group_id: 'g1',
            name: 'REPLACED',
            fact: 'Old fact',
            invalid_at: nowStr,
            expired_at: nowStr,
          },
        ];
      }
      if (sql.includes('failure_count >= 2') && sql.includes('SELECT COUNT(*)')) {
        return [{ cnt: 1 }];
      }
      if (sql.includes('failure_count >= 2')) {
        return [
          {
            uuid: 'sk-bad',
            group_id: 'g1',
            slug: 'deploy-bad',
            name: 'Deploy Bad',
            version: 1,
            use_count: 4,
            success_count: 1,
            failure_count: 3,
            updated_at: nowStr,
          },
        ];
      }
      if (sql.includes('GREATEST(COALESCE(last_used_at, updated_at), updated_at) < ?') && sql.includes('SELECT COUNT(*)')) {
        return [{ cnt: 1 }];
      }
      if (sql.includes('GREATEST(COALESCE(last_used_at, updated_at), updated_at) < ?')) {
        return [
          {
            uuid: 'sk-stale',
            group_id: 'g1',
            slug: 'old-skill',
            name: 'Old Skill',
            version: 1,
            use_count: 0,
            last_used_at: null,
            updated_at: oldStr,
          },
        ];
      }
      return [];
    };

    const driver = new MySQL57GraphDriver({ connectionString: 'mysql://u:p@localhost:3306/db' });
    const page = await driver.listSkills(['g1'], 'active', 5, 10);
    expect(page).toHaveLength(1);
    expect(await driver.countSkills(['g1'], 'active')).toBe(12);

    await driver.restoreSkillSnapshot({
      uuid: 'sk-restored',
      group_id: 'g1',
      slug: 'restored-slug',
      name: 'Restored Skill',
      description: 'Restored',
      triggers: ['restore'],
      tags: ['步骤记录'],
      content: 'v2 body',
      version: 2,
      changelog: 'v2',
      history: [{ version: 1, content: 'v1 body', changelog: 'init', updated_at: oldStr }],
      status: 'active',
      use_count: 3,
      success_count: 3,
      failure_count: 0,
      last_used_at: new Date(),
      embedding: null,
      created_at: new Date(),
      updated_at: new Date(),
    });
    await driver.restorePitfallSnapshot({
      uuid: 'pf-restored',
      group_id: 'g1',
      slug: 'restored-pit',
      title: 'Restored Pitfall',
      severity: 'high',
      status: 'active',
      symptom: 'S',
      root_cause: 'R',
      anti_pattern: 'A',
      correct_pattern: 'C',
      verify_command: '',
      tags: ['故障排查'],
      hit_count: 5,
      embedding: null,
      created_at: new Date(),
      updated_at: new Date(),
    });
    await driver.restoreDesignBlueprintSnapshot({
      uuid: 'bp-restored',
      group_id: 'g1',
      slug: 'restored-bp',
      title: 'Restored Blueprint',
      status: 'active',
      superseded_by: '',
      context: 'C',
      options_considered: 'Opt A',
      decision: 'D',
      guardrails: 'G',
      tags: ['程序架构'],
      version: 4,
      embedding: null,
      created_at: new Date(),
      updated_at: new Date(),
    });
    await driver.restoreUserProfileSnapshot({
      uuid: 'up-restored',
      group_id: 'g1',
      category: 'preference',
      trait_key: 'lang',
      trait_value: 'zh-CN',
      confidence: 95,
      evidence_count: 7,
      source_note: 'import',
      created_at: new Date(),
      updated_at: new Date(),
    });
    await driver.restoreSessionDigestSnapshot({
      uuid: 'sd-restored',
      group_id: 'g1',
      session_id: 'sess-1',
      title: 'Restored Session',
      summary: 'Summary',
      transcript_excerpt: '',
      key_decisions: [],
      skills_used: [],
      created_at: new Date(),
      updated_at: new Date(),
    });

    const ranked = await driver.searchSkillsPaged('Deploy Pipeline', {
      groupIds: ['g1'],
      limit: 1,
      offset: 0,
    });
    expect(ranked.total).toBe(2);
    expect(ranked.hits[0]?.skill.slug).toBe('deploy-good');

    expect(await driver.deprecateSkillsByUuids(['sk-bad'])).toBe(1);
    expect(await driver.deleteOrphanEntityNodesByUuids(['orphan-1', 'connected-x'], ['g1'])).toEqual({
      deletedCount: 1,
      forbiddenGroup: false,
    });
    expect(await driver.deleteInvalidatedEntityEdgesByUuids(['inv-e1', 'active-x'], ['g1'])).toEqual({
      deletedCount: 1,
      forbiddenGroup: false,
    });
    const conflicts = await driver.findCrossGroupUuidConflicts([
      { table: 'entity_nodes', items: [{ uuid: 'conflict-u1', group_id: 'g1' }] },
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toEqual({ table: 'entity_nodes', uuid: 'conflict-u1' });
    await driver.clearGroupLearningAndOntology(['g1']);

    const health = await driver.getMemoryHealthReport(['g1'], 60);
    expect(health.stale_days).toBe(60);
    expect(health.counts).toEqual({
      orphan_nodes: 1,
      invalidated_edges: 1,
      low_success_skills: 1,
      stale_skills: 1,
    });
    expect(health.orphan_nodes[0]?.uuid).toBe('orphan-1');
    expect(health.invalidated_edges[0]?.uuid).toBe('inv-e1');
    expect(health.invalidated_edges[0]?.expired_at).toBeTruthy();
    expect(health.low_success_skills[0]?.slug).toBe('deploy-bad');
    expect(health.stale_skills[0]?.slug).toBe('old-skill');

    const queries = mockState.connections[0]!.queries;
    // Assert zero MySQL 8-only CTE or window syntax across all generated queries
    for (const q of queries) {
      expect(q.sql).not.toMatch(/\bWITH\s+RECURSIVE\b/i);
      expect(q.sql).not.toMatch(/\bOVER\s*\(/i);
    }
    expect(
      queries.some((q) => q.sql.includes('INSERT INTO agent_skills') && q.sql.includes('ON DUPLICATE KEY UPDATE')),
    ).toBe(true);
    expect(
      queries.some((q) => q.sql.includes('INSERT INTO pitfall_records') && q.sql.includes('hit_count = VALUES(hit_count)')),
    ).toBe(true);
    expect(
      queries.some((q) => q.sql.includes('INSERT INTO design_blueprints') && q.sql.includes('version = VALUES(version)')),
    ).toBe(true);
    expect(
      queries.some((q) => q.sql.includes('INSERT INTO user_profiles') && q.sql.includes('evidence_count = VALUES(evidence_count)')),
    ).toBe(true);
    expect(
      queries.some((q) => q.sql.includes('NOT EXISTS (SELECT 1 FROM entity_edges e1 WHERE e1.group_id = n.group_id')),
    ).toBe(true);
    expect(
      queries.some((q) => q.sql.includes('GREATEST(COALESCE(last_used_at, updated_at), updated_at) < ?')),
    ).toBe(true);
    expect(
      queries.some((q) => q.sql.includes("UPDATE agent_skills SET status = 'deprecated'")),
    ).toBe(true);
    expect(queries.some((q) => q.sql.includes('DELETE FROM agent_skills WHERE group_id IN'))).toBe(
      true,
    );
  });

  it('does not leak inTransaction when beginTransaction fails and rolls back on mid-transaction error', async () => {
    const nowStr = '2026-11-30 12:00:00.000';
    mockState.nextHandler = (sql, params) => {
      if (sql.startsWith('SELECT') && sql.includes('FROM entity_nodes WHERE uuid = ?')) {
        const uuid = String(params[0]);
        return [
          {
            uuid,
            group_id: 'g1',
            name: uuid,
            labels_json: '["Entity"]',
            summary: '',
            attributes_json: '{}',
            created_at: nowStr,
          },
        ];
      }
      if (sql === 'DELETE FROM entity_nodes WHERE uuid = ?') {
        throw new Error('simulated mid-tx write failure');
      }
      return [];
    };

    const driver = new MySQL57GraphDriver({ connectionString: 'mysql://u:p@localhost:3306/db' });
    // First establish connection, then fail beginTransaction once: must NOT leak inTransaction=true
    expect(await driver.countEpisodicNodes(['g1'])).toBe(0);
    mockState.connections[0]!.failBeginOnce = true;
    await expect(driver.mergeEntityNodes('tx-src', 'tx-tgt')).rejects.toThrow(
      /simulated beginTransaction disconnect/,
    );
    // Transient recovery still works right after failed beginTransaction
    mockState.connections[0]!.failNextTransientOnce = true;
    expect(await driver.countEpisodicNodes(['g1'])).toBe(0);
    expect(mockState.createCalls).toBe(2);

    // Next, fail mid-transaction on DELETE entity_nodes: must issue ROLLBACK (not COMMIT) and reset inTransaction
    await expect(driver.mergeEntityNodes('tx-src', 'tx-tgt')).rejects.toThrow(
      /simulated mid-tx write failure/,
    );
    const queries = mockState.connections[1]!.queries;
    expect(queries.some((q) => q.sql === 'START TRANSACTION')).toBe(true);
    expect(queries.some((q) => q.sql === 'ROLLBACK')).toBe(true);
    expect(queries.some((q) => q.sql === 'COMMIT')).toBe(false);

    // Subsequent queries recover normally after rollback (inTransaction flag was reset)
    mockState.connections[1]!.failNextTransientOnce = true;
    const countAfter = await driver.countEpisodicNodes(['g1']);
    expect(countAfter).toBe(0);
    expect(mockState.createCalls).toBe(3);
  });

  it('minimizes single-connection RTTs and skips heavy TEXT/BLOB columns on startup & search queries', async () => {
    const nowStr = '2026-12-02 10:00:00.000';
    mockState.nextHandler = (sql) => {
      if (sql.includes('UNION') && sql.includes('FROM agent_skills')) {
        return [{ group_id: 'main' }, { group_id: 'proj-fast' }];
      }
      if (sql.includes('AS entities') && sql.includes('AS invalidated_edges')) {
        // Empty graph snapshot -> should short-circuit with 0 table reads
        return [
          {
            entities: 0,
            edges: 0,
            invalidated_edges: 0,
            episodes: 0,
            communities: 0,
            sagas: 0,
          },
        ];
      }
      if (sql.includes('AS total_skills') && sql.includes('AS active_blueprints')) {
        return [
          {
            total_skills: 61,
            active_skills: 60,
            profile_traits: 17,
            session_digests: 27,
            active_pitfalls: 90,
            critical_pitfalls: 44,
            active_blueprints: 33,
          },
        ];
      }
      if (
        sql.includes('SELECT uuid, group_id, slug, name, version, use_count, success_count, failure_count') &&
        sql.includes('FROM agent_skills')
      ) {
        return [
          {
            uuid: 'sk-low',
            group_id: 'main',
            slug: 'flaky-skill',
            name: 'Flaky Skill',
            version: 2,
            use_count: 5,
            success_count: 1,
            failure_count: 3,
          },
        ];
      }
      if (sql.includes('FROM agent_skills') && sql.includes('ORDER BY updated_at DESC')) {
        return [
          {
            uuid: 'sk-lite',
            group_id: 'main',
            slug: 'lite-skill',
            name: 'Lite Skill',
            description: 'Fast listing',
            content: 'Body',
            triggers_json: '[]',
            tags_json: '[]',
            version: 3,
            changelog: 'v3',
            status: 'active',
            use_count: 1,
            success_count: 1,
            failure_count: 0,
            last_used_at: null,
            created_at: nowStr,
            updated_at: nowStr,
          },
        ];
      }
      return [];
    };

    const driver = new MySQL57GraphDriver({ connectionString: 'mysql://u:p@localhost:3306/db' });

    // 1. listGroupIds() uses 1 combined 9-table UNION query (not 2 separate RTTs)
    const groups = await driver.listGroupIds();
    expect(groups).toEqual(['main', 'proj-fast']);
    const conn = mockState.connections[0]!;
    expect(conn.queries).toHaveLength(1);
    for (const tbl of [
      'entity_nodes',
      'episodic_nodes',
      'community_nodes',
      'saga_nodes',
      'agent_skills',
      'user_profiles',
      'session_digests',
      'pitfall_records',
      'design_blueprints',
    ]) {
      expect(conn.queries[0]!.sql).toContain(`FROM ${tbl}`);
    }

    // 2. getGraphSnapshot() reuses resolvedGroupIds and short-circuits all 0-count tables in 1 RTT
    const beforeSnap = conn.queries.length;
    const emptySnap = await driver.getGraphSnapshot(null, 250, {
      episodeLimit: 30,
      resolvedGroupIds: groups,
    });
    expect(emptySnap.group_ids).toEqual(['main', 'proj-fast']);
    expect(emptySnap.nodes).toEqual([]);
    expect(conn.queries.length - beforeSnap).toBe(1);

    // 2b. getGraphSnapshot(null, ...) partial non-empty short-circuit, unfiltered global SQL, and episodeLimit pushdown
    const prevHandler = conn.handler;
    conn.handler = (sql) => {
      if (sql.includes('AS entities') && sql.includes('AS invalidated_edges')) {
        return [{ entities: 1, edges: 0, invalidated_edges: 0, episodes: 3, communities: 0, sagas: 0 }];
      }
      if (sql.includes('FROM entity_nodes')) {
        return [
          {
            uuid: 'ent-global-1',
            group_id: 'main',
            name: 'GlobalNode',
            labels_json: '["Entity"]',
            summary: '',
            attributes_json: '{}',
            created_at: nowStr,
          },
        ];
      }
      if (sql.includes('FROM episodic_nodes')) {
        return [
          {
            uuid: 'ep-global-1',
            group_id: 'main',
            name: 'GlobalEp',
            labels_json: '["Episodic"]',
            source: 'text',
            source_description: '',
            content: 'body',
            valid_at: nowStr,
            created_at: nowStr,
            entity_edges_json: '[]',
            episode_metadata_json: '{}',
          },
        ];
      }
      return [];
    };
    const beforePartial = conn.queries.length;
    const partialSnap = await driver.getGraphSnapshot(null, 50, {
      episodeLimit: 10,
      resolvedGroupIds: ['main'],
    });
    const partialQueries = conn.queries.slice(beforePartial);
    expect(partialSnap.nodes).toHaveLength(1);
    expect(partialSnap.episodes).toHaveLength(1);
    expect(partialQueries).toHaveLength(3);
    expect(partialQueries.some((q) => q.sql.includes('FROM entity_edges ORDER'))).toBe(false);
    expect(partialQueries.some((q) => q.sql.includes('FROM community_nodes ORDER'))).toBe(false);
    expect(partialQueries.some((q) => q.sql.includes('FROM community_edges'))).toBe(false);
    expect(partialQueries.some((q) => q.sql.includes('FROM saga_nodes ORDER'))).toBe(false);
    const epSql = partialQueries.find((q) => q.sql.includes('FROM episodic_nodes ORDER BY'))!;
    expect(epSql.sql).not.toContain('WHERE group_id IN');
    expect(epSql.params).toEqual([10]);

    const beforeZeroEp = conn.queries.length;
    const zeroEpSnap = await driver.getGraphSnapshot(null, 50, {
      episodeLimit: 0,
      resolvedGroupIds: ['main'],
    });
    expect(zeroEpSnap.episodes).toEqual([]);
    expect(conn.queries.slice(beforeZeroEp)).toHaveLength(2);
    conn.handler = prevHandler;

    // 3. getLearningStats() issues 2 lightweight queries and NEVER selects *, content, history_json, or embedding
    const beforeStats = conn.queries.length;
    const stats = await driver.getLearningStats(['main', 'proj-fast']);
    expect(stats.total_skills).toBe(61);
    expect(stats.active_pitfalls).toBe(90);
    expect(stats.skills_needing_attention).toHaveLength(1);
    expect(stats.skills_needing_attention[0]!.slug).toBe('flaky-skill');
    const statsQueries = conn.queries.slice(beforeStats);
    expect(statsQueries).toHaveLength(2);
    expect(statsQueries[0]!.params).toHaveLength(14); // 7 scalar subqueries * 2 groups
    for (const q of statsQueries) {
      expect(q.sql).not.toContain('SELECT *');
      expect(q.sql).not.toContain('content');
      expect(q.sql).not.toContain('history_json');
      expect(q.sql).not.toContain('embedding');
    }

    // 4. listSkills includeHistory=false omits history_json while includeHistory=true retains it
    const beforeSkills = conn.queries.length;
    const liteSkills = await driver.listSkills(null, 'all', 20, 0, false);
    expect(liteSkills).toHaveLength(1);
    expect(liteSkills[0]!.history).toEqual([]);
    expect(conn.queries[beforeSkills]!.sql).not.toContain('history_json');

    const beforeFullSkills = conn.queries.length;
    await driver.listSkills(null, 'all', 20, 0, true);
    expect(conn.queries[beforeFullSkills]!.sql).toContain('history_json');

    // 5. searchPitfalls & searchDesignBlueprints omit embedding BLOB when lexical-only and include it with queryVector
    const beforeSearch = conn.queries.length;
    await driver.searchPitfalls('mysql', { groupIds: ['main'], limit: 10 });
    await driver.searchDesignBlueprints('workers', { groupIds: ['main'], limit: 10 });
    const searchQueries = conn.queries.slice(beforeSearch);
    expect(searchQueries).toHaveLength(2);
    for (const q of searchQueries) {
      expect(q.sql).not.toContain('SELECT *');
      expect(q.sql).not.toContain('embedding');
    }

    const beforeVecSearch = conn.queries.length;
    await driver.searchPitfalls('mysql', { groupIds: ['main'], queryVector: [1, 0, 0, 0], limit: 10 });
    await driver.searchDesignBlueprints('workers', { groupIds: ['main'], queryVector: [1, 0, 0, 0], limit: 10 });
    const vecSearchQueries = conn.queries.slice(beforeVecSearch);
    expect(vecSearchQueries).toHaveLength(2);
    for (const q of vecSearchQueries) {
      expect(q.sql).toContain('embedding');
    }

    // 6. Read-only probe safety: listGroupIds & getLearningStats({ autoCreateTables: false }) NEVER emit CREATE TABLE DDL
    // 6a. Missing learning table on older 11-table DB -> read-only fallback to 4 core tables (0 DDL)
    conn.handler = (sql) => {
      if (sql.includes('FROM agent_skills')) {
        const err = new Error("Table 'db.agent_skills' doesn't exist") as Error & { code?: string; errno?: number };
        err.code = 'ER_NO_SUCH_TABLE';
        err.errno = 1146;
        throw err;
      }
      if (sql.includes('FROM entity_nodes') && sql.includes('FROM saga_nodes')) {
        return [{ group_id: 'legacy-core' }];
      }
      return [];
    };
    const beforeLegacyGroups = conn.queries.length;
    const legacyGroups = await driver.listGroupIds();
    expect(legacyGroups).toEqual(['legacy-core']);
    const legacyGroupQueries = conn.queries.slice(beforeLegacyGroups);
    expect(legacyGroupQueries).toHaveLength(2);
    expect(legacyGroupQueries.some((q) => q.sql.includes('CREATE TABLE'))).toBe(false);

    // 6b. Missing core table on blank uninitialized DB -> rethrows immediately in 1 RTT (0 DDL, 0 fallback)
    conn.handler = () => {
      const err = new Error("Table 'db.entity_nodes' doesn't exist") as Error & { code?: string; errno?: number };
      err.code = 'ER_NO_SUCH_TABLE';
      err.errno = 1146;
      throw err;
    };
    const beforeBlankGroups = conn.queries.length;
    await expect(driver.listGroupIds()).rejects.toThrow(/entity_nodes/);
    const blankGroupQueries = conn.queries.slice(beforeBlankGroups);
    expect(blankGroupQueries).toHaveLength(1);
    expect(blankGroupQueries.some((q) => q.sql.includes('CREATE TABLE'))).toBe(false);

    // 6c. Non-missing-table error -> rethrows immediately in 1 RTT
    conn.handler = () => {
      throw new Error('Access denied for user');
    };
    const beforeErrGroups = conn.queries.length;
    await expect(driver.listGroupIds()).rejects.toThrow(/Access denied/);
    expect(conn.queries.slice(beforeErrGroups)).toHaveLength(1);

    // 6d. getLearningStats(..., { autoCreateTables: false }) on missing table throws directly with 0 CREATE TABLE
    conn.handler = () => {
      const err = new Error("Table 'db.agent_skills' doesn't exist") as Error & { code?: string; errno?: number };
      err.code = 'ER_NO_SUCH_TABLE';
      err.errno = 1146;
      throw err;
    };
    const beforeRoStats = conn.queries.length;
    await expect(driver.getLearningStats(null, { autoCreateTables: false })).rejects.toThrow(
      /agent_skills/,
    );
    const roStatsQueries = conn.queries.slice(beforeRoStats);
    expect(roStatsQueries.some((q) => q.sql.includes('CREATE TABLE'))).toBe(false);
  });
});
