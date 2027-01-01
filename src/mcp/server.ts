/**
 * Complete 1:1 port of `getzep/graphiti-workers` MCP Server (1.1.5) + Hermes-style Learning Loop
 * & Engineering Compounding over stateless Web Standard Streamable HTTP (`/mcp` and `/mcp/`)
 * for Cloudflare Workers and Cloudflare Zero Trust MCP Portals.
 *
 * Implements all 29 MCP tools (13 upstream Graphiti + 8 learning loop + 3 compounding
 * + 2 operational + 3 SophNet/R2 image generation tools) and 2 native workflow prompts.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import {
  CANONICAL_R2_GROUP_RE,
  checkSophNetImageTask,
  generateImageToR2,
  listGeneratedImagesInR2,
  MAX_REFERENCE_DATA_URI_CHARS,
  sanitizeSecretError,
} from '../core/image-gen.js';
import {
  buildBlueprintSearchDocument,
  buildFeedbackNudge,
  buildGuardrailWarnings,
  buildPitfallSearchDocument,
  buildSessionNudges,
  buildSkillSearchDocument,
  GLOBAL_LEARNING_GROUP,
  resolveLearningGroupIds,
  skillNeedsAttention,
} from '../core/learning.js';
import { cloneRecipe } from '../core/search.js';
import { buildFactSearchFilters, coerceGroupIds, parseIsoTimestamp } from '../core/temporal.js';
import { isGroupAllowed, resolveScopedGroupFilter } from '../runtime/auth.js';
import { isMysqlMissingTableError } from '../driver/mysql57.js';
import { redactErrorSecrets } from '../runtime/config-store.js';
import { accountQuota } from '../runtime/account-quota.js';
import type { RequestServiceContext } from '../runtime/service.js';
import type {
  BlueprintStatus,
  EntityEdge,
  EntityNode,
  EpisodeType,
  IngestionJobRecord,
  PitfallSeverity,
  PitfallStatus,
  ProfileCategory,
  SearchFilters,
} from '../types/graph.js';
import { validateNodeLabels } from '../types/graph.js';
import {
  formatBlueprintResult,
  formatEpisodeResult,
  formatFactResult,
  formatPitfallResult,
  formatProfileTraitResult,
  formatSessionDigestResult,
  formatSkillResult,
  toEdgeResult,
  toNodeResult,
} from '../types/mcp.js';

const PROFILE_CATEGORY_VALUES = [
  'preference',
  'constraint',
  'environment',
  'workflow',
  'persona',
  'fact',
] as const;

export const GRAPHITI_MCP_INSTRUCTIONS = `Graphiti is a memory, engineering-compounding, and self-improving learning service for AI agents built on a temporally-aware knowledge graph backed by MySQL 5.7 on Cloudflare Workers.

Graphiti organizes knowledge across four complementary layers partitioned by group_id (with 'main' as global cross-project memory):
1. Temporal Knowledge Graph: episodes, entities, and bi-temporal facts (valid_at / invalid_at / expired_at).
2. Closed Learning Loop (Hermes-style):
   - Cloud Self-Improving Skills (search_skills, get_skill, upsert_skill, record_skill_feedback): capture reusable playbooks, track outcomes, and evolve versions when steps drift.
   - Structured User Profile (get_user_profile, upsert_user_profile): maintain enduring user preferences, rules, and environment traits.
   - Cross-Session Recall (save_session_digest, search_sessions): archive concise digests for fast fulltext recall across machines.
3. Engineering Compounding (Corrections, Pitfalls & Architecture Design Blueprints):
   - Pitfall & Correction Ledger (record_pitfall): capture recurring mistakes, user corrections, forbidden anti-patterns, correct patterns, and verify commands.
   - Architecture Design Blueprints / ADRs (record_design_blueprint): persist architecture choices, options compared, tradeoffs, guardrails, and superseded history.
   - Pre-flight Guardrails Recall (recall_guardrails): single call before coding or designing to retrieve matching pitfalls, active blueprints, reusable skills, and user constraints.
   - Built-in MCP Prompts: 'compound_pitfall_review' and 'architecture_blueprint_design'.
4. AI Image Generation & Cloudflare R2 Archiving (SophNet Vision API — Workers Free 10ms Stepped Mode):
   - generate_image: supports BOTH text_to_image (T2I: prompt only) and image_to_image (I2I: 1-3 reference_images + prompt, auto-switching T2I-only defaults to Qwen-Image-Edit-2509). To stay strictly within Cloudflare Workers Free 10ms CPU limits, async models default to wait=false (submit returns task_id immediately; follow up with check_image_task). Prefer HTTPS/R2 URLs for reference_images.
   - check_image_task: poll an async SophNet task_id and stream at most 1 unarchived image into Cloudflare R2 per call (for multi-image tasks n=2..4, repeat until status="succeeded" / remaining_count=0).
   - list_generated_images: list generated images archived in Cloudflare R2 with permanent Worker direct URLs (filtered by group_id).

Recommended agent workflow:
- Start of task or design: call recall_guardrails (plus search_memory_facts for entity details).
- After user correction or multi-round debugging: record structured lesson via record_pitfall and enduring preference via upsert_user_profile.
- After deciding architecture/design: persist ADR via record_design_blueprint.
- After applying a skill: call record_skill_feedback and refine with upsert_skill if needed; archive complex deliveries via save_session_digest.`;

function serializeResult(payload: unknown, isError = false) {
  const serialized = JSON.stringify(payload, null, 2);
  return {
    isError,
    content: [
      {
        type: 'text' as const,
        text: isError ? redactErrorSecrets(serialized) : serialized,
      },
    ],
  };
}

export function createGraphitiMcpServer(
  svc: RequestServiceContext,
  options?: { requestOrigin?: string },
): McpServer {
  const server = new McpServer(
    {
      name: 'Graphiti Agent Memory',
      version: '1.2.0',
    },
    {
      instructions: GRAPHITI_MCP_INSTRUCTIONS,
    },
  );

  // All tool results pass here, including reads, writes, and handled errors.
  const jsonTextResult = async (payload: unknown, isError = false) => {
    const quota = await accountQuota(svc.env, 'sync');
    const visible = svc.auth.role === 'admin' && Boolean(svc.env.API_AUTH_TOKEN?.trim());
    return serializeResult(visible && payload && typeof payload === 'object' && !Array.isArray(payload)
      ? { ...payload, workers_ai_quota: quota } : payload, isError);
  };

  const checkWriteAllowed = (toolName: string) => {
    if (svc.auth?.role === 'readonly') {
      return jsonTextResult(
        { error: `Permission denied: readonly token cannot invoke write tool '${toolName}'` },
        true,
      );
    }
    return null;
  };

  const checkDestructiveAllowed = (toolName: string) => {
    if (svc.auth?.role === 'readonly') {
      return jsonTextResult(
        { error: `Permission denied: readonly token cannot invoke destructive tool '${toolName}'` },
        true,
      );
    }
    if (svc.auth?.blockDestructive) {
      return jsonTextResult(
        {
          error: `Destructive tool '${toolName}' is blocked by MCP safety lock (mcp_block_destructive) or scoped token policy`,
        },
        true,
      );
    }
    return null;
  };

  const checkGroupWrite = (groupId: string) => {
    if (!isGroupAllowed(groupId, svc.auth)) {
      return jsonTextResult(
        { error: `Permission denied: group_id '${groupId}' is outside token allowed_groups scope` },
        true,
      );
    }
    return null;
  };

  const resolveScopedGraphGroups = (
    explicit: string[] | null,
    fallbackDefault: string | null,
  ): { groups: string[] } | { error: ReturnType<typeof jsonTextResult> } => {
    const allowed = svc.auth?.allowedGroups;
    if (!allowed || allowed.length === 0) {
      return { groups: explicit ?? (fallbackDefault ? [fallbackDefault] : []) };
    }
    if (!explicit || explicit.length === 0) {
      return { groups: [...allowed] };
    }
    const { groups, denied } = resolveScopedGroupFilter(explicit, svc.auth);
    if (denied.length > 0) {
      return {
        error: jsonTextResult(
          { error: `Permission denied: group_id(s) outside token scope: ${denied.join(', ')}` },
          true,
        ),
      };
    }
    return { groups: groups ?? [] };
  };

  const resolveScopedLearningGroups = (
    explicit: string[] | null,
    includeGlobal: boolean,
  ): { groups: string[] } | { error: ReturnType<typeof jsonTextResult> } => {
    const allowed = svc.auth?.allowedGroups;
    if (!allowed || allowed.length === 0) {
      return { groups: resolveLearningGroupIds(explicit, svc.defaultGroupId, includeGlobal) };
    }
    if (!explicit || explicit.length === 0) {
      return { groups: [...allowed] };
    }
    const { groups, denied } = resolveScopedGroupFilter(explicit, svc.auth);
    if (denied.length > 0) {
      return {
        error: jsonTextResult(
          { error: `Permission denied: group_id(s) outside token scope: ${denied.join(', ')}` },
          true,
        ),
      };
    }
    const base = groups ? [...groups] : [];
    if (includeGlobal && isGroupAllowed(GLOBAL_LEARNING_GROUP, svc.auth) && !base.includes(GLOBAL_LEARNING_GROUP)) {
      base.push(GLOBAL_LEARNING_GROUP);
    }
    return { groups: base };
  };

  // 1. add_memory
  server.registerTool(
    'add_memory',
    {
      description:
        'Add an episode to graph memory. Returns immediately and processes sequentially per group_id via Durable Object + Cloudflare Workflow.',
      inputSchema: {
        name: z.string().min(1).max(191).describe('Name of the episode (max 191 chars for MySQL index bounds)'),
        episode_body: z
          .string()
          .min(1)
          .max(262144)
          .describe('Content of the episode (escaped JSON string when source="json", max 256KB)'),
        group_id: z
          .string()
          .max(128)
          .optional()
          .describe('Graph partition ID (defaults to configured group_id, max 128 chars)'),
        source: z
          .string()
          .optional()
          .default('text')
          .describe('Source type: text | json | message | fact_triple'),
        source_description: z.string().optional().default('').describe('Description of the data source'),
        uuid: z.string().optional().describe('Optional explicit episode UUID'),
        reference_time: z
          .string()
          .optional()
          .describe('Optional ISO-8601 event-occurrence timestamp (UTC if naive)'),
        excluded_entity_types: z
          .array(z.string())
          .optional()
          .describe('Configured entity type names to exclude from extraction'),
        custom_extraction_instructions: z
          .string()
          .optional()
          .describe('Additional natural-language extraction instructions for this episode'),
        previous_episode_uuids: z
          .array(z.string())
          .optional()
          .describe('Explicit prior episode UUIDs for context'),
        update_communities: z
          .boolean()
          .optional()
          .default(false)
          .describe('Incrementally refresh community summaries after ingestion'),
        strict_edge_types: z
          .boolean()
          .optional()
          .default(false)
          .describe('Strictly discard extracted edges whose (source_label, target_label) pair is forbidden by configured edge_type_map'),
        saga: z.string().optional().describe('Saga name to associate this episode with'),
        saga_previous_episode_uuid: z
          .string()
          .optional()
          .describe('Preceding episode UUID inside the saga'),
      },
    },
    async (args) => {
      try {
        const writeDenied = checkWriteAllowed('add_memory');
        if (writeDenied) return writeDenied;
        const parsedRef = parseIsoTimestamp(args.reference_time) ?? new Date();
        const effectiveGroupId = args.group_id?.trim() || svc.defaultGroupId;
        const groupDenied = checkGroupWrite(effectiveGroupId);
        if (groupDenied) return groupDenied;
        const normalizedSource = (args.source || 'text').trim().toLowerCase();
        const episodeType: EpisodeType =
          normalizedSource === 'json' ||
          normalizedSource === 'message' ||
          normalizedSource === 'text' ||
          normalizedSource === 'fact_triple'
            ? normalizedSource
            : 'text';

        const queued = await svc.enqueueEpisodeJob({
          groupId: effectiveGroupId,
          name: args.name,
          content: args.episode_body,
          source: episodeType,
          sourceDescription: args.source_description ?? '',
          uuid: args.uuid ?? null,
          referenceTime: parsedRef.toISOString(),
          excludedEntityTypes: args.excluded_entity_types ?? null,
          customExtractionInstructions: args.custom_extraction_instructions ?? null,
          previousEpisodeUuids: args.previous_episode_uuids ?? null,
          updateCommunities: Boolean(args.update_communities),
          strictEdgeTypes: Boolean(args.strict_edge_types),
          saga: args.saga ?? null,
          sagaPreviousEpisodeUuid: args.saga_previous_episode_uuid ?? null,
        });

        return jsonTextResult({
          message: `Episode '${args.name}' queued for processing in group '${effectiveGroupId}'`,
          job_id: queued.jobId,
        });
      } catch (err) {
        return jsonTextResult(
          { error: `Error queuing episode: ${err instanceof Error ? err.message : String(err)}` },
          true,
        );
      }
    },
  );

  // 2. search_nodes
  server.registerTool(
    'search_nodes',
    {
      description:
        'Search for entity nodes in graph memory using hybrid semantic + fulltext + graph ranking.',
      inputSchema: {
        query: z.string().min(1).describe('The search query'),
        group_ids: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe('Optional group ID or list of group IDs'),
        max_nodes: z.number().int().min(1).max(100).optional().default(10),
        entity_types: z.array(z.string()).optional().describe('Optional node label filter'),
        center_node_uuid: z
          .string()
          .optional()
          .describe('Optional node UUID to rerank results by graph proximity'),
      },
    },
    async (args) => {
      try {
        const coerced = coerceGroupIds(args.group_ids);
        const scoped = resolveScopedGraphGroups(coerced, svc.defaultGroupId || null);
        if ('error' in scoped) return scoped.error;
        const effectiveGroupIds = scoped.groups;
        const filters: SearchFilters = {};
        if (args.entity_types && args.entity_types.length > 0) {
          validateNodeLabels(args.entity_types);
          filters.node_labels = args.entity_types;
        }
        let effectiveCenterNodeUuid: string | null = args.center_node_uuid ?? null;
        if (effectiveCenterNodeUuid && svc.auth?.allowedGroups && svc.auth.allowedGroups.length > 0) {
          const centerNode = await svc.driver.getEntityNodeByUuid(effectiveCenterNodeUuid);
          if (!centerNode || !isGroupAllowed(centerNode.group_id, svc.auth)) {
            effectiveCenterNodeUuid = null;
          }
        }
        const config = cloneRecipe(
          effectiveCenterNodeUuid ? 'NODE_HYBRID_SEARCH_NODE_DISTANCE' : 'NODE_HYBRID_SEARCH_RRF',
          args.max_nodes,
        );
        const results = await svc.engine.search_({
          query: args.query,
          config,
          groupIds: effectiveGroupIds,
          centerNodeUuid: effectiveCenterNodeUuid,
          searchFilter: filters,
        });
        const nodes = results.nodes.slice(0, args.max_nodes).map(toNodeResult);
        return jsonTextResult({
          message: nodes.length > 0 ? 'Nodes retrieved successfully' : 'No relevant nodes found',
          nodes,
        });
      } catch (err) {
        return jsonTextResult(
          { error: `Error searching nodes: ${err instanceof Error ? err.message : String(err)}` },
          true,
        );
      }
    },
  );

  // 3. search_memory_facts
  server.registerTool(
    'search_memory_facts',
    {
      description:
        'Search graph memory for relevant temporal facts (entity edges) with optional edge type and valid_at/invalid_at date bounds.',
      inputSchema: {
        query: z.string().min(1).describe('The search query'),
        group_ids: z.union([z.string(), z.array(z.string())]).optional(),
        max_facts: z.number().int().min(1).max(100).optional().default(10),
        center_node_uuid: z.string().optional(),
        edge_types: z.array(z.string()).optional(),
        valid_at_after: z.string().optional(),
        valid_at_before: z.string().optional(),
        invalid_at_after: z.string().optional(),
        invalid_at_before: z.string().optional(),
      },
    },
    async (args) => {
      try {
        if (args.max_facts <= 0) {
          return jsonTextResult({ error: 'max_facts must be a positive integer' }, true);
        }
        let effectiveCenterNodeUuid: string | null = args.center_node_uuid ?? null;
        if (effectiveCenterNodeUuid && svc.auth?.allowedGroups && svc.auth.allowedGroups.length > 0) {
          const centerNode = await svc.driver.getEntityNodeByUuid(effectiveCenterNodeUuid);
          if (!centerNode || !isGroupAllowed(centerNode.group_id, svc.auth)) {
            effectiveCenterNodeUuid = null;
          }
        }
        let searchFilter: SearchFilters;
        try {
          searchFilter = buildFactSearchFilters({
            edge_types: args.edge_types ?? null,
            valid_at_after: args.valid_at_after ?? null,
            valid_at_before: args.valid_at_before ?? null,
            invalid_at_after: args.invalid_at_after ?? null,
            invalid_at_before: args.invalid_at_before ?? null,
          });
        } catch (err) {
          return jsonTextResult(
            { error: `Invalid date filter: ${err instanceof Error ? err.message : String(err)}` },
            true,
          );
        }

        const coerced = coerceGroupIds(args.group_ids);
        const scoped = resolveScopedGraphGroups(coerced, svc.defaultGroupId || null);
        if ('error' in scoped) return scoped.error;
        const effectiveGroupIds = scoped.groups;
        const edges = await svc.engine.search({
          query: args.query,
          groupIds: effectiveGroupIds,
          numResults: args.max_facts,
          centerNodeUuid: effectiveCenterNodeUuid,
          searchFilter,
        });
        const facts = edges.map(formatFactResult);
        return jsonTextResult({
          message: facts.length > 0 ? 'Facts retrieved successfully' : 'No relevant facts found',
          facts,
        });
      } catch (err) {
        return jsonTextResult(
          { error: `Error searching facts: ${err instanceof Error ? err.message : String(err)}` },
          true,
        );
      }
    },
  );

  // 4. delete_entity_edge
  server.registerTool(
    'delete_entity_edge',
    {
      description: 'Delete an entity edge (fact) from graph memory by UUID.',
      inputSchema: {
        uuid: z.string().min(1).describe('UUID of the entity edge to delete'),
        group_id: z.string().optional().describe('Optional group ID scope'),
      },
    },
    async (args) => {
      try {
        const denied = checkDestructiveAllowed('delete_entity_edge');
        if (denied) return denied;
        const effectiveGroup = args.group_id?.trim() || (svc.auth?.allowedGroups ? null : svc.defaultGroupId || null);
        if (effectiveGroup) {
          const groupDenied = checkGroupWrite(effectiveGroup);
          if (groupDenied) return groupDenied;
        }
        const edge = await svc.driver.getEntityEdgeByUuid(args.uuid, effectiveGroup);
        if (!edge || !isGroupAllowed(edge.group_id, svc.auth)) {
          return jsonTextResult({ error: `Entity edge '${args.uuid}' not found` }, true);
        }
        await svc.driver.deleteEntityEdge(args.uuid);
        return jsonTextResult({
          message: `Entity edge with UUID ${args.uuid} deleted successfully`,
        });
      } catch (err) {
        return jsonTextResult(
          {
            error: `Error deleting entity edge: ${err instanceof Error ? err.message : String(err)}`,
          },
          true,
        );
      }
    },
  );

  // 5. delete_episode
  server.registerTool(
    'delete_episode',
    {
      description:
        'Delete an episode and cascade-remove entities/facts solely created by it while preserving shared elements.',
      inputSchema: {
        uuid: z.string().min(1).describe('UUID of the episode to delete'),
        group_id: z.string().optional().describe('Optional group ID scope'),
      },
    },
    async (args) => {
      try {
        const denied = checkDestructiveAllowed('delete_episode');
        if (denied) return denied;
        const effectiveGroup = args.group_id?.trim() || (svc.auth?.allowedGroups ? null : svc.defaultGroupId || null);
        if (effectiveGroup) {
          const groupDenied = checkGroupWrite(effectiveGroup);
          if (groupDenied) return groupDenied;
        }
        if (svc.auth?.allowedGroups && svc.auth.allowedGroups.length > 0) {
          const existing = await svc.driver.getEpisodicNodeByUuid(args.uuid, effectiveGroup);
          if (!existing || !isGroupAllowed(existing.group_id, svc.auth)) {
            return jsonTextResult({ error: `Episode '${args.uuid}' not found` }, true);
          }
        }
        await svc.engine.removeEpisode(args.uuid, effectiveGroup);
        return jsonTextResult({ message: `Episode with UUID ${args.uuid} deleted successfully` });
      } catch (err) {
        return jsonTextResult(
          { error: `Error deleting episode: ${err instanceof Error ? err.message : String(err)}` },
          true,
        );
      }
    },
  );

  // 6. get_entity_edge
  server.registerTool(
    'get_entity_edge',
    {
      description: 'Retrieve a specific entity edge (fact) by UUID.',
      inputSchema: {
        uuid: z.string().min(1),
        group_id: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const effectiveGroup = args.group_id?.trim() || (svc.auth?.allowedGroups ? null : svc.defaultGroupId || null);
        if (effectiveGroup) {
          const groupDenied = checkGroupWrite(effectiveGroup);
          if (groupDenied) return groupDenied;
        }
        const edge = await svc.driver.getEntityEdgeByUuid(args.uuid, effectiveGroup);
        if (!edge || !isGroupAllowed(edge.group_id, svc.auth)) {
          return jsonTextResult({ error: `Entity edge '${args.uuid}' not found` }, true);
        }
        return jsonTextResult(formatFactResult(edge));
      } catch (err) {
        return jsonTextResult(
          {
            error: `Error getting entity edge: ${err instanceof Error ? err.message : String(err)}`,
          },
          true,
        );
      }
    },
  );

  // 7. get_episodes
  server.registerTool(
    'get_episodes',
    {
      description: 'Retrieve recent episodes from graph memory for the specified group(s) with offset pagination.',
      inputSchema: {
        group_ids: z.union([z.string(), z.array(z.string())]).optional(),
        max_episodes: z.number().int().min(1).max(200).optional().default(10),
        offset: z.number().int().min(0).optional().default(0).describe('Pagination offset (default 0)'),
      },
    },
    async (args) => {
      try {
        const coerced = coerceGroupIds(args.group_ids);
        const scoped = resolveScopedGraphGroups(coerced, svc.defaultGroupId || null);
        if ('error' in scoped) return scoped.error;
        const effectiveGroupIds = scoped.groups;
        const offset = Math.max(0, args.offset ?? 0);
        const [episodes, total] =
          effectiveGroupIds.length > 0
            ? await Promise.all([
                svc.driver.getEpisodicNodesByGroupIds(effectiveGroupIds, args.max_episodes, null, offset),
                svc.driver.countEpisodicNodes(effectiveGroupIds, null),
              ])
            : [[], 0];
        return jsonTextResult({
          message:
            episodes.length > 0 ? 'Episodes retrieved successfully' : 'No episodes found',
          total,
          offset,
          limit: args.max_episodes,
          has_more: offset + episodes.length < total,
          episodes: episodes.map(formatEpisodeResult),
        });
      } catch (err) {
        return jsonTextResult(
          { error: `Error getting episodes: ${err instanceof Error ? err.message : String(err)}` },
          true,
        );
      }
    },
  );

  // 8. summarize_saga
  server.registerTool(
    'summarize_saga',
    {
      description: 'Incrementally generate or refresh the running narrative summary of a saga.',
      inputSchema: {
        saga_name: z.string().min(1).describe('Name of the saga passed to add_memory'),
        group_id: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const writeDenied = checkWriteAllowed('summarize_saga');
        if (writeDenied) return writeDenied;
        const effectiveGroup = args.group_id?.trim() || svc.defaultGroupId;
        if (!effectiveGroup) {
          return jsonTextResult(
            { error: 'No group_id provided and no default group_id is configured' },
            true,
          );
        }
        const groupDenied = checkGroupWrite(effectiveGroup);
        if (groupDenied) return groupDenied;
        const sagas = await svc.driver.getSagasByGroupIds([effectiveGroup]);
        const match = sagas.find((s) => s.name === args.saga_name);
        if (!match) {
          return jsonTextResult(
            { error: `No saga named '${args.saga_name}' found in group '${effectiveGroup}'` },
            true,
          );
        }
        const updated = await svc.engine.summarizeSaga(match.uuid, effectiveGroup);
        return jsonTextResult({
          message: `Saga '${args.saga_name}' summarized successfully`,
          uuid: updated.uuid,
          name: updated.name,
          summary: updated.summary,
        });
      } catch (err) {
        return jsonTextResult(
          { error: `Error summarizing saga: ${err instanceof Error ? err.message : String(err)}` },
          true,
        );
      }
    },
  );

  // 9. build_communities
  server.registerTool(
    'build_communities',
    {
      description:
        'Detect densely connected entity communities via Label Propagation and build hierarchical community summaries. Set async=true to offload large partitions to Cloudflare Workflow.',
      inputSchema: {
        group_ids: z.union([z.string(), z.array(z.string())]).optional(),
        async: z.boolean().optional().default(false).describe('Run via Cloudflare CommunityBuildWorkflow when available'),
      },
    },
    async (args) => {
      try {
        const writeDenied = checkWriteAllowed('build_communities');
        if (writeDenied) return writeDenied;
        const coerced = coerceGroupIds(args.group_ids);
        const scoped = resolveScopedGraphGroups(coerced, svc.defaultGroupId || null);
        if ('error' in scoped) return scoped.error;
        const effectiveGroupIds = scoped.groups.length > 0 ? scoped.groups : null;

        if (args.async && svc.env.COMMUNITY_WORKFLOW) {
          const jobId = crypto.randomUUID();
          const targetGroupIds = effectiveGroupIds ?? (await svc.driver.listGroupIds());
          const groupLabel = targetGroupIds.join(',') || svc.defaultGroupId || 'all';
          const jobRecord: IngestionJobRecord = {
            job_id: jobId,
            group_id: groupLabel.slice(0, 128),
            job_type: 'communities',
            status: 'queued',
            workflow_instance_id: null,
            payload: { group_ids: targetGroupIds },
            result: null,
            error_message: null,
            created_at: new Date(),
            started_at: null,
            completed_at: null,
          };
          await svc.driver.createIngestionJob(jobRecord);
          try {
            const instance = await svc.env.COMMUNITY_WORKFLOW.create({
              id: jobId,
              params: { jobId, groupIds: targetGroupIds },
            });
            await svc.driver.updateIngestionJob(jobId, {
              status: 'queued',
              workflow_instance_id: instance.id,
            });
            return jsonTextResult({
              message: `Community build queued asynchronously (job '${jobId}')`,
              mode: 'workflow',
              job_id: jobId,
              workflow_instance_id: instance.id,
            });
          } catch (dispatchErr) {
            await svc.driver.updateIngestionJob(jobId, {
              status: 'failed',
              error_message: redactErrorSecrets(
                dispatchErr instanceof Error ? dispatchErr.message : String(dispatchErr),
              ),
              completed_at: new Date(),
            });
            throw dispatchErr;
          }
        }

        const res = await svc.engine.buildCommunities(effectiveGroupIds);
        return jsonTextResult({
          message: `Built ${res.communities.length} communities`,
          mode: 'sync',
          community_count: res.communities.length,
          edge_count: res.communityEdges.length,
          communities: res.communities.map((c) => ({
            uuid: c.uuid,
            name: c.name,
            group_id: c.group_id,
            summary: c.summary,
          })),
        });
      } catch (err) {
        return jsonTextResult(
          {
            error: `Error building communities: ${err instanceof Error ? err.message : String(err)}`,
          },
          true,
        );
      }
    },
  );

  // 10. add_triplet
  server.registerTool(
    'add_triplet',
    {
      description:
        'Directly add a single fact triplet (source entity -> edge -> target entity), bypassing episode extraction while resolving entities and facts.',
      inputSchema: {
        source_node_name: z.string().min(1),
        edge_name: z.string().min(1),
        fact: z.string().min(1),
        target_node_name: z.string().min(1),
        group_id: z.string().max(128).optional(),
        source_node_uuid: z.string().optional(),
        target_node_uuid: z.string().optional(),
        source_labels: z.array(z.string()).optional().describe('Optional entity labels for source node'),
        target_labels: z.array(z.string()).optional().describe('Optional entity labels for target node'),
        valid_at: z.string().optional().describe('Optional ISO-8601 validity start timestamp'),
        invalid_at: z.string().optional().describe('Optional ISO-8601 invalidation timestamp'),
      },
    },
    async (args) => {
      try {
        const writeDenied = checkWriteAllowed('add_triplet');
        if (writeDenied) return writeDenied;
        const effectiveGroup = args.group_id?.trim() || svc.defaultGroupId;
        if (!effectiveGroup) {
          return jsonTextResult(
            { error: 'No group_id provided and no default group_id is configured' },
            true,
          );
        }
        const groupDenied = checkGroupWrite(effectiveGroup);
        if (groupDenied) return groupDenied;
        const now = new Date();
        const validAt = parseIsoTimestamp(args.valid_at) ?? now;
        const invalidAt = parseIsoTimestamp(args.invalid_at);
        if (args.source_labels) validateNodeLabels(args.source_labels);
        if (args.target_labels) validateNodeLabels(args.target_labels);
        const sourceLabels = Array.from(new Set(['Entity', ...(args.source_labels ?? [])]));
        const targetLabels = Array.from(new Set(['Entity', ...(args.target_labels ?? [])]));

        const sourceNode: EntityNode = {
          uuid: args.source_node_uuid || crypto.randomUUID(),
          name: args.source_node_name,
          group_id: effectiveGroup,
          labels: sourceLabels,
          summary: '',
          attributes: {},
          name_embedding: null,
          created_at: now,
        };
        const targetNode: EntityNode = {
          uuid: args.target_node_uuid || crypto.randomUUID(),
          name: args.target_node_name,
          group_id: effectiveGroup,
          labels: targetLabels,
          summary: '',
          attributes: {},
          name_embedding: null,
          created_at: now,
        };
        const edge: EntityEdge = {
          uuid: crypto.randomUUID(),
          group_id: effectiveGroup,
          source_node_uuid: sourceNode.uuid,
          target_node_uuid: targetNode.uuid,
          name: args.edge_name,
          fact: args.fact,
          fact_embedding: null,
          episodes: [],
          attributes: {},
          created_at: now,
          valid_at: validAt,
          invalid_at: invalidAt,
          expired_at: null,
          reference_time: now,
        };

        const result = await svc.engine.addTriplet({ sourceNode, edge, targetNode });
        return jsonTextResult({
          message: `Triplet '${args.source_node_name} -[${args.edge_name}]-> ${args.target_node_name}' added`,
          nodes: result.nodes.map(toNodeResult),
          edges: result.edges.map(toEdgeResult),
        });
      } catch (err) {
        return jsonTextResult(
          { error: `Error adding triplet: ${err instanceof Error ? err.message : String(err)}` },
          true,
        );
      }
    },
  );

  // 11. get_episode_entities
  server.registerTool(
    'get_episode_entities',
    {
      description: 'Trace provenance: retrieve entities (nodes) and facts (edges) produced by specific episodes.',
      inputSchema: {
        episode_uuids: z.array(z.string()).min(1),
        group_id: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const effectiveGroup =
          args.group_id?.trim() || (svc.auth?.allowedGroups ? null : svc.defaultGroupId || null);
        if (effectiveGroup) {
          const groupDenied = checkGroupWrite(effectiveGroup);
          if (groupDenied) return groupDenied;
        }
        if (svc.auth?.allowedGroups && svc.auth.allowedGroups.length > 0) {
          const eps = await svc.driver.getEpisodicNodesByUuids(args.episode_uuids, effectiveGroup);
          if (eps.some((ep) => !isGroupAllowed(ep.group_id, svc.auth))) {
            return jsonTextResult({ error: 'One or more requested episodes were not found' }, true);
          }
        }
        const results = await svc.engine.getNodesAndEdgesByEpisode(
          args.episode_uuids,
          effectiveGroup,
        );
        return jsonTextResult({
          message: `Retrieved provenance for ${args.episode_uuids.length} episode(s)`,
          nodes: results.nodes.map(toNodeResult),
          edges: results.edges.map(toEdgeResult),
        });
      } catch (err) {
        return jsonTextResult(
          {
            error: `Error getting episode entities: ${err instanceof Error ? err.message : String(err)}`,
          },
          true,
        );
      }
    },
  );

  // 12. clear_graph
  server.registerTool(
    'clear_graph',
    {
      description: 'Clear all nodes, edges, communities, and sagas for the specified group ID(s).',
      inputSchema: {
        group_ids: z.union([z.string(), z.array(z.string())]).optional(),
      },
    },
    async (args) => {
      try {
        const denied = checkDestructiveAllowed('clear_graph');
        if (denied) return denied;
        const coerced = coerceGroupIds(args.group_ids);
        const scoped = resolveScopedGraphGroups(coerced, svc.defaultGroupId || null);
        if ('error' in scoped) return scoped.error;
        const effectiveGroupIds = scoped.groups;
        if (effectiveGroupIds.length === 0) {
          return jsonTextResult({ error: 'No group IDs specified for clearing' }, true);
        }
        await svc.driver.clearData(effectiveGroupIds);
        return jsonTextResult({
          message: `Graph data cleared successfully for group IDs: ${effectiveGroupIds.join(', ')}`,
        });
      } catch (err) {
        return jsonTextResult(
          { error: `Error clearing graph: ${err instanceof Error ? err.message : String(err)}` },
          true,
        );
      }
    },
  );

  // 13. get_status
  server.registerTool(
    'get_status',
    {
      description: 'Get the health status of the Graphiti MCP server and MySQL 5.7 database connection.',
      inputSchema: {},
    },
    async () => {
      try {
        // Run lightweight 2-RTT read-only learning stats directly (autoCreateTables: false prevents
        // read-only probes from creating partial tables on uninitialized DBs or failing for read-only DB users)
        let learningLoop: Awaited<ReturnType<typeof svc.driver.getLearningStats>> | null = null;
        try {
          learningLoop = await svc.driver.getLearningStats(svc.auth?.allowedGroups ?? null, {
            autoCreateTables: false,
          });
        } catch (statsErr) {
          if (!isMysqlMissingTableError(statsErr)) {
            throw statsErr;
          }
          // Fresh MySQL database before 16-table schema initialization: prove connectivity via ping
          const ok = await svc.driver.ping();
          if (!ok) {
            return jsonTextResult({
              status: 'error',
              message: `Graphiti MCP server is running but ${svc.driver.providerName} ping failed`,
            });
          }
        }
        return jsonTextResult({
          status: 'ok',
          message: `Graphiti MCP server is running and connected to ${svc.driver.providerName} database`,
          backend: svc.driver.providerName,
          default_group_id: svc.defaultGroupId,
          auth_role: svc.auth?.role ?? 'admin',
          destructive_blocked: Boolean(svc.auth?.blockDestructive),
          ...(svc.auth?.allowedGroups ? { allowed_groups: svc.auth.allowedGroups } : {}),
          ...(learningLoop ? { learning_loop: learningLoop } : {}),
        });
      } catch (err) {
        return jsonTextResult(
          {
            status: 'error',
            message: redactErrorSecrets(
              `Graphiti MCP server is running but database connection failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            ),
          },
        );
      }
    },
  );

  // -------------------------------------------------------------------------
  // Hermes-style Closed Learning Loop tools (14–21)
  // -------------------------------------------------------------------------

  // 14. search_skills
  server.registerTool(
    'search_skills',
    {
      description:
        'Search cloud self-improving skills by task description or tags (hybrid lexical + vector + feedback quality ranking) with offset pagination. Automatically merges project group(s) with global `main` skills.',
      inputSchema: {
        query: z
          .string()
          .optional()
          .default('')
          .describe('Task description or keywords (empty string lists active skills)'),
        group_ids: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe('Project group ID(s) to search'),
        include_global: z
          .boolean()
          .optional()
          .default(true)
          .describe('Also include cross-project skills stored in group `main`'),
        tags: z.array(z.string()).optional().describe('Optional tag filter'),
        include_deprecated: z.boolean().optional().default(false),
        limit: z.number().int().min(1).max(100).optional().default(10),
        offset: z.number().int().min(0).optional().default(0).describe('Pagination offset (default 0)'),
      },
    },
    async (args) => {
      try {
        const scoped = resolveScopedLearningGroups(
          coerceGroupIds(args.group_ids),
          args.include_global,
        );
        if ('error' in scoped) return scoped.error;
        const groupIds = scoped.groups;
        let queryVector: number[] | null = null;
        if (args.query.trim() && svc.engine.embedder) {
          queryVector = await svc.engine.embedder.create(args.query.trim()).catch(() => null);
        }
        const offset = Math.max(0, args.offset ?? 0);
        const { hits, total } = await svc.driver.searchSkillsPaged(args.query, {
          groupIds,
          tags: args.tags ?? null,
          queryVector,
          includeDeprecated: args.include_deprecated,
          limit: args.limit,
          offset,
        });

        const nudges = hits
          .filter((h) => skillNeedsAttention(h.skill))
          .slice(0, 3)
          .map(
            (h) =>
              `Skill '${h.skill.slug}' (v${h.skill.version}) has ${h.skill.failure_count} recorded failure(s); review before relying on it and update via upsert_skill if outdated.`,
          );

        return jsonTextResult({
          message:
            hits.length > 0
              ? `Retrieved ${hits.length} of ${total} matching skill(s)`
              : 'No matching skills found',
          group_ids: groupIds,
          total,
          offset,
          limit: args.limit,
          has_more: offset + hits.length < total,
          skills: hits.map((h) =>
            formatSkillResult(h.skill, { includeContent: false, score: h.score }),
          ),
          ...(nudges.length > 0 ? { nudges } : {}),
        });
      } catch (err) {
        return jsonTextResult(
          { error: `Error searching skills: ${err instanceof Error ? err.message : String(err)}` },
          true,
        );
      }
    },
  );

  // 15. get_skill
  server.registerTool(
    'get_skill',
    {
      description:
        'Retrieve the full executable content (SKILL.md playbook), triggers, stats, and optional version history of a cloud skill by slug or UUID.',
      inputSchema: {
        identifier: z.string().min(1).describe('Skill slug (e.g. cf-workers-deploy) or UUID'),
        group_ids: z.union([z.string(), z.array(z.string())]).optional(),
        include_global: z.boolean().optional().default(true),
        include_history: z
          .boolean()
          .optional()
          .default(false)
          .describe('Include previous versions saved during skill evolution'),
      },
    },
    async (args) => {
      try {
        const scoped = resolveScopedLearningGroups(
          coerceGroupIds(args.group_ids),
          args.include_global,
        );
        if ('error' in scoped) return scoped.error;
        const groupIds = scoped.groups;
        const skill = await svc.driver.getSkillBySlugOrUuid(args.identifier, groupIds);
        if (!skill) {
          return jsonTextResult({ error: `Skill '${args.identifier}' not found` }, true);
        }
        const skillGroupDenied = checkGroupWrite(skill.group_id);
        if (skillGroupDenied) return skillGroupDenied;
        const nudge = skillNeedsAttention(skill)
          ? `Skill '${skill.slug}' (v${skill.version}) has ${skill.failure_count} failure(s). If you adjust any step during execution, save v${skill.version + 1} via upsert_skill.`
          : null;
        return jsonTextResult({
          skill: formatSkillResult(skill, {
            includeContent: true,
            includeHistory: args.include_history,
          }),
          ...(nudge ? { nudge } : {}),
        });
      } catch (err) {
        return jsonTextResult(
          { error: `Error retrieving skill: ${err instanceof Error ? err.message : String(err)}` },
          true,
        );
      }
    },
  );

  // 16. upsert_skill
  server.registerTool(
    'upsert_skill',
    {
      description:
        'Create a new reusable cloud skill from experience or evolve an existing skill in-place (auto-increments version, snapshots prior content into history, and resets failure warnings when steps are fixed).',
      inputSchema: {
        slug: z.string().min(1).max(128).describe('Stable kebab-case identifier within group_id'),
        name: z.string().min(1).max(191).describe('Human-readable skill title'),
        description: z.string().min(1).describe('When to trigger and what this skill solves'),
        content: z.string().min(1).describe('Full actionable Markdown playbook (steps, commands, pitfalls)'),
        group_id: z
          .string()
          .max(128)
          .optional()
          .describe('Partition ID (`main` for global cross-project skills, or project group_id)'),
        triggers: z.array(z.string()).optional().describe('Trigger phrases / scenarios'),
        tags: z.array(z.string()).optional().describe('Classification tags'),
        changelog: z.string().optional().describe('Why this skill was created or refined'),
        status: z.enum(['active', 'deprecated']).optional().default('active'),
      },
    },
    async (args) => {
      try {
        const writeDenied = checkWriteAllowed('upsert_skill');
        if (writeDenied) return writeDenied;
        const groupId = args.group_id?.trim() || svc.defaultGroupId || GLOBAL_LEARNING_GROUP;
        const groupDenied = checkGroupWrite(groupId);
        if (groupDenied) return groupDenied;
        let embedding: number[] | null | undefined = undefined;
        if (svc.engine.embedder) {
          const doc = buildSkillSearchDocument({
            slug: args.slug,
            name: args.name,
            description: args.description,
            triggers: args.triggers ?? [],
            tags: args.tags ?? [],
            content: args.content,
          });
          embedding = await svc.engine.embedder.create(doc).catch(() => null);
        }

        const { skill, created } = await svc.driver.upsertSkill({
          group_id: groupId,
          slug: args.slug,
          name: args.name,
          description: args.description,
          triggers: args.triggers,
          tags: args.tags,
          content: args.content,
          changelog: args.changelog,
          status: args.status,
          embedding,
        });

        return jsonTextResult({
          message: created
            ? `Skill '${skill.slug}' (v${skill.version}) created in group '${skill.group_id}'`
            : `Skill '${skill.slug}' evolved to v${skill.version} in group '${skill.group_id}'`,
          created,
          skill: formatSkillResult(skill, { includeContent: true }),
        });
      } catch (err) {
        return jsonTextResult(
          { error: `Error saving skill: ${err instanceof Error ? err.message : String(err)}` },
          true,
        );
      }
    },
  );

  // 17. record_skill_feedback
  server.registerTool(
    'record_skill_feedback',
    {
      description:
        'Record execution outcome after using a skill (`success`, `failure`, or `needs_update`). Returns a self-improvement nudge when a skill starts failing or needs refinement.',
      inputSchema: {
        identifier: z.string().min(1).describe('Skill slug or UUID'),
        outcome: z.enum(['success', 'failure', 'needs_update']),
        note: z.string().optional().describe('Brief reason what succeeded, broke, or drifted'),
        group_ids: z.union([z.string(), z.array(z.string())]).optional(),
        include_global: z.boolean().optional().default(true),
      },
    },
    async (args) => {
      try {
        const writeDenied = checkWriteAllowed('record_skill_feedback');
        if (writeDenied) return writeDenied;
        const scoped = resolveScopedLearningGroups(
          coerceGroupIds(args.group_ids),
          args.include_global,
        );
        if ('error' in scoped) return scoped.error;
        const groupIds = scoped.groups;
        const updated = await svc.driver.recordSkillFeedback(args.identifier, args.outcome, groupIds);
        if (!updated) {
          return jsonTextResult({ error: `Skill '${args.identifier}' not found` }, true);
        }
        const nudge = buildFeedbackNudge(updated, args.outcome, args.note);
        return jsonTextResult({
          message: `Recorded '${args.outcome}' feedback for skill '${updated.slug}' (v${updated.version})`,
          skill: formatSkillResult(updated, { includeContent: false }),
          ...(nudge ? { nudge } : {}),
        });
      } catch (err) {
        return jsonTextResult(
          {
            error: `Error recording skill feedback: ${err instanceof Error ? err.message : String(err)}`,
          },
          true,
        );
      }
    },
  );

  // 18. get_user_profile
  server.registerTool(
    'get_user_profile',
    {
      description:
        'Retrieve structured cross-session user profile traits (preferences, hard constraints, environment, workflow habits). Merges global `main` profile with project-specific group(s) by default.',
      inputSchema: {
        group_ids: z.union([z.string(), z.array(z.string())]).optional(),
        include_global: z.boolean().optional().default(true),
        category: z.enum(PROFILE_CATEGORY_VALUES).optional(),
      },
    },
    async (args) => {
      try {
        const scoped = resolveScopedLearningGroups(
          coerceGroupIds(args.group_ids),
          args.include_global,
        );
        if ('error' in scoped) return scoped.error;
        const groupIds = scoped.groups;
        const traits = await svc.driver.listUserProfileTraits(groupIds, args.category ?? null);
        const formatted = traits.map(formatProfileTraitResult);
        const byCategory: Record<string, ReturnType<typeof formatProfileTraitResult>[]> = {};
        for (const item of formatted) {
          (byCategory[item.category] ??= []).push(item);
        }
        return jsonTextResult({
          message:
            formatted.length > 0
              ? `Retrieved ${formatted.length} user profile trait(s)`
              : 'No user profile traits recorded yet',
          group_ids: groupIds,
          traits: formatted,
          by_category: byCategory,
          ...(formatted.length === 0
            ? {
                nudge:
                  'User profile is empty. Capture enduring user preferences, rules, and environment traits via upsert_user_profile.',
              }
            : {}),
        });
      } catch (err) {
        return jsonTextResult(
          {
            error: `Error reading user profile: ${err instanceof Error ? err.message : String(err)}`,
          },
          true,
        );
      }
    },
  );

  // 19. upsert_user_profile
  server.registerTool(
    'upsert_user_profile',
    {
      description:
        'Create, reinforce, update, or remove structured user profile traits (never store secrets, passwords, or API keys). Defaults to global group `main` unless a project group_id is specified.',
      inputSchema: {
        group_id: z
          .string()
          .max(128)
          .optional()
          .default(GLOBAL_LEARNING_GROUP)
          .describe('Target partition (`main` for global preferences or a project group_id)'),
        traits: z
          .array(
            z.object({
              category: z.enum(PROFILE_CATEGORY_VALUES),
              trait_key: z.string().min(1).max(128),
              trait_value: z.string().optional().default(''),
              confidence: z.number().int().min(1).max(100).optional().default(85),
              source_note: z.string().max(191).optional().default(''),
              delete: z.boolean().optional().default(false),
            }),
          )
          .min(1)
          .max(30),
      },
    },
    async (args) => {
      try {
        const writeDenied = checkWriteAllowed('upsert_user_profile');
        if (writeDenied) return writeDenied;
        if (args.traits.some((t) => t.delete)) {
          const delDenied = checkDestructiveAllowed('upsert_user_profile(delete)');
          if (delDenied) return delDenied;
        }
        const groupId = args.group_id?.trim() || GLOBAL_LEARNING_GROUP;
        const groupDenied = checkGroupWrite(groupId);
        if (groupDenied) return groupDenied;
        const upserted: ReturnType<typeof formatProfileTraitResult>[] = [];
        const deleted: string[] = [];

        for (const item of args.traits) {
          if (item.delete) {
            const ok = await svc.driver.deleteUserProfileTrait({
              group_id: groupId,
              category: item.category as ProfileCategory,
              trait_key: item.trait_key,
            });
            if (ok) deleted.push(`${item.category}:${item.trait_key}`);
            continue;
          }
          if (!item.trait_value.trim()) {
            return jsonTextResult(
              { error: `trait_value is required when upserting '${item.trait_key}'` },
              true,
            );
          }
          const { trait } = await svc.driver.upsertUserProfileTrait({
            group_id: groupId,
            category: item.category as ProfileCategory,
            trait_key: item.trait_key,
            trait_value: item.trait_value,
            confidence: item.confidence,
            source_note: item.source_note,
          });
          upserted.push(formatProfileTraitResult(trait));
        }

        return jsonTextResult({
          message: `Updated ${upserted.length} trait(s)${deleted.length > 0 ? ` and deleted ${deleted.length}` : ''} in group '${groupId}'`,
          traits: upserted,
          ...(deleted.length > 0 ? { deleted } : {}),
        });
      } catch (err) {
        return jsonTextResult(
          {
            error: `Error updating user profile: ${err instanceof Error ? err.message : String(err)}`,
          },
          true,
        );
      }
    },
  );

  // 20. save_session_digest
  server.registerTool(
    'save_session_digest',
    {
      description:
        'Archive a concise session digest (summary, key decisions, transcript excerpt, skills used) for cross-session fulltext recall, and receive learning-loop nudges for skills/profile maintenance.',
      inputSchema: {
        title: z.string().min(1).max(191).describe('Short session title'),
        summary: z.string().min(1).describe('Concise outcome, root cause, and verification summary'),
        session_id: z
          .string()
          .max(128)
          .optional()
          .describe('Stable conversation/session ID for idempotent updates'),
        group_id: z.string().max(128).optional(),
        transcript_excerpt: z
          .string()
          .optional()
          .default('')
          .describe('Optional non-secret key commands, errors, or excerpts for fulltext search'),
        key_decisions: z.array(z.string()).optional().default([]),
        skills_used: z.array(z.string()).optional().default([]),
      },
    },
    async (args) => {
      try {
        const writeDenied = checkWriteAllowed('save_session_digest');
        if (writeDenied) return writeDenied;
        const groupId = args.group_id?.trim() || svc.defaultGroupId || GLOBAL_LEARNING_GROUP;
        const groupDenied = checkGroupWrite(groupId);
        if (groupDenied) return groupDenied;
        const sessionId =
          args.session_id?.trim() || `sess-${new Date().toISOString().replace(/[:.]/g, '-')}`;
        const { session, created } = await svc.driver.saveSessionDigest({
          group_id: groupId,
          session_id: sessionId,
          title: args.title,
          summary: args.summary,
          transcript_excerpt: args.transcript_excerpt,
          key_decisions: args.key_decisions,
          skills_used: args.skills_used,
        });

        const scopeRes = resolveScopedLearningGroups([groupId], true);
        const scopeGroups = 'error' in scopeRes ? [groupId] : scopeRes.groups;
        const [stats, profileTraits] = await Promise.all([
          svc.driver.getLearningStats(scopeGroups),
          svc.driver.listUserProfileTraits(scopeGroups, null),
        ]);
        const nudges = buildSessionNudges({
          groupId,
          skillsUsed: session.skills_used,
          keyDecisions: session.key_decisions,
          stats,
          profileTraits,
        });

        return jsonTextResult({
          message: created
            ? `Session digest '${session.title}' saved in group '${groupId}'`
            : `Session digest '${session.title}' updated in group '${groupId}'`,
          created,
          session: formatSessionDigestResult(session),
          ...(nudges.length > 0 ? { nudges } : {}),
        });
      } catch (err) {
        return jsonTextResult(
          {
            error: `Error saving session digest: ${err instanceof Error ? err.message : String(err)}`,
          },
          true,
        );
      }
    },
  );

  // 21. search_sessions
  server.registerTool(
    'search_sessions',
    {
      description:
        'Fulltext search across past session digests (and optionally episodic graph records) for fast cross-session recall.',
      inputSchema: {
        query: z.string().min(1).describe('Search query (English or CJK keywords)'),
        group_ids: z.union([z.string(), z.array(z.string())]).optional(),
        include_global: z.boolean().optional().default(true),
        include_episodes: z
          .boolean()
          .optional()
          .default(true)
          .describe('Also search episodic_nodes fulltext alongside session_digests'),
        limit: z.number().int().min(1).max(50).optional().default(10),
      },
    },
    async (args) => {
      try {
        const scoped = resolveScopedLearningGroups(
          coerceGroupIds(args.group_ids),
          args.include_global,
        );
        if ('error' in scoped) return scoped.error;
        const groupIds = scoped.groups;
        const [sessionHits, episodes] = await Promise.all([
          svc.driver.searchSessionDigests(args.query, groupIds, args.limit),
          args.include_episodes
            ? svc.driver.episodeFulltextSearch(args.query, {}, groupIds, Math.min(args.limit, 10))
            : Promise.resolve([]),
        ]);

        return jsonTextResult({
          message:
            sessionHits.length > 0 || episodes.length > 0
              ? `Found ${sessionHits.length} session digest(s) and ${episodes.length} episode(s)`
              : 'No matching past sessions found',
          group_ids: groupIds,
          sessions: sessionHits.map((h) => formatSessionDigestResult(h.session, h.score)),
          ...(args.include_episodes
            ? { episodes: episodes.map(formatEpisodeResult) }
            : {}),
        });
      } catch (err) {
        return jsonTextResult(
          { error: `Error searching sessions: ${err instanceof Error ? err.message : String(err)}` },
          true,
        );
      }
    },
  );

  // -------------------------------------------------------------------------
  // Engineering Compounding tools (22–24): Pitfalls, Design Blueprints & Guardrails
  // -------------------------------------------------------------------------

  // 22. record_pitfall
  server.registerTool(
    'record_pitfall',
    {
      description:
        'Record or reinforce a structured correction / engineering pitfall (symptom, root cause, forbidden anti-pattern, correct pattern, verify command). Repeated recordings on the same (group_id, slug) increment hit_count to elevate recurrence warnings.',
      inputSchema: {
        slug: z.string().min(1).max(128).describe('Stable kebab-case pitfall ID within group_id'),
        title: z.string().min(1).max(191).describe('Short pitfall or correction title'),
        severity: z
          .enum(['critical', 'high', 'medium'])
          .optional()
          .default('high')
          .describe('Severity level prioritizing pre-flight recall'),
        symptom: z.string().min(1).describe('Observed failure symptom, error, or user correction trigger'),
        root_cause: z.string().min(1).describe('Verified technical or workflow root cause'),
        anti_pattern: z.string().min(1).describe('Forbidden approach — explicitly what NOT to do'),
        correct_pattern: z.string().min(1).describe('Verified correct fix or canonical pattern'),
        verify_command: z
          .string()
          .max(191)
          .optional()
          .default('')
          .describe('Optional command or check proving the fix holds'),
        group_id: z
          .string()
          .max(128)
          .optional()
          .describe('Partition ID (`main` for global pitfalls, or project group_id)'),
        tags: z.array(z.string()).optional().describe('Classification tags'),
        status: z.enum(['active', 'resolved']).optional().default('active'),
      },
    },
    async (args) => {
      try {
        const writeDenied = checkWriteAllowed('record_pitfall');
        if (writeDenied) return writeDenied;
        const groupId = args.group_id?.trim() || svc.defaultGroupId || GLOBAL_LEARNING_GROUP;
        const groupDenied = checkGroupWrite(groupId);
        if (groupDenied) return groupDenied;
        let embedding: number[] | null | undefined = undefined;
        if (svc.engine.embedder) {
          const doc = buildPitfallSearchDocument({
            slug: args.slug,
            title: args.title,
            symptom: args.symptom,
            root_cause: args.root_cause,
            anti_pattern: args.anti_pattern,
            correct_pattern: args.correct_pattern,
            tags: args.tags ?? [],
          });
          embedding = await svc.engine.embedder.create(doc).catch(() => null);
        }
        const { pitfall, created } = await svc.driver.upsertPitfall({
          group_id: groupId,
          slug: args.slug,
          title: args.title,
          severity: args.severity as PitfallSeverity,
          symptom: args.symptom,
          root_cause: args.root_cause,
          anti_pattern: args.anti_pattern,
          correct_pattern: args.correct_pattern,
          verify_command: args.verify_command,
          tags: args.tags,
          status: args.status as PitfallStatus,
          embedding,
        });
        return jsonTextResult({
          message: created
            ? `Pitfall '${pitfall.slug}' [${pitfall.severity}] recorded in group '${pitfall.group_id}'`
            : `Pitfall '${pitfall.slug}' reinforced (hit_count=${pitfall.hit_count}) in group '${pitfall.group_id}'`,
          created,
          pitfall: formatPitfallResult(pitfall),
        });
      } catch (err) {
        return jsonTextResult(
          { error: `Error recording pitfall: ${err instanceof Error ? err.message : String(err)}` },
          true,
        );
      }
    },
  );

  // 23. record_design_blueprint
  server.registerTool(
    'record_design_blueprint',
    {
      description:
        'Create or evolve an architecture / design blueprint (ADR) with context, options compared, final decision, and non-negotiable guardrails. Supports superseding older designs cleanly.',
      inputSchema: {
        slug: z.string().min(1).max(128).describe('Stable kebab-case blueprint/ADR ID within group_id'),
        title: z.string().min(1).max(191).describe('Architecture or design decision title'),
        context: z.string().min(1).describe('Problem context, requirements, and constraints'),
        options_considered: z
          .string()
          .optional()
          .default('')
          .describe('Candidate options evaluated and their tradeoffs'),
        decision: z.string().min(1).describe('Chosen architecture/design and rationale'),
        guardrails: z
          .string()
          .optional()
          .default('')
          .describe('Hard invariants, API/schema boundaries, and rules future sessions must not violate'),
        group_id: z
          .string()
          .max(128)
          .optional()
          .describe('Partition ID (`main` for global standards, or project group_id)'),
        tags: z.array(z.string()).optional().describe('Classification tags'),
        status: z.enum(['active', 'superseded', 'draft']).optional().default('active'),
        superseded_by: z
          .string()
          .max(128)
          .optional()
          .default('')
          .describe('Optional slug of the newer blueprint replacing this one'),
      },
    },
    async (args) => {
      try {
        const writeDenied = checkWriteAllowed('record_design_blueprint');
        if (writeDenied) return writeDenied;
        const groupId = args.group_id?.trim() || svc.defaultGroupId || GLOBAL_LEARNING_GROUP;
        const groupDenied = checkGroupWrite(groupId);
        if (groupDenied) return groupDenied;
        let embedding: number[] | null | undefined = undefined;
        if (svc.engine.embedder) {
          const doc = buildBlueprintSearchDocument({
            slug: args.slug,
            title: args.title,
            context: args.context,
            options_considered: args.options_considered,
            decision: args.decision,
            guardrails: args.guardrails,
            tags: args.tags ?? [],
          });
          embedding = await svc.engine.embedder.create(doc).catch(() => null);
        }
        const { blueprint, created } = await svc.driver.upsertDesignBlueprint({
          group_id: groupId,
          slug: args.slug,
          title: args.title,
          context: args.context,
          options_considered: args.options_considered,
          decision: args.decision,
          guardrails: args.guardrails,
          tags: args.tags,
          status: args.status as BlueprintStatus,
          superseded_by: args.superseded_by,
          embedding,
        });
        return jsonTextResult({
          message: created
            ? `Design blueprint '${blueprint.slug}' (v${blueprint.version}) created in group '${blueprint.group_id}'`
            : `Design blueprint '${blueprint.slug}' updated to v${blueprint.version} (${blueprint.status}) in group '${blueprint.group_id}'`,
          created,
          blueprint: formatBlueprintResult(blueprint),
        });
      } catch (err) {
        return jsonTextResult(
          {
            error: `Error recording design blueprint: ${err instanceof Error ? err.message : String(err)}`,
          },
          true,
        );
      }
    },
  );

  // 24. recall_guardrails
  server.registerTool(
    'recall_guardrails',
    {
      description:
        'Pre-flight engineering guardrails recall: in ONE call, retrieve matching pitfalls/anti-patterns, active architecture design blueprints, reusable skills, and user profile constraints for a planned task (automatically merges project group_ids with global `main`).',
      inputSchema: {
        task: z
          .string()
          .optional()
          .default('')
          .describe('Planned task, bug description, or design proposal to check against guardrails'),
        group_ids: z.union([z.string(), z.array(z.string())]).optional(),
        tags: z
          .array(z.string())
          .optional()
          .describe('Optional domain/topic tags to filter recalled pitfalls, blueprints, and skills'),
        include_global: z.boolean().optional().default(true),
        limit: z.number().int().min(1).max(20).optional().default(6),
      },
    },
    async (args) => {
      try {
        const scoped = resolveScopedLearningGroups(
          coerceGroupIds(args.group_ids),
          args.include_global,
        );
        if ('error' in scoped) return scoped.error;
        const groupIds = scoped.groups;
        const taskQuery = args.task.trim();
        let queryVector: number[] | null = null;
        if (taskQuery && svc.engine.embedder) {
          queryVector = await svc.engine.embedder.create(taskQuery).catch(() => null);
        }

        const [pitfallHits, blueprintHits, skillPage, profileTraits] = await Promise.all([
          svc.driver.searchPitfalls(taskQuery, {
            groupIds,
            tags: args.tags ?? null,
            queryVector,
            includeResolved: false,
            limit: args.limit,
          }),
          svc.driver.searchDesignBlueprints(taskQuery, {
            groupIds,
            tags: args.tags ?? null,
            queryVector,
            includeSuperseded: false,
            limit: args.limit,
          }),
          svc.driver.searchSkillsPaged(taskQuery, {
            groupIds,
            tags: args.tags ?? null,
            queryVector,
            includeDeprecated: false,
            limit: args.limit,
            offset: 0,
          }),
          svc.driver.listUserProfileTraits(groupIds, null),
        ]);

        const skillHits = skillPage.hits;
        const hasMoreSkills = skillHits.length < skillPage.total;
        const warnings = buildGuardrailWarnings(
          pitfallHits.map((h) => h.pitfall),
          blueprintHits.map((h) => h.blueprint),
        );
        const nudges: string[] = [];
        if (hasMoreSkills) {
          nudges.push(
            `Showing top ${skillHits.length} of ${skillPage.total} matching skills; call search_skills(query=..., offset=${skillHits.length}) to browse more.`,
          );
        }

        return jsonTextResult({
          message: `Recalled ${pitfallHits.length} pitfall(s), ${blueprintHits.length} blueprint(s), ${skillHits.length}/${skillPage.total} skill(s), and ${profileTraits.length} profile trait(s)`,
          group_ids: groupIds,
          warnings,
          total_skills: skillPage.total,
          has_more_skills: hasMoreSkills,
          ...(nudges.length > 0 ? { nudges } : {}),
          pitfalls: pitfallHits.map((h) => formatPitfallResult(h.pitfall, h.score)),
          blueprints: blueprintHits.map((h) => formatBlueprintResult(h.blueprint, h.score)),
          skills: skillHits.map((h) =>
            formatSkillResult(h.skill, { includeContent: false, score: h.score }),
          ),
          profile_traits: profileTraits.map(formatProfileTraitResult),
        });
      } catch (err) {
        return jsonTextResult(
          { error: `Error recalling guardrails: ${err instanceof Error ? err.message : String(err)}` },
          true,
        );
      }
    },
  );

  // 25. get_ingestion_job
  server.registerTool(
    'get_ingestion_job',
    {
      description:
        'Check the execution status, errors, and extracted entity/edge/community result of an async add_memory or build_communities job by job_id.',
      inputSchema: {
        job_id: z.string().min(1).max(128).describe('The job_id returned by add_memory or build_communities'),
      },
    },
    async (args) => {
      try {
        const job = await svc.driver.getIngestionJob(args.job_id);
        if (!job) {
          return jsonTextResult({ error: `Ingestion job '${args.job_id}' not found` }, true);
        }
        const jobGroups = job.group_id
          .split(',')
          .map((g) => g.trim())
          .filter(Boolean);
        if (jobGroups.length === 0 || jobGroups.some((g) => !isGroupAllowed(g, svc.auth))) {
          return jsonTextResult({ error: `Ingestion job '${args.job_id}' not found` }, true);
        }

        let liveQueueState: unknown = null;
        if (
          (job.status === 'queued' || job.status === 'running') &&
          job.job_type === 'episode' &&
          svc.env.GROUP_QUEUE_DO
        ) {
          try {
            const stub = svc.env.GROUP_QUEUE_DO.get(svc.env.GROUP_QUEUE_DO.idFromName(job.group_id));
            const res = await stub.fetch('https://group-queue.internal/state');
            if (res.ok) {
              liveQueueState = await res.json();
            }
          } catch {
            // Optional live queue inspection must not fail job status lookup
          }
        }

        const rawPayload = job.payload ?? {};
        const rawContent = typeof rawPayload.content === 'string' ? rawPayload.content : '';
        const { content: _omitContent, ...restPayload } = rawPayload;
        const preview =
          typeof rawPayload.content_preview === 'string'
            ? rawPayload.content_preview
            : rawContent.slice(0, 200);

        return jsonTextResult({
          job_id: job.job_id,
          group_id: job.group_id,
          job_type: job.job_type,
          status: job.status,
          workflow_instance_id: job.workflow_instance_id,
          can_retry: job.job_type === 'episode' && rawContent.trim().length > 0,
          payload: {
            ...restPayload,
            ...(preview ? { content_preview: preview } : {}),
          },
          result: job.result,
          error_message: job.error_message ? redactErrorSecrets(job.error_message) : null,
          created_at: job.created_at.toISOString(),
          started_at: job.started_at ? job.started_at.toISOString() : null,
          completed_at: job.completed_at ? job.completed_at.toISOString() : null,
          queue_state: liveQueueState,
        });
      } catch (err) {
        return jsonTextResult(
          { error: `Error fetching ingestion job: ${err instanceof Error ? err.message : String(err)}` },
          true,
        );
      }
    },
  );

  // 26. delete_learning_record
  server.registerTool(
    'delete_learning_record',
    {
      description:
        'Clean up an accidental, test, or stale learning record (skill, pitfall, blueprint, or session_digest) by uuid or (group_id + slug_or_session_id).',
      inputSchema: {
        kind: z
          .enum(['skill', 'pitfall', 'blueprint', 'session_digest'])
          .describe('Kind of learning record to delete'),
        uuid: z.string().min(1).max(128).optional().describe('Exact record UUID'),
        group_id: z.string().min(1).max(128).optional().describe('Partition group_id when resolving by slug/session_id'),
        slug_or_session_id: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe('Slug (for skill/pitfall/blueprint) or session_id (for session_digest)'),
      },
    },
    async (args) => {
      try {
        const denied = checkDestructiveAllowed('delete_learning_record');
        if (denied) return denied;
        const inputUuid = args.uuid?.trim() || '';
        const explicitGroup = args.group_id?.trim() || '';
        const identifier = args.slug_or_session_id?.trim() || '';

        if (!inputUuid && !identifier) {
          return jsonTextResult(
            { error: 'Either uuid or slug_or_session_id must be provided' },
            true,
          );
        }
        if (explicitGroup) {
          const groupDenied = checkGroupWrite(explicitGroup);
          if (groupDenied) return groupDenied;
        }

        let resolved: { uuid: string; group_id: string } | null = null;
        if (!inputUuid && !explicitGroup && svc.auth?.allowedGroups && svc.auth.allowedGroups.length > 0) {
          const scopedHits: Array<{ uuid: string; group_id: string }> = [];
          for (const allowedGroup of svc.auth.allowedGroups) {
            const hit = await svc.driver.resolveLearningRecordUuid(args.kind, {
              uuid: null,
              groupId: allowedGroup,
              identifier: identifier || null,
            });
            if (hit) scopedHits.push(hit);
          }
          if (scopedHits.length > 1) {
            return jsonTextResult(
              {
                error: `Multiple ${args.kind} records share identifier '${identifier}' across your permitted groups; provide group_id to disambiguate`,
              },
              true,
            );
          }
          resolved = scopedHits[0] ?? null;
        } else {
          resolved = await svc.driver.resolveLearningRecordUuid(args.kind, {
            uuid: inputUuid || null,
            groupId: explicitGroup || (inputUuid ? null : svc.defaultGroupId),
            identifier: identifier || null,
          });
        }

        if (!resolved || !isGroupAllowed(resolved.group_id, svc.auth)) {
          return jsonTextResult(
            { error: `No matching ${args.kind} found for identifier '${identifier || inputUuid}'` },
            true,
          );
        }

        const targetUuid = resolved.uuid;
        let deleted = false;
        if (args.kind === 'skill') {
          deleted = await svc.driver.deleteSkill(targetUuid);
        } else if (args.kind === 'pitfall') {
          deleted = await svc.driver.deletePitfall(targetUuid);
        } else if (args.kind === 'blueprint') {
          deleted = await svc.driver.deleteDesignBlueprint(targetUuid);
        } else {
          deleted = await svc.driver.deleteSessionDigest(targetUuid);
        }

        if (!deleted) {
          return jsonTextResult(
            { error: `Failed to delete ${args.kind} '${targetUuid}' (not found)` },
            true,
          );
        }

        return jsonTextResult({
          message: `Deleted ${args.kind} record '${targetUuid}' in group '${resolved.group_id}'`,
          kind: args.kind,
          group_id: resolved.group_id,
          uuid: targetUuid,
          deleted: true,
        });
      } catch (err) {
        return jsonTextResult(
          { error: `Error deleting learning record: ${err instanceof Error ? err.message : String(err)}` },
          true,
        );
      }
    },
  );

  // -------------------------------------------------------------------------
  // SophNet Vision Image Generation & Cloudflare R2 Storage Tools (27 - 29)
  // -------------------------------------------------------------------------

  const formatImageOutcomeResponse = async (
    outcome: Awaited<ReturnType<typeof generateImageToR2>>,
  ) => {
    const firstInline = outcome.images.find((img) => Boolean(img.inline_base64));
    const cleanPayload = {
      ...outcome,
      images: outcome.images.map(({ inline_base64: _omitted, ...rest }) => rest),
    };
    const content: Array<
      | { type: 'text'; text: string }
      | { type: 'image'; data: string; mimeType: string }
    > = (await jsonTextResult(cleanPayload)).content;
    if (firstInline?.inline_base64) {
      content.push({
        type: 'image' as const,
        data: firstInline.inline_base64,
        mimeType: firstInline.content_type,
      });
    }
    return {
      isError: false,
      content,
    };
  };

  // 27. generate_image
  server.registerTool(
    'generate_image',
    {
      description:
        'Generate image(s) via SophNet Vision API and archive into Cloudflare R2 with permanent Worker direct URLs. Supports TWO explicit modes: (1) text_to_image (T2I: prompt only, e.g. Qwen-Image-Plus, Qwen-Image, Z-Image-Turbo, Wan2.6-T2I, doubao-seedream-5-0-260128, qwen-image-2.0-pro) and (2) image_to_image (I2I: 1-3 reference_images + prompt, auto-switching to Qwen-Image-Edit-2509 if default model is T2I-only, or using doubao-seedream-*/qwen-image-2.0-pro/wan2.7-image-pro). Workers Free 10ms CPU protection: async models default to wait=false (submit returns task_id immediately in <1ms CPU; call check_image_task in separate requests to poll and archive 1 image per call).',
      inputSchema: {
        prompt: z
          .string()
          .trim()
          .min(1)
          .max(4000)
          .describe('Positive text prompt describing the image to generate or how to edit the reference image(s)'),
        mode: z
          .enum(['auto', 'text_to_image', 'image_to_image'])
          .optional()
          .default('auto')
          .describe(
            'Generation mode: auto (image_to_image when reference_images provided, else text_to_image), text_to_image (text prompt only), or image_to_image (1-3 reference_images + prompt)',
          ),
        model: z
          .string()
          .trim()
          .max(128)
          .optional()
          .describe(
            'SophNet image model name (defaults to configured IMAGE_MODEL, auto-switching to Qwen-Image-Edit-2509 for image_to_image if default is T2I-only; e.g. Qwen-Image-Plus, Qwen-Image-Edit-2509, Z-Image-Turbo, Wan2.6-T2I, doubao-seedream-5-0-260128, qwen-image-2.0-pro, wan2.7-image-pro)',
          ),
        negative_prompt: z
          .string()
          .trim()
          .max(2000)
          .optional()
          .describe('Optional negative prompt describing unwanted visual elements'),
        reference_images: z
          .array(z.string().min(1).max(MAX_REFERENCE_DATA_URI_CHARS))
          .max(3)
          .optional()
          .describe(
            'Optional 1-3 reference images for image_to_image mode. Prefer HTTPS URLs (such as R2 /media/r2/* links uploaded via POST /api/images/reference) to stay under Workers Free 10ms CPU; inline base64 data URIs are strictly capped at 700 KB chars (1 MB combined).',
          ),
        size: z
          .string()
          .trim()
          .max(32)
          .optional()
          .describe(
            'Target image size (e.g. "1024*1024", "1328*1328", "1664*928", "1280*1280", or "2K" for doubao-seedream)',
          ),
        n: z
          .number()
          .int()
          .min(1)
          .max(4)
          .optional()
          .describe(
            'Number of images to generate (1-4 for async models, archived 1 per check_image_task call to stay within Workers Free 10ms CPU; sync models clamp to 1 per call)',
          ),
        seed: z
          .number()
          .int()
          .min(0)
          .max(2_147_483_647)
          .optional()
          .describe('Optional integer seed for reproducible generation'),
        prompt_extend: z
          .boolean()
          .optional()
          .describe('Enable SophNet intelligent prompt rewriting (default true for Qwen-Image series)'),
        watermark: z
          .boolean()
          .optional()
          .default(false)
          .describe('Whether to add a corner watermark (default false)'),
        save_to_jpeg: z
          .boolean()
          .optional()
          .describe('Request JPEG output for aggregated async models (default false)'),
        output_format: z
          .enum(['png', 'jpeg', 'webp'])
          .optional()
          .describe('Output format for Volces Seedream 5.0 (automatically omitted for 4.5/4.0)'),
        api_mode: z
          .enum(['auto', 'async_task', 'volces_sync', 'bailian_sync'])
          .optional()
          .default('auto')
          .describe(
            'Endpoint mode: auto (route by model name), async_task (/imagegenerator/task), volces_sync (/imagegenerator), or bailian_sync (/image-edit)',
          ),
        group_id: z
          .string()
          .trim()
          .regex(
            CANONICAL_R2_GROUP_RE,
            'group_id may only contain lowercase letters, digits, underscores, and hyphens (1-64 chars)',
          )
          .optional()
          .describe('Namespace partition used to organize the R2 key path (defaults to configured group_id)'),
        wait: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            'Workers Free 10ms CPU safe default is false: submit async task and return task_id immediately for check_image_task. Setting true performs at most 2 short inline polls (~5s) before handing off to check_image_task.',
          ),
        include_image_content: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            'Include an inline MCP base64 image block for the first archived image when <= 512 KiB (default false to save CPU and context tokens)',
          ),
      },
    },
    async (args) => {
      const denied = checkWriteAllowed('generate_image');
      if (denied) return denied;
      const targetGroup =
        args.group_id?.trim() ||
        (svc.auth?.allowedGroups?.length === 1 ? svc.auth.allowedGroups[0]! : svc.defaultGroupId);
      const groupDenied = checkGroupWrite(targetGroup);
      if (groupDenied) return groupDenied;

      try {
        const outcome = await generateImageToR2(
          {
            prompt: args.prompt,
            mode: args.mode,
            model: args.model,
            negative_prompt: args.negative_prompt,
            reference_images: args.reference_images,
            size: args.size,
            n: args.n,
            seed: args.seed,
            prompt_extend: args.prompt_extend,
            watermark: args.watermark,
            save_to_jpeg: args.save_to_jpeg,
            output_format: args.output_format,
            api_mode: args.api_mode,
            group_id: targetGroup,
            wait: args.wait,
            include_image_content: args.include_image_content,
          },
          {
            env: svc.env,
            requestOrigin: options?.requestOrigin,
            fetchImpl: svc.imageFetch,
            sleepImpl: svc.imageSleep,
            allowInsecureDownloadUrl: svc.allowInsecureImageUrl,
          },
        );
        return formatImageOutcomeResponse(outcome);
      } catch (err) {
        return jsonTextResult(
          { error: `Error generating image: ${sanitizeSecretError(err, svc.env.IMAGE_API_KEY)}` },
          true,
        );
      }
    },
  );

  // 28. check_image_task
  server.registerTool(
    'check_image_task',
    {
      description:
        'Check an async SophNet image task_id and stream at most 1 unarchived image into Cloudflare R2 per call (Workers Free 10ms CPU stepped archiving). For multi-image tasks (n=2..4), repeat until status is "succeeded" (remaining_count === 0).',
      inputSchema: {
        task_id: z
          .string()
          .trim()
          .min(1)
          .max(128)
          .describe('SophNet async image task ID returned by generate_image'),
        group_id: z
          .string()
          .trim()
          .regex(
            CANONICAL_R2_GROUP_RE,
            'group_id may only contain lowercase letters, digits, underscores, and hyphens (1-64 chars)',
          )
          .optional()
          .describe('Namespace partition for R2 archiving (defaults to configured group_id)'),
        model: z
          .string()
          .trim()
          .max(128)
          .optional()
          .describe('Optional model name to record in R2 custom metadata'),
        prompt: z
          .string()
          .trim()
          .max(4000)
          .optional()
          .describe('Optional original prompt to record in R2 custom metadata'),
        size: z
          .string()
          .trim()
          .max(32)
          .optional()
          .describe('Optional image size metadata to record in R2 custom metadata'),
        generation_mode: z
          .enum(['text_to_image', 'image_to_image'])
          .optional()
          .describe('Optional generation mode metadata to record in R2'),
        include_image_content: z
          .boolean()
          .optional()
          .default(false)
          .describe('Include inline MCP base64 image block for the first archived image when <= 512 KiB'),
      },
    },
    async (args) => {
      const denied = checkWriteAllowed('check_image_task');
      if (denied) return denied;
      const targetGroup =
        args.group_id?.trim() ||
        (svc.auth?.allowedGroups?.length === 1 ? svc.auth.allowedGroups[0]! : svc.defaultGroupId);
      const groupDenied = checkGroupWrite(targetGroup);
      if (groupDenied) return groupDenied;

      try {
        const outcome = await checkSophNetImageTask(
          {
            task_id: args.task_id,
            group_id: targetGroup,
            model: args.model,
            prompt: args.prompt,
            size: args.size,
            generation_mode: args.generation_mode,
            include_image_content: args.include_image_content,
          },
          {
            env: svc.env,
            requestOrigin: options?.requestOrigin,
            fetchImpl: svc.imageFetch,
            sleepImpl: svc.imageSleep,
            allowInsecureDownloadUrl: svc.allowInsecureImageUrl,
          },
        );
        return formatImageOutcomeResponse(outcome);
      } catch (err) {
        return jsonTextResult(
          { error: `Error checking image task: ${sanitizeSecretError(err, svc.env.IMAGE_API_KEY)}` },
          true,
        );
      }
    },
  );

  // 29. list_generated_images
  server.registerTool(
    'list_generated_images',
    {
      description:
        'List generated images stored in Cloudflare R2, returning durable URLs, R2 object keys, models, prompts, sizes, and timestamps.',
      inputSchema: {
        group_id: z
          .string()
          .trim()
          .regex(
            CANONICAL_R2_GROUP_RE,
            'group_id may only contain lowercase letters, digits, underscores, and hyphens (1-64 chars)',
          )
          .optional()
          .describe('Optional partition filter (omit to list across all allowed partitions)'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .default(20)
          .describe('Maximum number of images to return (1-100, default 20)'),
        cursor: z
          .string()
          .max(512)
          .optional()
          .describe('Pagination cursor returned from a previous list_generated_images call'),
      },
    },
    async (args) => {
      const requestedGroup = args.group_id?.trim() || null;
      if (requestedGroup) {
        const scoped = resolveScopedGraphGroups([requestedGroup], null);
        if ('error' in scoped) return scoped.error;
      }

      try {
        const result = await listGeneratedImagesInR2({
          groupId: requestedGroup,
          allowedGroups: svc.auth?.allowedGroups ?? null,
          limit: args.limit,
          cursor: args.cursor,
          options: {
            env: svc.env,
            requestOrigin: options?.requestOrigin,
          },
        });
        return jsonTextResult({
          message: `Found ${result.images.length} generated image(s) in R2`,
          count: result.images.length,
          truncated: result.truncated,
          cursor: result.cursor,
          images: result.images,
        });
      } catch (err) {
        return jsonTextResult(
          { error: `Error listing generated images: ${sanitizeSecretError(err, svc.env.IMAGE_API_KEY)}` },
          true,
        );
      }
    },
  );

  // -------------------------------------------------------------------------
  // Native MCP Workflow Prompts (Compound Pitfall Review & Architecture Blueprint)
  // -------------------------------------------------------------------------

  server.registerPrompt(
    'compound_pitfall_review',
    {
      title: 'Compound Engineering: 5-Part Pitfall & Correction Review',
      description:
        'Structured post-mortem workflow after a user correction or multi-step bug fix to capture root cause, anti-pattern, and verification into cloud memory.',
      argsSchema: {
        topic: z.string().describe('Short description of the bug, failure, or user correction'),
        group_id: z
          .string()
          .optional()
          .describe('Target project group_id (or `main` for cross-project lessons)'),
      },
    },
    async ({ topic, group_id }) => {
      const targetGroup = group_id?.trim() || svc.defaultGroupId || GLOBAL_LEARNING_GROUP;
      return {
        description: 'Distill a verified pitfall or user correction into permanent cloud guardrails.',
        messages: [
          {
            role: 'user' as const,
            content: {
              type: 'text' as const,
              text: [
                `Run a 5-part Compound Engineering Pitfall Review for: "${topic}" (group_id: "${targetGroup}").`,
                '',
                '1. Symptom: State the exact failure, bad output, or user correction observed.',
                '2. Root Cause: Isolate the real underlying cause (not surface symptom).',
                '3. Forbidden Anti-Pattern: Write one crisp rule stating what must NEVER be done again.',
                '4. Correct Pattern: State the verified minimal canonical solution.',
                '5. Verify Command: Provide the concrete command or check that catches regressions.',
                '',
                `Persist this structured lesson via \`record_pitfall\` (group_id="${targetGroup}", zero secrets/tokens).`,
                'If the user also stated a durable preference or hard constraint, reinforce it via `upsert_user_profile`.',
                'If a reusable multi-step playbook emerged, save or evolve it via `upsert_skill`.',
              ].join('\n'),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    'architecture_blueprint_design',
    {
      title: 'Lightweight Spec-Driven Architecture Blueprint (ADR + Guardrail Check)',
      description:
        'Pre-implementation design framework: recall existing guardrails, compare 2-3 options, lock boundaries/invariants, and persist the chosen blueprint.',
      argsSchema: {
        feature: z.string().describe('Module, architecture change, or technical decision to design'),
        group_id: z
          .string()
          .optional()
          .describe('Target project group_id (or `main` for cross-project standards)'),
      },
    },
    async ({ feature, group_id }) => {
      const targetGroup = group_id?.trim() || svc.defaultGroupId || GLOBAL_LEARNING_GROUP;
      return {
        description: 'Design an architecture blueprint aligned with past pitfalls and active ADRs.',
        messages: [
          {
            role: 'user' as const,
            content: {
              type: 'text' as const,
              text: [
                `Design a lightweight Architecture Blueprint (ADR) for: "${feature}" (group_id: "${targetGroup}").`,
                '',
                `Step 1 — Recall Guardrails: First call \`recall_guardrails\` with task="${feature}" and group_ids=["${targetGroup}"] to check past pitfalls, active blueprints, and user constraints.`,
                'Step 2 — Context & Constraints: Summarize real requirements, performance/security limits, and existing codebase boundaries.',
                'Step 3 — Compare 2–3 Options: Contrast simplest viable approaches with explicit pros, cons, and operational cost.',
                'Step 4 — Decision & Guardrails: Pick the simplest reliable option and list non-negotiable invariants (contracts, schema rules, failure modes).',
                'Step 5 — Consistency Check: Verify the proposal does not violate any recalled pitfall anti-pattern or active blueprint.',
                `Step 6 — Persist Blueprint: Save the approved ADR via \`record_design_blueprint\` (group_id="${targetGroup}", zero secrets). If replacing an older blueprint, mark the old one \`status="superseded"\` with \`superseded_by\`.`,
              ].join('\n'),
            },
          },
        ],
      };
    },
  );

  return server;
}

/**
 * Handles a stateless Streamable HTTP MCP request (`POST` on `/mcp` or `/mcp/`).
 * Per the MCP Streamable HTTP specification, stateless servers that do not maintain
 * persistent server-initiated SSE streams MUST return `405 Method Not Allowed` for
 * `GET` / `DELETE` so clients do not endlessly retry an immediately closed SSE stream.
 */
export async function handleMcpHttpRequest(
  request: Request,
  svc: RequestServiceContext,
): Promise<Response> {
  if (request.method === 'HEAD') {
    return new Response(null, {
      status: 200,
      headers: {
        Allow: 'POST, HEAD',
        'MCP-Protocol-Version': '2025-06-18',
        'Cache-Control': 'no-store',
      },
    });
  }

  if (request.method === 'GET' || request.method === 'DELETE') {
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'Method Not Allowed: stateless MCP server only supports POST requests',
        },
        id: null,
      }),
      {
        status: 405,
        headers: {
          Allow: 'POST',
          'Content-Type': 'application/json',
        },
      },
    );
  }

  let normalizedRequest = request;
  if (request.method === 'POST') {
    const rawAccept = (request.headers.get('accept') ?? '').trim().toLowerCase();
    const hasJson = rawAccept.includes('application/json');
    const hasSse = rawAccept.includes('text/event-stream');
    if (!rawAccept || rawAccept === '*/*' || (hasJson && !hasSse)) {
      const nextHeaders = new Headers(request.headers);
      nextHeaders.set('Accept', 'application/json, text/event-stream');
      normalizedRequest = new Request(request, { headers: nextHeaders });
    }
  }

  let requestOrigin: string | undefined;
  try {
    requestOrigin = new URL(normalizedRequest.url).origin;
  } catch {
    requestOrigin = undefined;
  }

  const server = createGraphitiMcpServer(svc, { requestOrigin });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(normalizedRequest);
  } finally {
    await transport.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}
