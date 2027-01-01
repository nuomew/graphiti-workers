import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  FolderOpen,
  LayoutDashboard,
  Lock,
  Menu,
  Moon,
  Network,
  PenLine,
  Search,
  Settings,
  Sun,
  Terminal,
  X,
} from 'lucide-react';
import {
  api,
  type AccountQuota,
  quotaLabel,
  ApiError,
  clearStoredPasscodeSession,
  type GraphSnapshotDTO,
  type LearningStatsDTO,
  type PasscodeStatusDTO,
  type StatusPayload,
  loadStoredToken,
  setPasscodeRequiredHandler,
} from './api';
import { FilesView } from './components/FilesView';
import { GraphCanvas, type SelectionTarget } from './components/GraphCanvas';
import { LearningPanel } from './components/LearningPanel';
import { PasscodeGate } from './components/PasscodeGate';
import { WorkspaceHome } from './components/WorkspaceHome';
import {
  DetailDrawer,
  IngestView,
  SearchView,
  SettingsView,
} from './components/WorkspaceViews';

type NavPage = 'hub' | 'graph' | 'learning' | 'search' | 'ingest' | 'files' | 'settings';
type ThemeMode = 'dark' | 'light';

const THEME_STORAGE_KEY = 'graphiti_astra_theme_v7';

function loadInitialTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Ignore storage restriction
  }
  return 'light';
}

export const App: React.FC = () => {
  const [theme, setTheme] = useState<ThemeMode>(loadInitialTheme);
  const [page, setPage] = useState<NavPage>('hub');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [token, setToken] = useState(loadStoredToken());
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [snapshot, setSnapshot] = useState<GraphSnapshotDTO | null>(null);
  const [learningStats, setLearningStats] = useState<LearningStatsDTO | null>(null);
  const [selectedGroup, setSelectedGroup] = useState<string>('__all__');
  const [selection, setSelection] = useState<SelectionTarget>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [searchSeedQuery, setSearchSeedQuery] = useState('');
  const [searchCenterUuid, setSearchCenterUuid] = useState('');
  const [highlightedNodes, setHighlightedNodes] = useState<Set<string>>(new Set());
  const [highlightedEdges, setHighlightedEdges] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [passcodeGate, setPasscodeGate] = useState<
    'checking' | 'locked' | 'token_locked' | 'error' | 'unlocked'
  >('checking');
  const [gateError, setGateError] = useState<string | null>(null);
  const [passcodeStatus, setPasscodeStatus] = useState<PasscodeStatusDTO>({
    enabled: false,
    authenticated: false,
    api_token_required: false,
    remember_days: 7,
    expires_at: null,
    updated_at: null,
  });

  const [toast, setToast] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [debugOpen, setDebugOpen] = useState(false);
  const [debugJson, setDebugJson] = useState<string>(
    JSON.stringify({ status: 'ready', engine: 'graphiti-astra-workers' }, null, 2),
  );
  const toastTimer = useRef<number | null>(null);
  const refreshReqRef = useRef(0);
  const dbConfiguredHintRef = useRef(false);
  dbConfiguredHintRef.current = Boolean(
    status?.database.configured ?? passcodeStatus.database_configured,
  );

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.setAttribute('content', theme);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage restriction
    }
  }, [theme]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === THEME_STORAGE_KEY && (e.newValue === 'light' || e.newValue === 'dark')) {
        setTheme(e.newValue);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const notify = useCallback((kind: 'ok' | 'error', text: string, payload?: unknown) => {
    setToast({ kind, text });
    if (payload !== undefined) setDebugJson(JSON.stringify(payload, null, 2));
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 5000);
  }, []);

  const checkPasscodeGate = useCallback(async () => {
    setGateError(null);
    try {
      const res = await api.getPasscodeStatus(token);
      setPasscodeStatus(res);
      if (res.enabled && !res.authenticated) {
        clearStoredPasscodeSession();
        setPasscodeGate('locked');
      } else if (!res.enabled && res.api_token_required && !res.authenticated) {
        setPasscodeGate('token_locked');
      } else {
        setPasscodeGate('unlocked');
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && err.code === 'PASSCODE_REQUIRED') {
        clearStoredPasscodeSession();
        setPasscodeGate('locked');
        return;
      }
      if (err instanceof ApiError && err.status === 401) {
        setPasscodeGate('token_locked');
        return;
      }
      setGateError(err instanceof Error ? err.message : '无法连接服务端校验访问口令');
      setPasscodeGate('error');
    }
  }, [token]);

  useEffect(() => {
    setPasscodeRequiredHandler((mode) => {
      refreshReqRef.current += 1;
      setLoading(false);
      setStatus(null);
      setSnapshot(null);
      setLearningStats(null);
      if (mode === 'api_token') {
        setPasscodeStatus((prev) => ({ ...prev, api_token_required: true, authenticated: false }));
        setPasscodeGate('token_locked');
        return;
      }
      setPasscodeStatus((prev) => ({
        ...prev,
        enabled: true,
        authenticated: false,
        expires_at: null,
      }));
      setPasscodeGate('locked');
    });
    return () => setPasscodeRequiredHandler(null);
  }, []);

  useEffect(() => {
    void checkPasscodeGate();
  }, [checkPasscodeGate]);

  const handleLockConsoleNow = useCallback(async () => {
    refreshReqRef.current += 1;
    setLoading(false);
    await api.logoutPasscode(token).catch(() => {});
    clearStoredPasscodeSession();
    setStatus(null);
    setSnapshot(null);
    setLearningStats(null);
    setPasscodeStatus((prev) => ({ ...prev, authenticated: false, expires_at: null }));
    setPasscodeGate('locked');
  }, [token]);

  const refreshAll = useCallback(async () => {
    if (passcodeGate !== 'unlocked') return;
    const reqId = ++refreshReqRef.current;
    setLoading(true);
    try {
      const boot = await api.getBootstrap(selectedGroup, {
        limit: 250,
        episode_limit: 30,
        token,
      });
      if (reqId !== refreshReqRef.current) return;
      setStatus(boot.status);
      setSnapshot(boot.snapshot);
      setLearningStats(boot.learning_stats);
      if (typeof boot.status.database.configured === 'boolean') {
        const configuredNow = boot.status.database.configured;
        setPasscodeStatus((prev) =>
          prev.database_configured === configuredNow
            ? prev
            : { ...prev, database_configured: configuredNow },
        );
      }
    } catch (err) {
      if (reqId !== refreshReqRef.current) return;
      if (
        err instanceof ApiError &&
        err.status === 401 &&
        (err.code === 'PASSCODE_REQUIRED' || err.code === 'API_TOKEN_REQUIRED')
      ) {
        return;
      }
      setStatus({
        status: 'error',
        service: 'graphiti-workers-mysql57',
        upstream_parity: 'getzep/graphiti@0.32.1',
        database: {
          provider: 'mysql-5.7',
          configured: dbConfiguredHintRef.current,
          connected: false,
          error: err instanceof Error ? err.message : String(err),
        },
        llm_configured: false,
        llm_model: null,
        embedder_configured: false,
        embedder_model: null,
        workflows_enabled: false,
        auth_enabled: true,
        default_group_id: 'main',
        groups: ['main'],
        recipes: ['COMBINED_HYBRID_SEARCH_RRF'],
      });
    } finally {
      if (reqId === refreshReqRef.current) {
        setLoading(false);
      }
    }
  }, [passcodeGate, selectedGroup, token]);

  useEffect(() => {
    if (passcodeGate === 'unlocked') {
      void refreshAll();
    }
  }, [passcodeGate, refreshAll]);

  const groups = Array.from(
    new Set([
      ...(status?.groups ?? []),
      ...(snapshot?.group_ids ?? []),
      status?.default_group_id || 'main',
    ]),
  ).sort();

  const activeGroup =
    selectedGroup === '__all__' ? status?.default_group_id || 'main' : selectedGroup;
  const dbState: 'connecting' | 'online' | 'offline' =
    status === null ? 'connecting' : status.status === 'ok' ? 'online' : 'offline';
  const dbConfiguredHint = Boolean(
    status?.database.configured ?? passcodeStatus.database_configured,
  );
  const [accountUsage, setAccountUsage] = useState<AccountQuota>();
  useEffect(() => {
    if (passcodeGate !== 'unlocked') {
      setAccountUsage(undefined);
      return;
    }
    let current = 0;
    const readUsage = () => {
      if (document.hidden) return;
      const seq = ++current;
      void api.getAccountQuota(token).then(value => {
        if (seq === current) setAccountUsage(value);
      }).catch((error: unknown) => {
        if (seq === current) setAccountUsage({
          state: error instanceof ApiError && [401, 403].includes(error.status) ? 'forbidden' : 'failed',
        });
      });
    };
    readUsage();
    document.addEventListener('visibilitychange', readUsage);
    return () => {
      current++;
      document.removeEventListener('visibilitychange', readUsage);
    };
  }, [passcodeGate, status, token]);
  const quota = accountUsage?.state === 'ready' ? accountUsage : undefined;
  const quotaPct = quota?.remaining_percent ?? 0;

  const navItems: Array<{
    key: NavPage;
    en: string;
    zh: string;
    icon: React.ComponentType<{ size?: number; strokeWidth?: number }>;
  }> = [
    { key: 'hub', en: 'Dashboard', zh: '工作台概览', icon: LayoutDashboard },
    { key: 'graph', en: 'Star Graph', zh: '知识星图', icon: Network },
    { key: 'learning', en: 'Grimoire', zh: '技能与避坑', icon: BookOpen },
    { key: 'search', en: 'Search', zh: '混合检索', icon: Search },
    { key: 'ingest', en: 'Ingest', zh: '记忆录入', icon: PenLine },
    { key: 'files', en: 'Files', zh: '文件管理', icon: FolderOpen },
    { key: 'settings', en: 'Settings', zh: '系统设置', icon: Settings },
  ];

  const handleSelectPage = (next: NavPage) => {
    setPage(next);
    setMobileNavOpen(false);
  };

  if (passcodeGate === 'checking') {
    return (
      <div className="schale-root">
        <div className="passcode-gate-stage">
          <div className="passcode-checking-pill" role="status" aria-live="polite">
            <img src="/assets/schale-avatar.jpg?v=7" alt="" className="checking-avatar-mini" />
            <span>正在核验本机访问凭证...</span>
          </div>
        </div>
      </div>
    );
  }

  if (passcodeGate === 'locked' || passcodeGate === 'token_locked' || passcodeGate === 'error') {
    const gateMode =
      passcodeGate === 'error'
        ? 'error'
        : passcodeGate === 'token_locked'
          ? 'api_token'
          : 'passcode';
    return (
      <div className="schale-root">
        <PasscodeGate
          mode={gateMode}
          theme={theme}
          onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
          rememberDays={passcodeStatus.remember_days}
          token={token}
          gateError={gateError}
          onRetryCheck={() => {
            setPasscodeGate('checking');
            void checkPasscodeGate();
          }}
          onUnlocked={(nextStatus, nextApiToken) => {
            if (nextApiToken !== undefined) setToken(nextApiToken);
            setPasscodeStatus((prev) => ({ ...prev, ...nextStatus }));
            setPasscodeGate('unlocked');
            notify(
              'ok',
              gateMode === 'api_token'
                ? '访问令牌验证通过'
                : `验证通过，本机 ${nextStatus.remember_days} 天内免验证（仅保留本地）`,
            );
          }}
        />
      </div>
    );
  }

  return (
    <div className="schale-root">
      {/* Mobile Top Bar */}
      <div className="schale-mobile-bar">
        <button
          type="button"
          className="schale-icon-btn"
          onClick={() => setMobileNavOpen(true)}
          aria-label="打开导航菜单"
        >
          <Menu size={18} />
        </button>
        <button
          type="button"
          className="mobile-brand"
          aria-label="返回总览主页"
          onClick={() => handleSelectPage('hub')}
        >
          <img src="/assets/schale-avatar.jpg?v=7" alt="Astra" className="mobile-avatar" />
          <strong>GRAPHITI</strong>
          <span>ASTRA</span>
        </button>
        <button
          type="button"
          className="schale-icon-btn"
          onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
          aria-label="切换主题"
        >
          {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
        </button>
      </div>

      {mobileNavOpen && (
        <div className="schale-mobile-scrim" onClick={() => setMobileNavOpen(false)} />
      )}

      {/* Left Sleek Blue Archive (SCHALE) Frosted Pure-White Sidebar */}
      <aside className={`schale-sidebar ${mobileNavOpen ? 'open' : ''}`} aria-label="主功能导航">
        <div className="sidebar-brand">
          <button
            type="button"
            className="sidebar-brand-trigger"
            aria-label="返回总览主页"
            onClick={() => handleSelectPage('hub')}
          >
            <div className="sidebar-avatar-ring">
              <img src="/assets/schale-avatar.jpg?v=7" alt="Astra" className="sidebar-avatar-img" />
            </div>
            <div className="sidebar-brand-text">
              <div className="sidebar-brand-name">
                <strong>ASTRA</strong>
                <span>OS</span>
              </div>
              <div className={`sidebar-online-line ${dbState}`} role="status" aria-live="polite">
                <span className="dot" aria-hidden="true" />
                <span>
                  {dbState === 'online'
                    ? '在线同步 · 29 MCP'
                    : dbState === 'connecting'
                      ? '正在连接云端库...'
                      : dbConfiguredHint
                        ? '数据库连接异常'
                        : '待配置数据库'}
                </span>
              </div>
            </div>
          </button>
          {mobileNavOpen && (
            <button
              type="button"
              className="schale-icon-btn mobile-close-btn"
              onClick={(e) => {
                e.stopPropagation();
                setMobileNavOpen(false);
              }}
              aria-label="收起导航"
            >
              <X size={16} />
            </button>
          )}
        </div>

        <nav className="sidebar-nav">
          {navItems.map(({ key, en, zh, icon: Icon }) => (
            <button
              key={key}
              type="button"
              className={`sidebar-nav-item ${page === key ? 'active' : ''}`}
              onClick={() => handleSelectPage(key)}
              aria-current={page === key ? 'page' : undefined}
            >
              <Icon size={18} strokeWidth={1.9} />
              <span className="nav-labels">
                <span className="nav-en">{en}</span>
                <span className="nav-zh">{zh}</span>
              </span>
              {key === 'settings' && dbState === 'offline' && <span className="nav-alert-dot" />}
            </button>
          ))}
        </nav>

        <div className="sidebar-footer">
          <div className="sidebar-group-wrap">
            <span className="sidebar-group-dot" aria-hidden="true" />
            <select
              className="sidebar-group-select"
              aria-label="切换记忆分区"
              value={selectedGroup}
              onChange={(e) => {
                setSelectedGroup(e.target.value);
                setSelection(null);
              }}
            >
              <option value="__all__">全部记忆分区 ({groups.length})</option>
              {groups.map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
            </select>
          </div>

          <div className="quota-wrap sidebar-quota-box" tabIndex={0}>
            <div className="sidebar-quota-top">
              <span>Workers AI 免费余量</span>
              <strong className="mono">{quotaLabel(accountUsage)}</strong>
            </div>
            <div className="sidebar-quota-track">
              <div
                className="sidebar-quota-fill"
                style={{
                  width: `${quotaPct}%`,
                  background:
                    quotaPct <= 10
                      ? '#e84a7c'
                      : quotaPct <= 30
                        ? '#f59e0b'
                        : 'linear-gradient(90deg, #128afa, #35c5eb)',
                }}
              />
            </div>

            {quota ? (
              <div className="quota-popover sidebar-popover" role="tooltip">
                <div className="quota-row">
                  <strong>Workers AI</strong>
                  <span className="chip sky">UTC {quota.utc_date}</span>
                </div>
                <div className="quota-row">
                  <span>免费总额</span>
                  <strong>{quota.daily_limit_neurons.toLocaleString('en-US')} Neurons</strong>
                </div>
                <div className="quota-row">
                  <span>账户已用</span>
                  <strong>{quota.used_neurons.toLocaleString('en-US')} Neurons</strong>
                </div>
                <div className="quota-row">
                  <span>免费剩余</span>
                  <strong>
                    {quota.remaining_neurons.toLocaleString('en-US')}（{quotaLabel(quota)}）
                  </strong>
                </div>
                <div className="muted" style={{ fontSize: 11, borderTop: '1px solid var(--border)', paddingTop: 6 }}>
                  同步于 {quota.synced_at.slice(11, 19)} UTC · 每日 UTC 零点重置
                </div>
              </div>
            ) : (
              <div className="quota-popover sidebar-popover" role="tooltip">
                {accountUsage?.state === 'forbidden' ? '仅管理员可查看账户用量' :
                  accountUsage?.state === 'failed' && accountUsage.last_success ?
                    `同步失败，上次记录于 ${accountUsage.last_success.synced_at.slice(11, 19)} UTC，剩余 ${accountUsage.last_success.remaining_neurons.toLocaleString('en-US')} Neurons` :
                  accountUsage?.state === 'unconfigured' ? '请在「大模型与 Workers AI」中授权读取账户用量' :
                  accountUsage ? '账户用量同步失败，请检查分析读取权限' : '正在读取账户用量…'}
              </div>
            )}
          </div>

          <div className="sidebar-tool-row">
            <div className="theme-segmented" role="group" aria-label="日夜主题切换">
              <button
                type="button"
                className={`seg-btn ${theme === 'light' ? 'active' : ''}`}
                onClick={() => setTheme('light')}
                title="晴空沙勒（浅色）"
                aria-label="晴空沙勒浅色主题"
              >
                <Sun size={14} />
              </button>
              <button
                type="button"
                className={`seg-btn ${theme === 'dark' ? 'active' : ''}`}
                onClick={() => setTheme('dark')}
                title="星夜沙勒（深色）"
                aria-label="星夜沙勒深色主题"
              >
                <Moon size={14} />
              </button>
            </div>

            {passcodeStatus.enabled && (
              <button
                type="button"
                className="schale-icon-btn"
                onClick={() => void handleLockConsoleNow()}
                title="立即锁定控制台（清除本机免验证凭证）"
                aria-label="立即锁定控制台"
              >
                <Lock size={14} />
              </button>
            )}

            <button
              type="button"
              className={`schale-icon-btn ${debugOpen ? 'active' : ''}`}
              onClick={() => setDebugOpen((v) => !v)}
              title="查看最近一次接口返回 JSON"
              aria-label="调试面板"
            >
              <Terminal size={14} />
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Workspace */}
      <main className="schale-main">
        {page === 'hub' && (
          <WorkspaceHome
            accountUsage={accountUsage}
            status={status}
            snapshot={snapshot}
            learningStats={learningStats}
            groups={groups}
            loading={loading}
            dbConfiguredHint={dbConfiguredHint}
            onQuickSearch={(q) => {
              setSearchSeedQuery(q);
              setPage('search');
            }}
            onGroupRemoved={passcodeStatus.enabled ? (id) => {
              setSelection(null);
              if (selectedGroup === id) setSelectedGroup('__all__');
              else void refreshAll();
            } : undefined}
            onEnterSector={(g) => {
              setSelectedGroup(g);
              setSelection(null);
              setPage('graph');
            }}
            onNavigate={(next) => setPage(next)}
            onMutated={refreshAll}
            onNotify={notify}
          />
        )}

        {page === 'graph' && (
          <div className="graph-stage-wrap">
            <GraphCanvas
              theme={theme}
              status={status}
              snapshot={snapshot}
              selectedGroup={selectedGroup}
              selection={selection}
              highlightedNodeIds={highlightedNodes}
              highlightedEdgeIds={highlightedEdges}
              loading={loading}
              dbConfiguredHint={dbConfiguredHint}
              drawerOpen={drawerOpen}
              onToggleDrawer={() => setDrawerOpen((v) => !v)}
              onSelectGroup={(g) => {
                setSelectedGroup(g);
                setSelection(null);
              }}
              onSelect={(target) => {
                setSelection(target);
                if (target) setDrawerOpen(true);
              }}
              onRefresh={() => void refreshAll()}
              onOpenConfig={() => setPage('settings')}
            />
            {drawerOpen && (
              <DetailDrawer
                activeGroup={activeGroup}
                snapshot={snapshot}
                selection={selection}
                onSelect={setSelection}
                onClose={() => setDrawerOpen(false)}
                onSetSearchCenter={(uuid) => {
                  setSearchCenterUuid(uuid);
                  setSearchSeedQuery('');
                  setPage('search');
                }}
                onMutated={refreshAll}
                onNotify={notify}
              />
            )}
          </div>
        )}

        {page === 'learning' && (
          <LearningPanel
            activeGroup={activeGroup}
            selectedGroup={selectedGroup}
            onNotify={notify}
            onOverviewLoaded={(data) => setLearningStats(data.stats)}
          />
        )}

        {page === 'search' && (
          <SearchView
            status={status}
            activeGroup={activeGroup}
            selectedGroup={selectedGroup}
            initialQuery={searchSeedQuery}
            initialCenterUuid={searchCenterUuid}
            onHighlightSearch={(nIds, eIds) => {
              setHighlightedNodes(new Set(nIds));
              setHighlightedEdges(new Set(eIds));
            }}
            onJumpToSelection={(target) => {
              setSelection(target);
              setDrawerOpen(true);
              setPage('graph');
            }}
            onNotify={notify}
          />
        )}

        {page === 'ingest' && (
          <IngestView
            activeGroup={activeGroup}
            workflowsEnabled={Boolean(status?.workflows_enabled)}
            onMutated={refreshAll}
            onNotify={notify}
          />
        )}

        {page === 'files' && (
          <FilesView
            groups={groups}
            activeGroup={activeGroup}
            selectedGroup={selectedGroup}
            defaultGroupId={status?.default_group_id || 'main'}
            r2Bound={Boolean(status?.r2_bound)}
            onSelectGroup={(g) => {
              setSelectedGroup(g);
              setSelection(null);
            }}
            onNotify={notify}
          />
        )}

        {page === 'settings' && (
          <SettingsView
            activeGroup={activeGroup}
            passcodeStatus={passcodeStatus}
            onMutated={refreshAll}
            onTokenChanged={(next) => setToken(next)}
            onPasscodeChanged={(nextStatus) =>
              setPasscodeStatus((prev) => ({ ...prev, ...nextStatus }))
            }
            onLockConsole={() => void handleLockConsoleNow()}
            onNotify={notify}
          />
        )}
      </main>

      {/* Clean Toast */}
      {toast && (
        <div role="status" aria-live="polite" className={`astra-toast ${toast.kind}`}>
          <div style={{ flex: 1 }}>{toast.text}</div>
          <button
            type="button"
            style={{ border: 'none', background: 'transparent', color: 'var(--text-secondary)', cursor: 'pointer' }}
            onClick={() => setToast(null)}
            aria-label="关闭通知"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* On-Demand JSON Debug Popover */}
      {debugOpen && (
        <div className="debug-pop" role="dialog" aria-label="原始接口调试输出">
          <div className="modal-head" style={{ padding: '12px 16px' }}>
            <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--text-strong)' }}>
              最近一次接口返回 (JSON)
            </span>
            <button type="button" className="btn-ghost btn-sm" aria-label="关闭调试输出" onClick={() => setDebugOpen(false)}>
              <X size={13} />
            </button>
          </div>
          <pre className="code-box" style={{ borderRadius: 0 }}>
            {debugJson}
          </pre>
        </div>
      )}
    </div>
  );
};
