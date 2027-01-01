import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { RemovalCounts } from '../../../src/types/group-removal.js';
import {
  ArrowRight,
  BookOpen,
  Database,
  Network,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import {
  api,
  type AccountQuota,
  quotaLabel,
  type GraphSnapshotDTO,
  type LearningStatsDTO,
  type StatusPayload,
} from '../api';
import { getGroupColor } from './GraphCanvas';

interface WorkspaceHomeProps {
  accountUsage?: AccountQuota;
  status: StatusPayload | null;
  snapshot: GraphSnapshotDTO | null;
  learningStats: LearningStatsDTO | null;
  groups: string[];
  loading?: boolean;
  dbConfiguredHint?: boolean;
  onQuickSearch: (query: string) => void;
  onEnterSector: (groupId: string) => void;
  onGroupRemoved?: (groupId: string) => void;
  onNavigate: (page: 'graph' | 'learning' | 'search' | 'ingest' | 'files' | 'settings') => void;
  onMutated: () => Promise<void>;
  onNotify: (kind: 'ok' | 'error', text: string, payload?: unknown) => void;
}

function GroupRemovalDialog({ id, cancel, removed }: {
  id: string; cancel: () => void; removed: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [counts, setCounts] = useState<RemovalCounts>();
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    const el = dialog.current!;
    el.showModal();
    api.previewGroupRemoval(id).then(result => {
      if (current) setCounts(result.counts);
    }).catch((err: unknown) => {
      if (current) setError(err instanceof Error ? err.message : '分区统计读取失败');
    });
    return () => { current = false; el.close(); };
  }, [id]);

  const ready = counts && !counts.active_jobs && !busy && !error && confirm === id;
  const remove = async () => {
    if (!ready || !counts) return;
    setBusy(true);
    try {
      await api.removeGroup(id, confirm, counts);
      removed();
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败，请重新核对');
      setBusy(false);
    }
  };

  return (
    <dialog ref={dialog} className="group-removal" aria-labelledby="remove-title"
      onCancel={event => { event.preventDefault(); if (!busy) cancel(); }}>
      <h2 id="remove-title">删除分区 · {id}</h2>
      {!counts && !error && <p role="status">正在核对分区内容…</p>}
      {counts && <>
        <p>图谱记录 {counts.graph} · 技能 {counts.skills} · 画像 {counts.profiles} · 会话 {counts.sessions}</p>
        <p>避坑 {counts.pitfalls} · 蓝图 {counts.blueprints} · 本体 {counts.ontologies} · 任务 {counts.jobs}</p>
        {counts.active_jobs > 0 ? (
          <p role="alert">有 {counts.active_jobs} 个任务在排队或执行，请结束后重试。</p>
        ) : <>
          <p>以上记录将永久删除，无法撤销。图片归档保留。</p>
          <label className="field">
            <span className="field-label">输入完整分区名「{id}」确认</span>
            <input className="input mono" value={confirm} autoComplete="off" spellCheck={false}
              disabled={busy || Boolean(error)} onChange={e => setConfirm(e.target.value)} />
          </label>
        </>}
      </>}
      {error && <p role="alert">{error}</p>}
      <div className="input-row">
        <button type="button" className="btn-ghost" disabled={busy} onClick={cancel}>取消</button>
        <button type="button" className="btn-danger" disabled={!ready} onClick={() => void remove()}>
          {busy ? '正在删除…' : '确认删除'}
        </button>
      </div>
    </dialog>
  );
}

export const WorkspaceHome: React.FC<WorkspaceHomeProps> = ({
  accountUsage,
  status,
  snapshot,
  learningStats,
  groups,
  loading = false,
  dbConfiguredHint = false,
  onQuickSearch,
  onEnterSector,
  onGroupRemoved,
  onNavigate,
  onMutated,
  onNotify,
}) => {
  const [quickQuery, setQuickQuery] = useState('');
  const [removing, setRemoving] = useState<string | null>(null);
  const [busyUuid, setBusyUuid] = useState<string | null>(null);

  const dbState: 'connecting' | 'online' | 'offline' =
    status === null ? 'connecting' : status.status === 'ok' ? 'online' : 'offline';
  const isConfigured = Boolean(status?.database.configured ?? dbConfiguredHint);
  const counts = snapshot?.counts;
  const recentEpisodes = snapshot?.episodes ?? [];

  const sectors = useMemo(() => {
    const nodeCounts = new Map<string, number>();
    const edgeCounts = new Map<string, number>();
    const epCounts = new Map<string, number>();
    for (const n of snapshot?.nodes ?? []) {
      nodeCounts.set(n.group_id, (nodeCounts.get(n.group_id) ?? 0) + 1);
    }
    for (const e of snapshot?.edges ?? []) {
      edgeCounts.set(e.group_id, (edgeCounts.get(e.group_id) ?? 0) + 1);
    }
    for (const ep of snapshot?.episodes ?? []) {
      epCounts.set(ep.group_id, (epCounts.get(ep.group_id) ?? 0) + 1);
    }
    const allIds = Array.from(
      new Set([...groups, ...nodeCounts.keys(), ...edgeCounts.keys()]),
    ).filter(Boolean);
    const maxEntities = Math.max(1, ...allIds.map((id) => nodeCounts.get(id) ?? 0));
    return allIds
      .map((id) => ({
        groupId: id,
        color: getGroupColor(id),
        entities: nodeCounts.get(id) ?? 0,
        edges: edgeCounts.get(id) ?? 0,
        episodes: epCounts.get(id) ?? 0,
        ratio: Math.max(10, Math.round(((nodeCounts.get(id) ?? 0) / maxEntities) * 100)),
      }))
      .sort((a, b) => b.entities - a.entities || a.groupId.localeCompare(b.groupId));
  }, [groups, snapshot]);

  const totalArchive =
    (learningStats?.active_skills ?? 0) +
    (learningStats?.active_pitfalls ?? 0) +
    (learningStats?.active_blueprints ?? 0);

  const quota = accountUsage?.state === 'ready' ? accountUsage : undefined;

  const handleQuickSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!quickQuery.trim()) return;
    onQuickSearch(quickQuery.trim());
  };

  const handleDeleteEpisode = async (uuid: string, groupId: string) => {
    setBusyUuid(uuid);
    try {
      const res = await api.deleteEpisode(uuid, groupId);
      onNotify('ok', '记忆事件及其独占实体已清除', res);
      await onMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyUuid(null);
    }
  };

  return (
    <div className="schale-scroll">
      <div className="schale-container">
        {/* 1. Luminous Blue Archive Style Hero Gallery Banner */}
        <section className="schale-hero-card" aria-label="工作台主视觉">
          <div className="schale-hero-art" aria-hidden="true" />
          <div className="schale-hero-fade" aria-hidden="true" />

          <div className="schale-hero-body">
            <div className="schale-hero-eyebrow">
              <span className="skew-tag azure">SCHALE ARCHIVE</span>
              <span
                className={`hero-status-pill ${
                  dbState === 'online' && loading ? 'connecting' : dbState
                }`}
                role="status"
                aria-live="polite"
              >
                <span className="dot" aria-hidden="true" />
                {dbState === 'online'
                  ? loading
                    ? '正在同步分区数据...'
                    : '云端记忆库已同步'
                  : dbState === 'connecting'
                    ? '正在连接云端记忆库...'
                    : isConfigured
                      ? 'MySQL 5.7 连接异常'
                      : '等待配置 MySQL 5.7'}
              </span>
            </div>

            <h1 className="schale-hero-title">Astra 云端记忆工作台</h1>
            <p className="schale-hero-sub">
              {dbState === 'online'
                ? `双时态知识图谱与 29 项 MCP 工程记忆与生图中枢 · 已接入 ${sectors.length} 个项目分区与 ${totalArchive} 份技能避坑档案`
                : dbState === 'connecting'
                  ? isConfigured
                    ? '已检测到 MySQL 5.7 数据库配置，正在建立连接并同步分区与核心指标...'
                    : '正在同步云端记忆库与运行状态...'
                  : status?.database.error ||
                    (isConfigured
                      ? '已配置 MySQL 5.7 数据库，但当前连接失败或超时，请前往「系统设置」排查连通性与凭据。'
                      : '尚未连接 MySQL 5.7 数据库，前往「系统设置」完成配置并一键初始化 16 张表即可启用。')}
            </p>

            <form className="schale-hero-search" onSubmit={handleQuickSubmit}>
              <Search size={16} className="search-ico" />
              <input
                className="schale-hero-search-input"
                value={quickQuery}
                onChange={(e) => setQuickQuery(e.target.value)}
                placeholder="检索实体星核、双时态事实、踩坑避雷或架构蓝图..."
                aria-label="快速语义检索"
              />
              <button type="submit" className="btn-primary btn-sm">
                检索 <ArrowRight size={13} />
              </button>
            </form>

            <div className="schale-hero-links">
              <button type="button" className="hero-quick-btn" onClick={() => onNavigate('graph')}>
                <Network size={14} /> 打开知识星图
              </button>
              <button type="button" className="hero-quick-btn" onClick={() => onNavigate('learning')}>
                <BookOpen size={14} /> 浏览技能与避坑
              </button>
              <button type="button" className="hero-quick-btn" onClick={() => onNavigate('ingest')}>
                <Plus size={14} /> 录入新记忆
              </button>
              {dbState === 'offline' && (
                <button type="button" className="hero-quick-btn accent" onClick={() => onNavigate('settings')}>
                  <Database size={14} /> {isConfigured ? '检查数据库配置' : '前往配置数据库'}
                </button>
              )}
            </div>
          </div>
        </section>

        {/* 2. Four Ultra-Clean Minimalist KPI Cards with Razor-Thin Azure/Sakura Top Lines */}
        <section className="schale-kpi-grid" aria-label="核心运行指标">
          <button type="button" className="schale-kpi-card line-azure" onClick={() => onNavigate('graph')}>
            <span className="kpi-kicker">ENTITIES · 知识星核</span>
            <strong className="kpi-num">{(counts?.entities ?? 0).toLocaleString('en-US')}</strong>
            <span className="kpi-meta">
              {counts?.edges ?? 0} 条事实边 · {counts?.episodes ?? 0} 篇事件
            </span>
          </button>

          <button type="button" className="schale-kpi-card line-cyan" onClick={() => onNavigate('learning')}>
            <span className="kpi-kicker">GRIMOIRE · 技能与避坑</span>
            <strong className="kpi-num">{totalArchive.toLocaleString('en-US')}</strong>
            <span className="kpi-meta">
              {learningStats?.active_skills ?? 0} 技能 · {learningStats?.active_pitfalls ?? 0} 避坑 ·{' '}
              {learningStats?.active_blueprints ?? 0} 蓝图
            </span>
          </button>

          <button type="button" className="schale-kpi-card line-sakura" onClick={() => onNavigate('settings')}>
            <span className="kpi-kicker">WORKERS AI · 账户免费余量</span>
            <strong className="kpi-num">{quotaLabel(accountUsage)}</strong>
            <span className="kpi-meta quota-meta">
              {quota ? `已用 ${quota.used_neurons.toLocaleString('en-US')} · 剩余 ${quota.remaining_neurons.toLocaleString('en-US')}` :
                accountUsage?.state === 'forbidden' ? '仅管理员可查看账户用量' :
                accountUsage?.state === 'failed' && accountUsage.last_success ?
                  `上次剩余 ${accountUsage.last_success.remaining_neurons.toLocaleString('en-US')} · ${accountUsage.last_success.synced_at.slice(11, 19)} UTC` :
                accountUsage?.state === 'unconfigured' ? '请配置账户分析读取权限' :
                  accountUsage ? '暂时无法读取账户用量' : '正在获取今日用量…'}
            </span>
          </button>

          <button type="button" className="schale-kpi-card line-rose" onClick={() => onNavigate('settings')}>
            <span className="kpi-kicker">SECTORS · 活跃分区</span>
            <strong className="kpi-num">{sectors.length}</strong>
            <span className="kpi-meta mono">
              {dbState === 'connecting' ? '正在读取模型配置...' : status?.llm_model || '未配置推理模型'}
            </span>
          </button>
        </section>

        {/* 3. Asymmetric 2-Column Workspace: Left Sector Archive Cards + Right Recent Memory Timeline */}
        <section className="schale-lower-grid">
          {/* Left: Memory Sector Cards with Signature Skewed SEC-01 Badges */}
          <div className="schale-sectors-column">
            <div className="schale-section-head">
              <div className="section-head-title">
                <h2>记忆分区档案</h2>
                <span className="count-pill">{sectors.length}</span>
              </div>
              <button
                type="button"
                className="text-link-btn"
                onClick={() => onEnterSector('__all__')}
              >
                进入全局星图 <ArrowRight size={13} />
              </button>
            </div>

            <div className="schale-sectors-grid">
              {sectors.map((sec, idx) => (
                <div className="sector-entry" key={sec.groupId}>
                <button
                  type="button"
                  className="schale-sector-card"
                  onClick={() => onEnterSector(sec.groupId)}
                >
                  <div className="sector-top-row">
                    <span className="sector-skew-code">
                      SEC-{String(idx + 1).padStart(2, '0')}
                    </span>
                    <span className="sector-edge-count mono">
                      {sec.entities} 节点 · {sec.edges} 事实
                    </span>
                  </div>

                  <div className="sector-title" title={sec.groupId}>{sec.groupId}</div>

                  <div className="sector-bar-track">
                    <div
                      className="sector-bar-fill"
                      style={{
                        width: `${sec.ratio}%`,
                        background:
                          idx % 3 === 2
                            ? 'linear-gradient(90deg, #ff7eb3, #ff9cc6)'
                            : 'linear-gradient(90deg, #128afa, #35c5eb)',
                      }}
                    />
                  </div>
                </button>
                {onGroupRemoved && status?.status === 'ok' &&
                  !['main', '__all__', status.default_group_id.toLowerCase()].includes(sec.groupId.toLowerCase()) && (
                  <button type="button" className="sector-remove" aria-label={`删除分区 ${sec.groupId}`}
                    onClick={() => setRemoving(sec.groupId)}>
                    <Trash2 size={13} /> 删除
                  </button>
                )}
                </div>
              ))}
            </div>
            {removing && onGroupRemoved && (
              <GroupRemovalDialog id={removing} cancel={() => setRemoving(null)} removed={() => {
                setRemoving(null);
                onNotify('ok', `已删除分区「${removing}」`);
                onGroupRemoved(removing);
              }} />
            )}
          </div>

          {/* Right: Clean Minimal Recent Memory Timeline */}
          <aside className="schale-timeline-card">
            <div className="timeline-head">
              <div>
                <h2>近期记忆时间轴</h2>
                <span className="timeline-sub">Recent Memory</span>
              </div>
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => onNavigate('ingest')}
              >
                <Plus size={13} /> 录入
              </button>
            </div>

            {recentEpisodes.length === 0 ? (
              <div className="timeline-empty">
                <img src="/assets/schale-avatar.jpg?v=7" alt="Astra" className="empty-avatar-sm" />
                <div className="card-title" style={{ fontSize: 14 }}>
                  {dbState === 'connecting' || loading ? '正在同步近期记忆...' : '暂无近期记忆'}
                </div>
                <p className="muted" style={{ margin: 0, fontSize: 12 }}>
                  {dbState === 'connecting' || loading
                    ? '正在从云端 MySQL 5.7 加载最近记忆事件，请稍候。'
                    : '写入记忆便签或调用 MCP `add_memory` 后将按时间线展示。'}
                </p>
              </div>
            ) : (
              <div className="timeline-list">
                {recentEpisodes.slice(0, 6).map((ep) => (
                  <div key={ep.uuid} className="timeline-item">
                    <span className="timeline-node" aria-hidden="true" />
                    <div className="timeline-content">
                      <div className="timeline-meta-row">
                        <span className="mono timeline-time">
                          {ep.valid_at?.slice(5, 16).replace('T', ' ') ?? '刚刚'}
                        </span>
                        <span className="chip sky" style={{ padding: '1px 7px', fontSize: 10.5 }}>
                          {ep.group_id}
                        </span>
                        <button
                          type="button"
                          className="timeline-del-btn"
                          disabled={busyUuid === ep.uuid}
                          onClick={() => void handleDeleteEpisode(ep.uuid, ep.group_id)}
                          title="删除该记忆事件"
                          aria-label={`删除 ${ep.name}`}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                      <div className="timeline-title">{ep.name}</div>
                      <div className="timeline-desc">
                        {ep.content.slice(0, 74)}
                        {ep.content.length > 74 ? '…' : ''}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </aside>
        </section>
      </div>
    </div>
  );
};
