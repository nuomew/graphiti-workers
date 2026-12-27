import { z } from 'zod';
import type { Env } from '../types/env.js';
import { quotaSchema, type AccountQuota } from '../types/account-quota.js';
import { analyticsCredentials, getCurrentUtcDate, RUNTIME_CONFIG_DO_NAME, WORKERS_AI_DAILY_FREE_NEURONS } from './config-store.js';

const usageResponse = z.object({
  errors: z.array(z.unknown()).max(0).nullish(),
  data: z.object({ viewer: z.object({ accounts: z.array(z.object({
    aiInferenceAdaptiveGroups: z.array(z.object({
      sum: z.object({ totalNeurons: z.number().finite().nonnegative() }),
    })).max(1),
  })).length(1) }) }),
});

type Credentials = z.infer<typeof analyticsCredentials>;

// No model, Worker or request-source filter: the free allowance belongs to the account.
export async function queryAccountQuota(credentials: Credentials): Promise<AccountQuota> {
  const now = new Date();
  const day = getCurrentUtcDate(now);
  try {
    const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3500),
      headers: { Authorization: `Bearer ${credentials.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: `query DailyUsage($account: string!, $start: Time!, $end: Time!) {
          viewer { accounts(filter: { accountTag: $account }) {
            aiInferenceAdaptiveGroups(limit: 1, filter: { datetime_geq: $start, datetime_lt: $end }) {
              sum { totalNeurons }
            }
          } }
        }`,
        variables: { account: credentials.account_id, start: day + 'T00:00:00Z', end: now.toISOString() },
      }),
    });
    if (!response.ok) return { state: 'failed' };
    const { data } = usageResponse.parse(await response.json());
    const synced = new Date();
    if (getCurrentUtcDate(synced) !== day) return { state: 'failed' };
    const used = data.viewer.accounts[0]!.aiInferenceAdaptiveGroups[0]?.sum.totalNeurons ?? 0;
    const limit = WORKERS_AI_DAILY_FREE_NEURONS;
    const remaining = Math.max(0, limit - used);
    return {
      state: 'ready', utc_date: day, synced_at: synced.toISOString(),
      daily_limit_neurons: limit, used_neurons: Math.round(used * 100) / 100,
      remaining_neurons: Math.round(remaining * 100) / 100,
      remaining_percent: Math.round(remaining * 1000 / limit) / 10,
    };
  } catch {
    // Never forward upstream errors, credentials or request details to clients.
    return { state: 'failed' };
  }
}

export function accountCredentials(env: Env): Credentials | undefined {
  const parsed = analyticsCredentials.safeParse({
    account_id: env.CF_ACCOUNT_ID, token: env.CF_ANALYTICS_TOKEN,
  });
  return parsed.success ? parsed.data : undefined;
}

export async function accountQuota(env: Env, mode: 'sync' | 'read'): Promise<AccountQuota> {
  const credentials = accountCredentials(env);
  if (!credentials) return { state: 'unconfigured' };
  if (!env.GROUP_QUEUE_DO) return queryAccountQuota(credentials);
  try {
    const stub = env.GROUP_QUEUE_DO.get(env.GROUP_QUEUE_DO.idFromName(RUNTIME_CONFIG_DO_NAME));
    const response = await stub.fetch('https://runtime-config.internal/account-quota/' + mode, {
      method: 'POST', body: JSON.stringify(credentials), signal: AbortSignal.timeout(5000),
    });
    if (response.ok) return quotaSchema.parse(await response.json());
  } catch {
    // Quota sync cannot turn a successful memory operation into a tool failure.
  }
  return { state: 'failed' };
}

export class AccountQuotaStore {
  private started = 0;
  private completed = new Map<string, number>();

  constructor(private readonly kv: Pick<SyncKvStorage, 'get' | 'put'>) {}

  async load(credentials: Credentials, refresh: boolean): Promise<AccountQuota> {
    const key = 'workers-ai-quota:' + credentials.account_id;
    const cached = this.kv.get<AccountQuota>(key);
    if (!refresh && cached?.state === 'ready' && cached.utc_date === getCurrentUtcDate()) return cached;
    const sequence = ++this.started;
    let quota = await queryAccountQuota(credentials);
    // Concurrent tool completions can resolve out of order.
    if (sequence < (this.completed.get(key) ?? 0)) return this.kv.get<AccountQuota>(key) ?? quota;
    this.completed.set(key, sequence);
    if (quota.state === 'failed') {
      const previous = this.kv.get<AccountQuota>(key);
      const last = previous?.state === 'ready' ? previous : previous?.state === 'failed' ? previous.last_success : undefined;
      if (last?.utc_date === getCurrentUtcDate()) quota = { state: 'failed', last_success: last };
    }
    this.kv.put(key, quota);
    return quota;
  }
}
