export function timeMs(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : NaN;
}

const number = value => value !== null && value !== '' && ['number', 'string'].includes(typeof value) && Number.isFinite(Number(value)) ? Number(value) : null;
const flag = value => value === true || value === 1 || value === '1' || value === 'true';

// Keep only scheduling fields: the full settings response can contain unrelated secrets.
export function remotePoolPolicy(settings, ops) {
  const pause = ops?.openai_account_quota_auto_pause;
  const threshold = number(settings?.account_scheduling_thresholds?.openai);
  const defaults = Object.fromEntries(['5h', '7d'].map(window => [window, number(pause?.[`default_threshold_${window}`])]));
  const quotaKnown = threshold !== null && threshold >= 1 && threshold <= 100
    && Object.values(defaults).every(value => value !== null && value >= 0 && value <= 1);
  const modeKnown = typeof settings?.openai_advanced_scheduler_enabled === 'boolean'
    && typeof settings?.openai_advanced_scheduler_sticky_weighted_enabled === 'boolean';
  return { quotaKnown, threshold, defaults, modeKnown,
    drainModeSupported: modeKnown && settings.openai_advanced_scheduler_enabled && settings.openai_advanced_scheduler_sticky_weighted_enabled };
}

export function quotaWindow(extra, window, now, maxAgeSeconds) {
  const used = number(extra?.[`codex_${window}_used_percent`]);
  const updated = timeMs(extra?.codex_usage_updated_at);
  let reset = timeMs(extra?.[`codex_${window}_reset_at`]);
  const after = number(extra?.[`codex_${window}_reset_after_seconds`]);
  if (!Number.isFinite(reset) && Number.isFinite(updated) && after > 0) reset = updated + after * 1000;
  const fresh = Number.isFinite(updated) && updated <= now + 30_000 && now - updated <= maxAgeSeconds * 1000;
  return { used, reset, fresh, known: used !== null && used >= 0 && fresh && Number.isFinite(reset) && reset > now,
    // A stale but not-yet-reset exhausted window still blocks Sub2API scheduling.
    blocking: used !== null && used > 0 && (Number.isFinite(reset) ? reset > now : !Number.isFinite(updated) || now - updated < 7200_000) };
}

export function quotaAdmission(account, config, now, policy = {}) {
  const extra = account.extra || {}, credentials = account.credentials || {};
  const identity = values => String(values.find(value => value != null && String(value).trim()) || '').trim().toLowerCase();
  const mismatch = [['email', 'email_address'], ['chatgpt_account_id', 'account_id'], ['workspace_id', 'chatgpt_workspace_id', 'organization_id', 'org_id']]
    .some(keys => { const left = identity(keys.map(key => credentials[key])), right = identity(keys.map(key => extra[key])); return left && right && left !== right; });
  if (mismatch) return { blocked: false, confirmed: false, usage5h: null };
  const windows = Object.fromEntries(['5h', '7d'].map(window => [window, quotaWindow(extra, window, now, config.usageMaxAgeSeconds)]));
  const override = number(credentials.account_scheduling_threshold);
  const threshold = override !== null && override >= 1 && override <= 100 ? Math.round(override) : policy.threshold;
  let blocked = false;
  for (const [window, data] of Object.entries(windows)) {
    if (!data.blocking) continue;
    const own = number(extra[`auto_pause_${window}_threshold`]);
    const pause = own > 0 ? Math.min(1, own) : policy.defaults?.[window];
    if (data.used >= 100 || (threshold > 0 && threshold < 100 && data.used >= threshold)
      || (!flag(extra[`auto_pause_${window}_disabled`]) && pause > 0 && data.used >= pause * 100)) blocked = true;
    if (flag(extra.auto_reset_credit_enabled)) {
      const resetThreshold = number(extra[`auto_reset_credit_${window}_threshold`]);
      if (data.used >= (resetThreshold > 0 ? resetThreshold : 1) * 100) blocked = true;
    }
  }
  // Auto-credit and shadow eligibility depend on extra remote state. Do not use
  // these accounts as proof that it is safe to throttle the fallback.
  return { blocked, confirmed: !blocked && policy.quotaKnown === true && !flag(extra.auto_reset_credit_enabled)
      && !account.parent_account_id && Object.values(windows).every(value => value.known),
    usage5h: windows['5h'].known ? windows['5h'].used : null };
}
