/**
 * Complete 1:1 TypeScript port of Graphiti 0.32.1 prompt library:
 * - extract_nodes (message, json, text, attributes, summaries_batch, entity_summaries_from_episodes)
 * - dedupe_nodes (node, nodes)
 * - extract_edges (edge, extract_attributes, extract_timestamps)
 * - dedupe_edges (resolve_edge)
 * - summarize_nodes (summarize_pair, summary_description)
 * - summarize_sagas (summarize_saga)
 */

import { z } from 'zod';
import type { ChatMessage } from '../llm/types.js';

export const MAX_SUMMARY_CHARS = 500;
export const SAGA_SUMMARY_MAX_CHARS = 1500;

export function toPromptJson(data: unknown): string {
  return JSON.stringify(data, null, 2);
}

// ---------------------------------------------------------------------------
// Response Zod Schemas
// ---------------------------------------------------------------------------

export const ExtractedEntitySchema = z.object({
  name: z.string(),
  entity_type_id: z.number().int().default(0),
  episode_indices: z.array(z.number().int()).optional().default([0]),
});

export const ExtractedEntitiesSchema = z.object({
  extracted_entities: z.array(ExtractedEntitySchema).default([]),
});

export const NodeDuplicateSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  duplicate_candidate_id: z.number().int(),
});

export const NodeResolutionsSchema = z.object({
  entity_resolutions: z.array(NodeDuplicateSchema).default([]),
});

export const ExtractedEdgeSchema = z.object({
  source_entity_name: z.string(),
  target_entity_name: z.string(),
  relation_type: z.string(),
  fact: z.string(),
  valid_at: z.string().nullable().optional().default(null),
  invalid_at: z.string().nullable().optional().default(null),
  episode_indices: z.array(z.number().int()).optional().default([0]),
});

export const ExtractedEdgesSchema = z.object({
  edges: z.array(ExtractedEdgeSchema).default([]),
});

export const EdgeDuplicateSchema = z.object({
  duplicate_facts: z.array(z.number().int()).default([]),
  contradicted_facts: z.array(z.number().int()).default([]),
});

export const SummarizedEntitySchema = z.object({
  name: z.string(),
  summary: z.string(),
});

export const SummarizedEntitiesSchema = z.object({
  summaries: z.array(SummarizedEntitySchema).default([]),
});

export const SummarySchema = z.object({
  summary: z.string(),
});

export const SummaryDescriptionSchema = z.object({
  description: z.string(),
});

export const AttributesResponseSchema = z.object({
  attributes: z.record(z.unknown()).default({}),
});

// ---------------------------------------------------------------------------
// Extract Nodes Prompts
// ---------------------------------------------------------------------------

export function buildExtractMessagePrompt(ctx: {
  entity_types: unknown;
  previous_episodes: string[];
  episode_content: string;
  custom_extraction_instructions: string;
}): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        'You are an entity extraction specialist for conversational messages. NEVER extract abstract concepts, feelings, or generic words.',
    },
    {
      role: 'user',
      content: `NEVER extract any of the following:
- Pronouns (you, me, I, he, she, they, we, us, it, them, him, her, this, that, those)
- Abstract concepts or feelings (joy, balance, growth, resilience, happiness, passion, motivation)
- Generic common nouns or bare object words (day, life, people, work, stuff, things, food, time, way, tickets, supplies, clothes, keys, gear)
- Generic media/content/event/institutional nouns unless uniquely identified in the node name itself
- Bare relational or kinship terms (dad, mom, spouse, friend, boss, pet, dog, cat) unless qualified with the possessor (e.g. "Nisha's dad", "Jordan's dog")

Your task is to extract entity nodes explicitly mentioned in CURRENT MESSAGE. Disambiguate pronouns to entity names. Always extract the speaker before ":" as the first entity node. Exclude entities mentioned only in PREVIOUS MESSAGES.
Return JSON: {"extracted_entities": [{"name": string, "entity_type_id": number, "episode_indices": [0]}]}.

<ENTITY TYPES>
${toPromptJson(ctx.entity_types)}
</ENTITY TYPES>

<PREVIOUS MESSAGES>
${toPromptJson(ctx.previous_episodes)}
</PREVIOUS MESSAGES>

<CURRENT MESSAGE>
${ctx.episode_content}
</CURRENT MESSAGE>

${ctx.custom_extraction_instructions}`,
    },
  ];
}

export function buildExtractJsonPrompt(ctx: {
  entity_types: unknown;
  source_description: string;
  episode_content: string;
  custom_extraction_instructions: string;
}): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        'You are an entity extraction specialist for JSON data. NEVER extract abstract concepts, dates, or generic field values.',
    },
    {
      role: 'user',
      content: `Extract uniquely identifiable named entities from the JSON and classify each using ENTITY TYPES.
NEVER extract dates, timestamps, booleans, generic field values ("true", "active", "pending"), numeric IDs, or bare generic nouns.
Return JSON: {"extracted_entities": [{"name": string, "entity_type_id": number, "episode_indices": [0]}]}.

<ENTITY TYPES>
${toPromptJson(ctx.entity_types)}
</ENTITY TYPES>

<SOURCE DESCRIPTION>
${ctx.source_description}
</SOURCE DESCRIPTION>

<JSON>
${ctx.episode_content}
</JSON>

${ctx.custom_extraction_instructions}`,
    },
  ];
}

export function buildExtractTextPrompt(ctx: {
  entity_types: unknown;
  episode_content: string;
  custom_extraction_instructions: string;
}): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        'You are an entity extraction specialist for unstructured text. NEVER extract abstract concepts, feelings, or generic words.',
    },
    {
      role: 'user',
      content: `Extract entities explicitly mentioned in TEXT and classify each using ENTITY TYPES.
Only extract concrete, uniquely identifiable named entities and specific qualified objects. Never extract pronouns, dates/times, actions, or generic bare nouns.
Return JSON: {"extracted_entities": [{"name": string, "entity_type_id": number, "episode_indices": [0]}]}.

<ENTITY TYPES>
${toPromptJson(ctx.entity_types)}
</ENTITY TYPES>

<TEXT>
${ctx.episode_content}
</TEXT>

${ctx.custom_extraction_instructions}`,
    },
  ];
}

export function buildExtractAttributesPrompt(ctx: {
  previous_episodes: string[];
  episode_content: string;
  node: Record<string, unknown>;
  schema_fields: Array<{ name: string; type: string; description: string }>;
}): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        'You are an entity attribute extraction specialist. ONLY emit attribute values explicitly stated in MESSAGES or already present on ENTITY. Output strict JSON {"attributes": {...}} with no commentary.',
    },
    {
      role: 'user',
      content: `Update the entity's attributes using only explicitly supported facts. Preserve existing values if MESSAGES add nothing; use null when unknown. Never copy schema descriptions or write explanations.

<ATTRIBUTE SCHEMA>
${toPromptJson(ctx.schema_fields)}
</ATTRIBUTE SCHEMA>

<MESSAGES>
${toPromptJson(ctx.previous_episodes)}
${toPromptJson(ctx.episode_content)}
</MESSAGES>

<ENTITY>
${toPromptJson(ctx.node)}
</ENTITY>`,
    },
  ];
}

export function buildExtractEdgeAttributesPrompt(ctx: {
  previous_episodes: string[];
  episode_content: string;
  edge: { name: string; fact: string; attributes: Record<string, unknown> };
  schema_fields: Array<{ name: string; type: string; description: string }>;
}): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        'You are a fact-edge attribute extraction specialist. ONLY emit attribute values explicitly stated in MESSAGES or FACT. Output strict JSON {"attributes": {...}} with no commentary.',
    },
    {
      role: 'user',
      content: `Populate the fact edge's attributes using only explicitly supported facts. Use null when unknown. Never copy schema descriptions or write explanations.

<ATTRIBUTE SCHEMA>
${toPromptJson(ctx.schema_fields)}
</ATTRIBUTE SCHEMA>

<MESSAGES>
${toPromptJson(ctx.previous_episodes)}
${toPromptJson(ctx.episode_content)}
</MESSAGES>

<FACT EDGE>
${toPromptJson(ctx.edge)}
</FACT EDGE>`,
    },
  ];
}

export function buildExtractEntitySummariesPrompt(ctx: {
  previous_episodes: string[];
  episode_content: string;
  entities: Array<{ name: string; existing_summary: string; new_facts?: string[] }>;
  entity_type_descriptions?: Record<string, string>;
}): ChatMessage[] {
  const typeSection =
    ctx.entity_type_descriptions && Object.keys(ctx.entity_type_descriptions).length > 0
      ? `\n<ENTITY_TYPE_DESCRIPTIONS>\n${toPromptJson(ctx.entity_type_descriptions)}\n</ENTITY_TYPE_DESCRIPTIONS>\n`
      : '';

  return [
    {
      role: 'system',
      content: `You maintain detailed, information-dense entity memories from episode text.
Use ONLY facts explicitly stated in EPISODES and durable facts already present in EXISTING_SUMMARY.
NEVER infer beyond what is directly supported.
NEVER use meta-language verbs like "mentioned", "described", "stated", "noted", "discussed", "referenced", "indicated", or "reported".
NEVER mention episodes, messages, summaries, memory, graphs, nodes, labels, or schemas.
Write 2-6 dense sentences in third person under ${MAX_SUMMARY_CHARS} characters. Lead with the entity's name or a concrete fact.
Return JSON: {"summaries": [{"name": string, "summary": string}]}.`,
    },
    {
      role: 'user',
      content: `For each entity below, generate an updated factual summary under ${MAX_SUMMARY_CHARS} characters using ONLY EPISODES, NEW FACTS, and existing summary.

<EPISODES>
${toPromptJson(ctx.previous_episodes)}
${toPromptJson(ctx.episode_content)}
</EPISODES>${typeSection}
<ENTITIES>
${toPromptJson(ctx.entities)}
</ENTITIES>`,
    },
  ];
}

// ---------------------------------------------------------------------------
// Dedupe Nodes Prompt
// ---------------------------------------------------------------------------

export function buildDedupeNodesPrompt(ctx: {
  previous_episodes: string[];
  episode_content: string;
  extracted_nodes: Array<{ id: number; name: string; entity_type: string[]; summary?: string }>;
  existing_nodes: Array<{ candidate_id: number; name: string; entity_types: string[]; summary: string }>;
}): ChatMessage[] {
  const count = ctx.extracted_nodes.length;
  return [
    {
      role: 'system',
      content:
        'You are an entity deduplication assistant. NEVER fabricate entity names or mark distinct entities as duplicates.',
    },
    {
      role: 'user',
      content: `<PREVIOUS MESSAGES>
${toPromptJson(ctx.previous_episodes)}
</PREVIOUS MESSAGES>

<CURRENT MESSAGE>
${ctx.episode_content}
</CURRENT MESSAGE>

<ENTITIES>
${toPromptJson(ctx.extracted_nodes)}
</ENTITIES>

<EXISTING ENTITIES>
${toPromptJson(ctx.existing_nodes)}
</EXISTING ENTITIES>

ENTITIES contains ${count} entities with IDs 0 through ${Math.max(0, count - 1)}.
Your response MUST include EXACTLY ${count} resolutions with IDs 0 through ${Math.max(0, count - 1)}.
Entities are duplicates ONLY if they refer to the same real-world object or concept.
Return JSON: {"entity_resolutions": [{"id": number, "name": string, "duplicate_candidate_id": number}]}.
Use duplicate_candidate_id = -1 when there is no match.`,
    },
  ];
}

// ---------------------------------------------------------------------------
// Extract Edges Prompt
// ---------------------------------------------------------------------------

export function buildExtractEdgesPrompt(ctx: {
  previous_episodes: string[];
  episode_content: string;
  nodes: Array<{ name: string; labels: string[] }>;
  reference_time: string;
  edge_types?: unknown;
  strict_edge_types?: boolean;
  custom_extraction_instructions: string;
}): ChatMessage[] {
  let edgeTypeSection = '';
  if (ctx.edge_types && Array.isArray(ctx.edge_types) && ctx.edge_types.length > 0) {
    const rule = ctx.strict_edge_types
      ? '- Use ONLY one of the provided fact_type_name values as relation_type. Skip relationships that do not match.'
      : '- Use a matching fact_type_name from FACT_TYPES when applicable; otherwise derive SCREAMING_SNAKE_CASE relation_type.';
    edgeTypeSection = `\n<FACT_TYPES>\n${toPromptJson(ctx.edge_types)}\n</FACT_TYPES>\n# RELATION TYPE RULES\n${rule}\n`;
  }

  return [
    {
      role: 'system',
      content:
        'You are an expert fact extractor that extracts bi-temporal fact triples from text. Extract relationships with precise ISO 8601 UTC temporal bounds.',
    },
    {
      role: 'user',
      content: `<PREVIOUS_MESSAGES>
${toPromptJson(ctx.previous_episodes)}
</PREVIOUS_MESSAGES>

<CURRENT_MESSAGE>
${ctx.episode_content}
</CURRENT_MESSAGE>

<ENTITIES>
${toPromptJson(ctx.nodes)}
</ENTITIES>

<REFERENCE_TIME>
${ctx.reference_time}
</REFERENCE_TIME>${edgeTypeSection}
# TASK
Extract all factual relationships between TWO DISTINCT entities from ENTITIES based on CURRENT_MESSAGE.
- source_entity_name and target_entity_name MUST be exact names from ENTITIES and must differ.
- Preserve all concrete details (names, numbers, brands, dates, locations) in fact text; never generalize.
- relation_type must be SCREAMING_SNAKE_CASE (e.g., WORKS_AT, LIVES_IN, OWNS).
- DATETIME RULES:
  * Use ISO 8601 UTC with "Z" suffix.
  * Ongoing (present tense) facts: set valid_at = REFERENCE_TIME.
  * Future-tense plans/promises/deadlines: set valid_at = REFERENCE_TIME (NOT the future date); do NOT put soft deadlines into invalid_at.
  * Only set invalid_at when a state explicitly ends/terminates.
  * Leave null when no explicit or resolvable time applies.

${ctx.custom_extraction_instructions}

Return JSON: {"edges": [{"source_entity_name": string, "target_entity_name": string, "relation_type": string, "fact": string, "valid_at": string | null, "invalid_at": string | null, "episode_indices": [0]}]}.`,
    },
  ];
}

// ---------------------------------------------------------------------------
// Dedupe & Invalidate Edges Prompt
// ---------------------------------------------------------------------------

export function buildResolveEdgePrompt(ctx: {
  existing_edges: Array<{ idx: number; fact: string; valid_at?: string | null; invalid_at?: string | null }>;
  edge_invalidation_candidates: Array<{ idx: number; fact: string; valid_at?: string | null; invalid_at?: string | null }>;
  new_edge: { fact: string; valid_at?: string | null; invalid_at?: string | null };
}): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        'You are a fact deduplication assistant. NEVER mark facts as contradicted unless the new fact explicitly makes the old fact false.',
    },
    {
      role: 'user',
      content: `NEVER mark facts as duplicates if they differ in numbers, dates, or key qualifiers.
Only mark a fact as contradicted when NEW FACT and the existing fact CANNOT both be true (explicit replacement, termination, transfer, or mutually exclusive state).
Do NOT treat progress updates or new work as contradicting role/ownership/assignment facts.

IMPORTANT constraints:
- duplicate_facts: ONLY idx values from EXISTING FACTS (never from FACT INVALIDATION CANDIDATES).
- contradicted_facts: idx values from EITHER list (continuous idx numbering across both lists).

<EXISTING FACTS>
${toPromptJson(ctx.existing_edges)}
</EXISTING FACTS>

<FACT INVALIDATION CANDIDATES>
${toPromptJson(ctx.edge_invalidation_candidates)}
</FACT INVALIDATION CANDIDATES>

<NEW FACT>
${toPromptJson(ctx.new_edge)}
</NEW FACT>

Return JSON: {"duplicate_facts": number[], "contradicted_facts": number[]}.`,
    },
  ];
}

// ---------------------------------------------------------------------------
// Community & Saga Summarization Prompts
// ---------------------------------------------------------------------------

export function buildSummarizePairPrompt(summaryPair: [string, string]): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        'You are a helpful assistant that combines summaries into a single dense factual summary.',
    },
    {
      role: 'user',
      content: `Synthesize the following two summaries into a single information-dense summary under ${MAX_SUMMARY_CHARS} characters.
Preserve all materially relevant names, roles, places, dates, counts, and state changes. Avoid filler verbs ("mentioned", "discussed", "stated").
Return JSON: {"summary": string}.

Summaries:
${toPromptJson([{ summary: summaryPair[0] }, { summary: summaryPair[1] }])}`,
    },
  ];
}

export function buildSummaryDescriptionPrompt(summary: string): ChatMessage[] {
  return [
    {
      role: 'system',
      content: 'You describe provided contents in a single concise sentence or short title.',
    },
    {
      role: 'user',
      content: `Create a short one-sentence description (under 160 characters) summarizing the topic of this community.
Return JSON: {"description": string}.

Summary:
${toPromptJson(summary)}`,
    },
  ];
}

export function buildSummarizeSagaPrompt(ctx: {
  saga_name: string;
  existing_summary: string;
  episodes: string[];
}): ChatMessage[] {
  const episodesText = ctx.episodes.length > 0 ? ctx.episodes.join('\n---\n') : '(no messages)';
  const existingSection = ctx.existing_summary
    ? `\n<EXISTING_KNOWLEDGE>\n${ctx.existing_summary}\n</EXISTING_KNOWLEDGE>\nMerge new durable facts into EXISTING_KNOWLEDGE. Prefer newer facts when contradicting older facts.\n`
    : '';

  return [
    {
      role: 'system',
      content: `You extract durable knowledge from message threads. Output a factual knowledge brief under ${SAGA_SUMMARY_MAX_CHARS} characters that stands alone without referencing the conversation. Return JSON: {"summary": string}.`,
    },
    {
      role: 'user',
      content: `NEVER use meta-language verbs ("mentioned", "discussed", "noted", "stated", "reported", "talked about"). State facts directly in third person (2-6 dense sentences).
Capture facts, decisions, explicit preferences, plans, relationships, and state changes for topic "${ctx.saga_name}".${existingSection}
<MESSAGES>
${episodesText}
</MESSAGES>`,
    },
  ];
}
