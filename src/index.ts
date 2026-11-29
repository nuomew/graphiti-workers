/**
 * Cloudflare Worker entrypoint exporting:
 * - Default HTTP fetch handler (Hono + Streamable HTTP MCP + Static Assets Console)
 * - GroupSerialQueueDO (Durable Object for strict per-group_id FIFO ingestion)
 * - EpisodeIngestionWorkflow (Durable multi-step episode ingestion)
 * - CommunityBuildWorkflow (Durable Label Propagation community builds)
 */

import { createApp } from './app.js';
import type { Env } from './types/env.js';

export {
  CommunityBuildWorkflow,
  EpisodeIngestionWorkflow,
  GroupSerialQueueDO,
} from './runtime/cf-exports.js';

const app = createApp();

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> | Response {
    return app.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
