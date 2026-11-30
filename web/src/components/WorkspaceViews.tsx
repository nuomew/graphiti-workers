import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowRight,
  CheckCircle2,
  Copy,
  Cpu,
  Database,
  Eye,
  EyeOff,
  FileCode2,
  GitBranch,
  Layers,
  Lock,
  PenLine,
  PlugZap,
  Power,
  RefreshCw,
  Save,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  api,
  clearStoredPasscodeSession,
  type GraphSnapshotDTO,
  type JobDTO,
  type OntologyConfigDTO,
  type PasscodeStatusDTO,
  type RuntimeConfigDTO,
  type SearchResponseDTO,
  type StatusPayload,
  loadStoredPasscodeSession,
  loadStoredToken,
  saveStoredPasscodeSession,
  saveStoredToken,
} from '../api';
import type { SelectionTarget } from './GraphCanvas';

const RECIPE_LABELS: Record<string, string> = {
  COMBINED_HYBRID_SEARCH_RRF: '综合混合检索 · RRF 融合（推荐）',
  COMBINED_HYBRID_SEARCH_MMR: '综合混合检索 · MMR 多样性重排',
  COMBINED_HYBRID_SEARCH_CROSS_ENCODER: '综合混合检索 · 交叉编码器精排 + BFS',
  EDGE_HYBRID_SEARCH_RRF: '事实边混合检索 · RRF',
  EDGE_HYBRID_SEARCH_MMR: '事实边混合检索 · MMR',
  EDGE_HYBRID_SEARCH_NODE_DISTANCE: '事实边检索 · 按中心节点距离重排',
  EDGE_HYBRID_SEARCH_EPISODE_MENTIONS: '事实边检索 · 按提及次数重排',
  EDGE_HYBRID_SEARCH_CROSS_ENCODER: '事实边检索 · 交叉编码器 + BFS',
  NODE_HYBRID_SEARCH_RRF: '实体节点混合检索 · RRF',
  NODE_HYBRID_SEARCH_MMR: '实体节点混合检索 · MMR',
  NODE_HYBRID_SEARCH_NODE_DISTANCE: '实体节点检索 · 按中心节点距离重排',
  NODE_HYBRID_SEARCH_EPISODE_MENTIONS: '实体节点检索 · 按提及次数重排',
  NODE_HYBRID_SEARCH_CROSS_ENCODER: '实体节点检索 · 交叉编码器 + BFS',
  COMMUNITY_HYBRID_SEARCH_RRF: '社区检索 · RRF',
  COMMUNITY_HYBRID_SEARCH_MMR: '社区检索 · MMR',
  COMMUNITY_HYBRID_SEARCH_CROSS_ENCODER: '社区检索 · 交叉编码器',
};

const JOB_STATUS_TEXT: Record<JobDTO['status'], string> = {
  queued: '排队中',
  running: '执行中',
  completed: '已完成',
  failed: '失败',
};

const DB_SOURCE_LABEL: Record<RuntimeConfigDTO['database_source'], string> = {
  hyperdrive: 'Hyperdrive 已挂载',
  console: '云端已保存',
  env: 'Worker Secret',
  none: '未配置',
};

const WORKERS_AI_EMBEDDING_PRESETS: Array<{ model: string; dim: number; label: string }> = [
  { model: '@cf/baai/bge-m3', dim: 1024, label: '@cf/baai/bge-m3（1024 维 · 中英多语言推荐）' },
  { model: '@cf/baai/bge-large-en-v1.5', dim: 1024, label: '@cf/baai/bge-large-en-v1.5（1024 维 · 英文高精度）' },
  { model: '@cf/baai/bge-base-en-v1.5', dim: 768, label: '@cf/baai/bge-base-en-v1.5（768 维 · 轻量英文）' },
  { model: '@cf/baai/bge-small-en-v1.5', dim: 384, label: '@cf/baai/bge-small-en-v1.5（384 维 · 极速省空间）' },
];

type NotifyFn = (kind: 'ok' | 'error', text: string, payload?: unknown) => void;

/* ============================================================================
   1. Anime Star-Codex Slide-Over Card (Graph Entity / Fact / Community Inspector)
   ============================================================================ */

interface DetailDrawerProps {
  activeGroup: string;
  snapshot: GraphSnapshotDTO | null;
  selection: SelectionTarget;
  onSelect: (target: SelectionTarget) => void;
  onClose: () => void;
  onSetSearchCenter: (uuid: string) => void;
  onMutated: () => Promise<void>;
  onNotify: NotifyFn;
}

export const DetailDrawer: React.FC<DetailDrawerProps> = ({
  activeGroup,
  snapshot,
  selection,
  onSelect,
  onClose,
  onSetSearchCenter,
  onMutated,
  onNotify,
}) => {
  const [busy, setBusy] = useState(false);
  const [confirmDeleteNode, setConfirmDeleteNode] = useState(false);

  useEffect(() => {
    setConfirmDeleteNode(false);
  }, [selection]);

  const nodeLookup = useMemo(
    () => new Map((snapshot?.nodes ?? []).map((n) => [n.uuid, n])),
    [snapshot?.nodes],
  );

  const connectedEdges = useMemo(() => {
    if (selection?.kind !== 'node') return [];
    const id = selection.item.uuid;
    return (snapshot?.edges ?? []).filter(
      (e) => e.source_node_uuid === id || e.target_node_uuid === id,
    );
  }, [selection, snapshot?.edges]);

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify('ok', `已复制 ${label}`);
    } catch {
      onNotify('error', '浏览器拒绝写入剪贴板');
    }
  };

  const handleDeleteNode = async (uuid: string, groupId?: string) => {
    setBusy(true);
    try {
      const res = await api.deleteNode(uuid, groupId || activeGroup);
      setConfirmDeleteNode(false);
      onSelect(null);
      onNotify('ok', res.message || '实体节点已删除', res);
      await onMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteEdge = async (uuid: string, groupId?: string) => {
    setBusy(true);
    try {
      const targetGroup =
        groupId || (selection?.kind === 'edge' ? selection.item.group_id : undefined) || activeGroup;
      const res = await api.deleteEdge(uuid, targetGroup);
      onSelect(null);
      onNotify('ok', '事实边已删除', res);
      await onMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSummarizeSaga = async (sagaName: string, groupId?: string) => {
    setBusy(true);
    try {
      const targetGroup =
        groupId || snapshot?.sagas.find((s) => s.name === sagaName)?.group_id || activeGroup;
      const res = await api.summarizeSaga(sagaName, targetGroup);
      onNotify('ok', `故事线「${sagaName}」增量摘要已刷新`, res);
      await onMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside className="codex-drawer" aria-label="星核档案详情栏">
      <div className="codex-drawer-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <img src="/assets/schale-avatar.jpg?v=7" alt="" className="codex-mini-chibi" />
          <div style={{ minWidth: 0 }}>
            <div className="card-title">星核图鉴详情</div>
            <div className="mono muted" style={{ fontSize: 11, overflowWrap: 'anywhere' }}>
              SECTOR · {activeGroup}
            </div>
          </div>
        </div>
        <button type="button" className="btn-ghost btn-sm" onClick={onClose} aria-label="收起详情栏">
          <X size={14} />
        </button>
      </div>

      <div className="codex-drawer-body">
        {!selection && (
          <div className="empty-box shojo-empty-chibi">
            <img src="/assets/schale-avatar.jpg?v=7" alt="Astra" className="empty-chibi-img" />
            <div className="card-title">请选择一个图谱节点</div>
            <div className="muted" style={{ fontSize: 12.5 }}>
              点击星图中的实体节点、关系边或社区聚类，即可查看完整档案与 1 跳关联。
            </div>
          </div>
        )}

        {selection?.kind === 'node' && (
          <>
            <div className="moe-subcard">
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <strong style={{ color: 'var(--text-strong)', fontSize: 16, minWidth: 0, overflowWrap: 'anywhere' }}>
                  {selection.item.name}
                </strong>
                <span className="chip violet">{selection.item.labels.join(' · ')}</span>
              </div>
              <div className="mono muted" style={{ fontSize: 11 }}>
                {selection.item.group_id} · #{selection.item.uuid.slice(0, 12)}
              </div>
              <div style={{ fontSize: 13, color: 'var(--text-primary)' }}>
                {selection.item.summary || '尚未生成实体摘要。'}
              </div>
              <div className="grid-2">
                <button
                  type="button"
                  className="btn-primary btn-sm"
                  onClick={() => onSetSearchCenter(selection.item.uuid)}
                >
                  <GitBranch size={13} /> 以此为中心检索
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  onClick={() => void copyText(selection.item.uuid, '节点 UUID')}
                >
                  <Copy size={13} /> 复制 UUID
                </button>
              </div>
              {!confirmDeleteNode ? (
                <button
                  type="button"
                  className="btn-danger btn-sm"
                  disabled={busy}
                  onClick={() => setConfirmDeleteNode(true)}
                >
                  <Trash2 size={13} /> 删除此实体节点
                </button>
              ) : (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn-danger btn-sm"
                    disabled={busy}
                    onClick={() => void handleDeleteNode(selection.item.uuid, selection.item.group_id)}
                  >
                    <Trash2 size={13} /> 确认删除节点与连边
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    disabled={busy}
                    onClick={() => setConfirmDeleteNode(false)}
                  >
                    取消
                  </button>
                </div>
              )}
              {Object.keys(selection.item.attributes).length > 0 && (
                <pre className="code-box">{JSON.stringify(selection.item.attributes, null, 2)}</pre>
              )}
            </div>

            <div className="moe-subcard">
              <div className="moe-subcard-head">
                <span className="card-title" style={{ fontSize: 13.5 }}>
                  相连星轨 ({connectedEdges.length})
                </span>
              </div>
              {connectedEdges.length === 0 ? (
                <div className="muted" style={{ fontSize: 12 }}>
                  暂无直接相连的事实边。
                </div>
              ) : (
                connectedEdges.slice(0, 14).map((edge) => {
                  const otherId =
                    edge.source_node_uuid === selection.item.uuid
                      ? edge.target_node_uuid
                      : edge.source_node_uuid;
                  const otherNode = nodeLookup.get(otherId);
                  return (
                    <button
                      key={edge.uuid}
                      type="button"
                      className="list-tile clickable"
                      onClick={() =>
                        otherNode
                          ? onSelect({ kind: 'node', item: otherNode })
                          : onSelect({ kind: 'edge', item: edge })
                      }
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span className="chip sakura">{edge.name}</span>
                        <span style={{ fontSize: 11.5, color: 'var(--sky)', fontWeight: 700 }}>
                          {otherNode ? `跃迁 → ${otherNode.name.slice(0, 10)}` : '查看事实'}
                        </span>
                      </div>
                      <div style={{ fontSize: 12.5, color: 'var(--text-primary)' }}>{edge.fact}</div>
                    </button>
                  );
                })
              )}
            </div>
          </>
        )}

        {selection?.kind === 'edge' && (
          <div className="moe-subcard">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className="chip sakura">{selection.item.name}</span>
              <span
                className={`chip ${
                  selection.item.invalid_at || selection.item.expired_at ? 'rose' : 'mint'
                }`}
              >
                {selection.item.invalid_at || selection.item.expired_at ? '历史已失效' : '当前有效'}
              </span>
            </div>
            <div style={{ color: 'var(--text-strong)', fontWeight: 700, fontSize: 14 }}>
              {selection.item.fact}
            </div>
            <div className="mono muted" style={{ fontSize: 11, display: 'flex', flexDirection: 'column', gap: 3 }}>
              <div>生效：{selection.item.valid_at ?? '未标注'}</div>
              <div>失效：{selection.item.invalid_at ?? '至今有效'}</div>
              <div>佐证便签：{selection.item.episodes.length} 篇</div>
            </div>
            <button
              type="button"
              className="btn-danger btn-sm"
              disabled={busy}
              onClick={() => void handleDeleteEdge(selection.item.uuid, selection.item.group_id)}
            >
              <Trash2 size={13} /> 删除该事实边
            </button>
          </div>
        )}

        {selection?.kind === 'community' && (
          <div className="moe-subcard">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <strong style={{ color: 'var(--text-strong)', fontSize: 15, minWidth: 0, overflowWrap: 'anywhere' }}>
                {selection.item.name}
              </strong>
              <span className="chip sky">星云聚类</span>
            </div>
            <div style={{ fontSize: 13, color: 'var(--text-primary)' }}>{selection.item.summary}</div>
          </div>
        )}

        {(snapshot?.sagas ?? []).length > 0 && (
          <div className="moe-subcard">
            <div className="moe-subcard-head">
              <span className="card-title" style={{ fontSize: 13.5 }}>
                故事线 Sagas ({snapshot?.sagas.length})
              </span>
            </div>
            {snapshot!.sagas.map((saga) => (
              <div key={saga.uuid} className="list-tile">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <strong style={{ color: 'var(--text-strong)', minWidth: 0, overflowWrap: 'anywhere' }}>
                    {saga.name}
                  </strong>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    disabled={busy}
                    onClick={() => void handleSummarizeSaga(saga.name, saga.group_id)}
                  >
                    刷新摘要
                  </button>
                </div>
                <div className="muted" style={{ fontSize: 12 }}>
                  {saga.summary || '尚未生成故事线摘要。'}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
};

/* ============================================================================
   2. Split Anime Magic-Mirror Search Window (Left Filters + Right Results)
   ============================================================================ */

interface SearchViewProps {
  status: StatusPayload | null;
  activeGroup: string;
  selectedGroup?: string;
  initialQuery: string;
  initialCenterUuid: string;
  onHighlightSearch: (nodeIds: string[], edgeIds: string[]) => void;
  onJumpToSelection: (target: SelectionTarget) => void;
  onNotify: NotifyFn;
}

export const SearchView: React.FC<SearchViewProps> = ({
  status,
  activeGroup,
  selectedGroup,
  initialQuery,
  initialCenterUuid,
  onHighlightSearch,
  onJumpToSelection,
  onNotify,
}) => {
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState(initialQuery);
  const [searchScope, setSearchScope] = useState<'active' | 'all'>(
    (selectedGroup ?? activeGroup) === '__all__' ? 'all' : 'active',
  );
  const [recipe, setRecipe] = useState('COMBINED_HYBRID_SEARCH_RRF');
  const [centerNodeUuid, setCenterNodeUuid] = useState(initialCenterUuid);
  const [validAfter, setValidAfter] = useState('');
  const [validBefore, setValidBefore] = useState('');
  const [searchRes, setSearchRes] = useState<SearchResponseDTO | null>(null);
  const queryInputId = useId();
  const scopeSelectId = useId();
  const recipeSelectId = useId();
  const centerInputId = useId();
  const validAfterId = useId();
  const validBeforeId = useId();

  useEffect(() => {
    setSearchScope((selectedGroup ?? activeGroup) === '__all__' ? 'all' : 'active');
    setSearchRes(null);
    onHighlightSearch([], []);
  }, [selectedGroup, activeGroup]);

  const runSearch = async (q: string) => {
    if (!q.trim()) return;
    setBusy(true);
    try {
      const targetGroupIds = searchScope === 'all' ? '__all__' : [activeGroup];
      const res = await api.search({
        query: q.trim(),
        recipe,
        group_ids: targetGroupIds,
        limit: 16,
        center_node_uuid: centerNodeUuid.trim() || undefined,
        valid_at_after: validAfter.trim() || undefined,
        valid_at_before: validBefore.trim() || undefined,
      });
      setSearchRes(res);
      onHighlightSearch(
        res.nodes.map((n) => n.uuid),
        res.facts.map((f) => f.uuid),
      );
      onNotify('ok', `灵犀命中 ${res.nodes.length} 颗星核与 ${res.facts.length} 条事实`, res);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (initialCenterUuid) {
      setCenterNodeUuid(initialCenterUuid);
      setRecipe('EDGE_HYBRID_SEARCH_NODE_DISTANCE');
    }
  }, [initialCenterUuid]);

  useEffect(() => {
    if (initialQuery.trim()) {
      setQuery(initialQuery);
      void runSearch(initialQuery);
    }
  }, [initialQuery]);

  return (
    <div className="schale-scroll">
      <section className="schale-page">
        <header className="schale-page-header">
          <div className="page-title-group">
            <span className="page-icon-box">
              <Search size={18} strokeWidth={2} />
            </span>
            <div>
              <h1 className="page-heading">混合语义检索</h1>
              <p className="page-sub">BM25 全文 + 向量余弦 + 多跳 BFS 16 套重排检索</p>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="skew-tag azure">
              {searchScope === 'all' ? 'SECTOR · ALL' : `SECTOR · ${activeGroup}`}
            </span>
            {searchRes && (
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => {
                  setSearchRes(null);
                  onHighlightSearch([], []);
                }}
              >
                清除星图高亮
              </button>
            )}
          </div>
        </header>

        <div className="schale-page-body split-left-panel">
          {/* Left Query & Recipe Filter Panel */}
          <search>
            <form
              className="schale-card"
              onSubmit={(e) => {
                e.preventDefault();
                void runSearch(query);
              }}
            >
              <div className="field">
                <label className="field-label" htmlFor={queryInputId}>
                  语义关键词 / 提问
                </label>
                <div className="schale-inline-search">
                  <Search size={15} style={{ color: 'var(--azure)', flexShrink: 0 }} aria-hidden="true" />
                  <input
                    id={queryInputId}
                    name="query"
                    type="search"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    className="inline-search-input"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={
                      searchScope === 'all' ? '在全部分区中搜索...' : `在「${activeGroup}」中搜索...`
                    }
                    required
                  />
                </div>
              </div>

              <div className="field">
                <label className="field-label" htmlFor={scopeSelectId}>
                  检索分区范围
                </label>
                <select
                  id={scopeSelectId}
                  name="search_scope"
                  className="select"
                  value={searchScope}
                  onChange={(e) => setSearchScope(e.target.value as 'active' | 'all')}
                >
                  <option value="active">当前分区（{activeGroup}）</option>
                  <option value="all">全部已知分区（跨分区检索）</option>
                </select>
              </div>

              <div className="field">
                <label className="field-label" htmlFor={recipeSelectId}>
                  混合重排配方（16 套）
                </label>
                <select
                  id={recipeSelectId}
                  name="recipe"
                  className="select"
                  value={recipe}
                  onChange={(e) => setRecipe(e.target.value)}
                >
                  {(status?.recipes ?? ['COMBINED_HYBRID_SEARCH_RRF']).map((r) => (
                    <option key={r} value={r}>
                      {RECIPE_LABELS[r] ?? r}
                    </option>
                  ))}
                </select>
              </div>

              <div className="field">
                <label className="field-label" htmlFor={centerInputId}>
                  中心星核 UUID（可选）
                </label>
                <input
                  id={centerInputId}
                  name="center_node_uuid"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  className="input mono"
                  value={centerNodeUuid}
                  onChange={(e) => setCenterNodeUuid(e.target.value)}
                  placeholder="用于按图距离重排"
                />
              </div>

              <div className="grid-2">
                <div className="field">
                  <label className="field-label" htmlFor={validAfterId}>
                    生效时间起
                  </label>
                  <input
                    id={validAfterId}
                    name="valid_at_after"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    className="input mono"
                    value={validAfter}
                    onChange={(e) => setValidAfter(e.target.value)}
                    placeholder="2025-01-01"
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={validBeforeId}>
                    生效时间止
                  </label>
                  <input
                    id={validBeforeId}
                    name="valid_at_before"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    className="input mono"
                    value={validBefore}
                    onChange={(e) => setValidBefore(e.target.value)}
                    placeholder="2026-12-31"
                  />
                </div>
              </div>

              <button type="submit" className="btn-primary" style={{ width: '100%' }} disabled={busy}>
                {busy ? '魔镜感应中...' : '开始灵犀检索'} <ArrowRight size={14} />
              </button>
            </form>
          </search>

          {/* Right Result Stream */}
          <div className="window-main-pane">
            {searchRes ? (
              <div className="grid-2" style={{ alignItems: 'start' }}>
                <div className="moe-subcard">
                  <div className="moe-subcard-head">
                    <span className="card-title">命中事实 ({searchRes.facts.length})</span>
                    <span className="chip sakura">点击跃迁星图</span>
                  </div>
                  {searchRes.facts.length === 0 ? (
                    <div className="empty-box">未命中事实关系。</div>
                  ) : (
                    searchRes.facts.map((f) => (
                      <button
                        key={f.uuid}
                        type="button"
                        className="list-tile clickable"
                        onClick={() => onJumpToSelection({ kind: 'edge', item: f })}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                          <span className="chip sakura">{f.name}</span>
                          <span className="mono muted" style={{ fontSize: 11 }}>
                            score {f.score !== null && f.score !== undefined ? f.score.toFixed(3) : '-'}
                          </span>
                        </div>
                        <div style={{ color: 'var(--text-strong)', fontSize: 13 }}>{f.fact}</div>
                      </button>
                    ))
                  )}
                </div>

                <div className="moe-subcard">
                  <div className="moe-subcard-head">
                    <span className="card-title">命中星核实体 ({searchRes.nodes.length})</span>
                    <span className="chip sky">点击跃迁星图</span>
                  </div>
                  {searchRes.nodes.length === 0 ? (
                    <div className="empty-box">未命中实体节点。</div>
                  ) : (
                    searchRes.nodes.map((n) => (
                      <button
                        key={n.uuid}
                        type="button"
                        className="list-tile clickable"
                        onClick={() => onJumpToSelection({ kind: 'node', item: n })}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                          <strong style={{ color: 'var(--text-strong)', minWidth: 0, overflowWrap: 'anywhere' }}>
                            {n.name}
                          </strong>
                          <span className="chip sky">{n.labels.join(', ')}</span>
                        </div>
                        <div className="muted" style={{ fontSize: 12.5 }}>
                          {n.summary || '暂无实体摘要'}
                        </div>
                      </button>
                    ))
                  )}
                </div>
              </div>
            ) : (
              <div className="empty-box shojo-empty-chibi" style={{ minHeight: 300, justifyContent: 'center' }}>
                <img src="/assets/schale-avatar.jpg?v=7" alt="Astra" className="empty-chibi-img" />
                <div className="card-title">输入关键词开始混合检索</div>
                <div className="muted" style={{ maxWidth: 400, fontSize: 12.5 }}>
                  在左侧输入关键词与时间条件，系统将在实体节点、双时态事实与社区聚类间精准召回并同步高亮图谱。
                </div>
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
};

/* ============================================================================
   3. Sakura Diary Ingest & Workflow Queue Window
   ============================================================================ */

interface IngestViewProps {
  activeGroup: string;
  workflowsEnabled?: boolean;
  onMutated: () => Promise<void>;
  onNotify: NotifyFn;
}

export const IngestView: React.FC<IngestViewProps> = ({
  activeGroup,
  workflowsEnabled = false,
  onMutated,
  onNotify,
}) => {
  const [mode, setMode] = useState<'episode' | 'triplet' | 'queue'>('episode');
  const [busy, setBusy] = useState(false);
  const [confirmResetQueue, setConfirmResetQueue] = useState(false);

  const [epName, setEpName] = useState('');
  const [epSource, setEpSource] = useState<'text' | 'message' | 'json'>('text');
  const [epBody, setEpBody] = useState('');
  const [epRefTime, setEpRefTime] = useState('');
  const [epSaga, setEpSaga] = useState('');
  const [epUpdateComm, setEpUpdateComm] = useState(false);
  const [epSyncMode, setEpSyncMode] = useState(false);

  const [triSrc, setTriSrc] = useState('');
  const [triRel, setTriRel] = useState('RELATES_TO');
  const [triDst, setTriDst] = useState('');
  const [triFact, setTriFact] = useState('');

  const [jobs, setJobs] = useState<JobDTO[]>([]);
  const [doQueueState, setDoQueueState] = useState<unknown>(null);
  const ingestId = useId();

  const loadJobs = async () => {
    setBusy(true);
    try {
      const res = await api.listJobs(activeGroup);
      setJobs(res.jobs);
      setDoQueueState(res.do_queue_state);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    setConfirmResetQueue(false);
  }, [activeGroup, mode]);

  useEffect(() => {
    if (mode === 'queue') void loadJobs();
  }, [mode, activeGroup]);

  const handleIngestEpisode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!epName.trim() || !epBody.trim()) return;
    setBusy(true);
    try {
      const res = await api.ingestEpisode({
        name: epName.trim(),
        episode_body: epBody.trim(),
        source: epSource,
        source_description: '控制台录入',
        group_id: activeGroup,
        reference_time: epRefTime.trim() || undefined,
        saga: epSaga.trim() || undefined,
        update_communities: epUpdateComm,
        sync: epSyncMode,
      });
      onNotify(
        'ok',
        epSyncMode ? `记忆便签「${epName}」已同步入图` : `记忆便签「${epName}」已排队写入`,
        res,
      );
      setEpName('');
      setEpBody('');
      await onMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAddTriplet = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!triSrc.trim() || !triDst.trim() || !triRel.trim() || !triFact.trim()) return;
    setBusy(true);
    try {
      const res = await api.addTriplet({
        source_node_name: triSrc.trim(),
        edge_name: triRel.trim(),
        target_node_name: triDst.trim(),
        fact: triFact.trim(),
        group_id: activeGroup,
      });
      onNotify('ok', `三元组 ${triSrc} -[${triRel}]-> ${triDst} 已写入`, res);
      setTriSrc('');
      setTriDst('');
      setTriFact('');
      await onMutated();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleBuildCommunities = async () => {
    setBusy(true);
    try {
      const res = await api.buildCommunities([activeGroup], workflowsEnabled);
      if (res.mode === 'workflow') {
        onNotify('ok', `已提交异步星云聚类任务（#${String(res.job_id ?? '').slice(0, 8)}），可在队列页查看进度`, res);
        setMode('queue');
        await loadJobs();
      } else {
        onNotify('ok', `分区「${activeGroup}」星云聚类已重建`, res);
        await onMutated();
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResetQueue = async () => {
    setBusy(true);
    try {
      const res = await api.resetJobs(activeGroup);
      setConfirmResetQueue(false);
      onNotify('ok', res.message || `已解锁并清理分区「${activeGroup}」任务队列`, res);
      await loadJobs();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="schale-scroll">
      <section className="schale-page">
        <header className="schale-page-header">
          <div className="page-title-group">
            <span className="page-icon-box">
              <PenLine size={18} strokeWidth={2} />
            </span>
            <div>
              <h1 className="page-heading">记忆录入与任务队列</h1>
              <p className="page-sub">自动抽取实体、双时态冲突演化、向量写入与 DO 串行队列</p>
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <div className="pill-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'episode'}
                className={`pill-tab ${mode === 'episode' ? 'active' : ''}`}
                onClick={() => setMode('episode')}
              >
                记忆事件入图
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'triplet'}
                className={`pill-tab ${mode === 'triplet' ? 'active' : ''}`}
                onClick={() => setMode('triplet')}
              >
                直写三元组 & 社区
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'queue'}
                className={`pill-tab ${mode === 'queue' ? 'active' : ''}`}
                onClick={() => setMode('queue')}
              >
                <Activity size={13} /> 队列任务
              </button>
            </div>
            <span className="skew-tag azure">SECTOR · {activeGroup}</span>
          </div>
        </header>

        <div className="schale-page-body split-right-tip">
          <div className="window-main-pane">
            {mode === 'episode' && (
              <form className="moe-subcard" onSubmit={handleIngestEpisode}>
                <div className="moe-subcard-head">
                  <div>
                    <div className="card-title">写入双时态记忆便签</div>
                    <div className="card-sub">推荐单条 200–350 字精炼事实，规避 Workers CPU 超限并提高召回精度</div>
                  </div>
                  <span className="chip violet mono">add_memory</span>
                </div>

                <div className="grid-2">
                  <div className="field">
                    <label className="field-label" htmlFor={`${ingestId}-ep-name`}>便签标题</label>
                    <input
                      id={`${ingestId}-ep-name`}
                      name="episode_name"
                      className="input"
                      value={epName}
                      onChange={(e) => setEpName(e.target.value)}
                      placeholder="例如：项目部署架构要点"
                      required
                    />
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor={`${ingestId}-ep-source`}>内容格式</label>
                    <select
                      id={`${ingestId}-ep-source`}
                      name="episode_source"
                      className="select"
                      value={epSource}
                      onChange={(e) => setEpSource(e.target.value as 'text' | 'message' | 'json')}
                    >
                      <option value="text">纯文本 (text)</option>
                      <option value="message">对话消息 (message)</option>
                      <option value="json">结构化 JSON (json)</option>
                    </select>
                  </div>
                </div>

                <div className="field">
                  <label className="field-label" htmlFor={`${ingestId}-ep-body`}>记忆正文</label>
                  <textarea
                    id={`${ingestId}-ep-body`}
                    name="episode_body"
                    className="textarea"
                    style={{ minHeight: 160 }}
                    value={epBody}
                    onChange={(e) => setEpBody(e.target.value)}
                    placeholder="写下想让小樱牢记在云端图谱中的事实、决策或排障要点..."
                    required
                  />
                </div>

                <div className="grid-2">
                  <div className="field">
                    <label className="field-label" htmlFor={`${ingestId}-ep-reftime`}>事件时间 (ISO UTC，可选)</label>
                    <input
                      id={`${ingestId}-ep-reftime`}
                      name="reference_time"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      className="input mono"
                      value={epRefTime}
                      onChange={(e) => setEpRefTime(e.target.value)}
                      placeholder="留空默认当前时间"
                    />
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor={`${ingestId}-ep-saga`}>故事线 Saga（可选）</label>
                    <input
                      id={`${ingestId}-ep-saga`}
                      name="saga"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      className="input mono"
                      value={epSaga}
                      onChange={(e) => setEpSaga(e.target.value)}
                      placeholder="串联同一专题的记忆链"
                    />
                  </div>
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                    <label className="check-row" htmlFor={`${ingestId}-ep-comm`}>
                      <input
                        id={`${ingestId}-ep-comm`}
                        name="update_communities"
                        type="checkbox"
                        checked={epUpdateComm}
                        onChange={(e) => setEpUpdateComm(e.target.checked)}
                      />
                      入图后刷新社区星云
                    </label>
                    <label className="check-row" htmlFor={`${ingestId}-ep-sync`}>
                      <input
                        id={`${ingestId}-ep-sync`}
                        name="sync_mode"
                        type="checkbox"
                        checked={epSyncMode}
                        onChange={(e) => setEpSyncMode(e.target.checked)}
                      />
                      同步直跑（不入 Workflow 队列）
                    </label>
                  </div>

                  <button type="submit" className="btn-primary" disabled={busy}>
                    <Power size={14} /> 提交记忆入图
                  </button>
                </div>
              </form>
            )}

            {mode === 'triplet' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                <form className="moe-subcard" onSubmit={handleAddTriplet}>
                  <div className="moe-subcard-head">
                    <div className="card-title">直接写入事实三元组</div>
                    <span className="chip violet mono">add_triplet</span>
                  </div>
                  <div className="grid-2">
                    <div className="field">
                      <label className="field-label" htmlFor={`${ingestId}-tri-src`}>源实体</label>
                      <input
                        id={`${ingestId}-tri-src`}
                        name="source_node_name"
                        className="input"
                        value={triSrc}
                        onChange={(e) => setTriSrc(e.target.value)}
                        required
                      />
                    </div>
                    <div className="field">
                      <label className="field-label" htmlFor={`${ingestId}-tri-dst`}>目标实体</label>
                      <input
                        id={`${ingestId}-tri-dst`}
                        name="target_node_name"
                        className="input"
                        value={triDst}
                        onChange={(e) => setTriDst(e.target.value)}
                        required
                      />
                    </div>
                  </div>
                  <div className="grid-2">
                    <div className="field">
                      <label className="field-label" htmlFor={`${ingestId}-tri-rel`}>关系类型</label>
                      <input
                        id={`${ingestId}-tri-rel`}
                        name="edge_name"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        className="input mono"
                        value={triRel}
                        onChange={(e) => setTriRel(e.target.value)}
                        required
                      />
                    </div>
                    <div className="field">
                      <label className="field-label" htmlFor={`${ingestId}-tri-fact`}>事实陈述</label>
                      <input
                        id={`${ingestId}-tri-fact`}
                        name="fact"
                        className="input"
                        value={triFact}
                        onChange={(e) => setTriFact(e.target.value)}
                        required
                      />
                    </div>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                    <button type="submit" className="btn-primary" disabled={busy}>
                      写入三元组
                    </button>
                  </div>
                </form>

                <div className="moe-subcard">
                  <div className="moe-subcard-head">
                    <div style={{ minWidth: 0 }}>
                      <div className="card-title">社区星云聚类重建</div>
                      <div className="card-sub">对当前分区执行标签传播算法生成高层社区星云摘要</div>
                    </div>
                    <button
                      type="button"
                      className="btn-candy-sky btn-sm"
                      style={{ maxWidth: '100%' }}
                      disabled={busy}
                      onClick={() => void handleBuildCommunities()}
                    >
                      <Layers size={14} style={{ flexShrink: 0 }} />
                      <span className="btn-truncate">重建「{activeGroup}」星云</span>
                    </button>
                  </div>
                </div>
              </div>
            )}

            {mode === 'queue' && (
              <div className="moe-subcard">
                <div className="moe-subcard-head">
                  <div style={{ minWidth: 0 }}>
                    <div className="card-title">Workflows + DO 串行队列状态</div>
                    <div className="card-sub">同分区任务严格 FIFO 串行，彻底防止并发写入冲突</div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', minWidth: 0, maxWidth: '100%' }}>
                    {!confirmResetQueue ? (
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        disabled={busy}
                        onClick={() => setConfirmResetQueue(true)}
                      >
                        <Trash2 size={13} /> 解锁重置队列
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn-danger btn-sm"
                          style={{ maxWidth: '100%' }}
                          disabled={busy}
                          onClick={() => void handleResetQueue()}
                        >
                          <span className="btn-truncate">确认解锁「{activeGroup}」</span>
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          disabled={busy}
                          onClick={() => setConfirmResetQueue(false)}
                        >
                          取消
                        </button>
                      </>
                    )}
                    <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={() => void loadJobs()}>
                      <RefreshCw size={13} /> 刷新
                    </button>
                  </div>
                </div>
                {doQueueState !== null && (
                  <pre className="code-box" style={{ maxHeight: 110 }}>
                    {JSON.stringify(doQueueState, null, 2)}
                  </pre>
                )}
                {jobs.length === 0 ? (
                  <div className="empty-box shojo-empty-chibi">
                    <img src="/assets/schale-avatar.jpg?v=7" alt="Astra" className="empty-chibi-img" />
                    <div className="muted">当前分区暂无异步任务记录。</div>
                  </div>
                ) : (
                  jobs.map((job) => (
                    <button
                      key={job.job_id}
                      type="button"
                      className="list-tile clickable"
                      onClick={() => onNotify('ok', `已载入任务 ${job.job_id.slice(0, 8)} 详情`, job)}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong style={{ color: 'var(--text-strong)', minWidth: 0, overflowWrap: 'anywhere' }}>
                          {job.job_type === 'episode' ? '记忆便签入图' : '星云聚类构建'}{' '}
                          <span className="mono muted" style={{ fontSize: 11.5 }}>
                            #{job.job_id.slice(0, 8)}
                          </span>
                        </strong>
                        <span
                          className={`chip ${
                            job.status === 'completed'
                              ? 'mint'
                              : job.status === 'failed'
                                ? 'rose'
                                : 'amber'
                          }`}
                        >
                          {JOB_STATUS_TEXT[job.status]}
                        </span>
                      </div>
                      <div className="mono muted" style={{ fontSize: 11 }}>
                        {job.group_id} · {job.created_at.slice(0, 19).replace('T', ' ')}
                      </div>
                      {job.error_message && <div className="feedback-box error">{job.error_message}</div>}
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          {/* Right Companion Memo Card */}
          <aside className="schale-card companion-tip-card">
            <img src="/assets/schale-avatar.jpg?v=7" alt="Astra" className="companion-tip-avatar" />
            <div className="card-title" style={{ textAlign: 'center' }}>录入指南</div>
            <p className="muted" style={{ margin: 0, fontSize: 12.5, lineHeight: 1.7 }}>
              每条录入事件都会经过 Durable Object 按分区 FIFO 排队，由模型抽取实体与双时态事实边，新事实冲突时会自动标注旧事实失效时间而不丢失历史。
            </p>
            <div className="list-tile" style={{ width: '100%' }}>
              <strong style={{ fontSize: 12, color: 'var(--azure)' }}>最佳实践</strong>
              <span className="muted" style={{ fontSize: 12 }}>
                单条控约 200–350 字并聚焦单一主题，可兼顾 Workers 性能与召回精准度。
              </span>
            </div>
            <button
              type="button"
              className="btn-ghost btn-sm"
              style={{ width: '100%' }}
              disabled={busy}
              onClick={() => void handleBuildCommunities()}
            >
              <Layers size={13} /> 重建当前分区社区摘要
            </button>
          </aside>
        </div>
      </section>
    </div>
  );
};

/* ============================================================================
   4. Split Anime Atelier Settings Window (Left Category Nav + Right Candy Form)
   ============================================================================ */

interface SettingsViewProps {
  activeGroup: string;
  passcodeStatus: PasscodeStatusDTO;
  onMutated: () => Promise<void>;
  onTokenChanged: (token: string) => void;
  onPasscodeChanged: (status: PasscodeStatusDTO) => void;
  onLockConsole: () => void;
  onNotify: NotifyFn;
}

const PASSCODE_DAY_PRESETS = [1, 7, 15, 30] as const;

function formatLocalDateTime(iso: string | null | undefined): string {
  if (!iso) return '未生效';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  activeGroup,
  passcodeStatus,
  onMutated,
  onTokenChanged,
  onPasscodeChanged,
  onLockConsole,
  onNotify,
}) => {
  const [section, setSection] = useState<'db' | 'llm' | 'passcode' | 'mcp' | 'ontology'>('db');
  const [busy, setBusy] = useState(false);
  const [pendingAction, setPendingAction] = useState<
    | null
    | 'test-db'
    | 'save-db'
    | 'clear-db'
    | 'init-schema'
    | 'test-llm'
    | 'save-llm'
    | 'clear-key'
    | 'reindex'
    | 'save-passcode'
    | 'clear-passcode'
    | 'clear-group'
  >(null);
  const [confirmClearDb, setConfirmClearDb] = useState(false);
  const [confirmClearToken, setConfirmClearToken] = useState(false);
  const [confirmClearGroup, setConfirmClearGroup] = useState(false);
  const [dbFeedback, setDbFeedback] = useState<{ kind: 'loading' | 'ok' | 'error'; lines: string[] } | null>(null);
  const [llmFeedback, setLlmFeedback] = useState<{ kind: 'loading' | 'ok' | 'error'; lines: string[] } | null>(null);
  const [passcodeFeedback, setPasscodeFeedback] = useState<{ kind: 'loading' | 'ok' | 'error'; lines: string[] } | null>(null);

  const [runtimeCfg, setRuntimeCfg] = useState<RuntimeConfigDTO | null>(null);
  const [mysqlUriInput, setMysqlUriInput] = useState('');
  const [mysqlHost, setMysqlHost] = useState('');
  const [mysqlPort, setMysqlPort] = useState('3306');
  const [mysqlUser, setMysqlUser] = useState('');
  const [mysqlPassword, setMysqlPassword] = useState('');
  const [mysqlDatabase, setMysqlDatabase] = useState('');
  const [mysqlSsl, setMysqlSsl] = useState(false);

  const [openaiBaseUrl, setOpenaiBaseUrl] = useState('https://api.openai.com/v1');
  const [openaiApiKey, setOpenaiApiKey] = useState('');
  const [llmModel, setLlmModel] = useState('gpt-4.1-mini');
  const [llmSmallModel, setLlmSmallModel] = useState('gpt-4.1-nano');
  const [embedderProvider, setEmbedderProvider] = useState<'openai' | 'workers_ai'>('openai');
  const [embeddingBaseUrl, setEmbeddingBaseUrl] = useState('');
  const [embeddingApiKey, setEmbeddingApiKey] = useState('');
  const [embeddingModel, setEmbeddingModel] = useState('text-embedding-3-small');
  const [embeddingDim, setEmbeddingDim] = useState('1536');

  const [passcodeInput, setPasscodeInput] = useState('');
  const [passcodeConfirm, setPasscodeConfirm] = useState('');
  const [confirmBlurred, setConfirmBlurred] = useState(false);
  const [showPasscode, setShowPasscode] = useState(false);
  const [rememberDays, setRememberDays] = useState<number>(passcodeStatus.remember_days || 7);
  const [confirmDisablePasscode, setConfirmDisablePasscode] = useState(false);
  const passcodeInputRef = useRef<HTMLInputElement | null>(null);
  const passcodeConfirmRef = useRef<HTMLInputElement | null>(null);
  const passcodeInputId = useId();
  const passcodeConfirmId = useId();
  const passcodeDaysId = useId();
  const passcodeHintId = useId();
  const mysqlUriId = useId();
  const mysqlHostId = useId();
  const mysqlPortId = useId();
  const mysqlDbId = useId();
  const mysqlUserId = useId();
  const mysqlPassId = useId();
  const mysqlSslId = useId();
  const openaiBaseUrlId = useId();
  const openaiKeyId = useId();
  const llmModelId = useId();
  const llmSmallModelId = useId();
  const embedProviderId = useId();
  const embedDimId = useId();
  const workersAiPresetId = useId();
  const embedModelId = useId();
  const embedBaseUrlId = useId();
  const embedKeyId = useId();
  const mcpUrlId = useId();
  const serverAuthTokenId = useId();
  const localAuthTokenId = useId();
  const ontologyTextId = useId();

  const [serverAuthTokenInput, setServerAuthTokenInput] = useState('');
  const [authToken, setAuthToken] = useState(loadStoredToken());
  const [ontologyText, setOntologyText] = useState('');

  useEffect(() => {
    setConfirmClearGroup(false);
    setConfirmClearDb(false);
    setConfirmClearToken(false);
    setConfirmDisablePasscode(false);
  }, [activeGroup, section]);

  const applyRuntimeConfig = (cfg: RuntimeConfigDTO) => {
    setRuntimeCfg(cfg);
    setMysqlHost(cfg.mysql_host || '');
    setMysqlPort(String(cfg.mysql_port || 3306));
    setMysqlUser(cfg.mysql_user || '');
    setMysqlDatabase(cfg.mysql_database || '');
    setMysqlSsl(Boolean(cfg.mysql_ssl));
    setOpenaiBaseUrl(cfg.openai_base_url || 'https://api.openai.com/v1');
    setLlmModel(cfg.llm_model || 'gpt-4.1-mini');
    setLlmSmallModel(cfg.llm_small_model || 'gpt-4.1-nano');
    setEmbedderProvider(cfg.embedder_provider || 'openai');
    setEmbeddingBaseUrl(cfg.embedding_base_url || '');
    setEmbeddingModel(cfg.embedding_model || 'text-embedding-3-small');
    setEmbeddingDim(String(cfg.embedding_dim || 1536));
    if (typeof cfg.console_passcode_remember_days === 'number') {
      setRememberDays(cfg.console_passcode_remember_days);
    }
  };

  useEffect(() => {
    let cancelled = false;
    void api.getConfig().then((cfg) => {
      if (!cancelled) applyRuntimeConfig(cfg);
    }).catch(() => {});
    void api
      .getOntology(activeGroup)
      .then((cfg) => {
        if (cancelled) return;
        setOntologyText(
          JSON.stringify(
            {
              entity_types: cfg.entity_types,
              edge_types: cfg.edge_types,
              edge_type_map: cfg.edge_type_map,
            },
            null,
            2,
          ),
        );
      })
      .catch((err) => {
        if (cancelled) return;
        setOntologyText(
          JSON.stringify({ entity_types: [], edge_types: [], edge_type_map: [] }, null, 2),
        );
        onNotify('error', err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [activeGroup]);

  const handleParseMysqlUri = () => {
    const raw = mysqlUriInput.trim();
    if (!raw) return;
    try {
      if (!/^mysql2?:\/\//i.test(raw)) throw new Error('连接串必须以 mysql:// 开头');
      const url = new URL(raw.replace(/^mysql2?:\/\//i, 'http://'));
      setMysqlHost(url.hostname);
      setMysqlPort(url.port || '3306');
      setMysqlUser(decodeURIComponent(url.username));
      if (url.password) setMysqlPassword(decodeURIComponent(url.password));
      setMysqlDatabase(decodeURIComponent(url.pathname.replace(/^\/+/, '')));
      const sslParam = (
        url.searchParams.get('ssl') ??
        url.searchParams.get('ssl-mode') ??
        url.searchParams.get('sslmode') ??
        ''
      ).toLowerCase();
      setMysqlSsl(['true', '1', 'required', 'require'].includes(sslParam));
      setMysqlUriInput('');
      onNotify('ok', '连接串已解析填充');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleTestDb = async () => {
    setBusy(true);
    setPendingAction('test-db');
    setDbFeedback({ kind: 'loading', lines: ['正在探测 MySQL 5.7 连通性...'] });
    try {
      const payload: Record<string, unknown> = mysqlUriInput.trim()
        ? { mysql_uri: mysqlUriInput.trim() }
        : {
            mysql_host: mysqlHost.trim() || undefined,
            mysql_port: Number.parseInt(mysqlPort, 10) || 3306,
            mysql_user: mysqlUser.trim() || undefined,
            mysql_password: mysqlPassword || undefined,
            mysql_database: mysqlDatabase.trim() || undefined,
            mysql_ssl: mysqlSsl,
          };
      const res = await api.testDb(payload);
      const msg = res.message || `连接成功（${res.latency_ms} ms）`;
      setDbFeedback({ kind: 'ok', lines: [`✔ ${msg}`] });
      onNotify('ok', msg, res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setDbFeedback({ kind: 'error', lines: [`✘ ${msg}`] });
      onNotify('error', msg);
    } finally {
      setBusy(false);
      setPendingAction(null);
    }
  };

  const handleSaveDb = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setPendingAction('save-db');
    setDbFeedback({ kind: 'loading', lines: ['正在保存数据库配置到云端 D1...'] });
    try {
      const payload: Record<string, unknown> = mysqlUriInput.trim()
        ? { mysql_uri: mysqlUriInput.trim() }
        : {
            mysql_host: mysqlHost.trim(),
            mysql_port: Number.parseInt(mysqlPort, 10) || 3306,
            mysql_user: mysqlUser.trim(),
            mysql_database: mysqlDatabase.trim(),
            mysql_ssl: mysqlSsl,
            ...(mysqlPassword ? { mysql_password: mysqlPassword } : {}),
          };
      const res = await api.saveConfig(payload);
      applyRuntimeConfig(res.config);
      setMysqlPassword('');
      setMysqlUriInput('');
      setDbFeedback({ kind: 'ok', lines: ['✔ 数据库配置已持久化到云端并生效'] });
      onNotify('ok', '数据库配置已保存', res);
      await onMutated();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setDbFeedback({ kind: 'error', lines: [`✘ ${msg}`] });
      onNotify('error', msg);
    } finally {
      setBusy(false);
      setPendingAction(null);
    }
  };

  const handleTestLlm = async () => {
    setBusy(true);
    setPendingAction('test-llm');
    setLlmFeedback({ kind: 'loading', lines: ['正在探测对话与向量模型连通性...'] });
    try {
      const res = await api.testLlm({
        openai_base_url: openaiBaseUrl.trim() || undefined,
        openai_api_key: openaiApiKey.trim() || undefined,
        llm_model: llmModel.trim() || undefined,
        embedder_provider: embedderProvider,
        embedding_base_url: embeddingBaseUrl.trim() || undefined,
        embedding_api_key: embeddingApiKey.trim() || undefined,
        embedding_model: embeddingModel.trim() || undefined,
        embedding_dim: Number.parseInt(embeddingDim, 10) || 1536,
      });
      const lines = [
        res.llm.ok
          ? `✔ 对话模型 [${res.llm.model}] 正常（${res.llm.latency_ms} ms）`
          : `✘ 对话模型 [${res.llm.model}] 失败：${res.llm.error ?? '未知错误'}`,
        res.embedding.ok
          ? `✔ 向量模型 [${res.embedding.model}] 正常（实测 ${res.embedding.actual_dim} 维，${res.embedding.latency_ms} ms${
              res.embedding.dim_mismatch ? `；⚠ 与配置 ${res.embedding.configured_dim} 不符` : ''
            }）`
          : `✘ 向量模型 [${res.embedding.model}] 失败：${res.embedding.error ?? '未知错误'}`,
      ];
      setLlmFeedback({ kind: res.ok ? 'ok' : 'error', lines });
      onNotify(res.ok ? 'ok' : 'error', res.message, res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setLlmFeedback({ kind: 'error', lines: [`✘ ${msg}`] });
      onNotify('error', msg);
    } finally {
      setBusy(false);
      setPendingAction(null);
    }
  };

  const handleSaveLlm = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setPendingAction('save-llm');
    setLlmFeedback({ kind: 'loading', lines: ['正在保存模型与向量引擎配置...'] });
    try {
      const res = await api.saveConfig({
        openai_base_url: openaiBaseUrl.trim(),
        ...(openaiApiKey.trim() ? { openai_api_key: openaiApiKey.trim() } : {}),
        llm_model: llmModel.trim(),
        llm_small_model: llmSmallModel.trim(),
        embedder_provider: embedderProvider,
        embedding_base_url: embeddingBaseUrl.trim(),
        ...(embeddingApiKey.trim() ? { embedding_api_key: embeddingApiKey.trim() } : {}),
        embedding_model: embeddingModel.trim(),
        embedding_dim: Number.parseInt(embeddingDim, 10) || 1536,
      });
      applyRuntimeConfig(res.config);
      setOpenaiApiKey('');
      setEmbeddingApiKey('');
      setLlmFeedback({ kind: 'ok', lines: ['✔ 模型与向量引擎配置已保存'] });
      onNotify('ok', '模型配置已保存', res);
      await onMutated();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setLlmFeedback({ kind: 'error', lines: [`✘ ${msg}`] });
      onNotify('error', msg);
    } finally {
      setBusy(false);
      setPendingAction(null);
    }
  };

  const isPasscodeEnabled = Boolean(runtimeCfg?.has_console_passcode ?? passcodeStatus.enabled);
  const localPasscodeSession = loadStoredPasscodeSession();
  const effectiveExpiresAt = passcodeStatus.expires_at ?? localPasscodeSession?.expiresAt ?? null;
  const confirmMismatch =
    confirmBlurred &&
    passcodeInput.trim().length > 0 &&
    passcodeConfirm.trim() !== passcodeInput.trim();

  const handleSavePasscode = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const nextCode = passcodeInput.trim();
    const confirmCode = passcodeConfirm.trim();
    const clampedDays = Math.min(30, Math.max(1, Math.trunc(rememberDays) || 7));

    if (!isPasscodeEnabled && !nextCode) {
      setPasscodeFeedback({ kind: 'error', lines: ['✘ 请先输入要设置的访问口令'] });
      passcodeInputRef.current?.focus();
      return;
    }

    if (nextCode && nextCode !== confirmCode) {
      setConfirmBlurred(true);
      setPasscodeFeedback({ kind: 'error', lines: ['✘ 两次输入的访问口令不一致，请核对后重试'] });
      passcodeConfirmRef.current?.focus();
      return;
    }

    setBusy(true);
    setPendingAction('save-passcode');
    setPasscodeFeedback({ kind: 'loading', lines: ['正在加密保存访问口令并签发本机免验证凭证...'] });
    try {
      const res = await api.updatePasscode({
        ...(nextCode ? { passcode: nextCode } : {}),
        remember_days: clampedDays,
      });
      if (res.session_token && res.expires_at) {
        saveStoredPasscodeSession({
          token: res.session_token,
          expiresAt: res.expires_at,
          rememberDays: res.remember_days,
        });
      }
      applyRuntimeConfig(res.config);
      onPasscodeChanged({
        enabled: res.enabled,
        authenticated: true,
        remember_days: res.remember_days,
        expires_at: res.expires_at,
        updated_at: res.config.console_passcode_updated_at ?? null,
      });
      setPasscodeInput('');
      setPasscodeConfirm('');
      setConfirmBlurred(false);
      setConfirmDisablePasscode(false);
      setPasscodeFeedback({
        kind: 'ok',
        lines: [
          `✔ ${res.message}`,
          res.expires_at
            ? `本机免验证有效期至：${formatLocalDateTime(res.expires_at)}（仅保存在本机浏览器）`
            : '',
        ].filter(Boolean),
      });
      onNotify('ok', res.message, {
        enabled: res.enabled,
        remember_days: res.remember_days,
        expires_at: res.expires_at,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setPasscodeFeedback({ kind: 'error', lines: [`✘ ${msg}`] });
      onNotify('error', msg);
    } finally {
      setBusy(false);
      setPendingAction(null);
    }
  };

  const handleDisablePasscode = async () => {
    setBusy(true);
    setPendingAction('clear-passcode');
    setPasscodeFeedback({ kind: 'loading', lines: ['正在关闭访问口令保护...'] });
    try {
      const res = await api.updatePasscode({ clear_passcode: true });
      clearStoredPasscodeSession();
      applyRuntimeConfig(res.config);
      onPasscodeChanged({
        enabled: false,
        authenticated: true,
        remember_days: res.remember_days,
        expires_at: null,
        updated_at: res.config.console_passcode_updated_at ?? null,
      });
      setPasscodeInput('');
      setPasscodeConfirm('');
      setConfirmBlurred(false);
      setConfirmDisablePasscode(false);
      setPasscodeFeedback({ kind: 'ok', lines: [`✔ ${res.message}`] });
      onNotify('ok', res.message);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setPasscodeFeedback({ kind: 'error', lines: [`✘ ${msg}`] });
      onNotify('error', msg);
    } finally {
      setBusy(false);
      setPendingAction(null);
    }
  };

  const mcpUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/mcp`
      : 'https://your-worker.workers.dev/mcp';

  const navMenus: Array<{
    id: 'db' | 'llm' | 'passcode' | 'mcp' | 'ontology';
    label: string;
    sub: string;
    badge?: string;
    icon: React.ComponentType<{ size?: number }>;
  }> = [
    {
      id: 'db',
      label: 'MySQL 5.7 数据库',
      sub: '记忆库与 16 张表',
      badge: runtimeCfg?.database_configured ? '已连' : '待配',
      icon: Database,
    },
    {
      id: 'llm',
      label: '大模型与 Workers AI',
      sub: '推理与免费向量',
      badge: runtimeCfg?.has_openai_api_key ? '就绪' : undefined,
      icon: Cpu,
    },
    {
      id: 'passcode',
      label: '访问口令门禁',
      sub: '1–30 天本机免验',
      badge: isPasscodeEnabled ? '已锁' : '关闭',
      icon: Lock,
    },
    {
      id: 'mcp',
      label: 'MCP 26 工具接入',
      sub: '地址与 API 令牌',
      icon: PlugZap,
    },
    {
      id: 'ontology',
      label: '自定义本体 Schema',
      sub: `分区：${activeGroup}`,
      icon: FileCode2,
    },
  ];

  return (
    <div className="schale-scroll">
      <section className="schale-page">
        <header className="schale-page-header">
          <div className="page-title-group">
            <span className="page-icon-box">
              <Settings size={18} strokeWidth={2} />
            </span>
            <div>
              <h1 className="page-heading">系统与安全设置</h1>
              <p className="page-sub">网页配置持久化于 Cloudflare D1 (CONFIG_DB)，换设备验证即完整同步</p>
            </div>
          </div>
          <span className="skew-tag azure">
            {(runtimeCfg?.config_store_backend ?? passcodeStatus.config_store_backend) === 'd1'
              ? 'D1 · CONFIG_DB'
              : 'SQLITE DO'}
          </span>
        </header>

        <div className="schale-page-body split-settings">
          {/* Left Vertical Category Menu */}
          <aside className="settings-sidebar">
            <div className="settings-menu-list">
              {navMenus.map(({ id, label, sub, badge, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  className={`settings-menu-item ${section === id ? 'active' : ''}`}
                  onClick={() => setSection(id)}
                >
                  <span className="settings-menu-ico">
                    <Icon size={16} />
                  </span>
                  <span className="settings-menu-text">
                    <strong>{label}</strong>
                    <small>{sub}</small>
                  </span>
                  {badge && <span className="settings-menu-badge">{badge}</span>}
                </button>
              ))}
            </div>

            <div className="settings-chibi-note">
              <img src="/assets/schale-avatar.jpg?v=7" alt="Astra" className="codex-mini-chibi" />
              <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                密码与口令均只以哈希或密文保存在云端，绝不在前端回显明文。
              </div>
            </div>
          </aside>

          {/* Right Focused Configuration Pane */}
          <div className="window-main-pane">
            {section === 'db' && (
              <form className="moe-subcard" onSubmit={handleSaveDb}>
                <div className="moe-subcard-head">
                  <div>
                    <div className="card-title">MySQL 5.7 数据库连接</div>
                    <div className="card-sub">连接配置持久化在 Cloudflare D1，绝不回传明文密码</div>
                  </div>
                  <span className={`chip ${runtimeCfg?.database_configured ? 'mint' : 'rose'}`}>
                    {runtimeCfg ? DB_SOURCE_LABEL[runtimeCfg.database_source] : '读取中'}
                  </span>
                </div>

                <div className="field">
                  <label className="field-label" htmlFor={mysqlUriId}>
                    快捷粘贴连接串
                  </label>
                  <div className="input-row">
                    <input
                      id={mysqlUriId}
                      name="mysql_uri"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      className="input mono"
                      value={mysqlUriInput}
                      onChange={(e) => setMysqlUriInput(e.target.value)}
                      placeholder="mysql://user:pass@host:3306/database"
                    />
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={handleParseMysqlUri}
                      disabled={!mysqlUriInput.trim()}
                    >
                      解析填充
                    </button>
                  </div>
                </div>

                <div className="grid-2">
                  <div className="field">
                    <label className="field-label" htmlFor={mysqlHostId}>
                      主机地址
                    </label>
                    <input
                      id={mysqlHostId}
                      name="mysql_host"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      className="input mono"
                      value={mysqlHost}
                      onChange={(e) => setMysqlHost(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor={mysqlPortId}>
                      端口
                    </label>
                    <input
                      id={mysqlPortId}
                      name="mysql_port"
                      className="input mono"
                      type="number"
                      value={mysqlPort}
                      onChange={(e) => setMysqlPort(e.target.value)}
                    />
                  </div>
                </div>

                <div className="grid-2">
                  <div className="field">
                    <label className="field-label" htmlFor={mysqlDbId}>
                      数据库名
                    </label>
                    <input
                      id={mysqlDbId}
                      name="mysql_database"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      className="input mono"
                      value={mysqlDatabase}
                      onChange={(e) => setMysqlDatabase(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor={mysqlUserId}>
                      用户名
                    </label>
                    <input
                      id={mysqlUserId}
                      name="mysql_user"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      className="input mono"
                      value={mysqlUser}
                      onChange={(e) => setMysqlUser(e.target.value)}
                    />
                  </div>
                </div>

                <div className="field">
                  <label className="field-label" htmlFor={mysqlPassId}>
                    密码{runtimeCfg?.has_mysql_password ? ' · 已保存' : ''}
                  </label>
                  <input
                    id={mysqlPassId}
                    name="mysql_password"
                    autoComplete="new-password"
                    className="input"
                    type="password"
                    value={mysqlPassword}
                    onChange={(e) => setMysqlPassword(e.target.value)}
                    placeholder={runtimeCfg?.has_mysql_password ? '留空保持原密码不变' : '输入密码'}
                  />
                </div>

                <label className="check-row" htmlFor={mysqlSslId}>
                  <input id={mysqlSslId} name="mysql_ssl" type="checkbox" checked={mysqlSsl} onChange={(e) => setMysqlSsl(e.target.checked)} />
                  启用 TLS / SSL 加密连接
                </label>

                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  <button type="button" className="btn-ghost" disabled={busy} onClick={() => void handleTestDb()}>
                    <CheckCircle2 size={14} /> {pendingAction === 'test-db' ? '探测中...' : '测试连接'}
                  </button>
                  <button type="submit" className="btn-primary" disabled={busy}>
                    <Save size={14} /> {pendingAction === 'save-db' ? '保存中...' : '保存数据库配置'}
                  </button>
                  <button
                    type="button"
                    className="btn-candy-sky"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      setPendingAction('init-schema');
                      setDbFeedback({ kind: 'loading', lines: ['正在初始化全部 16 张图谱与工程复利表...'] });
                      try {
                        const res = await api.initSchema();
                        setDbFeedback({ kind: 'ok', lines: [`✔ ${res.message}`] });
                        onNotify('ok', res.message, res);
                        await onMutated();
                      } catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        setDbFeedback({ kind: 'error', lines: [`✘ ${msg}`] });
                        onNotify('error', msg);
                      } finally {
                        setBusy(false);
                        setPendingAction(null);
                      }
                    }}
                  >
                    <Database size={14} /> 一键初始化 16 张表
                  </button>
                  {runtimeCfg?.database_source === 'console' && (
                    !confirmClearDb ? (
                      <button
                        type="button"
                        className="btn-ghost"
                        disabled={busy}
                        onClick={() => setConfirmClearDb(true)}
                      >
                        <Trash2 size={14} /> 清除云端数据库配置
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn-danger"
                          disabled={busy}
                          onClick={async () => {
                            setBusy(true);
                            setPendingAction('clear-db');
                            try {
                              const res = await api.saveConfig({ clear_mysql_config: true });
                              applyRuntimeConfig(res.config);
                              setMysqlPassword('');
                              setMysqlUriInput('');
                              setConfirmClearDb(false);
                              setDbFeedback({ kind: 'ok', lines: ['✔ 已清除控制台保存的 MySQL 配置'] });
                              onNotify('ok', '已清除控制台数据库配置', res);
                              await onMutated();
                            } catch (err) {
                              const msg = err instanceof Error ? err.message : String(err);
                              setDbFeedback({ kind: 'error', lines: [`✘ ${msg}`] });
                              onNotify('error', msg);
                            } finally {
                              setBusy(false);
                              setPendingAction(null);
                            }
                          }}
                        >
                          确认清除配置
                        </button>
                        <button
                          type="button"
                          className="btn-ghost"
                          disabled={busy}
                          onClick={() => setConfirmClearDb(false)}
                        >
                          取消
                        </button>
                      </>
                    )
                  )}
                </div>

                {dbFeedback && (
                  <div className={`feedback-box ${dbFeedback.kind}`} role="status" aria-live="polite">
                    {dbFeedback.lines.map((l, i) => (
                      <div key={i}>{l}</div>
                    ))}
                  </div>
                )}
              </form>
            )}

            {section === 'llm' && (
              <form className="moe-subcard" onSubmit={handleSaveLlm}>
                <div className="moe-subcard-head">
                  <div>
                    <div className="card-title">大模型与向量引擎</div>
                    <div className="card-sub">支持任意 OpenAI 兼容接口 + Cloudflare Workers AI 每日免费向量</div>
                  </div>
                  <span className={`chip ${runtimeCfg?.has_openai_api_key ? 'mint' : 'amber'}`}>
                    {runtimeCfg?.has_openai_api_key ? '密钥就绪' : '未填 Key'}
                  </span>
                </div>

                <div className="grid-2">
                  <div className="field">
                    <label className="field-label" htmlFor={openaiBaseUrlId}>
                      API Base URL
                    </label>
                    <input
                      id={openaiBaseUrlId}
                      name="openai_base_url"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      className="input mono"
                      value={openaiBaseUrl}
                      onChange={(e) => setOpenaiBaseUrl(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor={openaiKeyId}>
                      API Key{runtimeCfg?.openai_api_key_hint ? ` (${runtimeCfg.openai_api_key_hint})` : ''}
                    </label>
                    <div className="input-row">
                      <input
                        id={openaiKeyId}
                        name="openai_api_key"
                        autoComplete="new-password"
                        className="input"
                        type="password"
                        value={openaiApiKey}
                        onChange={(e) => setOpenaiApiKey(e.target.value)}
                        placeholder={runtimeCfg?.has_openai_api_key ? '留空保持不变' : 'sk-...'}
                      />
                      {runtimeCfg?.openai_api_key_source === 'console' && (
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          disabled={busy}
                          aria-label="清除主 API Key"
                          onClick={async () => {
                            setBusy(true);
                            setPendingAction('clear-key');
                            try {
                              const res = await api.saveConfig({ clear_openai_api_key: true });
                              applyRuntimeConfig(res.config);
                              setOpenaiApiKey('');
                              setLlmFeedback({ kind: 'ok', lines: ['✔ 已清除主模型 API Key'] });
                              onNotify('ok', '已清除主模型 API Key', res);
                              await onMutated();
                            } catch (err) {
                              const msg = err instanceof Error ? err.message : String(err);
                              setLlmFeedback({ kind: 'error', lines: [`✘ ${msg}`] });
                              onNotify('error', msg);
                            } finally {
                              setBusy(false);
                              setPendingAction(null);
                            }
                          }}
                        >
                          清除
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                <div className="grid-2">
                  <div className="field">
                    <label className="field-label" htmlFor={llmModelId}>
                      主推理模型
                    </label>
                    <input
                      id={llmModelId}
                      name="llm_model"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      className="input mono"
                      value={llmModel}
                      onChange={(e) => setLlmModel(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor={llmSmallModelId}>
                      轻量模型
                    </label>
                    <input
                      id={llmSmallModelId}
                      name="llm_small_model"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      className="input mono"
                      value={llmSmallModel}
                      onChange={(e) => setLlmSmallModel(e.target.value)}
                    />
                  </div>
                </div>

                <div className="grid-2">
                  <div className="field">
                    <label className="field-label" htmlFor={embedProviderId}>
                      向量引擎
                    </label>
                    <select
                      id={embedProviderId}
                      name="embedder_provider"
                      className="select"
                      value={embedderProvider}
                      onChange={(e) => {
                        const next = e.target.value as 'openai' | 'workers_ai';
                        setEmbedderProvider(next);
                        if (next === 'workers_ai' && !embeddingModel.startsWith('@cf/')) {
                          setEmbeddingModel('@cf/baai/bge-m3');
                          setEmbeddingDim('1024');
                        } else if (next === 'openai' && embeddingModel.startsWith('@cf/')) {
                          setEmbeddingModel('text-embedding-3-small');
                          setEmbeddingDim('1536');
                        }
                      }}
                    >
                      <option value="openai">OpenAI 兼容接口</option>
                      <option value="workers_ai">Cloudflare Workers AI（每日免费额度）</option>
                    </select>
                  </div>
                  <div className="field">
                    <label className="field-label" htmlFor={embedDimId}>
                      向量维度
                    </label>
                    <input
                      id={embedDimId}
                      name="embedding_dim"
                      className="input mono"
                      type="number"
                      value={embeddingDim}
                      onChange={(e) => setEmbeddingDim(e.target.value)}
                    />
                  </div>
                </div>

                {embedderProvider === 'workers_ai' && (
                  <div className="field">
                    <label className="field-label" htmlFor={workersAiPresetId}>
                      Workers AI 推荐模型
                    </label>
                    <select
                      id={workersAiPresetId}
                      name="workers_ai_preset"
                      className="select"
                      value={
                        WORKERS_AI_EMBEDDING_PRESETS.some((p) => p.model === embeddingModel)
                          ? embeddingModel
                          : '__custom__'
                      }
                      onChange={(e) => {
                        const p = WORKERS_AI_EMBEDDING_PRESETS.find((x) => x.model === e.target.value);
                        if (p) {
                          setEmbeddingModel(p.model);
                          setEmbeddingDim(String(p.dim));
                        }
                      }}
                    >
                      {WORKERS_AI_EMBEDDING_PRESETS.map((p) => (
                        <option key={p.model} value={p.model}>
                          {p.label}
                        </option>
                      ))}
                      <option value="__custom__">自定义 @cf/... 模型</option>
                    </select>
                  </div>
                )}

                <div className="field">
                  <label className="field-label" htmlFor={embedModelId}>
                    向量模型 ID
                  </label>
                  <input
                    id={embedModelId}
                    name="embedding_model"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    className="input mono"
                    value={embeddingModel}
                    onChange={(e) => setEmbeddingModel(e.target.value)}
                  />
                </div>

                {embedderProvider === 'openai' && (
                  <div className="grid-2">
                    <div className="field">
                      <label className="field-label" htmlFor={embedBaseUrlId}>
                        独立向量 Base URL（可选）
                      </label>
                      <input
                        id={embedBaseUrlId}
                        name="embedding_base_url"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        className="input mono"
                        value={embeddingBaseUrl}
                        onChange={(e) => setEmbeddingBaseUrl(e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label className="field-label" htmlFor={embedKeyId}>
                        独立向量 Key（可选）
                        {runtimeCfg?.embedding_api_key_hint ? ` (${runtimeCfg.embedding_api_key_hint})` : ''}
                      </label>
                      <div className="input-row">
                        <input
                          id={embedKeyId}
                          name="embedding_api_key"
                          autoComplete="new-password"
                          className="input"
                          type="password"
                          value={embeddingApiKey}
                          onChange={(e) => setEmbeddingApiKey(e.target.value)}
                          placeholder={runtimeCfg?.has_embedding_api_key ? '留空保持不变' : '默认复用主 API Key'}
                        />
                        {runtimeCfg?.embedding_api_key_source === 'console' && (
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            disabled={busy}
                            aria-label="清除独立向量 Key"
                            onClick={async () => {
                              setBusy(true);
                              setPendingAction('clear-key');
                              try {
                                const res = await api.saveConfig({ clear_embedding_api_key: true });
                                applyRuntimeConfig(res.config);
                                setEmbeddingApiKey('');
                                setLlmFeedback({ kind: 'ok', lines: ['✔ 已清除独立向量 API Key'] });
                                onNotify('ok', '已清除独立向量 Key', res);
                                await onMutated();
                              } catch (err) {
                                const msg = err instanceof Error ? err.message : String(err);
                                setLlmFeedback({ kind: 'error', lines: [`✘ ${msg}`] });
                                onNotify('error', msg);
                              } finally {
                                setBusy(false);
                                setPendingAction(null);
                              }
                            }}
                          >
                            清除
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  <button type="button" className="btn-ghost" disabled={busy} onClick={() => void handleTestLlm()}>
                    <CheckCircle2 size={14} /> {pendingAction === 'test-llm' ? '探测中...' : '测试模型连通性'}
                  </button>
                  <button type="submit" className="btn-primary" disabled={busy}>
                    <Sparkles size={14} /> 保存模型配置
                  </button>
                  <button
                    type="button"
                    className="btn-candy-sky"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      setPendingAction('reindex');
                      setLlmFeedback({
                        kind: 'loading',
                        lines: [`正在扫描并重建分区「${activeGroup}」缺失或维度不一致的向量...`],
                      });
                      try {
                        const res = await api.reindexVectors({ group_ids: [activeGroup], batch_size: 25 });
                        setLlmFeedback({ kind: 'ok', lines: [`✔ ${res.message}`] });
                        onNotify('ok', res.message, res);
                      } catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        setLlmFeedback({ kind: 'error', lines: [`✘ ${msg}`] });
                        onNotify('error', msg);
                      } finally {
                        setBusy(false);
                        setPendingAction(null);
                      }
                    }}
                  >
                    <RefreshCw size={14} /> {pendingAction === 'reindex' ? '重建中...' : '重建不一致向量'}
                  </button>
                </div>

                {llmFeedback && (
                  <div className={`feedback-box ${llmFeedback.kind}`} role="status" aria-live="polite">
                    {llmFeedback.lines.map((l, i) => (
                      <div key={i}>{l}</div>
                    ))}
                  </div>
                )}
              </form>
            )}

            {section === 'passcode' && (
              <form className="moe-subcard" method="post" onSubmit={handleSavePasscode} noValidate>
                <div className="moe-subcard-head">
                  <div>
                    <div className="card-title">控制台访问口令（1–30 天本机免验证）</div>
                    <div className="card-sub">
                      边缘硬拦截未验证浏览器，不影响 /mcp 客户端；免验证通行证仅保存在当前本机浏览器
                    </div>
                  </div>
                  <span className={`chip ${isPasscodeEnabled ? 'mint' : 'amber'}`}>
                    {isPasscodeEnabled ? `已保护 · ${passcodeStatus.remember_days} 天` : '未启用'}
                  </span>
                </div>

                <div className="list-tile" style={{ gap: 6 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    <strong style={{ color: 'var(--text-strong)', fontSize: 13 }}>
                      本机免验证状态（仅本地 HttpOnly Cookie）
                    </strong>
                    <span className={`chip ${isPasscodeEnabled ? 'sky' : ''}`}>
                      {isPasscodeEnabled
                        ? `有效期至 ${formatLocalDateTime(effectiveExpiresAt)}`
                        : '尚未开启口令保护'}
                    </span>
                  </div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    口令哈希与网页全部配置均持久化在云端 D1 (CONFIG_DB)，换电脑验证通过后即完整加载全部数据；清理缓存、无痕窗口或换设备访问都会直接触发口令验证。
                  </div>
                </div>

                <div className="grid-2">
                  <div className="field">
                    <label className="field-label" htmlFor={passcodeInputId}>
                      {isPasscodeEnabled ? '新访问口令（留空可仅修改免验证天数）' : '设置访问口令 *'}
                    </label>
                    <span id={passcodeHintId} className="passcode-hint">
                      经 PBKDF2-SHA256 哈希保存，绝不回传明文
                    </span>
                    <div className="passcode-input-wrap">
                      <input
                        ref={passcodeInputRef}
                        id={passcodeInputId}
                        name="new_passcode"
                        type={showPasscode ? 'text' : 'password'}
                        className="input passcode-input"
                        value={passcodeInput}
                        onChange={(e) => {
                          setPasscodeInput(e.target.value);
                          if (passcodeFeedback?.kind === 'error') setPasscodeFeedback(null);
                        }}
                        placeholder={isPasscodeEnabled ? '输入新口令（留空保持原口令不变）' : '输入控制台访问口令'}
                        autoComplete="new-password"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        maxLength={128}
                        required={!isPasscodeEnabled}
                        aria-describedby={passcodeHintId}
                      />
                      <button
                        type="button"
                        className="passcode-eye-btn"
                        aria-pressed={showPasscode}
                        aria-label={showPasscode ? '隐藏访问口令' : '显示访问口令'}
                        onClick={() => setShowPasscode((v) => !v)}
                      >
                        {showPasscode ? <EyeOff size={15} /> : <Eye size={15} />}
                      </button>
                    </div>
                  </div>

                  <div className="field">
                    <label className="field-label" htmlFor={passcodeConfirmId}>
                      确认访问口令{passcodeInput.trim() ? ' *' : ''}
                    </label>
                    <span className="passcode-hint">设置或更换口令时请再次输入以防误输</span>
                    <input
                      ref={passcodeConfirmRef}
                      id={passcodeConfirmId}
                      name="confirm_passcode"
                      type={showPasscode ? 'text' : 'password'}
                      className={`input ${confirmMismatch ? 'input-invalid' : ''}`}
                      value={passcodeConfirm}
                      onChange={(e) => {
                        setPasscodeConfirm(e.target.value);
                        if (passcodeFeedback?.kind === 'error') setPasscodeFeedback(null);
                      }}
                      onBlur={() => setConfirmBlurred(true)}
                      placeholder="再次输入访问口令"
                      autoComplete="new-password"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      maxLength={128}
                      aria-invalid={confirmMismatch ? 'true' : 'false'}
                    />
                    {confirmMismatch && (
                      <div className="passcode-field-error" role="alert">
                        ✘ 两次输入的访问口令不一致
                      </div>
                    )}
                  </div>
                </div>

                <div className="field">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <label className="field-label" htmlFor={passcodeDaysId}>
                      免验证有效期（1–30 天）
                    </label>
                    <span className="chip violet mono">{rememberDays} 天免验证</span>
                  </div>
                  <div className="passcode-days-row">
                    <input
                      id={passcodeDaysId}
                      name="remember_days"
                      type="number"
                      min={1}
                      max={30}
                      step={1}
                      className="input mono passcode-days-num"
                      value={rememberDays}
                      onChange={(e) => {
                        const v = Number.parseInt(e.target.value, 10);
                        if (Number.isFinite(v)) {
                          setRememberDays(Math.min(30, Math.max(1, v)));
                        }
                      }}
                    />
                    <input
                      type="range"
                      min={1}
                      max={30}
                      step={1}
                      aria-label="免验证天数滑块"
                      className="passcode-range"
                      value={rememberDays}
                      onChange={(e) => setRememberDays(Number.parseInt(e.target.value, 10) || 7)}
                    />
                    <div className="passcode-presets" role="group" aria-label="快捷天数预设">
                      {PASSCODE_DAY_PRESETS.map((days) => (
                        <button
                          key={days}
                          type="button"
                          className={`btn-ghost btn-sm ${rememberDays === days ? 'preset-active' : ''}`}
                          onClick={() => setRememberDays(days)}
                        >
                          {days} 天
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                  <button type="submit" className="btn-primary" disabled={busy}>
                    <ShieldCheck size={14} />{' '}
                    {pendingAction === 'save-passcode'
                      ? '保存中...'
                      : isPasscodeEnabled
                        ? '更新口令 / 免验证天数'
                        : '启用访问口令'}
                  </button>

                  {isPasscodeEnabled && (
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={busy}
                      onClick={onLockConsole}
                    >
                      <Lock size={14} /> 立即锁定本机
                    </button>
                  )}

                  {isPasscodeEnabled && !confirmDisablePasscode && (
                    <button
                      type="button"
                      className="btn-danger"
                      disabled={busy}
                      onClick={() => setConfirmDisablePasscode(true)}
                    >
                      关闭访问口令
                    </button>
                  )}

                  {isPasscodeEnabled && confirmDisablePasscode && (
                    <div className="passcode-confirm-bar">
                      <span className="muted" style={{ fontSize: 12 }}>确认关闭？</span>
                      <button
                        type="button"
                        className="btn-danger"
                        disabled={busy}
                        onClick={() => void handleDisablePasscode()}
                      >
                        {pendingAction === 'clear-passcode' ? '关闭中...' : '确认关闭'}
                      </button>
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        disabled={busy}
                        onClick={() => setConfirmDisablePasscode(false)}
                      >
                        取消
                      </button>
                    </div>
                  )}
                </div>

                {passcodeFeedback && (
                  <div className={`feedback-box ${passcodeFeedback.kind}`} role="status" aria-live="polite">
                    {passcodeFeedback.lines.map((l, i) => (
                      <div key={i}>{l}</div>
                    ))}
                  </div>
                )}
              </form>
            )}

            {section === 'mcp' && (
              <div className="moe-subcard">
                <div className="moe-subcard-head">
                  <div>
                    <div className="card-title">MCP Streamable HTTP 接入与鉴权</div>
                    <div className="card-sub">13 个图谱工具 + 8 个学习闭环 + 5 个运维/复利工具 & 2 个原生模板</div>
                  </div>
                  <span className="chip mint">26 TOOLS</span>
                </div>

                <div className="field">
                  <label className="field-label" htmlFor={mcpUrlId}>
                    MCP 服务端地址
                  </label>
                  <div className="input-row">
                    <input id={mcpUrlId} name="mcp_url" className="input mono" readOnly value={mcpUrl} />
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => {
                        void navigator.clipboard
                          .writeText(mcpUrl)
                          .then(() => onNotify('ok', '已复制 MCP 接入地址'));
                      }}
                    >
                      <Copy size={14} /> 复制
                    </button>
                  </div>
                </div>

                {runtimeCfg?.api_auth_token_source !== 'env' && (
                  <div className="field">
                    <label className="field-label" htmlFor={serverAuthTokenId}>
                      服务端访问令牌 (API_AUTH_TOKEN){runtimeCfg?.has_api_auth_token ? ' · 已启用' : ' · 未启用'}
                    </label>
                    <div className="input-row">
                      <input
                        id={serverAuthTokenId}
                        name="server_api_auth_token"
                        className="input"
                        type="password"
                        autoComplete="new-password"
                        value={serverAuthTokenInput}
                        onChange={(e) => setServerAuthTokenInput(e.target.value)}
                        placeholder="输入新服务端令牌以启用或轮换（撤除请点右侧二次确认）"
                      />
                      <div className="input-row-actions">
                        <button
                          type="button"
                          className="btn-primary"
                          disabled={busy || !serverAuthTokenInput.trim()}
                          onClick={async () => {
                            const next = serverAuthTokenInput.trim();
                            if (!next) return;
                            setBusy(true);
                            try {
                              const res = await api.saveConfig({ api_auth_token: next });
                              applyRuntimeConfig(res.config);
                              saveStoredToken(next);
                              setAuthToken(next);
                              onTokenChanged(next);
                              setServerAuthTokenInput('');
                              setConfirmClearToken(false);
                              onNotify('ok', '访问令牌已生效', res);
                              await onMutated();
                            } catch (err) {
                              onNotify('error', err instanceof Error ? err.message : String(err));
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          应用
                        </button>
                        {runtimeCfg?.has_api_auth_token && !confirmClearToken && (
                          <button
                            type="button"
                            className="btn-ghost"
                            disabled={busy}
                            onClick={() => setConfirmClearToken(true)}
                          >
                            撤除保护
                          </button>
                        )}
                        {confirmClearToken && (
                          <>
                            <button
                              type="button"
                              className="btn-danger"
                              disabled={busy}
                              onClick={async () => {
                                setBusy(true);
                                try {
                                  const res = await api.saveConfig({ clear_api_auth_token: true });
                                  applyRuntimeConfig(res.config);
                                  saveStoredToken('');
                                  setAuthToken('');
                                  onTokenChanged('');
                                  setServerAuthTokenInput('');
                                  setConfirmClearToken(false);
                                  onNotify('ok', '已撤除服务端访问令牌保护', res);
                                  await onMutated();
                                } catch (err) {
                                  onNotify('error', err instanceof Error ? err.message : String(err));
                                } finally {
                                  setBusy(false);
                                }
                              }}
                            >
                              确认撤除
                            </button>
                            <button
                              type="button"
                              className="btn-ghost"
                              disabled={busy}
                              onClick={() => setConfirmClearToken(false)}
                            >
                              取消
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                <div className="field">
                  <label className="field-label" htmlFor={localAuthTokenId}>
                    本机浏览器认证令牌（localStorage）
                  </label>
                  <div className="input-row">
                    <input
                      id={localAuthTokenId}
                      name="local_api_auth_token"
                      autoComplete="off"
                      className="input"
                      type="password"
                      value={authToken}
                      onChange={(e) => setAuthToken(e.target.value)}
                      placeholder="填入服务端 API_AUTH_TOKEN 以解锁控制台操作"
                    />
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => {
                        saveStoredToken(authToken);
                        onTokenChanged(authToken);
                        onNotify('ok', '已更新本地认证令牌');
                      }}
                    >
                      保存
                    </button>
                  </div>
                </div>
              </div>
            )}

            {section === 'ontology' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                <div className="moe-subcard">
                  <div className="moe-subcard-head">
                    <div>
                      <div className="card-title">自定义本体 Schema [{activeGroup}]</div>
                      <div className="card-sub">自定义实体类型、关系边类型与唯一身份去重字段</div>
                    </div>
                    <button
                      type="button"
                      className="btn-primary btn-sm"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          const parsed = JSON.parse(ontologyText) as Omit<OntologyConfigDTO, 'group_id'>;
                          const res = await api.saveOntology(activeGroup, parsed);
                          onNotify('ok', `分区「${activeGroup}」本体已保存`, res);
                        } catch (err) {
                          onNotify('error', err instanceof Error ? err.message : String(err));
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      <Save size={13} /> 保存本体
                    </button>
                  </div>
                  <textarea
                    id={ontologyTextId}
                    name="ontology_json"
                    aria-label={`分区 ${activeGroup} 自定义本体 Schema JSON`}
                    className="textarea mono"
                    style={{ minHeight: 300 }}
                    value={ontologyText}
                    onChange={(e) => setOntologyText(e.target.value)}
                    spellCheck={false}
                  />
                </div>

                <div className="moe-subcard">
                  <div className="moe-subcard-head">
                    <div style={{ minWidth: 0 }}>
                      <div className="card-title">分区数据维护 [{activeGroup}]</div>
                      <div className="card-sub">清空该分区内所有实体、关系、便签、故事线与社区缓存（不影响云端学习记录与其余分区）</div>
                    </div>
                    {!confirmClearGroup ? (
                      <button
                        type="button"
                        className="btn-danger btn-sm"
                        disabled={busy}
                        onClick={() => setConfirmClearGroup(true)}
                      >
                        <Trash2 size={13} /> 清空当前分区图谱
                      </button>
                    ) : (
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', minWidth: 0, maxWidth: '100%' }}>
                        <button
                          type="button"
                          className="btn-danger btn-sm"
                          style={{ maxWidth: '100%' }}
                          disabled={busy}
                          onClick={async () => {
                            setBusy(true);
                            setPendingAction('clear-group');
                            try {
                              const res = await api.clearGroup([activeGroup]);
                              setConfirmClearGroup(false);
                              onNotify('ok', `已清空分区「${activeGroup}」全部图谱数据`, res);
                              await onMutated();
                            } catch (err) {
                              onNotify('error', err instanceof Error ? err.message : String(err));
                            } finally {
                              setBusy(false);
                              setPendingAction(null);
                            }
                          }}
                        >
                          <span className="btn-truncate">确认不可逆清空「{activeGroup}」</span>
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          disabled={busy}
                          onClick={() => setConfirmClearGroup(false)}
                        >
                          取消
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
};
