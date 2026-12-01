import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { POOL_DEFAULTS, normalizePoolConfig, planPool } from '../lib/pool-scheduler-plan.js';
import { PoolScheduler, registerPoolSchedulerRoutes } from '../lib/pool-scheduler.js';
import { createPoolStore } from '../lib/pool-scheduler-store.js';
import { Sub2ApiClient } from '../lib/sub2api-client.js';
import { createApp } from '../src/app/create-app.js';
import { remotePoolPolicy, quotaAdmission } from '../lib/pool-scheduler-policy.js';

const NOW = Date.parse('2026-12-01T00:00:00Z');
const config = normalizePoolConfig({ stableGroupId: 7, welfareGroupId: 8, fallbackAccountId: 99 });
const connection = { baseUrl: 'https://fixture.invalid', adminApiKey: 'fixture-management-key' };
const iso = time => new Date(time).toISOString();
const remoteSettings = { openai_advanced_scheduler_enabled: true, openai_advanced_scheduler_sticky_weighted_enabled: true, account_scheduling_thresholds: { openai: 100 } };
const remoteOps = { openai_account_quota_auto_pause: { default_threshold_5h: 0, default_threshold_7d: 0 } };
const policy = remotePoolPolicy(remoteSettings, remoteOps);
function oauth(id, extra = {}) {
  return { id, name: `fixture-${id}`, platform: 'openai', type: 'oauth', priority: 10, concurrency: 100,
    current_concurrency: 0, status: 'active', schedulable: true, expires_at: Math.floor((NOW + id * 86400_000) / 1000), group_ids: [7],
    credentials: { email: `fixture-${id}@example.test`, chatgpt_account_id: `workspace-${id}`, access_token: 'fixture-sensitive-access' },
    extra: { pro_health: { score: .99, total_requests: 100, evaluated_at: iso(NOW) }, codex_7d_used_percent: 25,
      codex_7d_reset_at: iso(NOW + 86400_000), codex_usage_updated_at: iso(NOW), codex_5h_used_percent: 20, codex_5h_reset_at: iso(NOW + 3600_000) }, ...extra };
}
function fallback(extra = {}) { return { ...oauth(99), type: 'apikey', priority: 100, concurrency: 500, current_concurrency: 20, ...extra }; }
function fixture(rows = [oauth(1), oauth(2), fallback()]) {
  let now = NOW, disk;
  const writes = [], saves = [];
  const client = {
    listGroups: async () => [{ id: 7, platform: 'openai' }, { id: 8, platform: 'openai' }],
    async request(method, route, body) {
      if (route === 'settings') return structuredClone(remoteSettings);
      if (route === 'ops/advanced-settings') return structuredClone(remoteOps);
      if (route.startsWith('accounts?')) {
        const query = new URLSearchParams(route.split('?')[1]);
        const items = rows.filter(row => row.group_ids.includes(Number(query.get('group'))));
        return structuredClone({ items, total: items.length });
      }
      const row = rows.find(row => row.id === Number(route.split('/')[1]));
      assert.ok(row, route);
      if (method === 'PUT') {
        assert.ok(disk, 'State must be persisted before a remote write');
        if (body.concurrency === 1) assert.ok(disk.drain?.deadline > now, 'Recovery deadline must precede the temporary write');
        writes.push({ id: row.id, body: structuredClone(body) }); Object.assign(row, body);
      }
      return structuredClone(row);
    },
  };
  const store = { open: async () => disk, close: async () => {}, save: async value => { disk = structuredClone(value); saves.push(disk); } };
  const scheduler = new PoolScheduler({ store, now: () => now, clientFactory: () => client });
  return { rows, writes, saves, scheduler, client, store, advance: seconds => { now += seconds * 1000; }, disk: () => disk };
}

test('pool config rejects invalid groups, limits, toggles and conflicting priorities', () => {
  assert.equal(config.intervalSeconds, POOL_DEFAULTS.intervalSeconds);
  for (const patch of [{ stableGroupId: 8 }, { drainSeconds: 0 }, { healthThreshold: 85 }, { usageThreshold: 101 },
    { fallbackLowConcurrency: 0 }, { fallbackPriority: 1 }, { drainEnabled: 'true' }]) assert.throws(() => normalizePoolConfig({ ...config, ...patch }));
});

test('one earliest-expiring OAuth, exclude image/apikey, preserve input, timeless last and stable ties', () => {
  const rows = [oauth(3, { name: '图片' }), oauth(2), oauth(1), oauth(4, { expires_at: null }), fallback()];
  const original = structuredClone(rows);
  const plan = planPool(rows, config, {}, NOW);
  assert.deepEqual(plan.leadIds, [1]);
  assert.ok(!plan.actions.some(action => action.id === 3));
  assert.deepEqual(rows, original);
  rows[1].expires_at = rows[2].expires_at;
  assert.deepEqual(planPool(rows, config, { leadIds: [2] }, NOW).leadIds, [2]);
});

test('health moves only leaders, preserves other groups, promotes replacement before demotion', () => {
  const bad = oauth(1, { priority: 1, group_ids: [7, 42] }); bad.extra.pro_health.score = .84;
  const poorReserve = oauth(2); poorReserve.extra.pro_health.score = .4;
  const plan = planPool([bad, poorReserve, oauth(3), fallback()], config, {}, NOW);
  assert.deepEqual(plan.leadIds, [3]);
  assert.deepEqual(plan.actions.map(action => action.id), [3, 1]);
  assert.deepEqual(plan.actions[1].patch, { group_ids: [8, 42], priority: 10 });
});

test('strict 85% and 90% boundaries, cap at two, return to one after fresh quota reset', () => {
  const first = oauth(1, { priority: 1 }); first.extra.pro_health.score = .85;
  const second = oauth(2, { priority: 1 });
  first.extra.codex_7d_used_percent = 90;
  assert.deepEqual(planPool([first, second, oauth(3), fallback()], config, {}, NOW).leadIds, [1]);
  first.extra.codex_7d_used_percent = 90.1;
  assert.deepEqual(planPool([first, second, oauth(3), fallback()], config, {}, NOW).leadIds, [1, 2]);
  first.extra.codex_7d_used_percent = 100;
  assert.deepEqual(planPool([first, second, oauth(3), fallback()], config, {}, NOW).leadIds, [2]);
});

test('stale/missing/zero-sample metrics do not move accounts or squeeze fallback', () => {
  for (const kind of ['stale', 'zero', 'missing']) {
    const first = oauth(1, { priority: 1 }); first.extra.pro_health.score = .1;
    first.extra.codex_7d_used_percent = 99;
    if (kind === 'stale') { first.extra.pro_health.evaluated_at = iso(NOW - 3600_000); first.extra.codex_usage_updated_at = iso(NOW - 3600_000); }
    if (kind === 'zero') { first.extra.pro_health.total_requests = 0; delete first.extra.codex_usage_updated_at; }
    if (kind === 'missing') first.extra = {};
    const plan = planPool([first, oauth(2), fallback()], config, {}, NOW);
    assert.deepEqual(plan.leadIds, [1]); assert.equal(plan.readyForDrain, false); assert.ok(!plan.actions.some(action => action.patch.group_ids));
  }
});

test('expired, manually disabled and cooling accounts cannot become primary; no quota reset or status writes', () => {
  const rows = [oauth(1, { expires_at: NOW / 1000 }), oauth(2, { schedulable: false }), oauth(3, { status: 'error' }),
    oauth(4, { overload_until: iso(NOW + 10000) }), oauth(5, { temp_unschedulable_until: iso(NOW + 10000) }), fallback()];
  const plan = planPool(rows, config, {}, NOW);
  assert.deepEqual(plan.leadIds, []); assert.equal(plan.readyForDrain, false);
  assert.ok(plan.actions.every(action => Object.keys(action.patch).every(key => ['priority', 'group_ids'].includes(key))));
});

test('configure and preview are read-only; scheduler is opt-in; cycles are idempotent', async () => {
  const f = fixture();
  await f.scheduler.configure(connection, config);
  await f.scheduler.preview(connection, config); await f.scheduler.tick();
  assert.equal(f.writes.length, 0); assert.equal(f.scheduler.status().enabled, false);
  await f.scheduler.setEnabled(connection, true); await f.scheduler.tick();
  assert.deepEqual(f.writes, [{ id: 1, body: { priority: 1 } }]);
  f.advance(60); f.rows[2].current_concurrency = 0; await f.scheduler.tick();
  assert.equal(f.writes.length, 1);
  assert.doesNotMatch(JSON.stringify(f.scheduler.status()), /fixture-management-key|fixture-sensitive-access/);
});

test('two high samples start a journaled drain; observed OAuth growth restores 500 and cooldown', async () => {
  const f = fixture(); await f.scheduler.configure(connection, config); await f.scheduler.setEnabled(connection, true);
  await f.scheduler.tick(); assert.equal(f.scheduler.data.drain, null);
  f.advance(60); await f.scheduler.tick(); assert.equal(f.rows[2].concurrency, 1);
  assert.ok(f.disk().drain); f.rows[2].current_concurrency = 1; f.rows[0].current_concurrency = 16;
  f.advance(5); await f.scheduler.tick(); assert.ok(f.scheduler.data.drain);
  f.advance(5); await f.scheduler.tick(); assert.equal(f.rows[2].concurrency, 500);
  assert.equal(f.scheduler.data.drain, null); assert.ok(f.scheduler.data.cooldownUntil > NOW);
  assert.ok(f.scheduler.data.observation, 'Restoration begins observation, not a migration success claim');
});

test('drain timeout restores without claiming migration; manual concurrency change is preserved', async () => {
  for (const manual of [false, true]) {
    const f = fixture(); await f.scheduler.configure(connection, config); await f.scheduler.setEnabled(connection, true);
    await f.scheduler.tick(); f.advance(60); await f.scheduler.tick();
    if (manual) f.rows[2].concurrency = 123;
    f.advance(121); await f.scheduler.tick();
    assert.equal(f.rows[2].concurrency, manual ? 123 : 500);
    assert.equal(f.scheduler.data.drain, null);
    if (manual) assert.equal(f.scheduler.data.enabled, false);
  }
});

test('failed restoration remains pending, retries while disabled and survives restart', async () => {
  const f = fixture(); await f.scheduler.configure(connection, config); await f.scheduler.setEnabled(connection, true);
  await f.scheduler.tick(); f.advance(60); await f.scheduler.tick();
  const request = f.client.request;
  f.client.request = async (method, route, body) => { if (body?.concurrency === 500) throw new Error('fixture unavailable'); return request(method, route, body); };
  await assert.rejects(f.scheduler.setEnabled(connection, false));
  assert.equal(f.scheduler.data.enabled, false); assert.ok(f.disk().drain.recoverRequired);
  f.client.request = request;
  const restarted = new PoolScheduler({ store: f.store, clientFactory: () => f.client });
  await restarted.start(); await restarted.close();
  assert.equal(f.rows[2].concurrency, 500); assert.equal(f.disk().drain, null);
});

test('query failures, changed metadata and incomplete pages never cause destructive writes', async () => {
  const f = fixture(); await f.scheduler.configure(connection, config); await f.scheduler.setEnabled(connection, true);
  const request = f.client.request;
  f.client.request = async (method, route, body) => {
    const response = await request(method, route, body);
    if (route === 'accounts/1' && method === 'GET') response.name = '图账号';
    return response;
  };
  await f.scheduler.tick(); assert.equal(f.writes.length, 0); assert.ok(f.scheduler.data.lastError);
  f.client.request = async () => ({ items: [], total: 3 });
  await assert.rejects(f.scheduler.preview(connection, config), /分页/);
  assert.equal(f.writes.length, 0);
});

test('health recovering between plan and write prevents a stale downgrade', async () => {
  const bad = oauth(1, { priority: 1 }); bad.extra.pro_health.score = .8;
  const f = fixture([bad, oauth(2), fallback()]);
  await f.scheduler.configure(connection, config); await f.scheduler.setEnabled(connection, true);
  const request = f.client.request;
  f.client.request = async (method, route, body) => {
    const result = await request(method, route, body);
    if (route === 'accounts/1' && method === 'GET') result.extra.pro_health.score = .99;
    return result;
  };
  await f.scheduler.tick();
  assert.ok(!f.writes.some(write => write.body.group_ids));
  assert.equal(f.scheduler.data.enabled, false);
});

test('no headroom or active model cooldown never triggers fallback throttling', () => {
  for (const patch of [{ current_concurrency: 99 }, { extra: { ...oauth(1).extra, model_rate_limits: { fixture: { rate_limit_reset_at: iso(NOW + 60000) } } } }]) {
    const plan = planPool([oauth(1, patch), fallback()], config, {}, NOW, policy);
    assert.equal(plan.readyForDrain, false);
  }
});

test('inactive accounts are excluded from all actions and discovery; other states remain managed', async () => {
  const disabled = oauth(1, { status: 'inactive', priority: 1 }); disabled.extra.pro_health.score = .4;
  const error = oauth(2, { status: 'error', priority: 1 }); error.extra.pro_health.score = .8;
  const paused = oauth(3, { schedulable: false, priority: 7 });
  const temporary = oauth(4, { temp_unschedulable_until: iso(NOW + 60000), priority: 7 });
  const f = fixture([disabled, error, paused, temporary, oauth(5), fallback(), fallback({ id: 100, status: 'inactive' })]);
  await f.scheduler.configure(connection, config); await f.scheduler.setEnabled(connection, true); await f.scheduler.tick();
  assert.ok(!f.writes.some(row => [1, 100].includes(row.id)));
  assert.deepEqual(error.group_ids, [8]); assert.equal(paused.priority, 10); assert.equal(temporary.priority, 10);
  assert.equal(paused.schedulable, false); assert.equal(error.status, 'error');
  assert.deepEqual((await f.scheduler.discover(connection, 7)).fallbacks.map(row => row.id), [99]);
  assert.throws(() => planPool([oauth(1), fallback({ status: 'inactive' })], config, {}, NOW, policy), /非停用/);
  const g = fixture(); await g.scheduler.configure(connection, config);
  await g.scheduler.applyAction(g.client, { id: 1, before: { priority: 10 }, patch: { priority: 1 } }, g.rows[0], policy);
  g.rows[0].status = 'inactive';
  const count = g.writes.length;
  await assert.rejects(g.scheduler.applyAction(g.client, { id: 1, before: { priority: 1 }, patch: { priority: 10 } }, g.rows[0], policy), /停用/);
  assert.equal(g.writes.length, count);
});

test('5h/7d pause overrides, global thresholds, disable flags and reset timestamps govern admission', () => {
  const first = oauth(1);
  const global = remotePoolPolicy({ ...remoteSettings, account_scheduling_thresholds: { openai: 90 } }, remoteOps);
  first.extra.codex_5h_used_percent = 96; first.extra.auto_pause_5h_threshold = .95;
  assert.equal(quotaAdmission(first, config, NOW, policy).blocked, true);
  assert.deepEqual(planPool([first, oauth(2), fallback()], config, {}, NOW, policy).leadIds, [2]);
  first.extra.auto_pause_5h_disabled = true;
  assert.equal(quotaAdmission(first, config, NOW, policy).confirmed, true);
  assert.equal(quotaAdmission(first, config, NOW, global).blocked, true, 'Pause disable does not override the separate scheduling threshold');
  first.credentials.account_scheduling_threshold = 100;
  assert.equal(quotaAdmission(first, config, NOW, global).confirmed, true);
  first.extra.auto_pause_5h_disabled = false; delete first.extra.auto_pause_5h_threshold;
  const globalPause = remotePoolPolicy(remoteSettings, { openai_account_quota_auto_pause: { default_threshold_5h: .95, default_threshold_7d: .9 } });
  assert.equal(quotaAdmission(first, config, NOW, globalPause).blocked, true);
  first.extra.codex_5h_reset_at = iso(NOW - 1);
  assert.equal(quotaAdmission(first, config, NOW, globalPause).blocked, false);
  assert.equal(quotaAdmission(first, config, NOW, globalPause).confirmed, false, 'Passed reset needs a fresh new window before draining');
  delete first.extra.codex_5h_reset_at; first.extra.codex_5h_reset_after_seconds = 3600;
  assert.equal(quotaAdmission(first, config, NOW, globalPause).blocked, true);
  first.extra.codex_5h_used_percent = 20; first.extra.codex_7d_used_percent = 92;
  assert.equal(quotaAdmission(first, config, NOW, globalPause).blocked, true);
  first.extra.auto_pause_7d_disabled = true;
  assert.equal(quotaAdmission(first, config, NOW, globalPause).confirmed, true);
  first.extra.auto_reset_credit_enabled = true;
  assert.equal(quotaAdmission(first, config, NOW, globalPause).confirmed, false);
});

test('missing quota/configuration or non-weighted sticky mode never throttles API', async () => {
  const rows = [oauth(1), fallback()];
  assert.equal(planPool(rows, config, {}, NOW, policy).readyForDrain, true);
  for (const remote of [{}, remotePoolPolicy(remoteSettings, null), remotePoolPolicy(null, remoteOps),
    remotePoolPolicy({ ...remoteSettings, openai_advanced_scheduler_enabled: false }, remoteOps),
    remotePoolPolicy({ ...remoteSettings, openai_advanced_scheduler_sticky_weighted_enabled: false }, remoteOps)]) {
    assert.equal(planPool(rows, config, {}, NOW, remote).readyForDrain, false);
  }
  for (const change of [row => delete row.extra.codex_5h_used_percent,
    row => { row.extra.codex_usage_updated_at = iso(NOW - 3600_000); },
    row => { row.extra.codex_5h_used_percent = 100; },
    row => { row.extra.email = 'different@example.test'; },
    row => { row.parent_account_id = 123; }]) {
    const row = oauth(1); change(row);
    assert.equal(planPool([row, fallback()], config, {}, NOW, policy).readyForDrain, false);
  }
  const f = fixture(); const request = f.client.request;
  f.client.request = (method, route, body) => route === 'ops/advanced-settings' ? Promise.reject(new Error('unsupported')) : request(method, route, body);
  await f.scheduler.configure(connection, config); await f.scheduler.setEnabled(connection, true);
  await f.scheduler.tick(); f.advance(60); await f.scheduler.tick();
  assert.ok(f.writes.every(row => !Object.hasOwn(row.body, 'concurrency')));
  assert.ok(f.scheduler.data.lastPlan.warnings.some(text => text.includes('配置未完整读取')));
});

test('new quota pause immediately before promotion blocks the write', async () => {
  const f = fixture(); await f.scheduler.configure(connection, config); await f.scheduler.setEnabled(connection, true);
  const request = f.client.request;
  f.client.request = async (method, route, body) => {
    const value = await request(method, route, body);
    if (method === 'GET' && route === 'accounts/1') { value.extra.codex_5h_used_percent = 96; value.extra.auto_pause_5h_threshold = .95; }
    return value;
  };
  await f.scheduler.tick(); assert.equal(f.writes.length, 0);
});

test('expiry recovery, disable and close do not wait for an active OAuth batch', async () => {
  for (const action of ['timeout', 'disable', 'close']) {
    const f = fixture(); await f.scheduler.configure(connection, config); await f.scheduler.setEnabled(connection, true);
    await f.scheduler.tick(); f.advance(60); await f.scheduler.tick();
    let release; const held = new Promise(resolve => { release = resolve; });
    const batch = f.scheduler.withTarget(connection.baseUrl, () => held);
    await new Promise(resolve => setImmediate(resolve)); assert.equal(f.scheduler.activePushes, 1);
    try {
      if (action === 'timeout') { f.advance(121); await f.scheduler.tick(); }
      if (action === 'disable') await f.scheduler.setEnabled(connection, false);
      if (action === 'close') await f.scheduler.close();
      assert.equal(f.rows[2].concurrency, 500);
      assert.equal(f.scheduler.activePushes, 1, 'Restored before the batch completed');
    } finally { release(); await batch; }
  }
  const f = fixture(); await f.scheduler.configure(connection, config); await f.scheduler.setEnabled(connection, true);
  let release; const batch = f.scheduler.withTarget(connection.baseUrl, () => new Promise(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  await f.scheduler.tick(); assert.equal(f.writes.length, 0, 'Rotation waits for active push');
  release(); await batch; await f.scheduler.tick(); assert.equal(f.rows[0].priority, 1);
});

test('normal-cap observation detects rebound and prevents repeated pressure until reconfigured', async () => {
  for (const rebound of [true, false]) {
    const f = fixture(); await f.scheduler.configure(connection, config); await f.scheduler.setEnabled(connection, true);
    await f.scheduler.tick(); f.advance(60); await f.scheduler.tick();
    f.rows[0].current_concurrency = 16; f.rows[2].current_concurrency = 1;
    f.advance(5); await f.scheduler.tick(); f.advance(5); await f.scheduler.tick();
    assert.equal(f.rows[2].concurrency, 500); assert.ok(f.scheduler.data.observation);
    if (rebound) f.rows[2].current_concurrency = 20;
    for (let index = 0; index < 24; index++) { f.advance(5); await f.scheduler.tick(); }
    assert.equal(f.scheduler.data.observation, null);
    assert.equal(Boolean(f.scheduler.data.drainBlockedReason), rebound);
    if (rebound) {
      f.advance(310); await f.scheduler.tick(); f.advance(60); await f.scheduler.tick();
      assert.equal(f.writes.filter(row => row.body.concurrency === 1).length, 1);
      await f.scheduler.setEnabled(connection, false); await f.scheduler.configure(connection, config);
      assert.equal(f.scheduler.data.drainBlockedReason, '');
    }
    assert.ok(!f.scheduler.data.history.some(entry => entry.reason.includes('迁移成功')));
  }
});

test('inactive fallback is not restored automatically; pending recovery survives until active', async () => {
  const f = fixture(); await f.scheduler.configure(connection, config); await f.scheduler.setEnabled(connection, true);
  await f.scheduler.tick(); f.advance(60); await f.scheduler.tick(); f.rows[2].status = 'inactive';
  const count = f.writes.length; f.advance(121); await f.scheduler.tick();
  assert.equal(f.writes.length, count); assert.ok(f.scheduler.data.drain); assert.equal(f.scheduler.data.enabled, false);
  f.rows[2].status = 'active'; f.advance(5); await f.scheduler.tick();
  assert.equal(f.rows[2].concurrency, 500); assert.equal(f.scheduler.data.drain, null);
});

test('interrupted observation cannot silently become a successful result after restart', async () => {
  const f = fixture(); await f.scheduler.configure(connection, config); await f.scheduler.setEnabled(connection, true);
  f.scheduler.data.observation = { id: 99, startedAt: NOW, deadline: NOW + 60000, samples: 10, growthSamples: 10 };
  await f.store.save(f.scheduler.data);
  const restarted = new PoolScheduler({ store: f.store, clientFactory: () => f.client, now: () => NOW + 120000 });
  await restarted.start();
  try { assert.equal(restarted.data.observation, null); assert.match(restarted.data.drainBlockedReason, /中断/); }
  finally { await restarted.close(); }
});

test('verified same-origin key rotation stops scheduling and preserves recovery through failure', async () => {
  const f = fixture(); await f.scheduler.configure(connection, config); await f.scheduler.setEnabled(connection, true);
  await f.scheduler.tick(); f.advance(60); await f.scheduler.tick();
  const rotated = { ...connection, adminApiKey: 'fixture-rotated-key' };
  const original = f.scheduler.clientFactory;
  f.scheduler.clientFactory = value => {
    if (value.adminApiKey === 'fixture-rejected-key') return { request: async () => { throw new Error('401'); } };
    return original(value);
  };
  await assert.rejects(f.scheduler.rotateConnection({ ...rotated, baseUrl: 'https://other.invalid' }), /同一/);
  await assert.rejects(f.scheduler.rotateConnection({ ...rotated, adminApiKey: 'fixture-rejected-key' }));
  assert.equal(f.scheduler.data.connection.adminApiKey, connection.adminApiKey); assert.equal(f.scheduler.data.enabled, true);
  const request = f.client.request;
  f.client.request = (method, route, body) => body?.concurrency === 500 ? Promise.reject(new Error('network')) : request(method, route, body);
  await assert.rejects(f.scheduler.rotateConnection(rotated));
  assert.equal(f.scheduler.data.enabled, false); assert.equal(f.disk().connection.adminApiKey, rotated.adminApiKey);
  assert.ok(f.disk().drain.recoverRequired); assert.throws(() => f.scheduler.authorize(connection)); f.scheduler.authorize(rotated);
  f.client.request = request; await f.scheduler.tick(); assert.equal(f.rows[2].concurrency, 500);
  assert.doesNotMatch(JSON.stringify(f.scheduler.status()), /fixture-rotated-key/);
});

test('cross-group upsert updates a demoted account without moving or duplicating it', async () => {
  const f = fixture(); await f.scheduler.configure(connection, config);
  const incoming = oauth(1), remote = oauth(1, { group_ids: [8] });
  const groups = f.scheduler.matchingGroups(connection.baseUrl, [7]); assert.deepEqual(groups, [7, 8]);
  const client = new Sub2ApiClient(connection.baseUrl, connection.adminApiKey);
  const calls = [];
  client.request = async (method, route, body) => {
    calls.push({ method, route, body });
    if (method === 'GET') return { items: route.includes('group=8') ? [remote] : [], total: route.includes('group=8') ? 1 : 0 };
    return { id: 1 };
  };
  await client.upsertAccount(incoming, [7], { matchingGroupIds: groups });
  assert.equal(calls.at(-1).method, 'PUT'); assert.equal(calls.at(-1).route, 'accounts/1');
  assert.ok(!Object.hasOwn(calls.at(-1).body, 'group_ids')); assert.ok(!calls.some(call => call.method === 'POST'));
});

test('management routes require matching connection and same-origin JSON header; never return secrets', async t => {
  const f = fixture(); await f.scheduler.configure(connection, config);
  const app = createApp(); registerPoolSchedulerRoutes(app, f.scheduler);
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const post = (body, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/api/pool-scheduler/status`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pool-Scheduler': '1', ...headers }, body: JSON.stringify(body),
  });
  assert.equal((await post({ connection: { ...connection, adminApiKey: 'fixture-wrong' } })).status, 400);
  assert.equal((await post({ connection }, { Origin: 'https://other.invalid' })).status, 400);
  assert.equal((await post({ connection }, { 'X-Pool-Scheduler': '' })).status, 400);
  const response = await post({ connection }); assert.equal(response.status, 200);
  assert.doesNotMatch(await response.text(), /fixture-management-key|fixture-sensitive-access/);
  const rotate = (body, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/api/pool-scheduler/connection`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pool-Scheduler': '1', ...headers }, body: JSON.stringify(body),
  });
  assert.equal((await rotate({ connection }, { Origin: 'https://other.invalid' })).status, 400);
  assert.equal((await rotate({ connection: { ...connection, baseUrl: 'https://other.invalid' } })).status, 400);
  const value = { ...connection, adminApiKey: 'fixture-rotated-route-key' };
  const rotated = await rotate({ connection: value }); assert.equal(rotated.status, 200);
  assert.doesNotMatch(await rotated.text(), /fixture-rotated-route-key/);
  assert.equal((await post({ connection })).status, 400);
  assert.equal((await post({ connection: value })).status, 200);
});

test('encrypted store persists recovery state, rejects a second executor, and fails closed on tampering', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-pool-test-'));
  const store = createPoolStore(directory), second = createPoolStore(directory);
  const value = { version: 1, connection, drain: { id: 99, restore: 500 } };
  try {
    assert.equal(await store.open({ create: false }), null);
    assert.deepEqual(await fs.readdir(directory), [], 'Unconfigured scheduler must not create state or key files');
    assert.equal(await store.open(), null); await store.save(value);
    assert.doesNotMatch(await fs.readFile(path.join(directory, 'pool-scheduler.enc'), 'utf8'), /fixture-management-key|fixture.invalid/);
    await assert.rejects(second.open(), /已有/);
    await store.close(); assert.deepEqual(await second.open(), value); await second.close();
    await fs.writeFile(path.join(directory, 'pool-scheduler.enc'), '{}');
    await assert.rejects(store.open(), /解密/);
  } finally { await store.close(); await second.close(); /* Isolated temp artifacts are retained for inspection. */ }
});
