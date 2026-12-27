/**
 * MCP response contracts — exact 1:1 schema parity with upstream `getzep/graphiti-workers` mcp_server 1.1.5.
 */

import type {
  AgentSkill,
  DesignBlueprint,
  EntityEdge,
  EntityNode,
  EpisodicNode,
  PitfallRecord,
  SessionDigest,
  UserProfileTrait,
} from './graph.js';

export interface ErrorResponse {
  error: string;
}

export interface SuccessResponse {
  message: string;
  job_id?: string;
}

export interface NodeResult {
  uuid: string;
  name: string;
  labels: string[];
  created_at: string | null;
  summary: string | null;
  group_id: string;
  attributes: Record<string, unknown>;
}

export interface NodeSearchResponse {
  message: string;
  nodes: NodeResult[];
}

export interface FactResult {
  uuid: string;
  group_id: string;
  source_node_uuid: string;
  target_node_uuid: string;
  name: string;
  fact: string;
  episodes: string[];
  created_at: string | null;
  valid_at: string | null;
  invalid_at: string | null;
  expired_at: string | null;
  reference_time: string | null;
  attributes: Record<string, unknown>;
}

export interface FactSearchResponse {
  message: string;
  facts: FactResult[];
}

export interface EpisodeResult {
  uuid: string;
  name: string;
  content: string;
  created_at: string | null;
  valid_at: string | null;
  source: string;
  source_description: string;
  group_id: string;
}

export interface EpisodeSearchResponse {
  message: string;
  episodes: EpisodeResult[];
}

export interface StatusResponse {
  status: 'ok' | 'error';
  message: string;
  backend?: string;
  default_group_id?: string;
}

export interface SagaSummaryResponse {
  message: string;
  uuid: string;
  name: string;
  summary: string;
}

export interface CommunityResult {
  uuid: string;
  name: string;
  group_id: string;
  summary: string | null;
}

export interface BuildCommunitiesResponse {
  message: string;
  community_count: number;
  edge_count: number;
  communities: CommunityResult[];
}

export interface EdgeResult {
  uuid: string;
  name: string;
  fact: string;
  source_node_uuid: string;
  target_node_uuid: string;
  group_id: string;
  created_at: string | null;
  valid_at: string | null;
  invalid_at: string | null;
}

export interface TripletResponse {
  message: string;
  nodes: NodeResult[];
  edges: EdgeResult[];
}

export interface EpisodeEntitiesResponse {
  message: string;
  nodes: NodeResult[];
  edges: EdgeResult[];
}

export function stripEmbeddingAttributes(attrs: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!attrs) return {};
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (!key.toLowerCase().includes('embedding')) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

export function toNodeResult(node: EntityNode): NodeResult {
  return {
    uuid: node.uuid,
    name: node.name,
    labels: node.labels ?? [],
    created_at: node.created_at ? node.created_at.toISOString() : null,
    summary: node.summary ?? null,
    group_id: node.group_id,
    attributes: stripEmbeddingAttributes(node.attributes),
  };
}

export function toEdgeResult(edge: EntityEdge): EdgeResult {
  return {
    uuid: edge.uuid,
    name: edge.name,
    fact: edge.fact,
    source_node_uuid: edge.source_node_uuid,
    target_node_uuid: edge.target_node_uuid,
    group_id: edge.group_id,
    created_at: edge.created_at ? edge.created_at.toISOString() : null,
    valid_at: edge.valid_at ? edge.valid_at.toISOString() : null,
    invalid_at: edge.invalid_at ? edge.invalid_at.toISOString() : null,
  };
}

export function formatFactResult(edge: EntityEdge): FactResult {
  return {
    uuid: edge.uuid,
    group_id: edge.group_id,
    source_node_uuid: edge.source_node_uuid,
    target_node_uuid: edge.target_node_uuid,
    name: edge.name,
    fact: edge.fact,
    episodes: edge.episodes ?? [],
    created_at: edge.created_at ? edge.created_at.toISOString() : null,
    valid_at: edge.valid_at ? edge.valid_at.toISOString() : null,
    invalid_at: edge.invalid_at ? edge.invalid_at.toISOString() : null,
    expired_at: edge.expired_at ? edge.expired_at.toISOString() : null,
    reference_time: edge.reference_time ? edge.reference_time.toISOString() : null,
    attributes: stripEmbeddingAttributes(edge.attributes),
  };
}

export function formatEpisodeResult(episode: EpisodicNode): EpisodeResult {
  return {
    uuid: episode.uuid,
    name: episode.name,
    content: episode.content,
    created_at: episode.created_at ? episode.created_at.toISOString() : null,
    valid_at: episode.valid_at ? episode.valid_at.toISOString() : null,
    source: episode.source,
    source_description: episode.source_description,
    group_id: episode.group_id,
  };
}

export interface SkillResult {
  uuid: string;
  group_id: string;
  slug: string;
  name: string;
  description: string;
  triggers: string[];
  tags: string[];
  content?: string;
  version: number;
  changelog: string;
  status: string;
  use_count: number;
  success_count: number;
  failure_count: number;
  success_rate: number | null;
  last_used_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  history?: AgentSkill['history'];
  score?: number;
}

export interface UserProfileTraitResult {
  uuid: string;
  group_id: string;
  category: string;
  trait_key: string;
  trait_value: string;
  confidence: number;
  evidence_count: number;
  source_note: string;
  created_at: string | null;
  updated_at: string | null;
}

export interface SessionDigestResult {
  uuid: string;
  group_id: string;
  session_id: string;
  title: string;
  summary: string;
  transcript_excerpt: string;
  key_decisions: string[];
  skills_used: string[];
  created_at: string | null;
  updated_at: string | null;
  score?: number;
}

export function computeSkillSuccessRate(skill: Pick<AgentSkill, 'success_count' | 'failure_count'>): number | null {
  const decided = skill.success_count + skill.failure_count;
  if (decided <= 0) return null;
  return Math.round((skill.success_count / decided) * 1000) / 10;
}

export function formatSkillResult(
  skill: AgentSkill,
  options?: { includeContent?: boolean; includeHistory?: boolean; score?: number },
): SkillResult {
  const result: SkillResult = {
    uuid: skill.uuid,
    group_id: skill.group_id,
    slug: skill.slug,
    name: skill.name,
    description: skill.description,
    triggers: skill.triggers,
    tags: skill.tags,
    version: skill.version,
    changelog: skill.changelog,
    status: skill.status,
    use_count: skill.use_count,
    success_count: skill.success_count,
    failure_count: skill.failure_count,
    success_rate: computeSkillSuccessRate(skill),
    last_used_at: skill.last_used_at ? skill.last_used_at.toISOString() : null,
    created_at: skill.created_at ? skill.created_at.toISOString() : null,
    updated_at: skill.updated_at ? skill.updated_at.toISOString() : null,
  };
  if (options?.includeContent) {
    result.content = skill.content;
  }
  if (options?.includeHistory) {
    result.history = skill.history;
  }
  if (options?.score !== undefined) {
    result.score = Math.round(options.score * 1000) / 1000;
  }
  return result;
}

export function formatProfileTraitResult(trait: UserProfileTrait): UserProfileTraitResult {
  return {
    uuid: trait.uuid,
    group_id: trait.group_id,
    category: trait.category,
    trait_key: trait.trait_key,
    trait_value: trait.trait_value,
    confidence: trait.confidence,
    evidence_count: trait.evidence_count,
    source_note: trait.source_note,
    created_at: trait.created_at ? trait.created_at.toISOString() : null,
    updated_at: trait.updated_at ? trait.updated_at.toISOString() : null,
  };
}

export function formatSessionDigestResult(
  session: SessionDigest,
  score?: number,
): SessionDigestResult {
  const result: SessionDigestResult = {
    uuid: session.uuid,
    group_id: session.group_id,
    session_id: session.session_id,
    title: session.title,
    summary: session.summary,
    transcript_excerpt: session.transcript_excerpt,
    key_decisions: session.key_decisions,
    skills_used: session.skills_used,
    created_at: session.created_at ? session.created_at.toISOString() : null,
    updated_at: session.updated_at ? session.updated_at.toISOString() : null,
  };
  if (score !== undefined) {
    result.score = Math.round(score * 1000) / 1000;
  }
  return result;
}

export interface PitfallResult {
  uuid: string;
  group_id: string;
  slug: string;
  title: string;
  severity: string;
  symptom: string;
  root_cause: string;
  anti_pattern: string;
  correct_pattern: string;
  verify_command: string;
  tags: string[];
  status: string;
  hit_count: number;
  created_at: string | null;
  updated_at: string | null;
  score?: number;
}

export interface BlueprintResult {
  uuid: string;
  group_id: string;
  slug: string;
  title: string;
  context: string;
  options_considered: string;
  decision: string;
  guardrails: string;
  tags: string[];
  status: string;
  superseded_by: string;
  version: number;
  created_at: string | null;
  updated_at: string | null;
  score?: number;
}

export function formatPitfallResult(pitfall: PitfallRecord, score?: number): PitfallResult {
  const result: PitfallResult = {
    uuid: pitfall.uuid,
    group_id: pitfall.group_id,
    slug: pitfall.slug,
    title: pitfall.title,
    severity: pitfall.severity,
    symptom: pitfall.symptom,
    root_cause: pitfall.root_cause,
    anti_pattern: pitfall.anti_pattern,
    correct_pattern: pitfall.correct_pattern,
    verify_command: pitfall.verify_command,
    tags: pitfall.tags,
    status: pitfall.status,
    hit_count: pitfall.hit_count,
    created_at: pitfall.created_at ? pitfall.created_at.toISOString() : null,
    updated_at: pitfall.updated_at ? pitfall.updated_at.toISOString() : null,
  };
  if (score !== undefined) {
    result.score = Math.round(score * 1000) / 1000;
  }
  return result;
}

export function formatBlueprintResult(blueprint: DesignBlueprint, score?: number): BlueprintResult {
  const result: BlueprintResult = {
    uuid: blueprint.uuid,
    group_id: blueprint.group_id,
    slug: blueprint.slug,
    title: blueprint.title,
    context: blueprint.context,
    options_considered: blueprint.options_considered,
    decision: blueprint.decision,
    guardrails: blueprint.guardrails,
    tags: blueprint.tags,
    status: blueprint.status,
    superseded_by: blueprint.superseded_by,
    version: blueprint.version,
    created_at: blueprint.created_at ? blueprint.created_at.toISOString() : null,
    updated_at: blueprint.updated_at ? blueprint.updated_at.toISOString() : null,
  };
  if (score !== undefined) {
    result.score = Math.round(score * 1000) / 1000;
  }
  return result;
}
