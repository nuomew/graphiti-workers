import React, { useMemo, useState } from 'react';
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
  type GraphSnapshotDTO,
  type LearningOverviewDTO,
  type StatusPayload,
} from '../api';
import { getGroupColor } from './GraphCanvas';

interface WorkspaceHomeProps {
  status: StatusPayload | null;
  snapshot: GraphSnapshotDTO | null;
  learning: LearningOverviewDTO | null;
  groups: string[];
  onQuickSearch: (query: string) => void;
  onEnterSector: (groupId: string) => void;
  onNavigate: (page: 'graph' | 'learning' | 'search' | 'ingest' | 'settings') => void;
  onMutated: () => Promise<void>;
  onNotify: (kind: 'ok' | 'error', text: string, payload?: unknown) => void;
}

export const WorkspaceHome: React.FC<WorkspaceHomeProps> = ({
  status,
  snapshot,
  learning,
  groups,
  onQuickSearch,
  onEnterSector,
  onNavigate,
  onMutated,
  onNotify,
}) => {
  const [quickQuery, setQuickQuery] = useState('');
  const [busyUuid, setBusyUuid] = useState<string | null>(null);

  const isOnline = status?.status === 'ok';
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
    (learning?.stats.active_skills ?? 0) +
    (learning?.stats.active_pitfalls ?? 0) +
    (learning?.stats.active_blueprints ?? 0);

  const quota = status?.workers_ai_quota;
  const quotaPct = quota ? Math.max(0, Math.min(100, quota.remaining_percent)) : 100;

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
              <span className={`hero-status-pill ${isOnline ? 'online' : 'offline'}`}>
                <span className="dot" />
                {isOnline ? '云端记忆库已同步' : '等待配置 MySQL 5.7'}
              </span>
            </div>

            <h1 className="schale-hero-title">Astra 云端记忆工作台</h1>
            <p className="schale-hero-sub">
              {isOnline
                ? `双时态知识图谱与 24 项 MCP 工程记忆中枢 · 已接入 ${sectors.length} 个项目分区与 ${totalArchive} 份技能避坑档案`
                : status?.database.error || '尚未连接 MySQL 5.7 数据库，前往「系统设置」完成配置并一键初始化 16 张表即可启用。'}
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
              {!isOnline && (
                <button type="button" className="hero-quick-btn accent" onClick={() => onNavigate('settings')}>
                  <Database size={14} /> 前往配置数据库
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
              {learning?.stats.active_skills ?? 0} 技能 · {learning?.stats.active_pitfalls ?? 0} 避坑 ·{' '}
              {learning?.stats.active_blueprints ?? 0} 蓝图
            </span>
          </button>

          <button type="button" className="schale-kpi-card line-sakura" onClick={() => onNavigate('settings')}>
            <span className="kpi-kicker">WORKERS AI · 免费算力</span>
            <strong className="kpi-num">
              {quotaPct === 100 ? '100%' : `${quotaPct.toFixed(1)}%`}
            </strong>
            <span className="kpi-meta">
              {quota ? `今日 ${quota.calls} 次向量调用` : '10,000 Neurons / 日'}
            </span>
          </button>

          <button type="button" className="schale-kpi-card line-rose" onClick={() => onNavigate('settings')}>
            <span className="kpi-kicker">SECTORS · 活跃分区</span>
            <strong className="kpi-num">{sectors.length}</strong>
            <span className="kpi-meta mono">
              {status?.llm_model || '未配置推理模型'}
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
                <button
                  key={sec.groupId}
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

                  <div className="sector-title">{sec.groupId}</div>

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
              ))}
            </div>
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
                <div className="card-title" style={{ fontSize: 14 }}>暂无近期记忆</div>
                <p className="muted" style={{ margin: 0, fontSize: 12 }}>
                  写入记忆便签或调用 MCP `add_memory` 后将按时间线展示。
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
