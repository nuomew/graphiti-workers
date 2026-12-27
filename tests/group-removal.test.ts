import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { InMemoryMySQL57Driver } from '../src/driver/memory.js';
import { InMemoryRuntimeConfigStore } from '../src/runtime/config-store.js';
import { PASSCODE_SESSION_HEADER } from '../src/runtime/passcode.js';
import type { Env } from '../src/types/env.js';

async function setup() {
  const driver = new InMemoryMySQL57Driver();
  const configStore = new InMemoryRuntimeConfigStore();
  const app = createApp({ driver, configStore });
  const env: Env = { DEFAULT_GROUP_ID: 'protected' };
  const base = 'https://console.test/api/';
  const result = await app.fetch(new Request(base + 'passcode', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: crypto.randomUUID(), remember_days: 1 }),
  }), env);
  const { session_token } = await result.json() as { session_token: string };
  const request = (method: string, body: unknown, origin = 'https://console.test') =>
    app.fetch(new Request(base + 'groups/removal', {
      method, headers: { 'Content-Type': 'application/json', [PASSCODE_SESSION_HEADER]: session_token, origin },
      body: JSON.stringify(body),
    }), env);
  return { request, driver };
}

describe('console group removal', () => {
  it('previews learning-only groups, rejects stale or mistyped confirmations, and isolates exact IDs', async () => {
    const { request, driver } = await setup();
    const group_id = 'demo';
    await driver.upsertPitfall({ group_id, slug: 'only', title: 'Example', symptom: 'a',
      root_cause: 'b', anti_pattern: 'c', correct_pattern: 'd' });
    await driver.saveSessionDigest({ group_id: 'Demo', session_id: 'keep', title: 'keep', summary: 'keep' });
    const preview = await request('POST', { group_id });
    expect(preview.status).toBe(200);
    const { counts } = await preview.json() as { counts: unknown };
    expect(counts).toMatchObject({ graph: 0, pitfalls: 1 });
    const body = { group_id, confirm: group_id, counts };
    expect((await request('DELETE', { ...body, confirm: 'Demo' })).status).toBe(400);
    expect((await request('DELETE', { group_id })).status).toBe(400);
    expect((await request('DELETE', body, 'https://different.test')).status).toBe(403);
    await driver.saveEntityNode({ group_id, uuid: crypto.randomUUID(), name: 'new', labels: [],
      created_at: new Date(), summary: '', attributes: {}, name_embedding: null });
    expect((await request('DELETE', body)).status).toBe(409);
    const current = await driver.inspectGroup(group_id);
    expect(current).toMatchObject({ graph: 1, pitfalls: 1 });
    expect((await request('DELETE', { ...body, counts: current })).status).toBe(200);
    expect(await driver.listGroupIds()).toEqual(['Demo']);
    expect((await request('POST', { group_id })).status).toBe(404);
  });

  it('blocks protected groups, running jobs, anonymous and bearer-only clients', async () => {
    const { request, driver } = await setup();
    for (const group_id of ['main', '__all__', 'protected']) {
      expect((await request('POST', { group_id })).status).toBe(403);
    }
    const group_id = 'busy';
    await driver.createIngestionJob({ group_id, job_id: 'pending', status: 'running', job_type: 'episode',
      created_at: new Date(), started_at: new Date(), completed_at: null, workflow_instance_id: null,
      payload: {}, result: null, error_message: null });
    const counts = await driver.inspectGroup(group_id);
    expect(counts.active_jobs).toBe(1);
    const body = { group_id, confirm: group_id, counts };
    expect((await request('DELETE', body)).status).toBe(409);
    const app = createApp({ driver });
    for (const key of ['', crypto.randomUUID()]) {
      const response = await app.fetch(new Request('https://console.test/api/groups/removal', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify(body),
      }), { API_AUTH_TOKEN: key });
      expect(response.status).toBe(403);
    }
    expect(await driver.getIngestionJob('pending')).not.toBeNull();
  });
});
