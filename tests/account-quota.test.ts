import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { InMemoryMySQL57Driver } from '../src/driver/memory.js';
import { AccountQuotaStore, queryAccountQuota } from '../src/runtime/account-quota.js';
import { GroupSerialQueueDO, EpisodeIngestionWorkflow, CommunityBuildWorkflow } from '../src/runtime/cf-exports.js';
import { InMemoryRuntimeConfigStore } from '../src/runtime/config-store.js';
import type { Env } from '../src/types/env.js';
import { quotaLabel } from '../web/src/api.js';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {}, WorkflowEntrypoint: class {} }));

const credentials = { account_id: crypto.randomUUID().replaceAll('-', ''), token: crypto.randomUUID() };
const admin = crypto.randomUUID();
const usage = (totalNeurons: number) => Response.json({
  data: { viewer: { accounts: [{ aiInferenceAdaptiveGroups: [{ sum: { totalNeurons } }] }] } },
  errors: null,
});

function client(env: Env, bearer: string = admin, configStore = new InMemoryRuntimeConfigStore()) {
  const app = createApp({ driver: new InMemoryMySQL57Driver(), configStore });
  const send = (path: string, method: string, body?: unknown) => app.fetch(new Request('https://console.test' + path, {
    method, headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  }), env);
  return {
    send,
    async tool(name: string, args: Record<string, unknown>) {
      const response = await send('/mcp', 'POST', {
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
      });
      const raw = await response.text();
      expect(raw).not.toContain(credentials.token);
      expect(raw).not.toContain(credentials.account_id);
      const rpc = JSON.parse(raw);
      expect(rpc.result.isError).toBe(false);
      return JSON.parse(rpc.result.content[0].text) as Record<string, unknown>;
    },
  };
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('account-wide Workers AI quota', () => {
  it('queries once per MCP read and write with no browser, no model filter and no memory content', async () => {
    const upstream = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(usage(1620)).mockResolvedValueOnce(usage(1625)).mockResolvedValueOnce(usage(10010));
    vi.stubGlobal('fetch', upstream);
    const data = new Map<string, unknown>();
    const quota = new AccountQuotaStore({
      get: <T>(key: string) => data.get(key) as T | undefined,
      put: (key, value) => { data.set(key, value); },
    });
    const stub = { fetch: (url: string, init: RequestInit) =>
      Reflect.apply(GroupSerialQueueDO.prototype.fetch, { quota }, [new Request(url, init)]) };
    const { tool, send } = client({ API_AUTH_TOKEN: admin, CF_ACCOUNT_ID: credentials.account_id,
      CF_ANALYTICS_TOKEN: credentials.token, GROUP_QUEUE_DO: {
        idFromName: (id: string) => id, get: () => stub,
      } as unknown as DurableObjectNamespace });
    const first = await tool('search_memory_facts', { query: 'private-query' });
    expect(first.workers_ai_quota).toMatchObject({ used_neurons: 1620, remaining_neurons: 8380, remaining_percent: 83.8 });
    const write = await tool('save_session_digest', { session_id: 'test', title: 'Test', summary: 'private-summary' });
    expect(write).toMatchObject({ created: true, workers_ai_quota: { remaining_neurons: 8375 } });
    const last = await tool('get_episodes', {});
    expect(last.workers_ai_quota).toMatchObject({ remaining_percent: 0, remaining_neurons: 0, used_neurons: 10010 });
    expect(await (await send('/api/account-quota', 'GET')).json()).toEqual(last.workers_ai_quota);
    expect(upstream).toHaveBeenCalledTimes(3);
    for (const [url, init] of upstream.mock.calls) {
      expect(url).toBe('https://api.cloudflare.com/client/v4/graphql');
      expect(String(init?.body)).not.toMatch(/private-query|private-summary|modelId|scriptName/);
      expect(String(init?.body)).toContain('totalNeurons');
    }
  });

  it('syncs scoped reads without revealing account usage and denies direct access', async () => {
    const config = new InMemoryRuntimeConfigStore();
    const stored = await config.save({ add_scoped_token: { label: 'Reader', role: 'readonly',
      allowed_groups: ['main'], block_destructive: true } });
    const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(usage(43));
    vi.stubGlobal('fetch', upstream);
    const { tool, send } = client({ API_AUTH_TOKEN: admin, CF_ACCOUNT_ID: credentials.account_id,
      CF_ANALYTICS_TOKEN: credentials.token }, stored.scoped_api_tokens![0]!.token, config);
    expect(await tool('get_episodes', { group_id: 'main' })).not.toHaveProperty('workers_ai_quota');
    expect((await send('/api/account-quota', 'GET')).status).toBe(403);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('refreshes after the last successful workflow step and preserves its result', async () => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(usage(42));
    vi.stubGlobal('fetch', upstream);
    const env = { CF_ACCOUNT_ID: credentials.account_id, CF_ANALYTICS_TOKEN: credentials.token };
    const steps: string[] = [];
    const step = { do: async (name: string, _options: unknown, run?: () => Promise<unknown>) => {
      steps.push(name);
      if (name === 'sync-account-usage') return run!();
      return name === 'build-communities' ? { communities: 3 } : true;
    } };
    const result = await Reflect.apply(CommunityBuildWorkflow.prototype.run, { env }, [{ payload: { jobId: 'job' } }, step]);
    expect(result).toEqual({ jobId: 'job', communities: 3 });
    expect(steps.slice(-2)).toEqual(['mark-community-job-completed', 'sync-account-usage']);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('refreshes at workflow completion without replacing the original job failure', async () => {
    const upstream = vi.fn<typeof fetch>().mockRejectedValue(new Error('analytics unavailable'));
    vi.stubGlobal('fetch', upstream);
    const env = { CF_ACCOUNT_ID: credentials.account_id, CF_ANALYTICS_TOKEN: credentials.token };
    const step = { do: async (name: string, _options: unknown, run?: () => Promise<unknown>) => {
      if (name === 'sync-account-usage') return run!();
      throw new Error('job failed');
    } };
    for (const workflow of [EpisodeIngestionWorkflow, CommunityBuildWorkflow]) {
      await expect(Reflect.apply(workflow.prototype.run, { env }, [{ payload: {} }, step])).rejects.toThrow('job failed');
    }
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('validates once on save, redacts credentials, and isolates GraphQL errors from tool outcomes', async () => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(usage(1))
      .mockImplementation(async () => Response.json({ errors: [{ message: credentials.token }] }));
    vi.stubGlobal('fetch', upstream);
    const { send, tool } = client({ API_AUTH_TOKEN: admin });
    const save = await send('/api/config', 'PUT', { cf_analytics: credentials });
    expect(save.status).toBe(200);
    const text = await save.text();
    expect(text).not.toContain(credentials.token);
    expect(text).not.toContain(credentials.account_id);
    expect(JSON.parse(text).config.cf_analytics_source).toBe('console');
    expect(await tool('get_episodes', {})).toMatchObject({ episodes: [], workers_ai_quota: { state: 'failed' } });
    const invalid = await send('/api/config', 'PUT', { cf_analytics: credentials });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).not.toContain(credentials.token);
    expect((await send('/api/config', 'PUT', { cf_analytics: null })).status).toBe(200);
    expect(await (await send('/api/account-quota', 'GET')).json()).toEqual({ state: 'unconfigured' });
    expect((await client({}).send('/api/account-quota', 'GET')).status).toBe(403);
  });

  it('prevents old completions overwriting newer usage, persists across reads and resets at UTC midnight', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T23:59:59Z'));
    const data = new Map<string, unknown>();
    const kv = { get: <T>(key: string) => data.get(key) as T | undefined,
      put: (key: string, value: unknown) => { data.set(key, value); } };
    const store = new AccountQuotaStore(kv);
    let release!: (r: Response) => void;
    const delayed = new Promise<Response>(resolve => { release = resolve; });
    const upstream = vi.fn<typeof fetch>().mockReturnValueOnce(delayed)
      .mockResolvedValueOnce(usage(1620)).mockRejectedValueOnce(new Error('temporary'))
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(usage(0));
    vi.stubGlobal('fetch', upstream);
    const pending = store.load(credentials, true);
    const newer = await store.load(credentials, true);
    release(usage(100));
    expect(await pending).toEqual(newer);
    expect(quotaLabel(await new AccountQuotaStore(kv).load(credentials, false))).toBe('83.8%');
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(JSON.stringify([...data.values()])).not.toContain(credentials.token);
    expect(await store.load(credentials, true)).toEqual({ state: 'failed', last_success: newer });
    vi.setSystemTime(new Date('2026-12-16T00:00:01Z'));
    expect(await store.load(credentials, false)).toEqual({ state: 'failed' });
    expect(quotaLabel(await store.load(credentials, false))).toBe('100%');
    expect(JSON.parse(String(upstream.mock.calls[4]?.[1]?.body)).variables.start).toBe('2026-12-16T00:00:00Z');
  });

  it('treats missing accounts, invalid totals and transport failures as unknown rather than full', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: { viewer: { accounts: [] } } }))
      .mockResolvedValueOnce(usage(-1)).mockRejectedValueOnce(new Error('timeout')));
    for (let i = 0; i < 3; i++) expect(quotaLabel(await queryAccountQuota(credentials))).toBe('同步失败');
  });
});
