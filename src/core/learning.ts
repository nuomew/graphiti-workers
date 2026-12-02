/**
 * Pure helper functions for the Hermes-style Learning Loop inside Graphiti MCP:
 * - Deterministic slug normalization & bounded version history management.
 * - Zero-LLM, sub-millisecond nudge generation (safe for Cloudflare Workers Free 10ms CPU).
 * - Group resolution merging project-scoped partitions with global `main`.
 */

import type {
  AgentSkill,
  DesignBlueprint,
  LearningStats,
  PitfallRecord,
  PitfallSeverity,
  SkillFeedbackOutcome,
  SkillVersionEntry,
  UserProfileTrait,
} from '../types/graph.js';
import { computeSkillSuccessRate } from '../types/mcp.js';

export const MAX_SKILL_HISTORY_VERSIONS = 10;
export const GLOBAL_LEARNING_GROUP = 'main';

/** Deterministic 64-bit FNV-1a hash used when a non-ASCII slug has no Latin alphanumerics. */
function hashSlugFallback(raw: string): string {
  const bytes = new TextEncoder().encode(raw.trim().toLowerCase());
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < bytes.length; i++) {
    h ^= BigInt(bytes[i]!);
    h = (h * prime) & mask;
  }
  return `u-${h.toString(16).padStart(16, '0')}`;
}

/** Normalize a skill/pitfall/blueprint slug into deterministic lowercase ASCII kebab-case (max 128 chars). */
export function normalizeSkillSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 128);
  return cleaned || hashSlugFallback(raw);
}

/** Deduplicate and trim a list of short string tags/triggers/decisions. */
export function sanitizeStringList(items: readonly string[] | null | undefined, maxItems = 32): string[] {
  if (!items || items.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed.slice(0, 160));
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * Append the previous skill version onto bounded version history when evolving a skill.
 */
export function pushSkillHistory(
  existing: AgentSkill,
): SkillVersionEntry[] {
  const snapshot: SkillVersionEntry = {
    version: existing.version,
    changelog: existing.changelog,
    updated_at: existing.updated_at.toISOString(),
    content: existing.content,
  };
  return [snapshot, ...existing.history].slice(0, MAX_SKILL_HISTORY_VERSIONS);
}

/**
 * Resolve group IDs for learning queries so project groups automatically inherit
 * cross-project skills and user profile traits stored in `main`.
 */
export function resolveLearningGroupIds(
  explicit: string[] | null,
  defaultGroupId: string,
  includeGlobal = true,
): string[] {
  const base =
    explicit && explicit.length > 0
      ? explicit
      : defaultGroupId
        ? [defaultGroupId]
        : [GLOBAL_LEARNING_GROUP];
  const merged = new Set<string>(base.map((g) => g.trim()).filter(Boolean));
  if (includeGlobal) {
    merged.add(GLOBAL_LEARNING_GROUP);
  }
  return Array.from(merged);
}

/** Determine whether a skill needs revision based on practical execution feedback. */
export function skillNeedsAttention(
  skill: Pick<AgentSkill, 'status' | 'use_count' | 'success_count' | 'failure_count'>,
): boolean {
  if (skill.status !== 'active') return false;
  if (skill.failure_count >= 2) return true;
  const rate = computeSkillSuccessRate(skill);
  return rate !== null && skill.use_count >= 2 && rate < 65;
}

/**
 * Lightweight feedback quality multiplier/bonus for ranking skills by both
 * semantic/lexical relevance and real-world track record (success rate & usage).
 */
export function computeSkillFeedbackBoost(skill: AgentSkill): number {
  const decided = Math.max(0, skill.success_count) + Math.max(0, skill.failure_count);
  if (decided <= 0) return 0;
  const rate = computeSkillSuccessRate(skill);
  if (rate === null) return 0;
  const usageFactor = Math.min(1, Math.log1p(decided) / Math.log1p(10));
  if (rate >= 70) {
    return Number((0.35 * (rate / 100) * usageFactor).toFixed(4));
  }
  if (decided >= 2 && rate < 50) {
    return Number((-0.2 * usageFactor).toFixed(4));
  }
  return 0;
}

/** Build actionable learning-loop nudges after recording skill feedback. */
export function buildFeedbackNudge(
  skill: AgentSkill,
  outcome: SkillFeedbackOutcome,
  note?: string,
): string | null {
  const rate = computeSkillSuccessRate(skill);
  if (outcome === 'needs_update') {
    return `Skill '${skill.slug}' (v${skill.version}) was flagged needs_update${
      note ? ` (${note})` : ''
    }. Call upsert_skill with the corrected procedure to publish v${skill.version + 1}.`;
  }
  if (outcome === 'failure' || skillNeedsAttention(skill)) {
    return `Skill '${skill.slug}' (v${skill.version}) has ${skill.failure_count} failure(s) out of ${
      skill.use_count
    } uses${rate !== null ? ` (${rate}% success)` : ''}. Inspect what broke and call upsert_skill to evolve it to v${
      skill.version + 1
    }.`;
  }
  return null;
}

/** Build lightweight nudges returned on session digest save or profile read. */
export function buildSessionNudges(options: {
  groupId: string;
  skillsUsed: string[];
  keyDecisions: string[];
  stats: LearningStats;
  profileTraits: UserProfileTrait[];
}): string[] {
  const nudges: string[] = [];

  if (options.stats.skills_needing_attention.length > 0) {
    const names = options.stats.skills_needing_attention
      .slice(0, 3)
      .map((s) => `${s.slug} (${s.failure_count} fails)`)
      .join(', ');
    nudges.push(
      `Skills needing revision: ${names}. Review and call upsert_skill to refine outdated steps.`,
    );
  }

  if (options.keyDecisions.length >= 2 && options.skillsUsed.length === 0) {
    nudges.push(
      `This session recorded ${options.keyDecisions.length} key decisions without reusing or updating a skill. If this workflow is reusable, distill it with upsert_skill into group '${options.groupId}'.`,
    );
  }

  if (options.profileTraits.length === 0) {
    nudges.push(
      `No structured user profile traits exist yet for '${options.groupId}' or '${GLOBAL_LEARNING_GROUP}'. Capture enduring user preferences/constraints via upsert_user_profile.`,
    );
  }

  return nudges;
}

/**
 * Build a searchable text document for skill lexical & semantic indexing.
 */
export function buildSkillSearchDocument(skill: Pick<AgentSkill, 'slug' | 'name' | 'description' | 'triggers' | 'tags' | 'content'>): string {
  return [
    skill.slug,
    skill.name,
    skill.description,
    skill.triggers.join(' '),
    skill.tags.join(' '),
    skill.content.slice(0, 1500),
  ]
    .filter(Boolean)
    .join('\n');
}

export const PITFALL_SEVERITY_WEIGHT: Record<PitfallSeverity, number> = {
  critical: 3,
  high: 2,
  medium: 1,
};

/** Build a searchable text document for pitfall lexical & semantic indexing. */
export function buildPitfallSearchDocument(
  pitfall: Pick<
    PitfallRecord,
    'slug' | 'title' | 'symptom' | 'root_cause' | 'anti_pattern' | 'correct_pattern' | 'tags'
  >,
): string {
  return [
    pitfall.slug,
    pitfall.title,
    pitfall.symptom,
    pitfall.root_cause,
    pitfall.anti_pattern,
    pitfall.correct_pattern,
    pitfall.tags.join(' '),
  ]
    .filter(Boolean)
    .join('\n');
}

/** Build a searchable text document for architecture design blueprint indexing. */
export function buildBlueprintSearchDocument(
  bp: Pick<DesignBlueprint, 'slug' | 'title' | 'context' | 'options_considered' | 'decision' | 'guardrails' | 'tags'>,
): string {
  return [
    bp.slug,
    bp.title,
    bp.context,
    bp.decision,
    bp.guardrails,
    bp.options_considered.slice(0, 800),
    bp.tags.join(' '),
  ]
    .filter(Boolean)
    .join('\n');
}

/** Generate prominent pre-flight warning lines for critical/recurring pitfalls & architecture guardrails. */
export function buildGuardrailWarnings(
  pitfalls: readonly PitfallRecord[],
  blueprints: readonly DesignBlueprint[],
): string[] {
  const warnings: string[] = [];
  for (const p of pitfalls) {
    if (p.severity === 'critical' || p.hit_count >= 2) {
      warnings.push(
        `[${p.severity.toUpperCase()} ×${p.hit_count}] ${p.title}: AVOID "${p.anti_pattern.slice(0, 140)}" -> USE "${p.correct_pattern.slice(0, 140)}"`,
      );
    }
    if (warnings.length >= 4) break;
  }
  for (const bp of blueprints) {
    if (bp.status === 'active' && bp.guardrails.trim()) {
      warnings.push(`[BLUEPRINT v${bp.version}] ${bp.title}: ${bp.guardrails.slice(0, 160)}`);
    }
    if (warnings.length >= 6) break;
  }
  return warnings;
}
