import { createHash, timingSafeEqual } from 'node:crypto';
import { Sub2ApiClient, normalizeSub2ApiBaseUrl } from './sub2api-client.js';
import { normalizePoolConfig, planPool, groupIds, configError, available, poolMetrics } from './pool-scheduler-plan.js';
import { remotePoolPolicy, quotaAdmission } from './pool-scheduler-policy.js';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const conflict = message => Object.assign(configError(message), { conflict: true });
const hash = value => createHash('sha256').update(String(value)).digest();
function connectionValue(input = {}) {
  const url = new URL(normalizeSub2ApiBaseUrl(input.baseUrl));
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw configError('Sub2API 地址无效');
  const key = String(input.adminApiKey || '').trim();
  if (!key) throw configError('请先保存 Sub2API 管理密钥');
  return { baseUrl: url.href.replace(/\/$/, ''), adminApiKey: key };
}

export class PoolScheduler {
  constructor({ store, clientFactory = connection => new Sub2ApiClient(connection.baseUrl, connection.adminApiKey, { timeoutMs: 15_000, signal: AbortSignal.timeout(30_000) }), now = Date.now } = {}) {
    this.store = store; this.clientFactory = clientFactory; this.now = now;
    this.data = { version: 1, enabled: false, config: null, connection: null, leadIds: [], history: [], drain: null, cooldownUntil: 0 };
    this.tail = Promise.resolve(); this.running = false; this.closed = false; this.activePushes = 0;
  }
  exclusive(work) {
    const next = this.tail.then(work);
    this.tail = next.catch(() => {});
    return next;
  }
  async start() {
    const stored = await this.store.open({ create: false });
    this.storeOpened = Boolean(stored);
    if (stored) {
      if (stored.version !== 1) throw new Error('不支持的调度器状态版本');
      this.data = stored;
      if (stored.config) this.data.config = normalizePoolConfig(stored.config);
      if (stored.observation) {
        this.data.observation = null;
        this.data.drainBlockedReason = '服务重启中断了回流观察，已暂停后续压流；核对后重新保存配置可解除';
        await this.store.save(this.data);
      }
      // A restart first restores any temporary cap, even before the next rotation.
      if (stored.drain) { stored.drain.recoverRequired = true; await this.exclusive(() => this.restoreDrain('服务重启，恢复临时并发')).catch(() => {}); }
    }
    this.timer = setInterval(() => { void this.tick(); }, 5000);
    this.timer.unref?.();
  }
  authorize(connection) {
    const normalized = connectionValue(connection);
    const saved = this.data.connection;
    if (saved && (normalized.baseUrl !== saved.baseUrl || !timingSafeEqual(hash(normalized.adminApiKey), hash(saved.adminApiKey)))) {
      throw configError('当前调度器由另一套 Sub2API 连接配置管理，请使用原配置');
    }
    return normalized;
  }
  async rotateConnection(connection) {
    return this.exclusive(async () => {
      const value = connectionValue(connection);
      if (!this.data.connection || value.baseUrl !== this.data.connection.baseUrl) throw configError('仅支持更新同一 Sub2API 地址的管理密钥');
      // A valid admin key for the saved origin can recover control even after
      // the old key was revoked. No URL switch or unverified local replacement.
      const client = this.clientFactory(value);
      const settings = await client.request('GET', 'settings');
      if (typeof settings?.openai_advanced_scheduler_enabled !== 'boolean') throw configError('未确认远端管理权限，连接未更新');
      const next = structuredClone(this.data);
      next.connection = value; next.enabled = false; next.highSamples = 0; next.observation = null;
      if (next.drain) next.drain.recoverRequired = true;
      next.history.push({ at: this.now(), reason: '管理密钥已验证并更新，调度已关闭' });
      next.history = next.history.slice(-100);
      await this.store.save(next); this.data = next;
      if (this.data.drain) await this.restoreDrain('更新管理密钥后恢复兜底并发');
      return this.status();
    });
  }
  status() {
    const { connection, ...publicData } = this.data;
    return { ...structuredClone(publicData), configured: Boolean(connection), baseUrl: connection?.baseUrl || '', running: this.running, activePushes: this.activePushes };
  }
  log(reason, details = {}) {
    this.data.history.push({ at: this.now(), reason, ...details });
    this.data.history = this.data.history.slice(-100);
  }
  async listAccounts(client, group) {
    const rows = new Map(); let total;
    for (let page = 1; page <= 100; page++) {
      const query = new URLSearchParams({ platform: 'openai', group: String(group), page: String(page), page_size: '100' });
      const data = await client.request('GET', `accounts?${query}`);
      const size = data?.page_size ?? data?.pageSize ?? 100;
      if (!Array.isArray(data?.items) || !Number.isSafeInteger(data.total) || data.total < 0 || (total != null && total !== data.total)
        || !Number.isSafeInteger(size) || size < 1 || data.items.length !== Math.min(size, data.total - rows.size)) throw configError('远端账号分页不完整或正在变化，本轮停止');
      total = data.total;
      for (const row of data.items) {
        if (!Number.isSafeInteger(row.id) || row.id < 1 || rows.has(row.id) || !groupIds(row).includes(group)) throw configError('远端账号列表不完整');
        rows.set(row.id, row);
      }
      if (rows.size === total) return [...rows.values()];
    }
    throw configError('账号超过扫描上限，本轮停止');
  }
  async discover(connection, stableGroupId) {
    const client = this.clientFactory(this.authorize(connection));
    const groups = (await client.listGroups()).filter(group => group.platform === 'openai' && group.status !== 'inactive')
      .map(({ id, name }) => ({ id, name }));
    const accounts = groups.some(group => group.id === Number(stableGroupId)) ? await this.listAccounts(client, Number(stableGroupId)) : [];
    return { groups, fallbacks: accounts.filter(account => account.status !== 'inactive' && account.type === 'apikey').map(({ id, name }) => ({ id, name })) };
  }
  async snapshot(connection, config, prior = this.data) {
    const client = this.clientFactory(connection);
    const groups = await client.listGroups();
    for (const id of [config.stableGroupId, config.welfareGroupId]) {
      if (!groups.some(group => group.id === id && group.platform === 'openai' && group.status !== 'inactive')) throw configError('请选择两个有效的 OpenAI 分组');
    }
    const accounts = await this.listAccounts(client, config.stableGroupId);
    const [settings, ops] = await Promise.allSettled([client.request('GET', 'settings'), client.request('GET', 'ops/advanced-settings')]);
    const policy = remotePoolPolicy(settings.status === 'fulfilled' ? settings.value : null, ops.status === 'fulfilled' ? ops.value : null);
    return { client, accounts, policy, plan: planPool(accounts, config, prior, this.now(), policy) };
  }
  async preview(connection, config) {
    const value = this.authorize(connection);
    const normalized = normalizePoolConfig(config);
    return (await this.snapshot(value, normalized)).plan;
  }
  async configure(connection, config) {
    return this.exclusive(async () => {
      const value = this.authorize(connection), normalized = normalizePoolConfig(config);
      if (this.data.enabled || this.data.drain) throw configError('请先关闭调度并完成临时并发恢复，再修改配置');
      const { plan } = await this.snapshot(value, normalized);
      if (!this.storeOpened) {
        const existing = await this.store.open();
        this.storeOpened = true;
        if (existing) {
          this.data = existing;
          this.authorize(connection);
          if (this.data.enabled || this.data.drain) throw configError('已有运行中的调度，请刷新状态后再操作');
        }
      }
      this.data.config = normalized; this.data.connection = value; this.data.leadIds = [];
      this.data.lastPlan = plan; this.data.lastError = ''; this.data.cooldownUntil = 0;
      this.data.observation = null; this.data.drainBlockedReason = '';
      this.log('配置已保存，调度保持关闭'); await this.store.save(this.data);
      return this.status();
    });
  }
  async setEnabled(connection, enabled) {
    if (typeof enabled !== 'boolean') throw configError('开关值无效');
    return this.exclusive(async () => {
      this.authorize(connection);
      if (!this.data.config) throw configError('请先保存调度配置');
      if (enabled && this.data.drain) throw configError('先完成临时并发恢复，再开启调度');
      if (enabled) await this.snapshot(this.data.connection, this.data.config);
      this.data.enabled = enabled; this.data.nextAt = this.now(); this.data.highSamples = 0;
      if (!enabled) this.data.observation = null;
      this.log(enabled ? '调度已开启' : '调度已关闭'); await this.store.save(this.data);
      if (!enabled && this.data.drain) await this.restoreDrain('关闭调度，恢复临时并发');
      return this.status();
    });
  }
  async applyAction(client, action, expected, policy) {
    const latest = await client.request('GET', `accounts/${action.id}`);
    if (latest?.id !== action.id) throw conflict('远端账号 ID 不匹配');
    if (latest.status === 'inactive') throw conflict('账号已停用，停止修改');
    for (const key of ['platform', 'type', 'name', 'status', 'schedulable', 'expires_at', 'rate_limit_reset_at', 'overload_until', 'temp_unschedulable_until']) {
      if (!same(latest[key], expected[key])) throw conflict('账号状态在计划后变化，停止本轮并重新预览');
    }
    if (!same(groupIds(latest), groupIds(expected))) throw conflict('账号分组已变化，停止本轮');
    if (action.patch.priority === 1 && this.data.config) {
      const metrics = poolMetrics(latest, this.data.config, this.now());
      if (!available(latest, this.now()) || quotaAdmission(latest, this.data.config, this.now(), policy).blocked || (metrics.health !== null && metrics.health < this.data.config.healthThreshold)
        || (metrics.usage !== null && metrics.usage >= 100)) throw configError('接替账号已不可用，停止本轮');
    }
    if (action.patch.group_ids && this.data.config) {
      const metrics = poolMetrics(latest, this.data.config, this.now());
      if (metrics.health === null || metrics.health >= this.data.config.healthThreshold) throw conflict('账号健康度已变化，停止转组并等待重新预览');
    }
    for (const [key, value] of Object.entries(action.before)) {
      if (!same(key === 'group_ids' ? groupIds(latest) : latest[key], value)) throw conflict('账号被其他操作修改，停止本轮');
    }
    // Journal before sending: a disconnect is never interpreted as proof the write failed.
    this.log(action.reason, { id: action.id, before: action.before, patch: action.patch, outcome: 'pending' });
    await this.store.save(this.data);
    await client.request('PUT', `accounts/${action.id}`, action.patch);
    const after = await client.request('GET', `accounts/${action.id}`);
    for (const [key, value] of Object.entries(action.patch)) if (!same(key === 'group_ids' ? groupIds(after) : after[key], value)) throw configError('远端更新未确认，停止后续动作');
    this.data.history.at(-1).outcome = 'confirmed'; await this.store.save(this.data);
  }
  async restoreDrain(reason, { observe = false } = {}) {
    const drain = this.data.drain;
    if (!drain) return;
    const client = this.clientFactory(this.data.connection);
    try {
      const account = await client.request('GET', `accounts/${drain.id}`);
      if (account.id !== drain.id || account.platform !== 'openai' || account.type !== 'apikey') throw configError('兜底账号身份已变化，请人工核对');
      if (account.status === 'inactive' && account.concurrency !== drain.restore) {
        this.data.enabled = false;
        throw configError('兜底账号已停用，保留恢复记录，请人工恢复并发或重新启用账号');
      }
      if (account.concurrency !== drain.restore && (account.concurrency === drain.low || account.concurrency === drain.before)) {
        await client.request('PUT', `accounts/${drain.id}`, { concurrency: drain.restore });
        const check = await client.request('GET', `accounts/${drain.id}`);
        if (check.concurrency !== drain.restore) throw configError('兜底并发恢复未确认');
      } else if (account.concurrency !== drain.restore) {
        this.data.enabled = false;
        this.log('兜底并发被人工修改，保留当前值并暂停调度', { id: drain.id, concurrency: account.concurrency });
        this.data.drain = null; await this.store.save(this.data); return;
      }
      this.log(reason, { id: drain.id, concurrency: drain.restore });
      if (observe && this.data.enabled) this.data.observation = { id: drain.id, leadIds: [...this.data.leadIds],
        baselineOAuth: drain.baselineOAuth, startedAt: this.now(), deadline: this.now() + this.data.config.observationSeconds * 1000, samples: 0, highSamples: 0, growthSamples: 0 };
      this.data.drain = null; this.data.highSamples = 0; this.data.cooldownUntil = this.now() + this.data.config.cooldownSeconds * 1000;
      this.data.lastError = ''; await this.store.save(this.data);
    } catch (error) {
      this.data.drain = drain; this.data.observation = null;
      drain.recoverRequired = true;
      this.data.lastError = error.validation ? error.message : '临时并发尚未恢复，将持续重试；请保持服务运行';
      await this.store.save(this.data); throw error;
    }
  }
  async cycle() {
    const { connection, config } = this.data;
    if (!connection || !config) return;
    const now = this.now();
    if (this.data.drain && (this.data.drain.recoverRequired || !this.data.enabled || now >= this.data.drain.deadline)) {
      if (this.data.enabled && now >= this.data.drain.deadline) this.data.drainBlockedReason = '回流超时未确认，已暂停后续压流；核对远端后重新保存配置可解除';
      await this.restoreDrain('回流观察期限结束，恢复兜底并发'); return;
    }
    if (this.closed) return;
    if (!this.data.enabled || (!this.data.drain && !this.data.observation && (this.activePushes > 0 || now < (this.data.nextAt || 0)))) return;
    const { client, accounts, plan, policy } = await this.snapshot(connection, config);
    this.data.lastPlan = plan;
    if (this.data.drain) {
      const drain = this.data.drain;
      if (accounts.find(account => account.id === drain.id)?.concurrency !== drain.low) {
        await this.restoreDrain('回流上限已变化，结束观察'); return;
      }
      const ready = policy.drainModeSupported && same(plan.leadIds, this.data.leadIds) && plan.leadIds.length && plan.headroom > 0
        && plan.accounts.filter(row => plan.leadIds.includes(row.id)).every(row => row.available && row.quotaConfirmed && row.health !== null && row.health >= config.healthThreshold && row.usage !== null && row.usage < 100);
      if (!ready) {
        this.data.drainBlockedReason = '回流承接条件消失，已暂停后续压流；核对后重新保存配置可解除';
        await this.restoreDrain('OAuth 无法继续承接，恢复兜底并发'); return;
      }
      drain.observedOAuthGrowth ||= plan.leadConcurrency > drain.baselineOAuth;
      drain.lowSamples = plan.fallbackConcurrency <= config.fallbackTrigger ? (drain.lowSamples || 0) + 1 : 0;
      if (drain.observedOAuthGrowth && drain.lowSamples >= 2) { await this.restoreDrain('观察到短时分流，恢复正常上限并继续观察', { observe: true }); return; }
      await this.store.save(this.data); return;
    }
    if (this.data.observation) {
      const observation = this.data.observation;
      const missedSamples = now - (observation.lastSampleAt ?? observation.startedAt) > 20_000;
      // No account writes while measuring the result at the normal API cap.
      if (observation.lastSampleAt == null || now - observation.lastSampleAt >= 5000) {
        observation.lastSampleAt = now; observation.samples++;
        observation.highSamples = plan.fallbackConcurrency > config.fallbackTrigger ? observation.highSamples + 1 : 0;
        if (plan.leadConcurrency > observation.baselineOAuth) observation.growthSamples++;
      }
      const invalid = missedSamples || !same(observation.leadIds, plan.leadIds) || !policy.drainModeSupported
        || plan.accounts.filter(row => plan.leadIds.includes(row.id)).some(row => !row.available || !row.quotaConfirmed || row.health === null || row.health < config.healthThreshold)
        || accounts.find(row => row.id === observation.id)?.concurrency !== config.fallbackNormalConcurrency
        || !Number.isSafeInteger(plan.fallbackConcurrency);
      if (invalid || observation.highSamples >= 2 || now >= observation.deadline) {
        const supported = !invalid && observation.highSamples === 0 && observation.samples >= 3 && observation.growthSamples >= 2;
        if (!supported) this.data.drainBlockedReason = '恢复后流量反弹或效果未确认，已暂停后续压流；核对远端后重新保存配置可解除';
        this.log(supported ? '正常上限下观察期内未见兜底反弹，不代表会话绑定已迁移' : this.data.drainBlockedReason);
        this.data.observation = null; this.data.highSamples = 0;
        this.data.cooldownUntil = now + config.cooldownSeconds * 1000;
      }
      await this.store.save(this.data); return;
    }
    for (const action of plan.actions) await this.applyAction(client, action, accounts.find(row => row.id === action.id), policy);
    this.data.leadIds = plan.leadIds; this.data.lastRunAt = now;
    this.data.nextAt = now + config.intervalSeconds * 1000; this.data.lastError = '';
    this.data.highSamples = plan.readyForDrain && plan.fallbackConcurrency > config.fallbackTrigger ? (this.data.highSamples || 0) + 1 : 0;
    if (this.data.highSamples >= 2 && now >= this.data.cooldownUntil) {
      const fallback = await client.request('GET', `accounts/${config.fallbackAccountId}`);
      if (fallback.concurrency !== config.fallbackNormalConcurrency) {
        this.log('兜底当前上限与恢复配置不一致，跳过回流；请核对配置', { id: fallback.id });
      } else {
        const confirmed = await this.snapshot(connection, config);
        if (!confirmed.plan.readyForDrain || !same(confirmed.plan.leadIds, plan.leadIds)
          || confirmed.plan.fallbackConcurrency <= config.fallbackTrigger) { this.data.highSamples = 0; await this.store.save(this.data); return; }
        this.data.drain = { id: fallback.id, before: fallback.concurrency, low: config.fallbackLowConcurrency,
          restore: config.fallbackNormalConcurrency, startedAt: this.now(), deadline: this.now() + config.drainSeconds * 1000, baselineOAuth: confirmed.plan.leadConcurrency };
        await this.store.save(this.data);
        await this.applyAction(client, { id: fallback.id, before: { concurrency: fallback.concurrency },
          patch: { concurrency: config.fallbackLowConcurrency }, reason: '兜底并发持续偏高，开始限时引导回流' }, fallback, confirmed.policy);
      }
    }
    await this.store.save(this.data);
  }
  async tick() {
    if (this.running || this.closed || (!this.data.enabled && !this.data.drain)) return;
    this.running = true;
    try { await this.exclusive(async () => {
      try { await this.cycle(); }
      catch (error) {
      this.data.highSamples = 0;
      if (error.conflict) this.data.enabled = false;
      this.data.lastError = this.data.drain ? '回流操作异常，正在优先恢复兜底并发' : '本轮未完成：请检查连接、远端状态或更新冲突；已停止后续写入';
      if (error.conflict) this.data.lastError = '检测到账号被其他操作修改，调度已暂停；请预览并确认后重新开启';
      this.data.nextAt = this.now() + (this.data.config?.intervalSeconds || 60) * 1000;
      this.log(this.data.lastError);
      if (this.data.observation || this.data.drain) this.data.drainBlockedReason = '回流或观察发生异常，已暂停后续压流；核对后重新保存配置可解除';
      this.data.observation = null;
      if (this.data.drain) await this.restoreDrain('异常退出回流，恢复兜底并发').catch(() => {});
      await this.store.save(this.data).catch(() => {});
      }
    }); } finally { this.running = false; }
  }
  async close() {
    this.closed = true; clearInterval(this.timer);
    await this.exclusive(async () => { if (this.data.drain) await this.restoreDrain('服务关闭，恢复兜底并发').catch(() => {}); });
    await this.store.close();
  }
  matchingGroups(baseUrl, selected) {
    if (!this.data.connection || normalizeSub2ApiBaseUrl(baseUrl) !== this.data.connection.baseUrl) return selected;
    const managed = [this.data.config.stableGroupId, this.data.config.welfareGroupId];
    return selected.some(id => managed.includes(id)) ? [...new Set([...selected, ...managed])] : selected;
  }
  async withTarget(baseUrl, work) {
    if (this.data.connection?.baseUrl !== normalizeSub2ApiBaseUrl(baseUrl)) return work();
    // Push endpoints accept OAuth accounts only; they cannot change the API
    // fallback cap. Reserve a short barrier against rotation, then let recovery
    // and shutdown run independently of the potentially long batch.
    await this.exclusive(() => { if (this.closed) throw configError('服务正在关闭'); this.activePushes++; });
    try { return await work(); }
    finally { this.activePushes--; }
  }
}

export function registerPoolSchedulerRoutes(app, scheduler) {
  for (const action of ['status', 'discover', 'preview', 'configure', 'enable', 'run', 'connection']) app.post(`/api/pool-scheduler/${action}`, async (req, res) => {
    try {
      // JSON-only same-origin requests; no credential-bearing background controls through forms.
      if (!req.is('application/json') || req.get('x-pool-scheduler') !== '1'
        || (req.get('origin') && new URL(req.get('origin')).host !== req.get('host'))) throw configError('调度控制请求来源无效');
      const { connection, config, enabled, stableGroupId } = req.body || {};
      if (action !== 'connection') scheduler.authorize(connection);
      let result;
      if (action === 'connection') result = await scheduler.rotateConnection(connection);
      if (action === 'status') result = scheduler.status();
      if (action === 'discover') result = await scheduler.discover(connection, stableGroupId);
      if (action === 'preview') result = await scheduler.preview(connection, config);
      if (action === 'configure') result = await scheduler.configure(connection, config);
      if (action === 'enable') result = await scheduler.setEnabled(connection, enabled);
      if (action === 'run') {
        if (!scheduler.data.enabled) throw configError('请先开启调度；关闭时可使用只读预览');
        scheduler.data.nextAt = 0; await scheduler.tick(); result = scheduler.status();
      }
      res.json({ ok: true, result });
    } catch (error) {
      res.status(400).json({ ok: false, error: error.validation ? error.message : '调度请求未完成，请检查连接、分组配置和远端服务；未确认操作请先核对' });
    } finally { req.body = undefined; }
  });
}
