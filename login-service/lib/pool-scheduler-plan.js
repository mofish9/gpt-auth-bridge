import { quotaAdmission, timeMs } from './pool-scheduler-policy.js';
export { timeMs } from './pool-scheduler-policy.js';

// Pure planning: no network, credentials, timers or mutations of the input snapshot.
export const POOL_DEFAULTS = Object.freeze({
  intervalSeconds: 60, healthThreshold: 0.85, usageThreshold: 90,
  standbyPriority: 10, fallbackPriority: 100, healthMaxAgeSeconds: 900,
  usageMaxAgeSeconds: 900, fallbackTrigger: 10, fallbackLowConcurrency: 1,
  fallbackNormalConcurrency: 500, drainSeconds: 120, cooldownSeconds: 300,
  drainEnabled: true, observationSeconds: 120,
});

export function configError(message) {
  return Object.assign(new Error(message), { validation: true });
}

export function normalizePoolConfig(input = {}) {
  const config = {};
  for (const [key, fallback] of Object.entries(POOL_DEFAULTS)) config[key] = input[key] ?? fallback;
  for (const key of ['stableGroupId', 'welfareGroupId', 'fallbackAccountId']) config[key] = Number(input[key]);
  const bounds = {
    stableGroupId: [1, Number.MAX_SAFE_INTEGER], welfareGroupId: [1, Number.MAX_SAFE_INTEGER], fallbackAccountId: [1, Number.MAX_SAFE_INTEGER],
    intervalSeconds: [10, 3600], standbyPriority: [2, 9999], fallbackPriority: [3, 10000],
    healthMaxAgeSeconds: [60, 3600], usageMaxAgeSeconds: [60, 3600], fallbackTrigger: [1, 10000],
    fallbackLowConcurrency: [1, 1000], fallbackNormalConcurrency: [1, 10000], drainSeconds: [20, 600], cooldownSeconds: [30, 86400], observationSeconds: [30, 600],
  };
  for (const [key, [min, max]] of Object.entries(bounds)) {
    config[key] = Number(config[key]);
    if (!Number.isSafeInteger(config[key]) || config[key] < min || config[key] > max) throw configError(`${key} 必须在 ${min}–${max} 之间`);
  }
  for (const key of ['healthThreshold', 'usageThreshold']) {
    config[key] = Number(config[key]);
    if (!Number.isFinite(config[key]) || config[key] <= 0 || config[key] > (key === 'healthThreshold' ? 1 : 100)) throw configError(`${key} 超出范围`);
  }
  if (typeof config.drainEnabled !== 'boolean') throw configError('回流开关无效');
  if (config.stableGroupId === config.welfareGroupId) throw configError('稳定组和福利组不能相同');
  if (config.fallbackPriority <= config.standbyPriority) throw configError('兜底优先级数值应大于普通 OAuth 优先级');
  if (config.fallbackLowConcurrency >= config.fallbackNormalConcurrency || config.fallbackLowConcurrency > config.fallbackTrigger) throw configError('临时并发应不高于触发阈值，且低于恢复并发');
  return config;
}

export function groupIds(account) {
  const ids = account.group_ids ?? account.groups?.map(group => group.id);
  if (!Array.isArray(ids) || ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw configError('远端账号分组数据不完整');
  return [...new Set(ids)].sort((a, b) => a - b);
}

function fresh(value, now, maxAge) {
  const time = timeMs(value);
  return Number.isFinite(time) && time <= now + 30_000 && now - time <= maxAge * 1000;
}

export function poolMetrics(account, config, now) {
  const health = account.extra?.pro_health;
  const score = health?.score;
  const healthKnown = typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 1
    && Number.isSafeInteger(health.total_requests) && health.total_requests > 0
    && fresh(health.evaluated_at, now, config.healthMaxAgeSeconds);
  const extra = account.extra || {};
  const usageKnown = typeof extra.codex_7d_used_percent === 'number' && Number.isFinite(extra.codex_7d_used_percent)
    && extra.codex_7d_used_percent >= 0 && fresh(extra.codex_usage_updated_at, now, config.usageMaxAgeSeconds)
    && Number.isFinite(timeMs(extra.codex_7d_reset_at)) && timeMs(extra.codex_7d_reset_at) > now;
  return { health: healthKnown ? score : null, usage: usageKnown ? extra.codex_7d_used_percent : null,
    healthAt: healthKnown ? health.evaluated_at : null, usageAt: usageKnown ? extra.codex_usage_updated_at : null };
}

export function legalOAuth(account) {
  return account.status !== 'inactive' && account.platform === 'openai' && account.type === 'oauth' && !String(account.name || '').includes('图');
}

export function available(account, now) {
  if (account.status !== 'active' || account.schedulable !== true || !(account.concurrency > 0)) return false;
  const expiry = timeMs(account.expires_at);
  if (expiry !== null && (!Number.isFinite(expiry) || expiry <= now)) return false;
  // Without a model-specific policy, do not squeeze the fallback toward a partially blocked account.
  if (Object.values(account.extra?.model_rate_limits || {}).some(value => {
    const until = timeMs(typeof value === 'object' && value ? value.rate_limit_reset_at || value.reset_at : value);
    return until !== null && (!Number.isFinite(until) || until > now);
  })) return false;
  for (const [limit, used] of [['quota_limit', 'quota_used'], ['quota_daily_limit', 'quota_daily_used'], ['quota_weekly_limit', 'quota_weekly_used']]) {
    if (account[limit] > 0 && account[used] >= account[limit]) return false;
  }
  return !['rate_limit_reset_at', 'overload_until', 'temp_unschedulable_until'].some(key => {
    const value = timeMs(account[key]);
    return value !== null && (!Number.isFinite(value) || value > now);
  });
}

export function summarizePoolAccount(account, config, now, policy) {
  return { id: account.id, name: String(account.name || '').slice(0, 100), type: account.type,
    groupIds: groupIds(account), priority: account.priority, concurrency: account.concurrency,
    currentConcurrency: Number.isSafeInteger(account.current_concurrency) ? account.current_concurrency : null,
    expiresAt: account.expires_at ?? null, available: available(account, now) && !quotaAdmission(account, config, now, policy).blocked,
    quotaConfirmed: quotaAdmission(account, config, now, policy).confirmed, ...poolMetrics(account, config, now) };
}

export function planPool(accounts, config, previous = {}, now = Date.now(), policy = {}) {
  const warnings = [], actions = [];
  const stable = accounts.filter(account => account.status !== 'inactive' && groupIds(account).includes(config.stableGroupId));
  const fallback = stable.find(account => account.id === config.fallbackAccountId);
  if (!fallback || fallback.platform !== 'openai' || fallback.type !== 'apikey') throw configError('兜底账号必须是稳定组内非停用的 OpenAI API Key 账号');
  const managed = stable.filter(legalOAuth);
  const metrics = new Map(managed.map(account => [account.id, poolMetrics(account, config, now)]));
  const quotas = new Map(managed.map(account => [account.id, quotaAdmission(account, config, now, policy)]));
  const priorLeads = new Set(previous.leadIds || []);
  const degraded = managed.filter(account => (account.priority === 1 || priorLeads.has(account.id))
    && metrics.get(account.id).health !== null && metrics.get(account.id).health < config.healthThreshold);
  const degradedIds = new Set(degraded.map(account => account.id));
  const candidates = managed.filter(account => !degradedIds.has(account.id) && available(account, now)
    && !quotas.get(account.id).blocked
    && (metrics.get(account.id).health === null || metrics.get(account.id).health >= config.healthThreshold)
    && (metrics.get(account.id).usage === null || metrics.get(account.id).usage < 100))
    .sort((a, b) => (timeMs(a.expires_at) ?? Infinity) - (timeMs(b.expires_at) ?? Infinity)
      || Number(priorLeads.has(b.id)) - Number(priorLeads.has(a.id)) || a.id - b.id);
  const leads = candidates.slice(0, candidates[0] && metrics.get(candidates[0].id).usage > config.usageThreshold ? 2 : 1);
  const leadIds = leads.map(account => account.id);
  const action = (account, patch, reason) => actions.push({ id: account.id, name: String(account.name || '').slice(0, 100),
    before: Object.fromEntries(Object.keys(patch).map(key => [key, key === 'group_ids' ? groupIds(account) : account[key]])), patch, reason });
  for (const account of leads) if (account.priority !== 1) action(account, { priority: 1 }, '按到期时间选为速刷账号');
  for (const account of degraded) action(account, {
    group_ids: [...new Set([...groupIds(account).filter(id => id !== config.stableGroupId), config.welfareGroupId])].sort((a, b) => a - b),
    priority: config.standbyPriority,
  }, `健康度 ${metrics.get(account.id).health.toFixed(3)} 低于 ${config.healthThreshold}，转入福利组`);
  for (const account of managed) if (!leadIds.includes(account.id) && !degradedIds.has(account.id) && account.priority !== config.standbyPriority) {
    action(account, { priority: config.standbyPriority }, '恢复普通候选优先级');
  }
  if (fallback.priority !== config.fallbackPriority) action(fallback, { priority: config.fallbackPriority }, 'API 账号保留为较低优先级兜底');
  if (!leads.length) warnings.push('没有可用 OAuth 候选，保留 API 兜底；不会强行解除限流或暂停');
  if (leads.some(account => metrics.get(account.id).health === null)) warnings.push('主力健康度缺失、无样本或已过期；不据此降级');
  if (leads.some(account => metrics.get(account.id).usage === null)) warnings.push('主力 7d 用量缺失或已过期；暂不按 90% 规则扩为双号');
  const other = stable.filter(account => !legalOAuth(account) && account.id !== fallback.id && account.priority <= 1);
  if (other.length) warnings.push('非管理账号也有优先级 ≤ 1，流量可能分散；不会修改名称含“图”等排除账号');
  if (managed.some(account => groupIds(account).some(id => ![config.stableGroupId, config.welfareGroupId].includes(id)))) warnings.push('部分账号属于其他分组；优先级是账号级设置，会同时影响其他分组');
  const leadConcurrency = leads.reduce((sum, account) => sum + (account.current_concurrency || 0), 0);
  const otherConcurrency = managed.filter(account => !leadIds.includes(account.id)).reduce((sum, account) => sum + (account.current_concurrency || 0), 0);
  if (otherConcurrency > leadConcurrency && otherConcurrency > 0) warnings.push('OAuth 流量尚未集中：本轮将核对优先级，等待后续请求重新选号；现有会话不会被强制中断');
  if (!policy.quotaKnown) warnings.push('远端额度暂停配置未完整读取，暂停 API 回流操作');
  if (!policy.drainModeSupported) warnings.push('未确认高级调度和粘性加权均已开启，暂停 API 回流，避免原会话排队或反复回到兜底');
  if (leads.some(account => !quotas.get(account.id).confirmed)) warnings.push('主力 5h/7d 额度或承接条件未确认，不压低 API 兜底并发');
  if (previous.drainBlockedReason) warnings.push(previous.drainBlockedReason);
  const headroom = leads.reduce((sum, account) => sum + Math.max(0, account.concurrency - (account.current_concurrency ?? account.concurrency)), 0);
  // Unknown or zero-sample health may be used cautiously as a candidate, never as proof to squeeze the fallback.
  const readyForDrain = config.drainEnabled && policy.drainModeSupported === true && !previous.drainBlockedReason && leads.length > 0 && leads.every(account => quotas.get(account.id).confirmed && metrics.get(account.id).health !== null
    && metrics.get(account.id).health >= config.healthThreshold && metrics.get(account.id).usage !== null
    && metrics.get(account.id).usage < 100 && Number.isSafeInteger(account.current_concurrency))
    && available(fallback, now) && Number.isSafeInteger(fallback.current_concurrency)
    && headroom >= Math.max(1, fallback.current_concurrency - config.fallbackLowConcurrency);
  return { leadIds, actions, warnings, readyForDrain, leadConcurrency, otherConcurrency,
    fallbackConcurrency: fallback.current_concurrency, headroom,
    remotePolicy: policy, accounts: stable.map(account => summarizePoolAccount(account, config, now, policy)) };
}
