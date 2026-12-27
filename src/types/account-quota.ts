import { z } from 'zod';

const snapshot = z.object({
  state: z.literal('ready'), utc_date: z.string(), synced_at: z.string(),
  daily_limit_neurons: z.number(), used_neurons: z.number(), remaining_neurons: z.number(),
  remaining_percent: z.number().min(0).max(100),
});

export const quotaSchema = z.discriminatedUnion('state', [
  snapshot,
  z.object({ state: z.literal('failed'), last_success: snapshot.optional() }),
  z.object({ state: z.literal('unconfigured') }),
]);
export type AccountQuota = z.infer<typeof quotaSchema>;
