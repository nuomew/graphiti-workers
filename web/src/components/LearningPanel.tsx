import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Compass,
  Copy,
  FileUp,
  HeartPulse,
  History,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  api,
  type DesignBlueprintDTO,
  type LearningOverviewDTO,
  type MemoryHealthReportDTO,
  type PitfallDTO,
  type SessionDigestDTO,
  type SkillDTO,
  type UserProfileTraitDTO,
} from '../api';
import { computeLineDiff, parseSkillMarkdown } from '../utils/markdown';

const ARMORY_TABS: readonly ArmoryTab[] = [
  'skills',
  'pitfalls',
  'blueprints',
  'profile',
  'sessions',
  'health',
];
const MAX_SKILL_MD_BYTES = 2 * 1024 * 1024;

type ArmoryTab = 'skills' | 'pitfalls' | 'blueprints' | 'profile' | 'sessions' | 'health';
const SKILL_PAGE_SIZE = 24;
type ModalKind =
  | null
  | 'skill-edit'
  | 'skill-read'
  | 'pitfall-edit'
  | 'blueprint-edit'
  | 'blueprint-read'
  | 'profile-add'
  | 'session-add';

interface KnowledgeDomain {
  key: string;
  label: string;
  tag: string;
  matchTerms: string[];
}

const KNOWLEDGE_DOMAINS: readonly KnowledgeDomain[] = [
  {
    key: 'troubleshoot',
    label: '故障排查',
    tag: '故障排查',
    matchTerms: ['故障排查', 'troubleshoot', 'debug', 'cpu-limit', 'netfilter', 'conntrack', 'dnsmasq', 'protocol', 'mcp', 'php', 'zjmofang'],
  },
  {
    key: 'steps',
    label: '步骤记录',
    tag: '步骤记录',
    matchTerms: ['步骤记录', 'playbook', 'deploy', 'ci-cd', 'release', 'profile-sync', 'backup', 'deployment', 'workflow'],
  },
  {
    key: 'architecture',
    label: '程序架构',
    tag: '程序架构',
    matchTerms: ['程序架构', 'architecture', 'compounding', 'learning-loop', 'cloudflare-workers', 'cloudflare-d1', 'mysql57'],
  },
  {
    key: 'backend',
    label: '后台设计',
    tag: '后台设计',
    matchTerms: ['后台设计', 'backend', 'api', 'billing', 'security', 'mysql57', 'golang', 'php72', 'zjmofang', 'mcp'],
  },
  {
    key: 'frontend',
    label: '前端设计',
    tag: '前端设计',
    matchTerms: ['前端设计', 'frontend', 'css', 'layout', 'react', 'vue'],
  },
  {
    key: 'ui',
    label: 'UI 布局',
    tag: 'UI布局',
    matchTerms: ['ui布局', 'ui', 'layout', 'css', 'design'],
  },
  {
    key: 'anime',
    label: '二次元设计',
    tag: '二次元设计',
    matchTerms: ['二次元设计', 'anime-design', 'anime', 'toon', 'liltoon'],
  },
  {
    key: '3d',
    label: '3D 模型',
    tag: '3D模型',
    matchTerms: ['3d模型', '3d', 'modeling', 'material', 'pbr', 'shader', 'topology', 'bmesh'],
  },
  {
    key: 'blender',
    label: 'Blender',
    tag: 'Blender',
    matchTerms: ['blender', 'bmesh', 'blender-mcp'],
  },
  {
    key: 'unity',
    label: 'Unity',
    tag: 'Unity',
    matchTerms: ['unity', 'urp', 'hdrp', 'liltoon'],
  },
  {
    key: 'reverse',
    label: '逆向工程',
    tag: '逆向工程',
    matchTerms: [
      '逆向工程',
      'reverse-engineering',
      'android',
      'jadx',
      'ghidra',
      'ghidra-rpc',
      'ida',
      'protocol',
      'wireshark',
      'malware-analysis',
      'api-client',
      'toolchain',
    ],
  },
];

function matchesKnowledgeDomain(domainKey: string, tags: readonly string[], searchText: string): boolean {
  if (domainKey === 'all') return true;
  const domain = KNOWLEDGE_DOMAINS.find((d) => d.key === domainKey);
  if (!domain) return true;
  const lowerTags = tags.map((t) => t.toLowerCase());
  const lowerText = searchText.toLowerCase();
  return domain.matchTerms.some(
    (term) => lowerTags.some((t) => t === term || t.includes(term)) || lowerText.includes(term),
  );
}

function splitTagCsv(csv: string): string[] {
  return csv
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function toggleTagInCsv(csv: string, tag: string): string {
  const list = splitTagCsv(csv);
  const idx = list.findIndex((t) => t.toLowerCase() === tag.toLowerCase());
  if (idx >= 0) {
    list.splice(idx, 1);
  } else {
    list.push(tag);
  }
  return list.join(', ');
}

function formatSkillMarkdown(skill: SkillDTO): string {
  return [
    `# ${skill.name} (v${skill.version})`,
    `- 分组：\`${skill.group_id}\` | Slug：\`${skill.slug}\` | 标签：${skill.tags.map((t) => `#${t}`).join(' ') || '无'}`,
    `- 适用场景：${skill.description}`,
    '',
    skill.content ?? '',
  ].join('\n');
}

function formatPitfallMarkdown(pf: PitfallDTO): string {
  return [
    `# [${pf.severity.toUpperCase()} ×${pf.hit_count}] ${pf.title}`,
    `- 分组：\`${pf.group_id}\` | Slug：\`${pf.slug}\` | 标签：${pf.tags.map((t) => `#${t}`).join(' ') || '无'}`,
    `- **触发症状**：${pf.symptom}`,
    `- **真实根因**：${pf.root_cause}`,
    `- **✘ 禁止反模式**：${pf.anti_pattern}`,
    `- **✔ 正确做法**：${pf.correct_pattern}`,
    ...(pf.verify_command ? [`- **复验命令**：\`${pf.verify_command}\``] : []),
  ].join('\n');
}

function formatBlueprintMarkdown(bp: DesignBlueprintDTO): string {
  return [
    `# ${bp.title} (v${bp.version} · ${bp.status})`,
    `- 分组：\`${bp.group_id}\` | Slug：\`${bp.slug}\` | 标签：${bp.tags.map((t) => `#${t}`).join(' ') || '无'}`,
    ...(bp.superseded_by ? [`- 已被新方案替代：\`${bp.superseded_by}\``] : []),
    '',
    `## 背景与约束`,
    bp.context,
    ...(bp.options_considered ? ['', '## 候选方案与权衡', bp.options_considered] : []),
    '',
    `## 最终选定方案`,
    bp.decision,
    ...(bp.guardrails ? ['', '## 不可违背红线', bp.guardrails] : []),
  ].join('\n');
}

type RecallResultState = {
  query: string;
  warnings: string[];
  pitfalls: PitfallDTO[];
  blueprints: DesignBlueprintDTO[];
  skills: SkillDTO[];
  profile_traits: UserProfileTraitDTO[];
};

const SEVERITY_META: Record<PitfallDTO['severity'], { label: string; chip: string }> = {
  critical: { label: '致命 CRITICAL', chip: 'rose' },
  high: { label: '高危 HIGH', chip: 'amber' },
  medium: { label: '中危 MEDIUM', chip: 'sky' },
};

const BLUEPRINT_STATUS_META: Record<DesignBlueprintDTO['status'], { label: string; chip: string }> = {
  active: { label: '生效中', chip: 'mint' },
  draft: { label: '草案', chip: 'amber' },
  superseded: { label: '已替代', chip: 'rose' },
};

const PROFILE_CATEGORIES: Array<{ key: UserProfileTraitDTO['category']; label: string }> = [
  { key: 'preference', label: '长期偏好' },
  { key: 'constraint', label: '工程红线' },
  { key: 'environment', label: '运行环境' },
  { key: 'workflow', label: '工作流程' },
  { key: 'persona', label: '称呼习惯' },
  { key: 'fact', label: '稳定事实' },
];

interface LearningPanelProps {
  activeGroup: string;
  selectedGroup: string;
  onNotify: (kind: 'ok' | 'error', text: string, payload?: unknown) => void;
  onOverviewLoaded?: (data: LearningOverviewDTO) => void;
}

export const LearningPanel: React.FC<LearningPanelProps> = ({
  activeGroup,
  selectedGroup,
  onNotify,
  onOverviewLoaded,
}) => {
  const idPrefix = useId();
  const [tab, setTab] = useState<ArmoryTab>('skills');
  const [modal, setModal] = useState<ModalKind>(null);
  const [readingSkill, setReadingSkill] = useState<SkillDTO | null>(null);
  const [readingBlueprint, setReadingBlueprint] = useState<DesignBlueprintDTO | null>(null);
  const [profileFilter, setProfileFilter] = useState<string>('all');
  const [pitfallFilter, setPitfallFilter] = useState<'all' | PitfallDTO['severity']>('all');
  const [blueprintFilter, setBlueprintFilter] = useState<'all' | DesignBlueprintDTO['status']>('all');
  const [domainFilter, setDomainFilter] = useState<string>('all');
  const [recallQuery, setRecallQuery] = useState('');
  const [recallBusy, setRecallBusy] = useState(false);
  const [sessionSearchBusy, setSessionSearchBusy] = useState(false);
  const [recallResult, setRecallResult] = useState<RecallResultState | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [overview, setOverview] = useState<LearningOverviewDTO | null>(null);
  const [skillPage, setSkillPage] = useState(1);
  const [expandAllSkills, setExpandAllSkills] = useState(false);
  const [loadingMoreSkills, setLoadingMoreSkills] = useState(false);

  // Skill read modal: version diff & non-destructive rollback
  const [diffVersion, setDiffVersion] = useState<number | null>(null);
  const [confirmRollbackVer, setConfirmRollbackVer] = useState<number | null>(null);
  const [skillDetailLoading, setSkillDetailLoading] = useState(false);

  // Skill edit modal: SKILL.md parser / drag-drop prefill
  const [showMdImporter, setShowMdImporter] = useState(false);
  const [mdImportDraft, setMdImportDraft] = useState('');
  const [mdDragging, setMdDragging] = useState(false);

  // Health Audit tab state
  const [healthStaleDays, setHealthStaleDays] = useState(90);
  const [healthLoading, setHealthLoading] = useState(false);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [healthReport, setHealthReport] = useState<MemoryHealthReportDTO | null>(null);
  const [selectedOrphans, setSelectedOrphans] = useState<Set<string>>(new Set());
  const [selectedInvalidEdges, setSelectedInvalidEdges] = useState<Set<string>>(new Set());
  const [selectedDeprecateSkills, setSelectedDeprecateSkills] = useState<Set<string>>(new Set());
  const [confirmCleanupAction, setConfirmCleanupAction] = useState<
    null | 'delete_orphan_nodes' | 'delete_invalidated_edges' | 'deprecate_skills'
  >(null);

  // Monotonic request sequence refs preventing stale cross-group / cross-skill race overwrites
  const overviewReqRef = useRef(0);
  const loadMoreReqRef = useRef(0);
  const healthReqRef = useRef(0);
  const skillDetailReqRef = useRef(0);
  const extractReqRef = useRef(0);
  const sessionSearchReqRef = useRef(0);
  const tabButtonRefs = useRef<Partial<Record<ArmoryTab, HTMLButtonElement | null>>>({});
  const activeModalPanelRef = useRef<HTMLElement | null>(null);
  const modalReturnFocusRef = useRef<HTMLElement | null>(null);
  const prevModalRef = useRef<typeof modal>(null);

  // Pitfall modal form
  const [pfGroup, setPfGroup] = useState(activeGroup);
  const [pfSlug, setPfSlug] = useState('');
  const [pfTitle, setPfTitle] = useState('');
  const [pfSeverity, setPfSeverity] = useState<PitfallDTO['severity']>('high');
  const [pfSymptom, setPfSymptom] = useState('');
  const [pfRootCause, setPfRootCause] = useState('');
  const [pfAntiPattern, setPfAntiPattern] = useState('');
  const [pfCorrectPattern, setPfCorrectPattern] = useState('');
  const [pfVerifyCmd, setPfVerifyCmd] = useState('');
  const [pfTags, setPfTags] = useState('');
  const [pfStatus, setPfStatus] = useState<PitfallDTO['status']>('active');

  // Blueprint modal form
  const [bpGroup, setBpGroup] = useState(activeGroup);
  const [bpSlug, setBpSlug] = useState('');
  const [bpTitle, setBpTitle] = useState('');
  const [bpContext, setBpContext] = useState('');
  const [bpOptions, setBpOptions] = useState('');
  const [bpDecision, setBpDecision] = useState('');
  const [bpGuardrails, setBpGuardrails] = useState('');
  const [bpTags, setBpTags] = useState('');
  const [bpStatus, setBpStatus] = useState<DesignBlueprintDTO['status']>('active');
  const [bpSupersededBy, setBpSupersededBy] = useState('');

  // Skill modal form
  const [skillGroup, setSkillGroup] = useState(activeGroup);
  const [skillSlug, setSkillSlug] = useState('');
  const [skillName, setSkillName] = useState('');
  const [skillDesc, setSkillDesc] = useState('');
  const [skillTags, setSkillTags] = useState('');
  const [skillTriggers, setSkillTriggers] = useState('');
  const [skillContent, setSkillContent] = useState('');
  const [skillChangelog, setSkillChangelog] = useState('');

  // Profile modal form
  const [profileGroup, setProfileGroup] = useState('main');
  const [profileCategory, setProfileCategory] =
    useState<UserProfileTraitDTO['category']>('preference');
  const [profileKey, setProfileKey] = useState('');
  const [profileValue, setProfileValue] = useState('');
  const [profileConfidence, setProfileConfidence] = useState('90');
  const [profileNote, setProfileNote] = useState('');

  // Session search & modal form
  const [sessionQuery, setSessionQuery] = useState('');
  const [sessionSearchResults, setSessionSearchResults] = useState<SessionDigestDTO[] | null>(null);
  const [sessTitle, setSessTitle] = useState('');
  const [sessSummary, setSessSummary] = useState('');
  const [sessExcerpt, setSessExcerpt] = useState('');
  const [sessDecisions, setSessDecisions] = useState('');

  const loadOverview = async () => {
    const reqId = ++overviewReqRef.current;
    loadMoreReqRef.current += 1;
    setLoadingMoreSkills(false);
    setLoading(true);
    try {
      const data = await api.getLearningOverview(selectedGroup, {
        skills_limit: 200,
        skills_offset: 0,
        include_history: false,
      });
      if (reqId !== overviewReqRef.current) return;
      setOverview(data);
      onOverviewLoaded?.(data);
    } catch (err) {
      if (reqId !== overviewReqRef.current) return;
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      if (reqId === overviewReqRef.current) {
        setLoading(false);
      }
    }
  };

  const loadMoreServerSkills = async () => {
    if (!overview) return;
    const currentOffset = overview.skills.length;
    const total = overview.skills_total ?? currentOffset;
    if (currentOffset >= total) return;
    const overviewReqId = overviewReqRef.current;
    const moreReqId = ++loadMoreReqRef.current;
    setLoadingMoreSkills(true);
    try {
      const nextChunk = await api.getLearningOverview(selectedGroup, {
        skills_limit: 200,
        skills_offset: currentOffset,
        include_history: false,
      });
      if (overviewReqId !== overviewReqRef.current || moreReqId !== loadMoreReqRef.current) return;
      setOverview((prev) => {
        if (!prev) return nextChunk;
        const seen = new Set(prev.skills.map((s) => s.uuid));
        const merged = [...prev.skills];
        for (const sk of nextChunk.skills) {
          if (!seen.has(sk.uuid)) {
            seen.add(sk.uuid);
            merged.push(sk);
          }
        }
        return {
          ...prev,
          skills_total: nextChunk.skills_total ?? prev.skills_total,
          skills: merged,
        };
      });
    } catch (err) {
      if (overviewReqId !== overviewReqRef.current || moreReqId !== loadMoreReqRef.current) return;
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      if (moreReqId === loadMoreReqRef.current) {
        setLoadingMoreSkills(false);
      }
    }
  };

  const loadHealthAudit = async (daysOverride?: number) => {
    const reqId = ++healthReqRef.current;
    setHealthLoading(true);
    setHealthError(null);
    setConfirmCleanupAction(null);
    setSelectedOrphans(new Set());
    setSelectedInvalidEdges(new Set());
    setSelectedDeprecateSkills(new Set());
    try {
      const report = await api.getHealthAudit(selectedGroup, daysOverride ?? healthStaleDays);
      if (reqId !== healthReqRef.current) return;
      setHealthReport(report);
    } catch (err) {
      if (reqId !== healthReqRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setHealthError(msg);
      onNotify('error', msg);
    } finally {
      if (reqId === healthReqRef.current) {
        setHealthLoading(false);
      }
    }
  };

  useEffect(() => {
    healthReqRef.current++;
    skillDetailReqRef.current++;
    extractReqRef.current++;
    sessionSearchReqRef.current++;
    void loadOverview();
    setLoadingMoreSkills(false);
    setHealthLoading(false);
    setSkillDetailLoading(false);
    setRecallBusy(false);
    setSessionSearchBusy(false);
    setSessionSearchResults(null);
    setRecallResult(null);
    setSkillPage(1);
    setExpandAllSkills(false);
    setHealthReport(null);
    setHealthError(null);
    setSelectedOrphans(new Set());
    setSelectedInvalidEdges(new Set());
    setSelectedDeprecateSkills(new Set());
    setConfirmCleanupAction(null);
    setModal(null);
    setReadingSkill(null);
    setReadingBlueprint(null);
    setDiffVersion(null);
    setConfirmRollbackVer(null);
  }, [selectedGroup]);

  useEffect(() => {
    setSkillPage(1);
  }, [domainFilter]);

  useEffect(() => {
    setConfirmCleanupAction(null);
    if (tab === 'health') {
      void loadHealthAudit();
    }
  }, [tab, selectedGroup]);

  // Move focus into opened dialog and restore focus to trigger button on close
  useEffect(() => {
    const prev = prevModalRef.current;
    prevModalRef.current = modal;
    if (modal && !prev) {
      modalReturnFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    if (modal) {
      const raf = window.requestAnimationFrame(() => {
        const panel = activeModalPanelRef.current;
        if (!panel) return;
        const firstFocusable = panel.querySelector<HTMLElement>(
          'input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        (firstFocusable ?? panel).focus();
      });
      return () => window.cancelAnimationFrame(raf);
    }
    if (!modal && prev) {
      const trigger = modalReturnFocusRef.current;
      modalReturnFocusRef.current = null;
      if (trigger && trigger.isConnected) {
        trigger.focus();
      }
    }
    return undefined;
  }, [modal]);

  // Escape key closes active modal safely & Tab/Shift+Tab traps keyboard focus inside dialog
  useEffect(() => {
    if (!modal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        setModal(null);
        return;
      }
      if (e.key === 'Tab') {
        const panel = activeModalPanelRef.current;
        if (!panel) return;
        const focusables = Array.from(
          panel.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (focusables.length === 0) {
          e.preventDefault();
          panel.focus();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || active === first || !panel.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !panel.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [modal, busy]);

  const handleTabListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const idx = ARMORY_TABS.indexOf(tab);
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % ARMORY_TABS.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + ARMORY_TABS.length) % ARMORY_TABS.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = ARMORY_TABS.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      const nextTab = ARMORY_TABS[nextIdx]!;
      setTab(nextTab);
      tabButtonRefs.current[nextTab]?.focus();
    }
  };

  useEffect(() => {
    if (modal !== 'skill-read') {
      skillDetailReqRef.current += 1;
      setSkillDetailLoading(false);
    }
  }, [modal]);

  const openReadSkillModal = async (skill: SkillDTO) => {
    const reqId = ++skillDetailReqRef.current;
    setSkillDetailLoading(false);
    setReadingSkill(skill);
    setDiffVersion(null);
    setConfirmRollbackVer(null);
    setModal('skill-read');
    if (!skill.history || skill.content === undefined) {
      setSkillDetailLoading(true);
      try {
        const res = await api.getSkillDetail(skill.uuid);
        if (reqId !== skillDetailReqRef.current) return;
        setReadingSkill(res.skill);
      } catch (err) {
        if (reqId !== skillDetailReqRef.current) return;
        onNotify('error', `拉取完整历史版本失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (reqId === skillDetailReqRef.current) {
          setSkillDetailLoading(false);
        }
      }
    }
  };

  const handleRollbackSkill = async (skill: SkillDTO, targetVersion: number) => {
    setBusy(true);
    try {
      const res = await api.rollbackSkill(skill.uuid, targetVersion);
      setReadingSkill(res.skill);
      setDiffVersion(null);
      setConfirmRollbackVer(null);
      onNotify('ok', res.message, res);
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const applyParsedSkillMarkdown = (raw: string, filename?: string) => {
    if (!raw.trim()) return;
    const parsed = parseSkillMarkdown(raw, filename);
    setSkillSlug(parsed.slug);
    setSkillName(parsed.name);
    setSkillDesc(parsed.description);
    setSkillTriggers(parsed.triggers.join(', '));
    setSkillTags(parsed.tags.join(', '));
    setSkillContent(parsed.content);
    setShowMdImporter(false);
    setMdImportDraft('');
    const warnSuffix = parsed.warnings.length > 0 ? `（提示：${parsed.warnings.join('；')}）` : '';
    onNotify('ok', `已解析 SKILL.md 并填充表单（slug: ${parsed.slug}）${warnSuffix}`);
  };

  const handleSkillMarkdownFile = async (file: File) => {
    if (file.size > MAX_SKILL_MD_BYTES) {
      onNotify('error', `文件过大（${Math.round(file.size / 1024)} KB），SKILL.md 导入限制 2 MB 以内`);
      return;
    }
    try {
      const txt = await file.text();
      applyParsedSkillMarkdown(txt, file.name);
    } catch (err) {
      onNotify('error', `读取 SKILL.md 文件失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleHealthCleanup = async (
    action: 'delete_orphan_nodes' | 'delete_invalidated_edges' | 'deprecate_skills',
    uuids: string[],
  ) => {
    if (uuids.length === 0) return;
    setBusy(true);
    try {
      const res = await api.cleanupHealthAudit(action, uuids);
      setConfirmCleanupAction(null);
      onNotify('ok', res.message, res);
      await Promise.all([loadHealthAudit(), loadOverview()]);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const activeDomainTag = useMemo(
    () => KNOWLEDGE_DOMAINS.find((d) => d.key === domainFilter)?.tag ?? '',
    [domainFilter],
  );

  const copyMarkdown = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify('ok', `已复制「${label}」Markdown 资料到剪贴板`);
    } catch {
      onNotify('error', '浏览器拒绝写入剪贴板');
    }
  };

  const handleExtractRecall = async (e?: React.FormEvent, overrideQuery?: string) => {
    if (e) e.preventDefault();
    const reqId = ++extractReqRef.current;
    const q = (overrideQuery ?? recallQuery).trim();
    const domainObj = KNOWLEDGE_DOMAINS.find((d) => d.key === domainFilter);
    const effectiveQuery = q || (domainObj ? domainObj.label : '');
    setRecallBusy(true);
    try {
      const res = await api.recallGuardrails({
        task: effectiveQuery,
        group_id: selectedGroup,
        ...(activeDomainTag ? { tags: [activeDomainTag] } : {}),
        limit: 12,
      });
      if (reqId !== extractReqRef.current) return;
      setRecallResult({
        query: effectiveQuery || '全部核心资料',
        warnings: res.warnings,
        pitfalls: res.pitfalls,
        blueprints: res.blueprints,
        skills: res.skills,
        profile_traits: res.profile_traits,
      });
      onNotify(
        'ok',
        `跨库提取命中：${res.pitfalls.length} 避坑 · ${res.blueprints.length} 蓝图 · ${res.skills.length} 步骤手册`,
        res,
      );
    } catch (err) {
      if (reqId !== extractReqRef.current) return;
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      if (reqId === extractReqRef.current) {
        setRecallBusy(false);
      }
    }
  };

  const handleCopyRecallBundle = async () => {
    if (!recallResult) return;
    const sections: string[] = [`# 跨库资料提取：${recallResult.query}`, ''];
    if (recallResult.warnings.length > 0) {
      sections.push('## ⚠ 高危提醒与护栏', ...recallResult.warnings.map((w) => `- ${w}`), '');
    }
    if (recallResult.pitfalls.length > 0) {
      sections.push(
        '## ⚠ 故障排查与纠错避坑',
        ...recallResult.pitfalls.map((p) => formatPitfallMarkdown(p)),
        '',
      );
    }
    if (recallResult.blueprints.length > 0) {
      sections.push(
        '## ❖ 设计方案与程序架构蓝图',
        ...recallResult.blueprints.map((b) => formatBlueprintMarkdown(b)),
        '',
      );
    }
    if (recallResult.skills.length > 0) {
      sections.push(
        '## ✦ 操作步骤与实战手册',
        ...recallResult.skills.map((s) => formatSkillMarkdown(s)),
        '',
      );
    }
    await copyMarkdown(sections.join('\n'), `跨库提取（${recallResult.query}）`);
  };

  const openNewSkillModal = () => {
    setSkillGroup(activeGroup);
    setSkillSlug('');
    setSkillName('');
    setSkillDesc('');
    setSkillTags(activeDomainTag ? `${activeDomainTag}, 步骤记录` : '步骤记录');
    setSkillTriggers('');
    setSkillContent('');
    setSkillChangelog('');
    setShowMdImporter(false);
    setMdImportDraft('');
    setModal('skill-edit');
  };

  const openEditSkillModal = (skill: SkillDTO) => {
    setSkillGroup(skill.group_id);
    setSkillSlug(skill.slug);
    setSkillName(skill.name);
    setSkillDesc(skill.description);
    setSkillTags(skill.tags.join(', '));
    setSkillTriggers(skill.triggers.join(', '));
    setSkillContent(skill.content ?? '');
    setSkillChangelog('');
    setShowMdImporter(false);
    setMdImportDraft('');
    setModal('skill-edit');
  };

  const handleSaveSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!skillSlug.trim() || !skillName.trim() || !skillDesc.trim() || !skillContent.trim()) return;
    setBusy(true);
    try {
      const splitCsv = (raw: string) =>
        raw
          .split(/[,，\n]/)
          .map((s) => s.trim())
          .filter(Boolean);
      const res = await api.upsertSkill({
        group_id: skillGroup.trim() || activeGroup,
        slug: skillSlug.trim(),
        name: skillName.trim(),
        description: skillDesc.trim(),
        tags: splitCsv(skillTags),
        triggers: splitCsv(skillTriggers),
        content: skillContent.trim(),
        changelog: skillChangelog.trim() || undefined,
      });
      onNotify('ok', res.message, res);
      setModal(null);
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleFeedback = async (
    skill: SkillDTO,
    outcome: 'success' | 'failure' | 'needs_update',
  ) => {
    setBusy(true);
    try {
      const res = await api.recordSkillFeedback(skill.uuid, outcome);
      onNotify(
        outcome === 'success' ? 'ok' : 'error',
        res.nudge ? `${res.message} · 提醒：${res.nudge}` : res.message,
        res,
      );
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSkill = async (uuid: string) => {
    setBusy(true);
    try {
      const res = await api.deleteSkill(uuid);
      onNotify('ok', res.message, res);
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profileKey.trim() || !profileValue.trim()) return;
    setBusy(true);
    try {
      const res = await api.upsertProfileTrait({
        group_id: profileGroup.trim() || 'main',
        category: profileCategory,
        trait_key: profileKey.trim(),
        trait_value: profileValue.trim(),
        confidence: Number.parseInt(profileConfidence, 10) || 85,
        source_note: profileNote.trim(),
      });
      onNotify('ok', res.message, res);
      setProfileKey('');
      setProfileValue('');
      setProfileNote('');
      setModal(null);
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteProfile = async (uuid: string) => {
    setBusy(true);
    try {
      const res = await api.deleteProfileTrait(uuid);
      onNotify('ok', res.message, res);
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSearchSessions = async (e: React.FormEvent) => {
    e.preventDefault();
    const reqId = ++sessionSearchReqRef.current;
    setSessionSearchBusy(true);
    try {
      const res = await api.searchSessions(sessionQuery.trim(), selectedGroup);
      if (reqId !== sessionSearchReqRef.current) return;
      setSessionSearchResults(res.sessions);
      onNotify('ok', `命中 ${res.sessions.length} 篇历史会话摘要`, res);
    } catch (err) {
      if (reqId !== sessionSearchReqRef.current) return;
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      if (reqId === sessionSearchReqRef.current) {
        setSessionSearchBusy(false);
      }
    }
  };

  const handleSaveSession = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sessTitle.trim() || !sessSummary.trim()) return;
    setBusy(true);
    try {
      const res = await api.saveSessionDigest({
        group_id: activeGroup,
        title: sessTitle.trim(),
        summary: sessSummary.trim(),
        transcript_excerpt: sessExcerpt.trim(),
        key_decisions: sessDecisions
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
      });
      onNotify('ok', res.message, res);
      setSessTitle('');
      setSessSummary('');
      setSessExcerpt('');
      setSessDecisions('');
      setModal(null);
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSession = async (uuid: string) => {
    setBusy(true);
    try {
      const res = await api.deleteSessionDigest(uuid);
      onNotify('ok', res.message, res);
      setSessionSearchResults((prev) => (prev ? prev.filter((s) => s.uuid !== uuid) : null));
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const openNewPitfallModal = () => {
    setPfGroup(activeGroup);
    setPfSlug('');
    setPfTitle('');
    setPfSeverity('high');
    setPfSymptom('');
    setPfRootCause('');
    setPfAntiPattern('');
    setPfCorrectPattern('');
    setPfVerifyCmd('');
    setPfTags(activeDomainTag ? `${activeDomainTag}, 故障排查` : '故障排查');
    setPfStatus('active');
    setModal('pitfall-edit');
  };

  const openEditPitfallModal = (pf: PitfallDTO) => {
    setPfGroup(pf.group_id);
    setPfSlug(pf.slug);
    setPfTitle(pf.title);
    setPfSeverity(pf.severity);
    setPfSymptom(pf.symptom);
    setPfRootCause(pf.root_cause);
    setPfAntiPattern(pf.anti_pattern);
    setPfCorrectPattern(pf.correct_pattern);
    setPfVerifyCmd(pf.verify_command);
    setPfTags(pf.tags.join(', '));
    setPfStatus(pf.status);
    setModal('pitfall-edit');
  };

  const handleSavePitfall = async (e: React.FormEvent) => {
    e.preventDefault();
    if (
      !pfSlug.trim() ||
      !pfTitle.trim() ||
      !pfSymptom.trim() ||
      !pfRootCause.trim() ||
      !pfAntiPattern.trim() ||
      !pfCorrectPattern.trim()
    ) {
      return;
    }
    setBusy(true);
    try {
      const tags = pfTags
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await api.upsertPitfall({
        group_id: pfGroup.trim() || activeGroup,
        slug: pfSlug.trim(),
        title: pfTitle.trim(),
        severity: pfSeverity,
        symptom: pfSymptom.trim(),
        root_cause: pfRootCause.trim(),
        anti_pattern: pfAntiPattern.trim(),
        correct_pattern: pfCorrectPattern.trim(),
        verify_command: pfVerifyCmd.trim(),
        tags,
        status: pfStatus,
      });
      onNotify('ok', res.message, res);
      setModal(null);
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeletePitfall = async (uuid: string) => {
    setBusy(true);
    try {
      const res = await api.deletePitfall(uuid);
      onNotify('ok', res.message, res);
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const openNewBlueprintModal = () => {
    setBpGroup(activeGroup);
    setBpSlug('');
    setBpTitle('');
    setBpContext('');
    setBpOptions('');
    setBpDecision('');
    setBpGuardrails('');
    setBpTags(activeDomainTag || '程序架构');
    setBpStatus('active');
    setBpSupersededBy('');
    setModal('blueprint-edit');
  };

  const openEditBlueprintModal = (bp: DesignBlueprintDTO) => {
    setBpGroup(bp.group_id);
    setBpSlug(bp.slug);
    setBpTitle(bp.title);
    setBpContext(bp.context);
    setBpOptions(bp.options_considered);
    setBpDecision(bp.decision);
    setBpGuardrails(bp.guardrails);
    setBpTags(bp.tags.join(', '));
    setBpStatus(bp.status);
    setBpSupersededBy(bp.superseded_by);
    setModal('blueprint-edit');
  };

  const handleSaveBlueprint = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bpSlug.trim() || !bpTitle.trim() || !bpContext.trim() || !bpDecision.trim()) return;
    setBusy(true);
    try {
      const tags = bpTags
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await api.upsertBlueprint({
        group_id: bpGroup.trim() || activeGroup,
        slug: bpSlug.trim(),
        title: bpTitle.trim(),
        context: bpContext.trim(),
        options_considered: bpOptions.trim(),
        decision: bpDecision.trim(),
        guardrails: bpGuardrails.trim(),
        tags,
        status: bpStatus,
        superseded_by: bpSupersededBy.trim(),
      });
      onNotify('ok', res.message, res);
      setModal(null);
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteBlueprint = async (uuid: string) => {
    setBusy(true);
    try {
      const res = await api.deleteBlueprint(uuid);
      onNotify('ok', res.message, res);
      await loadOverview();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const filteredSkills = useMemo(() => {
    const list = overview?.skills ?? [];
    return list.filter((s) =>
      matchesKnowledgeDomain(domainFilter, s.tags, `${s.name} ${s.description} ${s.triggers.join(' ')}`),
    );
  }, [overview?.skills, domainFilter]);

  const totalSkillPages = Math.max(1, Math.ceil(filteredSkills.length / SKILL_PAGE_SIZE));
  const safeSkillPage = Math.min(skillPage, totalSkillPages);
  const pagedSkills = useMemo(() => {
    if (expandAllSkills) return filteredSkills;
    const start = (safeSkillPage - 1) * SKILL_PAGE_SIZE;
    return filteredSkills.slice(start, start + SKILL_PAGE_SIZE);
  }, [filteredSkills, safeSkillPage, expandAllSkills]);
  const hasMoreServerSkills =
    (overview?.skills_total ?? 0) > (overview?.skills.length ?? 0);

  const activeDiffResult = useMemo(() => {
    if (!readingSkill || diffVersion === null) return null;
    const target = readingSkill.history?.find((h) => h.version === diffVersion);
    if (!target) return null;
    return computeLineDiff(target.content, readingSkill.content ?? '');
  }, [readingSkill, diffVersion]);

  const healthSkillUuids = useMemo(() => {
    if (!healthReport) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const s of healthReport.low_success_skills) {
      if (!seen.has(s.uuid)) {
        seen.add(s.uuid);
        out.push(s.uuid);
      }
    }
    for (const s of healthReport.stale_skills) {
      if (!seen.has(s.uuid)) {
        seen.add(s.uuid);
        out.push(s.uuid);
      }
    }
    return out;
  }, [healthReport]);

  const filteredProfile = useMemo(() => {
    const list = overview?.profile ?? [];
    return profileFilter === 'all' ? list : list.filter((t) => t.category === profileFilter);
  }, [overview?.profile, profileFilter]);

  const filteredPitfalls = useMemo(() => {
    const list = overview?.pitfalls ?? [];
    return list.filter(
      (p) =>
        (pitfallFilter === 'all' || p.severity === pitfallFilter) &&
        matchesKnowledgeDomain(
          domainFilter,
          p.tags,
          `${p.title} ${p.symptom} ${p.root_cause} ${p.anti_pattern} ${p.correct_pattern}`,
        ),
    );
  }, [overview?.pitfalls, pitfallFilter, domainFilter]);

  const filteredBlueprints = useMemo(() => {
    const list = overview?.blueprints ?? [];
    return list.filter(
      (b) =>
        (blueprintFilter === 'all' || b.status === blueprintFilter) &&
        matchesKnowledgeDomain(domainFilter, b.tags, `${b.title} ${b.context} ${b.decision} ${b.guardrails}`),
    );
  }, [overview?.blueprints, blueprintFilter, domainFilter]);

  const domainCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    const skills = overview?.skills ?? [];
    const pitfalls = overview?.pitfalls ?? [];
    const blueprints = overview?.blueprints ?? [];
    for (const d of KNOWLEDGE_DOMAINS) {
      counts[d.key] =
        skills.filter((s) =>
          matchesKnowledgeDomain(d.key, s.tags, `${s.name} ${s.description} ${s.triggers.join(' ')}`),
        ).length +
        pitfalls.filter((p) =>
          matchesKnowledgeDomain(
            d.key,
            p.tags,
            `${p.title} ${p.symptom} ${p.root_cause} ${p.anti_pattern} ${p.correct_pattern}`,
          ),
        ).length +
        blueprints.filter((b) =>
          matchesKnowledgeDomain(d.key, b.tags, `${b.title} ${b.context} ${b.decision} ${b.guardrails}`),
        ).length;
    }
    return counts;
  }, [overview]);

  const renderDomainTagPicker = (currentCsv: string, setter: (next: string) => void) => {
    const currentSet = new Set(splitTagCsv(currentCsv).map((t) => t.toLowerCase()));
    return (
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
        {KNOWLEDGE_DOMAINS.map((d) => {
          const selected = currentSet.has(d.tag.toLowerCase());
          return (
            <button
              key={d.key}
              type="button"
              className={`btn-sm ${selected ? 'btn-primary' : 'btn-ghost'}`}
              style={{ height: 26, padding: '0 10px', fontSize: 11.5 }}
              onClick={() => setter(toggleTagInCsv(currentCsv, d.tag))}
            >
              {selected ? '✓ ' : '+ '}
              {d.label}
            </button>
          );
        })}
      </div>
    );
  };

  const displayedSessions = sessionSearchResults ?? overview?.sessions ?? [];

  return (
    <div className="schale-scroll">
      <section className="schale-page">
        <header className="schale-page-header">
          <div className="page-title-group">
            <span className="page-icon-box">
              <BookOpen size={18} strokeWidth={2} />
            </span>
            <div>
              <h1 className="page-heading">技能与避坑图鉴库</h1>
              <p className="page-sub">
                跨技能步骤、故障排查、架构设计、3D / Blender / Unity、二次元与逆向工程 11 大领域一键检索与归档
              </p>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="skew-tag azure">
              SECTOR · {selectedGroup === '__all__' ? 'ALL' : activeGroup}
            </span>
            <button type="button" className="btn-ghost btn-sm" onClick={openNewPitfallModal}>
              <Plus size={13} /> 存故障排查
            </button>
            <button type="button" className="btn-ghost btn-sm" onClick={openNewBlueprintModal}>
              <Plus size={13} /> 存设计/架构
            </button>
            <button type="button" className="btn-primary btn-sm" onClick={openNewSkillModal}>
              <Plus size={13} /> 存步骤手册
            </button>
          </div>
        </header>

        <div className="schale-page-body">
          {/* Unified Knowledge Extract & 11-Domain Filter Card */}
          <section className="moe-subcard" style={{ gap: 12 }}>

          <form className="hero-search-form" onSubmit={(e) => void handleExtractRecall(e)}>
            <Search size={16} style={{ color: 'var(--sky)', flexShrink: 0 }} aria-hidden="true" />
            <input
              id={`${idPrefix}-recall-query`}
              name="recall_query"
              type="search"
              aria-label="跨库提取工程记忆关键词"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              className="hero-search-input"
              value={recallQuery}
              onChange={(e) => setRecallQuery(e.target.value)}
              placeholder="输入关键词一键跨库提取资料（如：Blender 闪退、Unity 材质法线、二次元 UI 布局、MySQL 5.7、部署步骤）..."
            />
            {recallResult && (
              <>
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  onClick={() => void handleCopyRecallBundle()}
                >
                  <Copy size={12} /> 复制全部 MD
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  onClick={() => setRecallResult(null)}
                >
                  收起
                </button>
              </>
            )}
            <button type="submit" className="btn-primary btn-sm" disabled={recallBusy}>
              {recallBusy ? '提取中...' : '一键提取'}
            </button>
          </form>

          {/* 10 Preset Domain Filter Chips */}
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
              className={`btn-sm ${domainFilter === 'all' ? 'btn-primary' : 'btn-ghost'}`}
              onClick={() => setDomainFilter('all')}
            >
              全部领域 ({(overview?.skills.length ?? 0) + (overview?.pitfalls?.length ?? 0) + (overview?.blueprints?.length ?? 0)})
            </button>
            {KNOWLEDGE_DOMAINS.map((d) => (
              <button
                key={d.key}
                type="button"
                className={`btn-sm ${domainFilter === d.key ? 'btn-primary' : 'btn-ghost'}`}
                onClick={() => setDomainFilter(d.key)}
              >
                {d.label} ({domainCounts[d.key] ?? 0})
              </button>
            ))}
          </div>

          {/* Aggregated Cross-Table Recall Results */}
          {recallResult && (
            <div
              style={{
                borderTop: '1px solid var(--border)',
                paddingTop: 12,
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <strong style={{ color: 'var(--text-strong)', fontSize: 13.5 }}>
                  ✦ 跨库提取结果：「{recallResult.query}」
                </strong>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <span className="chip rose">{recallResult.pitfalls.length} 故障避坑</span>
                  <span className="chip violet">{recallResult.blueprints.length} 设计蓝图</span>
                  <span className="chip sky">{recallResult.skills.length} 步骤手册</span>
                  <span className="chip mint">{recallResult.profile_traits.length} 规则偏好</span>
                </div>
              </div>

              {recallResult.warnings.length > 0 && (
                <div className="feedback-box error">
                  <strong>⚠ 优先注意红线：</strong>
                  {recallResult.warnings.map((w, i) => (
                    <div key={i}>{w}</div>
                  ))}
                </div>
              )}

              {recallResult.pitfalls.length === 0 &&
              recallResult.blueprints.length === 0 &&
              recallResult.skills.length === 0 ? (
                <div className="empty-box" style={{ padding: 20 }}>
                  暂无直接匹配的记录，可尝试换个关键词或点击上方按钮立刻存入新资料。
                </div>
              ) : (
                <div className="grid-2">
                  {recallResult.pitfalls.map((pf) => (
                    <div key={`rc-pf-${pf.uuid}`} className="list-tile">
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
                        <strong style={{ color: 'var(--text-strong)', fontSize: 13 }}>⚠ {pf.title}</strong>
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() => void copyMarkdown(formatPitfallMarkdown(pf), pf.title)}
                        >
                          <Copy size={11} /> 复制
                        </button>
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--rose)' }}>✘ 禁止：{pf.anti_pattern}</div>
                      <div style={{ fontSize: 12, color: 'var(--mint)' }}>✔ 正确：{pf.correct_pattern}</div>
                    </div>
                  ))}
                  {recallResult.blueprints.map((bp) => (
                    <div key={`rc-bp-${bp.uuid}`} className="list-tile">
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
                        <strong style={{ color: 'var(--text-strong)', fontSize: 13 }}>❖ {bp.title}</strong>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            onClick={() => {
                              setReadingBlueprint(bp);
                              setModal('blueprint-read');
                            }}
                          >
                            全文
                          </button>
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            onClick={() => void copyMarkdown(formatBlueprintMarkdown(bp), bp.title)}
                          >
                            <Copy size={11} /> 复制
                          </button>
                        </div>
                      </div>
                      <div className="muted" style={{ fontSize: 12 }}>
                        {bp.decision.slice(0, 140)}
                        {bp.decision.length > 140 ? '…' : ''}
                      </div>
                    </div>
                  ))}
                  {recallResult.skills.map((sk) => (
                    <div key={`rc-sk-${sk.uuid}`} className="list-tile">
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
                        <strong style={{ color: 'var(--text-strong)', fontSize: 13 }}>✦ {sk.name}</strong>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            onClick={() => void openReadSkillModal(sk)}
                          >
                            全文
                          </button>
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            onClick={() => void copyMarkdown(formatSkillMarkdown(sk), sk.name)}
                          >
                            <Copy size={11} /> 复制
                          </button>
                        </div>
                      </div>
                      <div className="muted" style={{ fontSize: 12 }}>{sk.description}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Clean Top Action Bar */}
        <div className="section-bar">
          <div
            className="pill-tabs"
            role="tablist"
            aria-label="图鉴库视图切换"
            onKeyDown={handleTabListKeyDown}
          >
            <button
              ref={(el) => {
                tabButtonRefs.current.skills = el;
              }}
              id={`${idPrefix}-tab-skills`}
              type="button"
              role="tab"
              aria-selected={tab === 'skills'}
              aria-controls={`${idPrefix}-panel-skills`}
              tabIndex={tab === 'skills' ? 0 : -1}
              className={`pill-tab ${tab === 'skills' ? 'active' : ''}`}
              onClick={() => setTab('skills')}
            >
              ✦ 技能与步骤 ({filteredSkills.length}
              {domainFilter === 'all' && overview?.skills_total && overview.skills_total > filteredSkills.length
                ? `/${overview.skills_total}`
                : ''}
              )
            </button>
            <button
              ref={(el) => {
                tabButtonRefs.current.pitfalls = el;
              }}
              id={`${idPrefix}-tab-pitfalls`}
              type="button"
              role="tab"
              aria-selected={tab === 'pitfalls'}
              aria-controls={`${idPrefix}-panel-pitfalls`}
              tabIndex={tab === 'pitfalls' ? 0 : -1}
              className={`pill-tab ${tab === 'pitfalls' ? 'active' : ''}`}
              onClick={() => setTab('pitfalls')}
            >
              ⚠ 故障避坑本 ({filteredPitfalls.length})
            </button>
            <button
              ref={(el) => {
                tabButtonRefs.current.blueprints = el;
              }}
              id={`${idPrefix}-tab-blueprints`}
              type="button"
              role="tab"
              aria-selected={tab === 'blueprints'}
              aria-controls={`${idPrefix}-panel-blueprints`}
              tabIndex={tab === 'blueprints' ? 0 : -1}
              className={`pill-tab ${tab === 'blueprints' ? 'active' : ''}`}
              onClick={() => setTab('blueprints')}
            >
              ❖ 设计蓝图库 ({filteredBlueprints.length})
            </button>
            <button
              ref={(el) => {
                tabButtonRefs.current.profile = el;
              }}
              id={`${idPrefix}-tab-profile`}
              type="button"
              role="tab"
              aria-selected={tab === 'profile'}
              aria-controls={`${idPrefix}-panel-profile`}
              tabIndex={tab === 'profile' ? 0 : -1}
              className={`pill-tab ${tab === 'profile' ? 'active' : ''}`}
              onClick={() => setTab('profile')}
            >
              ♥ 用户偏好档案 ({overview?.profile.length ?? 0})
            </button>
            <button
              ref={(el) => {
                tabButtonRefs.current.sessions = el;
              }}
              id={`${idPrefix}-tab-sessions`}
              type="button"
              role="tab"
              aria-selected={tab === 'sessions'}
              aria-controls={`${idPrefix}-panel-sessions`}
              tabIndex={tab === 'sessions' ? 0 : -1}
              className={`pill-tab ${tab === 'sessions' ? 'active' : ''}`}
              onClick={() => setTab('sessions')}
            >
              ◈ 跨会话记忆 ({overview?.sessions.length ?? 0})
            </button>
            <button
              ref={(el) => {
                tabButtonRefs.current.health = el;
              }}
              id={`${idPrefix}-tab-health`}
              type="button"
              role="tab"
              aria-selected={tab === 'health'}
              aria-controls={`${idPrefix}-panel-health`}
              tabIndex={tab === 'health' ? 0 : -1}
              className={`pill-tab ${tab === 'health' ? 'active' : ''}`}
              onClick={() => setTab('health')}
            >
              <HeartPulse size={13} /> 健康度体检
              {healthReport
                ? ` (${
                    healthReport.counts.orphan_nodes +
                    healthReport.counts.invalidated_edges +
                    healthReport.counts.low_success_skills +
                    healthReport.counts.stale_skills
                  })`
                : ''}
            </button>
          </div>

          <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
            <button
              type="button"
              className="btn-ghost btn-sm"
              disabled={loading || healthLoading}
              onClick={() => void (tab === 'health' ? loadHealthAudit() : loadOverview())}
            >
              <RefreshCw size={13} /> {loading || healthLoading ? '同步中' : '刷新'}
            </button>
            {tab === 'skills' && (
              <button type="button" className="btn-primary btn-sm" onClick={openNewSkillModal}>
                <Plus size={14} /> 沉淀新技能
              </button>
            )}
            {tab === 'pitfalls' && (
              <button type="button" className="btn-primary btn-sm" onClick={openNewPitfallModal}>
                <Plus size={14} /> 记录新避坑
              </button>
            )}
            {tab === 'blueprints' && (
              <button type="button" className="btn-primary btn-sm" onClick={openNewBlueprintModal}>
                <Plus size={14} /> 新增架构蓝图
              </button>
            )}
            {tab === 'profile' && (
              <button type="button" className="btn-primary btn-sm" onClick={() => setModal('profile-add')}>
                <Plus size={14} /> 新增偏好画像
              </button>
            )}
            {tab === 'sessions' && (
              <button type="button" className="btn-primary btn-sm" onClick={() => setModal('session-add')}>
                <Plus size={14} /> 归档会话摘要
              </button>
            )}
          </div>
        </div>

        {/* Tab 1: Full-Width Anime Skill Armory Card Grid */}
        {tab === 'skills' && (
          <div
            id={`${idPrefix}-panel-skills`}
            role="tabpanel"
            aria-labelledby={`${idPrefix}-tab-skills`}
            style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
          >
            {filteredSkills.length === 0 ? (
              <div className="moe-subcard" style={{ alignItems: 'center', textAlign: 'center', padding: 44 }}>
                <img src="/assets/schale-avatar.jpg?v=7" alt="Astra" className="empty-chibi-img" />
                <div className="card-title">
                  {domainFilter === 'all' ? '技能与步骤库待开启' : `「${activeDomainTag}」领域暂无步骤手册`}
                </div>
                <div className="muted" style={{ maxWidth: 460 }}>
                  完成复杂排障、建模或部署后，AI 会自动调用 <code className="mono">upsert_skill</code>{' '}
                  把经验沉淀为可自进化的云端步骤卡；现在也可以手动收录新资料。
                </div>
                <button type="button" className="btn-primary" onClick={openNewSkillModal}>
                  <Plus size={14} /> 收录步骤/技能手册
                </button>
              </div>
            ) : (
              <>
                <div className="armory-grid">
                  {pagedSkills.map((skill) => {
                    const warn =
                      skill.failure_count >= 2 ||
                      (skill.success_rate !== null && skill.use_count >= 2 && skill.success_rate < 65);
                    const ratePct = skill.success_rate ?? 100;
                    return (
                      <article key={skill.uuid} className={`skill-card ${warn ? 'warn' : ''}`}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'flex-start' }}>
                          <div>
                            <div className="card-title">{skill.name}</div>
                            <div className="mono muted" style={{ fontSize: 11, marginTop: 2 }}>
                              {skill.slug}
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: 5 }}>
                            <span className="chip sky">{skill.group_id}</span>
                            <span className="chip violet">Lv.{skill.version}</span>
                          </div>
                        </div>

                        <div style={{ fontSize: 13, color: 'var(--text-primary)', flex: 1 }}>
                          {skill.description}
                        </div>

                        {skill.tags.length > 0 && (
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            {skill.tags.map((t) => (
                              <span key={t} className="chip">
                                #{t}
                              </span>
                            ))}
                          </div>
                        )}

                        {/* Practical Win-Rate Energy Bar */}
                        <div>
                          <div
                            className="mono muted"
                            style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, marginBottom: 5 }}
                          >
                            <span>实战可靠度</span>
                            <span style={{ color: warn ? 'var(--rose)' : 'var(--mint)', fontWeight: 700 }}>
                              {skill.use_count === 0
                                ? '尚未实战检验'
                                : `${skill.success_count}/${skill.use_count} 成功 (${ratePct}%)`}
                            </span>
                          </div>
                          <div className="energy-track">
                            <div
                              className="energy-fill"
                              style={{
                                width: `${skill.use_count === 0 ? 100 : ratePct}%`,
                                background: warn
                                  ? 'linear-gradient(90deg, #fb7185, #fbbf24)'
                                  : 'linear-gradient(90deg, #ff6aa8, #a879ff)',
                              }}
                            />
                          </div>
                        </div>

                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', paddingTop: 4 }}>
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            onClick={() => void openReadSkillModal(skill)}
                          >
                            <BookOpen size={12} /> 阅读手册
                          </button>
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            onClick={() => void copyMarkdown(formatSkillMarkdown(skill), skill.name)}
                          >
                            <Copy size={12} /> 复制 MD
                          </button>
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            onClick={() => openEditSkillModal(skill)}
                          >
                            迭代升版
                          </button>
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            disabled={busy}
                            onClick={() => void handleFeedback(skill, 'success')}
                            title="记录实战成功"
                          >
                            <CheckCircle2 size={12} /> +成功
                          </button>
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            disabled={busy}
                            onClick={() => void handleFeedback(skill, 'failure')}
                            title="记录实战失败并触发提醒"
                          >
                            <AlertTriangle size={12} /> +失败
                          </button>
                          <button
                            type="button"
                            className="btn-danger btn-sm"
                            style={{ marginLeft: 'auto' }}
                            aria-label="删除该技能档案"
                            disabled={busy}
                            onClick={() => void handleDeleteSkill(skill.uuid)}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>

                {(totalSkillPages > 1 || hasMoreServerSkills) && (
                  <nav className="pagination-bar" aria-label="技能卡片分页">
                    <span className="mono muted" style={{ fontSize: 12 }}>
                      {expandAllSkills
                        ? `已展开全部 ${filteredSkills.length} 条`
                        : `第 ${safeSkillPage} / ${totalSkillPages} 页 · 当前已加载 ${filteredSkills.length} 条`}
                      {overview?.skills_total ? `（云端共 ${overview.skills_total} 条）` : ''}
                    </span>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      {!expandAllSkills && totalSkillPages > 1 && (
                        <>
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            disabled={safeSkillPage <= 1}
                            onClick={() => setSkillPage((p) => Math.max(1, p - 1))}
                          >
                            上一页
                          </button>
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            disabled={safeSkillPage >= totalSkillPages}
                            onClick={() => setSkillPage((p) => Math.min(totalSkillPages, p + 1))}
                          >
                            下一页
                          </button>
                        </>
                      )}
                      {totalSkillPages > 1 && (
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() => {
                            setExpandAllSkills((v) => !v);
                            setSkillPage(1);
                          }}
                        >
                          {expandAllSkills ? '恢复分页' : `展开全部 (${filteredSkills.length})`}
                        </button>
                      )}
                      {hasMoreServerSkills && (
                        <button
                          type="button"
                          className="btn-candy-sky btn-sm"
                          disabled={loadingMoreSkills || loading}
                          onClick={() => void loadMoreServerSkills()}
                        >
                          {loadingMoreSkills
                            ? '正在追加拉取...'
                            : `加载更多 (${overview?.skills.length ?? 0}/${overview?.skills_total ?? 0})`}
                        </button>
                      )}
                    </div>
                  </nav>
                )}
              </>
            )}
          </div>
        )}

        {/* Tab 2: Engineering Pitfalls & Corrections Ledger */}
        {tab === 'pitfalls' && (
          <div
            id={`${idPrefix}-panel-pitfalls`}
            role="tabpanel"
            aria-labelledby={`${idPrefix}-tab-pitfalls`}
            style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
          >
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {(
                [
                  { key: 'all', label: `全部避坑 (${overview?.pitfalls?.length ?? 0})` },
                  { key: 'critical', label: '致命 CRITICAL' },
                  { key: 'high', label: '高危 HIGH' },
                  { key: 'medium', label: '中危 MEDIUM' },
                ] as const
              ).map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={`btn-sm ${pitfallFilter === item.key ? 'btn-primary' : 'btn-ghost'}`}
                  onClick={() => setPitfallFilter(item.key)}
                >
                  {item.label}
                </button>
              ))}
            </div>

            {filteredPitfalls.length === 0 ? (
              <div className="glass-card" style={{ alignItems: 'center', textAlign: 'center', padding: 48 }}>
                <ShieldAlert size={32} style={{ color: 'var(--rose)' }} />
                <div className="card-title">纠错避坑本暂无记录</div>
                <div className="muted" style={{ maxWidth: 480 }}>
                  每次用户纠正或复杂排障后，AI 会调用 <code className="mono">record_pitfall</code>{' '}
                  按「症状 → 根因 → 禁止反模式 → 正确做法」入库，开工前通过{' '}
                  <code className="mono">recall_guardrails</code> 自动拉响防复发警报。
                </div>
                <button type="button" className="btn-primary" onClick={openNewPitfallModal}>
                  <Plus size={14} /> 收录第一条避坑记录
                </button>
              </div>
            ) : (
              <div className="armory-grid">
                {filteredPitfalls.map((pf) => {
                  const sevMeta = SEVERITY_META[pf.severity] ?? SEVERITY_META.high;
                  return (
                    <article
                      key={pf.uuid}
                      className={`skill-card ${pf.severity !== 'medium' || pf.hit_count >= 2 ? 'warn' : ''}`}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'flex-start' }}>
                        <div>
                          <div className="card-title">{pf.title}</div>
                          <div className="mono muted" style={{ fontSize: 11, marginTop: 2 }}>
                            {pf.slug} · 累计踩坑 ×{pf.hit_count}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                          <span className="chip sky">{pf.group_id}</span>
                          <span className={`chip ${sevMeta.chip}`}>{sevMeta.label}</span>
                          {pf.status === 'resolved' && <span className="chip mint">已化解</span>}
                        </div>
                      </div>

                      <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                        <strong style={{ color: 'var(--text-strong)' }}>根因：</strong>
                        {pf.root_cause}
                      </div>

                      <div className="feedback-box error" style={{ padding: '8px 11px', fontSize: 12 }}>
                        <div>
                          <strong>✘ 禁止反模式：</strong>
                          {pf.anti_pattern}
                        </div>
                      </div>

                      <div className="feedback-box ok" style={{ padding: '8px 11px', fontSize: 12 }}>
                        <div>
                          <strong>✔ 正确做法：</strong>
                          {pf.correct_pattern}
                        </div>
                      </div>

                      {pf.verify_command && (
                        <div className="mono muted" style={{ fontSize: 11.5 }}>
                          复验：<code style={{ color: 'var(--sky)' }}>{pf.verify_command}</code>
                        </div>
                      )}

                      {pf.tags.length > 0 && (
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {pf.tags.map((t) => (
                            <span key={t} className="chip">
                              #{t}
                            </span>
                          ))}
                        </div>
                      )}

                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', paddingTop: 4, marginTop: 'auto' }}>
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() => void copyMarkdown(formatPitfallMarkdown(pf), pf.title)}
                        >
                          <Copy size={12} /> 复制 MD
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() => openEditPitfallModal(pf)}
                        >
                          编辑加固
                        </button>
                        <button
                          type="button"
                          className="btn-danger btn-sm"
                          style={{ marginLeft: 'auto' }}
                          aria-label="删除该避坑记录"
                          disabled={busy}
                          onClick={() => void handleDeletePitfall(pf.uuid)}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Tab 3: Architecture Design Blueprints (ADRs) */}
        {tab === 'blueprints' && (
          <div
            id={`${idPrefix}-panel-blueprints`}
            role="tabpanel"
            aria-labelledby={`${idPrefix}-tab-blueprints`}
            style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
          >
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {(
                [
                  { key: 'all', label: `全部蓝图 (${overview?.blueprints?.length ?? 0})` },
                  { key: 'active', label: '生效中' },
                  { key: 'draft', label: '草案' },
                  { key: 'superseded', label: '已替代' },
                ] as const
              ).map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={`btn-sm ${blueprintFilter === item.key ? 'btn-primary' : 'btn-ghost'}`}
                  onClick={() => setBlueprintFilter(item.key)}
                >
                  {item.label}
                </button>
              ))}
            </div>

            {filteredBlueprints.length === 0 ? (
              <div className="glass-card" style={{ alignItems: 'center', textAlign: 'center', padding: 48 }}>
                <Compass size={32} style={{ color: 'var(--violet)' }} />
                <div className="card-title">架构蓝图库待点亮</div>
                <div className="muted" style={{ maxWidth: 480 }}>
                  每次完成技术选型或架构设计，可通过 <code className="mono">record_design_blueprint</code>{' '}
                  沉淀候选方案对比、最终决策与不可违背护栏，防止后续会话偏航或推翻既定架构。
                </div>
                <button type="button" className="btn-primary" onClick={openNewBlueprintModal}>
                  <Plus size={14} /> 新增第一份架构蓝图
                </button>
              </div>
            ) : (
              <div className="armory-grid">
                {filteredBlueprints.map((bp) => {
                  const stMeta = BLUEPRINT_STATUS_META[bp.status] ?? BLUEPRINT_STATUS_META.active;
                  return (
                    <article key={bp.uuid} className="skill-card">
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'flex-start' }}>
                        <div>
                          <div className="card-title">{bp.title}</div>
                          <div className="mono muted" style={{ fontSize: 11, marginTop: 2 }}>
                            {bp.slug} · v{bp.version}
                            {bp.superseded_by ? ` → ${bp.superseded_by}` : ''}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                          <span className="chip sky">{bp.group_id}</span>
                          <span className={`chip ${stMeta.chip}`}>{stMeta.label}</span>
                        </div>
                      </div>

                      <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                        <strong style={{ color: 'var(--text-strong)' }}>决策方案：</strong>
                        {bp.decision.slice(0, 150)}
                        {bp.decision.length > 150 ? '…' : ''}
                      </div>

                      {bp.guardrails && (
                        <div className="feedback-box loading" style={{ padding: '8px 11px', fontSize: 12 }}>
                          <div>
                            <strong>❖ 核心红线：</strong>
                            {bp.guardrails}
                          </div>
                        </div>
                      )}

                      {bp.tags.length > 0 && (
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {bp.tags.map((t) => (
                            <span key={t} className="chip">
                              #{t}
                            </span>
                          ))}
                        </div>
                      )}

                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', paddingTop: 4, marginTop: 'auto' }}>
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() => {
                            setReadingBlueprint(bp);
                            setModal('blueprint-read');
                          }}
                        >
                          <BookOpen size={12} /> 阅读蓝图
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() => void copyMarkdown(formatBlueprintMarkdown(bp), bp.title)}
                        >
                          <Copy size={12} /> 复制 MD
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() => openEditBlueprintModal(bp)}
                        >
                          演进修订
                        </button>
                        <button
                          type="button"
                          className="btn-danger btn-sm"
                          style={{ marginLeft: 'auto' }}
                          aria-label="删除该设计蓝图"
                          disabled={busy}
                          onClick={() => void handleDeleteBlueprint(bp.uuid)}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Tab 4: Master Bond Profile Dossier */}
        {tab === 'profile' && (
          <div
            id={`${idPrefix}-panel-profile`}
            role="tabpanel"
            aria-labelledby={`${idPrefix}-tab-profile`}
            style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
          >
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className={`btn-sm ${profileFilter === 'all' ? 'btn-primary' : 'btn-ghost'}`}
                onClick={() => setProfileFilter('all')}
              >
                全部维度 ({overview?.profile.length ?? 0})
              </button>
              {PROFILE_CATEGORIES.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  className={`btn-sm ${profileFilter === c.key ? 'btn-primary' : 'btn-ghost'}`}
                  onClick={() => setProfileFilter(c.key)}
                >
                  {c.label}
                </button>
              ))}
            </div>

            {filteredProfile.length === 0 ? (
              <div className="empty-box">该维度暂无画像条目，点击右上角「+ 新增偏好画像」添加。</div>
            ) : (
              <div className="armory-grid">
                {filteredProfile.map((trait) => (
                  <article key={trait.uuid} className="skill-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
                      <strong className="mono" style={{ color: 'var(--text-strong)', fontSize: 13.5 }}>
                        {trait.trait_key}
                      </strong>
                      <div style={{ display: 'flex', gap: 5 }}>
                        <span className="chip sky">{trait.group_id}</span>
                        <span className="chip sakura">{trait.category}</span>
                      </div>
                    </div>
                    <div style={{ fontSize: 13.5, color: 'var(--text-primary)', flex: 1 }}>
                      {trait.trait_value}
                    </div>
                    <div>
                      <div
                        className="mono muted"
                        style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, marginBottom: 4 }}
                      >
                        <span>置信度 · 印证 ×{trait.evidence_count}</span>
                        <span style={{ color: 'var(--sky)', fontWeight: 700 }}>{trait.confidence}%</span>
                      </div>
                      <div className="energy-track">
                        <div
                          className="energy-fill"
                          style={{
                            width: `${trait.confidence}%`,
                            background: 'linear-gradient(90deg, #ff7ab8, #a879ff)',
                          }}
                        />
                      </div>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span className="muted" style={{ fontSize: 11 }}>
                        {trait.source_note || '跨会话自动沉淀'}
                      </span>
                      <button
                        type="button"
                        className="btn-danger btn-sm"
                        disabled={busy}
                        onClick={() => void handleDeleteProfile(trait.uuid)}
                      >
                        <Trash2 size={12} /> 删除
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Tab 3: Cross-Session Fulltext Recall */}
        {tab === 'sessions' && (
          <div
            id={`${idPrefix}-panel-sessions`}
            role="tabpanel"
            aria-labelledby={`${idPrefix}-tab-sessions`}
            style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
          >
            <form className="hero-search-form" onSubmit={handleSearchSessions} style={{ maxWidth: 760 }}>
              <Search size={16} style={{ color: 'var(--sky)', flexShrink: 0 }} aria-hidden="true" />
              <input
                id={`${idPrefix}-session-query`}
                name="session_query"
                type="search"
                aria-label="检索跨设备会话决策与排障摘录"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                className="hero-search-input"
                value={sessionQuery}
                onChange={(e) => setSessionQuery(e.target.value)}
                placeholder="输入中英文关键词，检索过往所有跨设备会话决策与排障摘录..."
              />
              {sessionSearchResults !== null && (
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  onClick={() => {
                    setSessionQuery('');
                    setSessionSearchResults(null);
                  }}
                >
                  重置
                </button>
              )}
              <button type="submit" className="btn-primary btn-sm" disabled={sessionSearchBusy}>
                {sessionSearchBusy ? '检索中...' : '全文检索'}
              </button>
            </form>

            {displayedSessions.length === 0 ? (
              <div className="empty-box">暂无匹配的会话摘要记录。</div>
            ) : (
              <div className="armory-grid">
                {displayedSessions.map((sess) => (
                  <article key={sess.uuid} className="skill-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <strong className="card-title">{sess.title}</strong>
                      <div style={{ display: 'flex', gap: 5 }}>
                        <span className="chip sky">{sess.group_id}</span>
                        {sess.score !== undefined && <span className="chip violet">{sess.score}</span>}
                      </div>
                    </div>
                    <div style={{ fontSize: 13, color: 'var(--text-primary)' }}>{sess.summary}</div>
                    {sess.key_decisions.length > 0 && (
                      <div className="muted" style={{ fontSize: 12 }}>
                        <strong>关键决策：</strong>
                        {sess.key_decisions.join(' · ')}
                      </div>
                    )}
                    {sess.skills_used.length > 0 && (
                      <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                        {sess.skills_used.map((s) => (
                          <span key={s} className="chip sakura">
                            ✦ {s}
                          </span>
                        ))}
                      </div>
                    )}
                    <div
                      className="mono muted"
                      style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11 }}
                    >
                      <span>{sess.updated_at?.slice(0, 16).replace('T', ' ')}</span>
                      <button
                        type="button"
                        className="btn-danger btn-sm"
                        aria-label="删除该会话摘要"
                        disabled={busy}
                        onClick={() => void handleDeleteSession(sess.uuid)}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Tab 6: Memory Health Audit & Selective Cleanup */}
        {tab === 'health' && (
          <div
            id={`${idPrefix}-panel-health`}
            role="tabpanel"
            aria-labelledby={`${idPrefix}-tab-health`}
            style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
          >
            <div className="moe-subcard">
              <div className="moe-subcard-head">
                <div>
                  <div className="card-title">记忆健康度体检与选择性治理</div>
                  <div className="card-sub">
                    自动巡检孤立实体节点、历史失效事实边、低成功率技能与长期未使用的陈旧技能（勾选后按需清理，绝不自动误删）
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <label className="muted" htmlFor={`${idPrefix}-stale-days`} style={{ fontSize: 12 }}>
                    陈旧阈值
                  </label>
                  <select
                    id={`${idPrefix}-stale-days`}
                    name="health_stale_days"
                    className="select"
                    style={{ width: 'auto', minWidth: 108 }}
                    value={healthStaleDays}
                    onChange={(e) => {
                      const days = Number.parseInt(e.target.value, 10) || 90;
                      setHealthStaleDays(days);
                      void loadHealthAudit(days);
                    }}
                  >
                    <option value={30}>30 天未用</option>
                    <option value={60}>60 天未用</option>
                    <option value={90}>90 天未用</option>
                    <option value={180}>180 天未用</option>
                  </select>
                  <button
                    type="button"
                    className="btn-primary btn-sm"
                    disabled={healthLoading}
                    onClick={() => void loadHealthAudit()}
                  >
                    <HeartPulse size={13} /> {healthLoading ? '体检扫描中...' : '重新体检'}
                  </button>
                </div>
              </div>

              {healthLoading && !healthReport ? (
                <div className="empty-box" role="status" aria-live="polite">
                  正在扫描图谱节点、双时态边与技能活跃度...
                </div>
              ) : healthError && !healthReport ? (
                <div className="feedback-box error" role="alert">
                  <span>体检扫描失败：{healthError}</span>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    style={{ marginLeft: 'auto' }}
                    onClick={() => void loadHealthAudit()}
                  >
                    重试扫描
                  </button>
                </div>
              ) : healthReport ? (
                <>
                  <div className="health-metric-grid">
                    <div className="list-tile">
                      <span className="muted" style={{ fontSize: 11.5 }}>孤立实体节点</span>
                      <strong className="mono" style={{ fontSize: 22, color: healthReport.counts.orphan_nodes > 0 ? 'var(--amber)' : 'var(--mint)' }}>
                        {healthReport.counts.orphan_nodes}
                      </strong>
                    </div>
                    <div className="list-tile">
                      <span className="muted" style={{ fontSize: 11.5 }}>历史失效事实边</span>
                      <strong className="mono" style={{ fontSize: 22, color: healthReport.counts.invalidated_edges > 0 ? 'var(--sky)' : 'var(--mint)' }}>
                        {healthReport.counts.invalidated_edges}
                      </strong>
                    </div>
                    <div className="list-tile">
                      <span className="muted" style={{ fontSize: 11.5 }}>低成功率待修技能</span>
                      <strong className="mono" style={{ fontSize: 22, color: healthReport.counts.low_success_skills > 0 ? 'var(--rose)' : 'var(--mint)' }}>
                        {healthReport.counts.low_success_skills}
                      </strong>
                    </div>
                    <div className="list-tile">
                      <span className="muted" style={{ fontSize: 11.5 }}>陈旧未用技能（&gt;{healthReport.stale_days}天）</span>
                      <strong className="mono" style={{ fontSize: 22, color: healthReport.counts.stale_skills > 0 ? 'var(--violet)' : 'var(--mint)' }}>
                        {healthReport.counts.stale_skills}
                      </strong>
                    </div>
                  </div>

                  <div className="grid-2" style={{ alignItems: 'start' }}>
                    {/* 1. Orphan Nodes */}
                    <div className="list-tile" style={{ gap: 10 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong style={{ color: 'var(--text-strong)', fontSize: 13.5 }}>
                          孤立实体节点 ({healthReport.orphan_nodes.length})
                        </strong>
                        {healthReport.orphan_nodes.length > 0 && (
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            onClick={() => {
                              setConfirmCleanupAction(null);
                              if (selectedOrphans.size === healthReport.orphan_nodes.length) {
                                setSelectedOrphans(new Set());
                              } else {
                                setSelectedOrphans(new Set(healthReport.orphan_nodes.map((n) => n.uuid)));
                              }
                            }}
                          >
                            {selectedOrphans.size === healthReport.orphan_nodes.length ? '取消全选' : '全选'}
                          </button>
                        )}
                      </div>
                      {healthReport.orphan_nodes.length === 0 ? (
                        <div className="muted" style={{ fontSize: 12 }}>✔ 无孤立实体节点。</div>
                      ) : (
                        <>
                          <div className="health-scroll-list">
                            {healthReport.orphan_nodes.map((n) => (
                              <label key={n.uuid} className="health-list-row">
                                <input
                                  type="checkbox"
                                  checked={selectedOrphans.has(n.uuid)}
                                  onChange={(e) => {
                                    setConfirmCleanupAction(null);
                                    const next = new Set(selectedOrphans);
                                    if (e.target.checked) next.add(n.uuid);
                                    else next.delete(n.uuid);
                                    setSelectedOrphans(next);
                                  }}
                                />
                                <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                                  <strong>{n.name}</strong>{' '}
                                  <span className="mono muted" style={{ fontSize: 11 }}>
                                    [{n.group_id}] · {n.created_at.slice(0, 10)}
                                  </span>
                                </span>
                              </label>
                            ))}
                          </div>
                          {selectedOrphans.size > 0 && (
                            confirmCleanupAction !== 'delete_orphan_nodes' ? (
                              <button
                                type="button"
                                className="btn-danger btn-sm"
                                disabled={busy}
                                onClick={() => setConfirmCleanupAction('delete_orphan_nodes')}
                              >
                                <Trash2 size={12} /> 清理已选孤立节点 ({selectedOrphans.size})
                              </button>
                            ) : (
                              <div className="passcode-confirm-bar">
                                <button
                                  type="button"
                                  className="btn-danger btn-sm"
                                  disabled={busy}
                                  onClick={() =>
                                    void handleHealthCleanup('delete_orphan_nodes', Array.from(selectedOrphans))
                                  }
                                >
                                  确认删除 {selectedOrphans.size} 项
                                </button>
                                <button
                                  type="button"
                                  className="btn-ghost btn-sm"
                                  onClick={() => setConfirmCleanupAction(null)}
                                >
                                  取消
                                </button>
                              </div>
                            )
                          )}
                        </>
                      )}
                    </div>

                    {/* 2. Invalidated Edges */}
                    <div className="list-tile" style={{ gap: 10 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong style={{ color: 'var(--text-strong)', fontSize: 13.5 }}>
                          历史失效事实边 ({healthReport.invalidated_edges.length})
                        </strong>
                        {healthReport.invalidated_edges.length > 0 && (
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            onClick={() => {
                              setConfirmCleanupAction(null);
                              if (selectedInvalidEdges.size === healthReport.invalidated_edges.length) {
                                setSelectedInvalidEdges(new Set());
                              } else {
                                setSelectedInvalidEdges(
                                  new Set(healthReport.invalidated_edges.map((e) => e.uuid)),
                                );
                              }
                            }}
                          >
                            {selectedInvalidEdges.size === healthReport.invalidated_edges.length ? '取消全选' : '全选'}
                          </button>
                        )}
                      </div>
                      {healthReport.invalidated_edges.length === 0 ? (
                        <div className="muted" style={{ fontSize: 12 }}>✔ 无已失效的历史边。</div>
                      ) : (
                        <>
                          <div className="health-scroll-list">
                            {healthReport.invalidated_edges.map((edge) => (
                              <label key={edge.uuid} className="health-list-row">
                                <input
                                  type="checkbox"
                                  checked={selectedInvalidEdges.has(edge.uuid)}
                                  onChange={(e) => {
                                    setConfirmCleanupAction(null);
                                    const next = new Set(selectedInvalidEdges);
                                    if (e.target.checked) next.add(edge.uuid);
                                    else next.delete(edge.uuid);
                                    setSelectedInvalidEdges(next);
                                  }}
                                />
                                <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                                  <span className="chip sakura">{edge.name}</span> {edge.fact}
                                </span>
                              </label>
                            ))}
                          </div>
                          {selectedInvalidEdges.size > 0 && (
                            confirmCleanupAction !== 'delete_invalidated_edges' ? (
                              <button
                                type="button"
                                className="btn-danger btn-sm"
                                disabled={busy}
                                onClick={() => setConfirmCleanupAction('delete_invalidated_edges')}
                              >
                                <Trash2 size={12} /> 清理已选失效边 ({selectedInvalidEdges.size})
                              </button>
                            ) : (
                              <div className="passcode-confirm-bar">
                                <button
                                  type="button"
                                  className="btn-danger btn-sm"
                                  disabled={busy}
                                  onClick={() =>
                                    void handleHealthCleanup(
                                      'delete_invalidated_edges',
                                      Array.from(selectedInvalidEdges),
                                    )
                                  }
                                >
                                  确认删除 {selectedInvalidEdges.size} 条
                                </button>
                                <button
                                  type="button"
                                  className="btn-ghost btn-sm"
                                  onClick={() => setConfirmCleanupAction(null)}
                                >
                                  取消
                                </button>
                              </div>
                            )
                          )}
                        </>
                      )}
                    </div>

                    {/* 3. Low-Success & Stale Skills */}
                    <div className="list-tile" style={{ gap: 10, gridColumn: '1 / -1' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong style={{ color: 'var(--text-strong)', fontSize: 13.5 }}>
                          低成功率 &amp; 陈旧活跃技能（待修订或归档停用 · 共 {healthSkillUuids.length} 项）
                        </strong>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                          {healthSkillUuids.length > 0 && (
                            <button
                              type="button"
                              className="btn-ghost btn-sm"
                              onClick={() => {
                                setConfirmCleanupAction(null);
                                if (selectedDeprecateSkills.size === healthSkillUuids.length) {
                                  setSelectedDeprecateSkills(new Set());
                                } else {
                                  setSelectedDeprecateSkills(new Set(healthSkillUuids));
                                }
                              }}
                            >
                              {selectedDeprecateSkills.size === healthSkillUuids.length ? '取消全选' : '全选'}
                            </button>
                          )}
                          {selectedDeprecateSkills.size > 0 && (
                            confirmCleanupAction !== 'deprecate_skills' ? (
                              <button
                                type="button"
                                className="btn-danger btn-sm"
                                disabled={busy}
                                onClick={() => setConfirmCleanupAction('deprecate_skills')}
                              >
                                批量归档为停用 ({selectedDeprecateSkills.size})
                              </button>
                            ) : (
                              <div className="passcode-confirm-bar">
                                <button
                                  type="button"
                                  className="btn-danger btn-sm"
                                  disabled={busy}
                                  onClick={() =>
                                    void handleHealthCleanup(
                                      'deprecate_skills',
                                      Array.from(selectedDeprecateSkills),
                                    )
                                  }
                                >
                                  确认停用 {selectedDeprecateSkills.size} 项
                                </button>
                                <button
                                  type="button"
                                  className="btn-ghost btn-sm"
                                  onClick={() => setConfirmCleanupAction(null)}
                                >
                                  取消
                                </button>
                              </div>
                            )
                          )}
                        </div>
                      </div>
                      {healthReport.low_success_skills.length === 0 &&
                      healthReport.stale_skills.length === 0 ? (
                        <div className="muted" style={{ fontSize: 12 }}>
                          ✔ 所有活跃技能均健康且近期有效。
                        </div>
                      ) : (
                        <div className="health-scroll-list">
                          {healthReport.low_success_skills.map((s) => (
                            <label key={`low-${s.uuid}`} className="health-list-row">
                              <input
                                type="checkbox"
                                checked={selectedDeprecateSkills.has(s.uuid)}
                                onChange={(e) => {
                                  setConfirmCleanupAction(null);
                                  const next = new Set(selectedDeprecateSkills);
                                  if (e.target.checked) next.add(s.uuid);
                                  else next.delete(s.uuid);
                                  setSelectedDeprecateSkills(next);
                                }}
                              />
                              <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                                <span className="chip rose">低胜率 {s.success_rate}%</span>{' '}
                                <strong>{s.name}</strong>{' '}
                                <span className="mono muted" style={{ fontSize: 11 }}>
                                  {s.slug} (v{s.version} · 失败 {s.failure_count}/{s.use_count})
                                </span>
                              </span>
                            </label>
                          ))}
                          {healthReport.stale_skills
                            .filter((st) => !healthReport.low_success_skills.some((lo) => lo.uuid === st.uuid))
                            .map((s) => (
                              <label key={`stale-${s.uuid}`} className="health-list-row">
                                <input
                                  type="checkbox"
                                  checked={selectedDeprecateSkills.has(s.uuid)}
                                  onChange={(e) => {
                                    setConfirmCleanupAction(null);
                                    const next = new Set(selectedDeprecateSkills);
                                    if (e.target.checked) next.add(s.uuid);
                                    else next.delete(s.uuid);
                                    setSelectedDeprecateSkills(next);
                                  }}
                                />
                                <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                                  <span className="chip violet">陈旧未用</span>{' '}
                                  <strong>{s.name}</strong>{' '}
                                  <span className="mono muted" style={{ fontSize: 11 }}>
                                    {s.slug} (v{s.version} · 最近活跃 {(s.last_used_at ?? s.updated_at).slice(0, 10)})
                                  </span>
                                </span>
                              </label>
                            ))}
                        </div>
                      )}
                    </div>
                  </div>
                </>
              ) : (
                <div className="empty-box">点击右上角「重新体检」扫描当前记忆库健康度。</div>
              )}
            </div>
          </div>
        )}
        </div>
      </section>

      {/* Centered Glass Modal: Read Full Skill Playbook & Evolution Timeline */}
      {modal === 'skill-read' && readingSkill && (
        <div className="modal-backdrop" onClick={() => !busy && setModal(null)}>
          <div
            ref={(el) => {
              activeModalPanelRef.current = el;
            }}
            tabIndex={-1}
            className="modal-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${idPrefix}-modal-skill-read-title`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-head">
              <div>
                <div id={`${idPrefix}-modal-skill-read-title`} className="card-title">
                  ✦ {readingSkill.name}{' '}
                  <span className="chip violet">Lv.{readingSkill.version}</span>
                </div>
                <div className="mono muted" style={{ fontSize: 11.5 }}>
                  {readingSkill.group_id} / {readingSkill.slug} · {readingSkill.changelog}
                </div>
              </div>
              <button
                type="button"
                className="btn-ghost btn-sm"
                aria-label="关闭弹窗"
                disabled={busy}
                onClick={() => setModal(null)}
              >
                <X size={15} />
              </button>
            </div>
            <div className="modal-body">
              <div style={{ fontSize: 13.5, color: 'var(--text-primary)' }}>
                {readingSkill.description}
              </div>
              <pre className="code-box" style={{ maxHeight: 340 }}>
                {readingSkill.content}
              </pre>
              {skillDetailLoading && (
                <div className="muted" style={{ fontSize: 12 }} role="status" aria-live="polite">
                  正在拉取完整历史版本快照...
                </div>
              )}
              {readingSkill.history && readingSkill.history.length > 0 && (
                <div className="glass-card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 12.5 }}>
                    <History size={14} style={{ color: 'var(--sky)' }} /> 演化版本时间轴（最近{' '}
                    {readingSkill.history.length} 版 · 支持对比与无损回滚）
                  </div>
                  {[...readingSkill.history].reverse().map((h) => {
                    const isDiffOpen = diffVersion === h.version;
                    return (
                      <div key={h.version} className="list-tile" style={{ gap: 8 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <div className="mono muted" style={{ fontSize: 11.5 }}>
                            <strong style={{ color: 'var(--text-strong)' }}>v{h.version}</strong> ·{' '}
                            {h.updated_at.slice(0, 10)} · {h.changelog}
                          </div>
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className={`btn-sm ${isDiffOpen ? 'btn-primary' : 'btn-ghost'}`}
                              onClick={() => setDiffVersion(isDiffOpen ? null : h.version)}
                            >
                              {isDiffOpen ? '收起对比' : `对比 v${h.version} → v${readingSkill.version}`}
                            </button>
                            {confirmRollbackVer !== h.version ? (
                              <button
                                type="button"
                                className="btn-ghost btn-sm"
                                disabled={busy}
                                onClick={() => setConfirmRollbackVer(h.version)}
                              >
                                <RotateCcw size={12} /> 回滚至此版
                              </button>
                            ) : (
                              <div className="passcode-confirm-bar">
                                <button
                                  type="button"
                                  className="btn-danger btn-sm"
                                  disabled={busy}
                                  onClick={() => void handleRollbackSkill(readingSkill, h.version)}
                                >
                                  确认发布 v{readingSkill.version + 1}
                                </button>
                                <button
                                  type="button"
                                  className="btn-ghost btn-sm"
                                  onClick={() => setConfirmRollbackVer(null)}
                                >
                                  取消
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                        {isDiffOpen && activeDiffResult && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                            <div className="mono muted" style={{ fontSize: 11.5, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                              {activeDiffResult.identical ? (
                                <span>✔ v{h.version} 与当前版本正文内容完全一致</span>
                              ) : (
                                <>
                                  <span>差异统计：+{activeDiffResult.added} 行 / -{activeDiffResult.removed} 行</span>
                                  {activeDiffResult.degraded && (
                                    <span>（文档较大，已自动切换为轻量逐行对比模式）</span>
                                  )}
                                </>
                              )}
                            </div>
                            <div className="diff-viewer mono" role="region" aria-label={`v${h.version} 与当前版本差异对比`}>
                              {activeDiffResult.lines.map((line, idx) => (
                                <div
                                  key={idx}
                                  className={`diff-line diff-line-${line.type === 'same' ? 'ctx' : line.type}`}
                                >
                                  <span className="diff-marker">
                                    {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
                                  </span>
                                  <span>{line.text || ' '}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => void copyMarkdown(formatSkillMarkdown(readingSkill), readingSkill.name)}
                >
                  <Copy size={14} /> 复制 Markdown
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => openEditSkillModal(readingSkill)}
                >
                  迭代升级至 v{readingSkill.version + 1}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Centered Glass Modal: Create / Evolve Skill */}
      {modal === 'skill-edit' && (
        <div className="modal-backdrop" onClick={() => !busy && setModal(null)}>
          <form
            ref={(el) => {
              activeModalPanelRef.current = el;
            }}
            tabIndex={-1}
            className="modal-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${idPrefix}-modal-skill-edit-title`}
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleSaveSkill}
          >
            <div className="modal-head">
              <div id={`${idPrefix}-modal-skill-edit-title`} className="card-title">✦ 沉淀 / 演化云端技能卡</div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <button
                  type="button"
                  className={`btn-sm ${showMdImporter ? 'btn-primary' : 'btn-ghost'}`}
                  aria-expanded={showMdImporter}
                  onClick={() => setShowMdImporter((v) => !v)}
                >
                  <FileUp size={13} /> 从 SKILL.md 预填
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  aria-label="关闭弹窗"
                  disabled={busy}
                  onClick={() => setModal(null)}
                >
                  <X size={15} />
                </button>
              </div>
            </div>
            <div className="modal-body">
              {showMdImporter && (
                <div
                  className={`dropzone-box ${mdDragging ? 'dragging' : ''}`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setMdDragging(true);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setMdDragging(false);
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setMdDragging(false);
                    const file = e.dataTransfer.files?.[0];
                    if (file) {
                      void handleSkillMarkdownFile(file);
                    }
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: 12.5, color: 'var(--text-strong)' }}>
                      拖入本地 <code className="mono">SKILL.md</code> 文件，或粘贴含 YAML Frontmatter 的全文一键解析
                    </strong>
                    <label htmlFor={`${idPrefix}-skill-md-file`} className="btn-ghost btn-sm" style={{ cursor: 'pointer' }}>
                      <FileUp size={12} /> 选择 .md 文件
                      <input
                        id={`${idPrefix}-skill-md-file`}
                        name="skill_md_file"
                        type="file"
                        accept=".md,.markdown,.txt,text/markdown,text/plain"
                        className="visually-hidden"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (file) {
                            void handleSkillMarkdownFile(file);
                          }
                          e.target.value = '';
                        }}
                      />
                    </label>
                  </div>
                  <textarea
                    id={`${idPrefix}-skill-md-draft`}
                    name="skill_md_draft"
                    aria-label="粘贴 SKILL.md 原文用于解析预填"
                    className="textarea mono"
                    style={{ minHeight: 88 }}
                    value={mdImportDraft}
                    onChange={(e) => setMdImportDraft(e.target.value)}
                    placeholder={'---\nname: my-skill\ndescription: 适用场景...\ntriggers: [deploy, build]\ntags: [步骤记录]\n---\n# 操作步骤...'}
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button
                      type="button"
                      className="btn-primary btn-sm"
                      disabled={!mdImportDraft.trim()}
                      onClick={() => applyParsedSkillMarkdown(mdImportDraft)}
                    >
                      解析并填充表单
                    </button>
                  </div>
                </div>
              )}
              <div className="grid-2">
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-skill-group`}>所属分组（main 为全局）</label>
                  <input
                    id={`${idPrefix}-skill-group`}
                    name="skill_group"
                    className="input mono"
                    value={skillGroup}
                    onChange={(e) => setSkillGroup(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-skill-slug`}>技能 Slug</label>
                  <input
                    id={`${idPrefix}-skill-slug`}
                    name="skill_slug"
                    className="input mono"
                    value={skillSlug}
                    onChange={(e) => setSkillSlug(e.target.value)}
                    placeholder="cf-workers-deploy"
                    required
                  />
                </div>
              </div>
              <div className="field">
                <label className="field-label" htmlFor={`${idPrefix}-skill-name`}>技能名称</label>
                <input
                  id={`${idPrefix}-skill-name`}
                  name="skill_name"
                  className="input"
                  value={skillName}
                  onChange={(e) => setSkillName(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor={`${idPrefix}-skill-desc`}>触发场景说明</label>
                <input
                  id={`${idPrefix}-skill-desc`}
                  name="skill_description"
                  className="input"
                  value={skillDesc}
                  onChange={(e) => setSkillDesc(e.target.value)}
                  required
                />
              </div>
              <div className="grid-2">
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-skill-triggers`}>触发词（逗号分隔）</label>
                  <input
                    id={`${idPrefix}-skill-triggers`}
                    name="skill_triggers"
                    className="input"
                    value={skillTriggers}
                    onChange={(e) => setSkillTriggers(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-skill-tags`}>标签（逗号分隔，可下方一键点选领域）</label>
                  <input
                    id={`${idPrefix}-skill-tags`}
                    name="skill_tags"
                    className="input"
                    value={skillTags}
                    onChange={(e) => setSkillTags(e.target.value)}
                  />
                </div>
              </div>
              {renderDomainTagPicker(skillTags, setSkillTags)}
              <div className="field">
                <label className="field-label" htmlFor={`${idPrefix}-skill-content`}>技能正文（SKILL.md）</label>
                <textarea
                  id={`${idPrefix}-skill-content`}
                  name="skill_content"
                  className="textarea mono"
                  style={{ minHeight: 150 }}
                  value={skillContent}
                  onChange={(e) => setSkillContent(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor={`${idPrefix}-skill-changelog`}>本次演化变更说明（可选）</label>
                <input
                  id={`${idPrefix}-skill-changelog`}
                  name="skill_changelog"
                  className="input"
                  value={skillChangelog}
                  onChange={(e) => setSkillChangelog(e.target.value)}
                />
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                <button type="button" className="btn-ghost" disabled={busy} onClick={() => setModal(null)}>
                  取消
                </button>
                <button type="submit" className="btn-primary" disabled={busy}>
                  <Sparkles size={14} /> 发布技能版本
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* Centered Glass Modal: Add Profile Trait */}
      {modal === 'profile-add' && (
        <div className="modal-backdrop" onClick={() => !busy && setModal(null)}>
          <form
            ref={(el) => {
              activeModalPanelRef.current = el;
            }}
            tabIndex={-1}
            className="modal-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${idPrefix}-modal-profile-title`}
            style={{ maxWidth: 560 }}
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleSaveProfile}
          >
            <div className="modal-head">
              <div id={`${idPrefix}-modal-profile-title`} className="card-title">♥ 新增 / 印证用户偏好画像</div>
              <button type="button" className="btn-ghost btn-sm" aria-label="关闭弹窗" disabled={busy} onClick={() => setModal(null)}>
                <X size={15} />
              </button>
            </div>
            <div className="modal-body">
              <div className="grid-2">
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-profile-group`}>作用域分组</label>
                  <input
                    id={`${idPrefix}-profile-group`}
                    name="profile_group"
                    className="input mono"
                    value={profileGroup}
                    onChange={(e) => setProfileGroup(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-profile-cat`}>维度分类</label>
                  <select
                    id={`${idPrefix}-profile-cat`}
                    name="profile_category"
                    className="select"
                    value={profileCategory}
                    onChange={(e) =>
                      setProfileCategory(e.target.value as UserProfileTraitDTO['category'])
                    }
                  >
                    {PROFILE_CATEGORIES.map((c) => (
                      <option key={c.key} value={c.key}>
                        {c.label} ({c.key})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="grid-2">
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-profile-key`}>特征键 (trait_key)</label>
                  <input
                    id={`${idPrefix}-profile-key`}
                    name="profile_key"
                    className="input mono"
                    value={profileKey}
                    onChange={(e) => setProfileKey(e.target.value)}
                    placeholder="ui_aesthetic"
                    required
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-profile-conf`}>置信度 (1–100)</label>
                  <input
                    id={`${idPrefix}-profile-conf`}
                    name="profile_confidence"
                    className="input mono"
                    type="number"
                    min={1}
                    max={100}
                    value={profileConfidence}
                    onChange={(e) => setProfileConfidence(e.target.value)}
                  />
                </div>
              </div>
              <div className="field">
                <label className="field-label" htmlFor={`${idPrefix}-profile-val`}>特征内容（严禁存入密钥/密码）</label>
                <textarea
                  id={`${idPrefix}-profile-val`}
                  name="profile_value"
                  className="textarea"
                  value={profileValue}
                  onChange={(e) => setProfileValue(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor={`${idPrefix}-profile-note`}>来源备注（可选）</label>
                <input
                  id={`${idPrefix}-profile-note`}
                  name="profile_note"
                  className="input"
                  value={profileNote}
                  onChange={(e) => setProfileNote(e.target.value)}
                />
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                <button type="button" className="btn-ghost" disabled={busy} onClick={() => setModal(null)}>
                  取消
                </button>
                <button type="submit" className="btn-primary" disabled={busy}>
                  保存偏好条目
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* Centered Glass Modal: Create / Reinforce Pitfall */}
      {modal === 'pitfall-edit' && (
        <div className="modal-backdrop" onClick={() => !busy && setModal(null)}>
          <form
            ref={(el) => {
              activeModalPanelRef.current = el;
            }}
            tabIndex={-1}
            className="modal-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${idPrefix}-modal-pitfall-title`}
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleSavePitfall}
          >
            <div className="modal-head">
              <div id={`${idPrefix}-modal-pitfall-title`} className="card-title">⚠ 记录 / 加固纠错避坑卡</div>
              <button type="button" className="btn-ghost btn-sm" aria-label="关闭弹窗" disabled={busy} onClick={() => setModal(null)}>
                <X size={15} />
              </button>
            </div>
            <div className="modal-body">
              <div className="grid-2">
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-pf-group`}>所属分组（main 为全局）</label>
                  <input id={`${idPrefix}-pf-group`} name="pf_group" className="input mono" value={pfGroup} onChange={(e) => setPfGroup(e.target.value)} />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-pf-slug`}>避坑 Slug</label>
                  <input
                    id={`${idPrefix}-pf-slug`}
                    name="pf_slug"
                    className="input mono"
                    value={pfSlug}
                    onChange={(e) => setPfSlug(e.target.value)}
                    placeholder="mysql57-varchar-191"
                    required
                  />
                </div>
              </div>
              <div className="grid-2">
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-pf-title`}>标题</label>
                  <input id={`${idPrefix}-pf-title`} name="pf_title" className="input" value={pfTitle} onChange={(e) => setPfTitle(e.target.value)} required />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-pf-severity`}>严重级别 & 状态</label>
                  <div className="input-row">
                    <select
                      id={`${idPrefix}-pf-severity`}
                      name="pf_severity"
                      aria-label="避坑严重级别"
                      className="select"
                      value={pfSeverity}
                      onChange={(e) => setPfSeverity(e.target.value as PitfallDTO['severity'])}
                    >
                      <option value="critical">致命 CRITICAL</option>
                      <option value="high">高危 HIGH</option>
                      <option value="medium">中危 MEDIUM</option>
                    </select>
                    <select
                      id={`${idPrefix}-pf-status`}
                      name="pf_status"
                      aria-label="避坑状态"
                      className="select"
                      value={pfStatus}
                      onChange={(e) => setPfStatus(e.target.value as PitfallDTO['status'])}
                    >
                      <option value="active">生效警告</option>
                      <option value="resolved">已化解</option>
                    </select>
                  </div>
                </div>
              </div>
              <div className="field">
                <label className="field-label" htmlFor={`${idPrefix}-pf-symptom`}>触发症状 / 用户纠正场景</label>
                <textarea
                  id={`${idPrefix}-pf-symptom`}
                  name="pf_symptom"
                  className="textarea"
                  style={{ minHeight: 64 }}
                  value={pfSymptom}
                  onChange={(e) => setPfSymptom(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor={`${idPrefix}-pf-root`}>真实根因</label>
                <textarea
                  id={`${idPrefix}-pf-root`}
                  name="pf_root_cause"
                  className="textarea"
                  style={{ minHeight: 64 }}
                  value={pfRootCause}
                  onChange={(e) => setPfRootCause(e.target.value)}
                  required
                />
              </div>
              <div className="grid-2">
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-pf-anti`}>✘ 禁止反模式（千万别这么干）</label>
                  <textarea
                    id={`${idPrefix}-pf-anti`}
                    name="pf_anti_pattern"
                    className="textarea"
                    style={{ minHeight: 74 }}
                    value={pfAntiPattern}
                    onChange={(e) => setPfAntiPattern(e.target.value)}
                    required
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-pf-correct`}>✔ 正确做法</label>
                  <textarea
                    id={`${idPrefix}-pf-correct`}
                    name="pf_correct_pattern"
                    className="textarea"
                    style={{ minHeight: 74 }}
                    value={pfCorrectPattern}
                    onChange={(e) => setPfCorrectPattern(e.target.value)}
                    required
                  />
                </div>
              </div>
              <div className="grid-2">
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-pf-verify`}>复验命令（可选）</label>
                  <input
                    id={`${idPrefix}-pf-verify`}
                    name="pf_verify_command"
                    className="input mono"
                    value={pfVerifyCmd}
                    onChange={(e) => setPfVerifyCmd(e.target.value)}
                    placeholder="npm run typecheck && npm test"
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-pf-tags`}>标签（逗号分隔，可下方一键点选领域）</label>
                  <input id={`${idPrefix}-pf-tags`} name="pf_tags" className="input" value={pfTags} onChange={(e) => setPfTags(e.target.value)} />
                </div>
              </div>
              {renderDomainTagPicker(pfTags, setPfTags)}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                <button type="button" className="btn-ghost" disabled={busy} onClick={() => setModal(null)}>
                  取消
                </button>
                <button type="submit" className="btn-primary" disabled={busy}>
                  <ShieldAlert size={14} /> 保存避坑记录
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* Centered Glass Modal: Read Architecture Blueprint */}
      {modal === 'blueprint-read' && readingBlueprint && (
        <div className="modal-backdrop" onClick={() => !busy && setModal(null)}>
          <div
            ref={(el) => {
              activeModalPanelRef.current = el;
            }}
            tabIndex={-1}
            className="modal-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${idPrefix}-modal-bp-read-title`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-head">
              <div>
                <div id={`${idPrefix}-modal-bp-read-title`} className="card-title">
                  ❖ {readingBlueprint.title}{' '}
                  <span className="chip violet">v{readingBlueprint.version}</span>
                </div>
                <div className="mono muted" style={{ fontSize: 11.5 }}>
                  {readingBlueprint.group_id} / {readingBlueprint.slug}
                  {readingBlueprint.superseded_by ? ` → superseded by ${readingBlueprint.superseded_by}` : ''}
                </div>
              </div>
              <button type="button" className="btn-ghost btn-sm" aria-label="关闭弹窗" disabled={busy} onClick={() => setModal(null)}>
                <X size={15} />
              </button>
            </div>
            <div className="modal-body">
              <div className="glass-card" style={{ padding: 14 }}>
                <strong style={{ fontSize: 12.5, color: 'var(--sky)' }}>背景与约束 (Context)</strong>
                <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{readingBlueprint.context}</div>
              </div>
              {readingBlueprint.options_considered && (
                <div className="glass-card" style={{ padding: 14 }}>
                  <strong style={{ fontSize: 12.5, color: 'var(--violet)' }}>候选方案对比 (Options & Tradeoffs)</strong>
                  <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>
                    {readingBlueprint.options_considered}
                  </div>
                </div>
              )}
              <div className="glass-card" style={{ padding: 14 }}>
                <strong style={{ fontSize: 12.5, color: 'var(--mint)' }}>最终选定方案 (Decision)</strong>
                <div style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{readingBlueprint.decision}</div>
              </div>
              {readingBlueprint.guardrails && (
                <div className="feedback-box loading">
                  <strong>❖ 不可违背护栏 (Guardrails)</strong>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{readingBlueprint.guardrails}</div>
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() =>
                    void copyMarkdown(formatBlueprintMarkdown(readingBlueprint), readingBlueprint.title)
                  }
                >
                  <Copy size={14} /> 复制 Markdown
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => openEditBlueprintModal(readingBlueprint)}
                >
                  演进修订至 v{readingBlueprint.version + 1}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Centered Glass Modal: Create / Evolve Architecture Blueprint */}
      {modal === 'blueprint-edit' && (
        <div className="modal-backdrop" onClick={() => !busy && setModal(null)}>
          <form
            ref={(el) => {
              activeModalPanelRef.current = el;
            }}
            tabIndex={-1}
            className="modal-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${idPrefix}-modal-bp-edit-title`}
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleSaveBlueprint}
          >
            <div className="modal-head">
              <div id={`${idPrefix}-modal-bp-edit-title`} className="card-title">❖ 新增 / 演进架构设计蓝图 (ADR)</div>
              <button type="button" className="btn-ghost btn-sm" aria-label="关闭弹窗" disabled={busy} onClick={() => setModal(null)}>
                <X size={15} />
              </button>
            </div>
            <div className="modal-body">
              <div className="grid-2">
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-bp-group`}>所属分组（main 为全局）</label>
                  <input id={`${idPrefix}-bp-group`} name="bp_group" className="input mono" value={bpGroup} onChange={(e) => setBpGroup(e.target.value)} />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-bp-slug`}>蓝图 Slug</label>
                  <input
                    id={`${idPrefix}-bp-slug`}
                    name="bp_slug"
                    className="input mono"
                    value={bpSlug}
                    onChange={(e) => setBpSlug(e.target.value)}
                    placeholder="adr-mysql57-vector-storage"
                    required
                  />
                </div>
              </div>
              <div className="grid-2">
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-bp-title`}>设计标题</label>
                  <input id={`${idPrefix}-bp-title`} name="bp_title" className="input" value={bpTitle} onChange={(e) => setBpTitle(e.target.value)} required />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-bp-status`}>状态</label>
                  <select
                    id={`${idPrefix}-bp-status`}
                    name="bp_status"
                    className="select"
                    value={bpStatus}
                    onChange={(e) => setBpStatus(e.target.value as DesignBlueprintDTO['status'])}
                  >
                    <option value="active">生效中 (active)</option>
                    <option value="draft">草案 (draft)</option>
                    <option value="superseded">已替代 (superseded)</option>
                  </select>
                </div>
              </div>
              <div className="field">
                <label className="field-label" htmlFor={`${idPrefix}-bp-context`}>背景与约束 (Context)</label>
                <textarea
                  id={`${idPrefix}-bp-context`}
                  name="bp_context"
                  className="textarea"
                  style={{ minHeight: 68 }}
                  value={bpContext}
                  onChange={(e) => setBpContext(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor={`${idPrefix}-bp-options`}>候选方案与权衡对比（可选）</label>
                <textarea
                  id={`${idPrefix}-bp-options`}
                  name="bp_options"
                  className="textarea"
                  style={{ minHeight: 74 }}
                  value={bpOptions}
                  onChange={(e) => setBpOptions(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor={`${idPrefix}-bp-decision`}>最终选定设计方案 (Decision)</label>
                <textarea
                  id={`${idPrefix}-bp-decision`}
                  name="bp_decision"
                  className="textarea"
                  style={{ minHeight: 84 }}
                  value={bpDecision}
                  onChange={(e) => setBpDecision(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor={`${idPrefix}-bp-guardrails`}>核心红线与契约边界 (Guardrails)</label>
                <textarea
                  id={`${idPrefix}-bp-guardrails`}
                  name="bp_guardrails"
                  className="textarea"
                  style={{ minHeight: 64 }}
                  value={bpGuardrails}
                  onChange={(e) => setBpGuardrails(e.target.value)}
                />
              </div>
              <div className="grid-2">
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-bp-tags`}>标签（逗号分隔，可下方一键点选领域）</label>
                  <input id={`${idPrefix}-bp-tags`} name="bp_tags" className="input" value={bpTags} onChange={(e) => setBpTags(e.target.value)} />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`${idPrefix}-bp-superseded`}>替代新方案 Slug（可选）</label>
                  <input
                    id={`${idPrefix}-bp-superseded`}
                    name="bp_superseded_by"
                    className="input mono"
                    value={bpSupersededBy}
                    onChange={(e) => setBpSupersededBy(e.target.value)}
                    placeholder="仅状态为已替代时填写"
                  />
                </div>
              </div>
              {renderDomainTagPicker(bpTags, setBpTags)}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                <button type="button" className="btn-ghost" disabled={busy} onClick={() => setModal(null)}>
                  取消
                </button>
                <button type="submit" className="btn-primary" disabled={busy}>
                  <Compass size={14} /> 保存架构蓝图
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* Centered Glass Modal: Save Session Digest */}
      {modal === 'session-add' && (
        <div className="modal-backdrop" onClick={() => !busy && setModal(null)}>
          <form
            ref={(el) => {
              activeModalPanelRef.current = el;
            }}
            tabIndex={-1}
            className="modal-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${idPrefix}-modal-sess-title`}
            style={{ maxWidth: 580 }}
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleSaveSession}
          >
            <div className="modal-head">
              <div id={`${idPrefix}-modal-sess-title`} className="card-title">◈ 归档跨会话摘要 [{activeGroup}]</div>
              <button type="button" className="btn-ghost btn-sm" aria-label="关闭弹窗" disabled={busy} onClick={() => setModal(null)}>
                <X size={15} />
              </button>
            </div>
            <div className="modal-body">
              <div className="field">
                <label className="field-label" htmlFor={`${idPrefix}-sess-title`}>会话标题</label>
                <input
                  id={`${idPrefix}-sess-title`}
                  name="sess_title"
                  className="input"
                  value={sessTitle}
                  onChange={(e) => setSessTitle(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor={`${idPrefix}-sess-summary`}>核心摘要</label>
                <textarea
                  id={`${idPrefix}-sess-summary`}
                  name="sess_summary"
                  className="textarea"
                  value={sessSummary}
                  onChange={(e) => setSessSummary(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor={`${idPrefix}-sess-decisions`}>关键决策（每行一条）</label>
                <textarea
                  id={`${idPrefix}-sess-decisions`}
                  name="sess_decisions"
                  className="textarea"
                  style={{ minHeight: 68 }}
                  value={sessDecisions}
                  onChange={(e) => setSessDecisions(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor={`${idPrefix}-sess-excerpt`}>关键摘录（供全文检索）</label>
                <textarea
                  id={`${idPrefix}-sess-excerpt`}
                  name="sess_excerpt"
                  className="textarea mono"
                  style={{ minHeight: 68 }}
                  value={sessExcerpt}
                  onChange={(e) => setSessExcerpt(e.target.value)}
                />
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
                <button type="button" className="btn-ghost" disabled={busy} onClick={() => setModal(null)}>
                  取消
                </button>
                <button type="submit" className="btn-primary" disabled={busy}>
                  归档保存
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
