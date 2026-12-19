import {
  OPENAI_AGENT_AUTH_MODE,
  isAgentIdentityRecord,
} from './openai-agent-identity.js';
import {
  decodeJwtPayload,
  firstNonEmpty,
  getNestedRecord,
  parseExpiredTime,
  resolveOrganizationId,
} from './jwt-utils.js';
import { OPENAI_CODEX_CLIENT_ID } from './openai-oauth.js';
import { sub2ApiAccountDefaults } from './sub2api-settings.js';
import { schedulingCredentials, validateSchedulingCredentials } from '../../docs/sub2api-scheduling.js';

export const SUB2API_SCHEMA_VERSION = 1;

function accountIdFromAuth(auth) {
  return firstNonEmpty(auth.chatgpt_account_id, auth.account_id);
}

function assertConsistentAccountIds(...values) {
  const accountIds = [...new Set(values.map(value => firstNonEmpty(value)).filter(Boolean))];
  if (accountIds.length > 1) throw new Error('OpenAI token account_id 不一致');
  return accountIds[0] || '';
}

function formatRfc3339Seconds(epochSeconds) {
  const numeric = Number(epochSeconds);
  if (!Number.isFinite(numeric) || numeric <= 0) return '';
  const date = new Date(Math.trunc(numeric) * 1000);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function resolveOAuthClientId(record, accessClaims, hasRefreshToken) {
  if (!hasRefreshToken) return '';
  const provenance = record?.oauth_provenance && typeof record.oauth_provenance === 'object'
    && !Array.isArray(record.oauth_provenance) ? record.oauth_provenance : null;
  const provenanceClientId = firstNonEmpty(provenance?.client_id);
  return firstNonEmpty(
    provenanceClientId,
    record?.client_id,
    accessClaims.client_id,
    accessClaims.azp,
    OPENAI_CODEX_CLIENT_ID,
  );
}

function resolveAccountDefaults(settings = {}) {
  const envDefaults = {
    accountConcurrency: process.env.SUB2API_CONCURRENCY,
    priority: process.env.SUB2API_PRIORITY,
    loadFactor: process.env.SUB2API_LOAD_FACTOR,
    rateMultiplier: process.env.SUB2API_RATE_MULTIPLIER,
    fingerprintMode: process.env.SUB2API_FINGERPRINT_MODE,
    models: process.env.SUB2API_MODELS,
    expiresAt: process.env.SUB2API_EXPIRES_AT,
    autoPauseOnExpired: process.env.SUB2API_AUTO_PAUSE_ON_EXPIRED,
    imageBridgeStrategy: process.env.SUB2API_IMAGE_BRIDGE_STRATEGY,
    wsMode: process.env.SUB2API_WS_MODE,
  };
  const defaults = sub2ApiAccountDefaults({ ...envDefaults, ...settings });
  return { ...defaults, modelMapping: Object.fromEntries(defaults.models.map(model => [model, model])) };
}

function applyExtraSettings(extra, defaults) {
  const next = { ...(extra || {}) };
  if (defaults.imageBridgeStrategy === 'inherit') {
    delete next.codex_image_generation_bridge;
    delete next.codex_image_generation_explicit_tool_policy;
  } else if (defaults.imageBridgeStrategy === 'enabled') {
    next.codex_image_generation_bridge = true;
    delete next.codex_image_generation_explicit_tool_policy;
  } else if (defaults.imageBridgeStrategy === 'disabled') {
    next.codex_image_generation_bridge = false;
    delete next.codex_image_generation_explicit_tool_policy;
  } else if (defaults.imageBridgeStrategy === 'strip') {
    delete next.codex_image_generation_bridge;
    next.codex_image_generation_explicit_tool_policy = 'strip';
  }
  next.openai_oauth_responses_websockets_v2_mode = defaults.wsMode;
  return next;
}

function applyAccountSettings(account, defaults) {
  const next = {
    ...account,
    concurrency: defaults.concurrency,
    priority: defaults.priority,
    load_factor: defaults.loadFactor,
    rate_multiplier: defaults.rateMultiplier,
    auto_pause_on_expired: defaults.autoPauseOnExpired,
    credentials: { ...account.credentials, ...schedulingCredentials(defaults) },
    extra: applyExtraSettings(account.extra, defaults),
  };
  if (defaults.expiresAt != null) next.expires_at = defaults.expiresAt;
  return next;
}

function recordNotes(record) {
  const notes = String(record?.notes || '').trim();
  return notes ? { notes } : {};
}

export function buildSub2ApiAccount(record, settings = {}) {
  const defaults = resolveAccountDefaults(settings);
  if (isAgentIdentityRecord(record)) {
    const email = String(record.email || '');
    return applyAccountSettings({
      name: email || `openai-${Date.now()}`,
      platform: 'openai',
      type: 'oauth',
      credentials: {
        auth_mode: OPENAI_AGENT_AUTH_MODE,
        agent_runtime_id: String(record.agent_runtime_id),
        agent_private_key: String(record.agent_private_key),
        chatgpt_account_id: String(record.account_id),
        chatgpt_user_id: String(record.chatgpt_user_id),
        chatgpt_account_is_fedramp: Boolean(record.chatgpt_account_is_fedramp),
        email,
        plan_type: String(record.plan_type || 'free'),
        model_mapping: { ...defaults.modelMapping },
        task_id: String(record.task_id || `task-${String(record.agent_runtime_id).replace(/^agent-/, '')}`),
      },
      extra: { email, codex_fingerprint_mode: defaults.fingerprintMode },
      ...recordNotes(record),
    }, defaults);
  }
  const accessClaims = decodeJwtPayload(record.access_token);
  const idClaims = decodeJwtPayload(record.id_token);
  const accessAuth = getNestedRecord(accessClaims, 'https://api.openai.com/auth');
  const idAuth = getNestedRecord(idClaims, 'https://api.openai.com/auth');
  const accessProfile = getNestedRecord(accessClaims, 'https://api.openai.com/profile');
  const expiresAt = Number(accessClaims.exp || 0)
    || parseExpiredTime(record.expired)
    || parseExpiredTime(record.expires_at)
    || parseExpiredTime(record.expiresAt);
  const credentialExpiresAt = formatRfc3339Seconds(expiresAt);
  const email = firstNonEmpty(record.email, accessProfile.email, idClaims.email, accessClaims.email);
  const accountId = assertConsistentAccountIds(
    record.account_id,
    record.chatgpt_account_id,
    accountIdFromAuth(accessAuth),
    accountIdFromAuth(idAuth),
  );
  const planType = firstNonEmpty(record.plan_type, accessAuth.chatgpt_plan_type, idAuth.chatgpt_plan_type, 'free');
  const refreshToken = String(record.refresh_token || '').trim();
  const idToken = String(record.id_token || '').trim();
  const clientId = resolveOAuthClientId(record, accessClaims, Boolean(refreshToken));
  const userId = firstNonEmpty(
    accessAuth.chatgpt_user_id,
    accessAuth.user_id,
    idAuth.chatgpt_user_id,
    idAuth.user_id,
    accessClaims.sub,
    idClaims.sub,
  );
  const organizationId = resolveOrganizationId(idClaims, accessClaims);
  if (!refreshToken && !credentialExpiresAt) {
    throw new Error('access-token-only Sub2API 账号缺少过期时间');
  }

  const account = applyAccountSettings({
    name: email || `openai-${Date.now()}`,
    platform: 'openai',
    type: 'oauth',
    credentials: {
      access_token: String(record.access_token || ''),
      ...(clientId ? { client_id: clientId } : {}),
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
      ...(idToken ? { id_token: idToken } : {}),
      ...(accountId ? { chatgpt_account_id: accountId } : {}),
      ...(userId ? { chatgpt_user_id: userId } : {}),
      ...(email ? { email } : {}),
      ...(credentialExpiresAt ? { expires_at: credentialExpiresAt } : {}),
      ...(organizationId ? { organization_id: organizationId } : {}),
      ...(planType ? { plan_type: planType } : {}),
      model_mapping: { ...defaults.modelMapping },
    },
    extra: { email, source: String(record?.extra?.source || record?.source || 'codex-sms-auth'), codex_fingerprint_mode: defaults.fingerprintMode, ...(record?.extra?.workspace_id ? { workspace_id: String(record.extra.workspace_id) } : {}) },
    ...recordNotes(record),
  }, defaults);
  if (!refreshToken) {
    // Access-token-only accounts cannot refresh themselves. Keep upstream's
    // mandatory expiry guard even when the user's general account defaults
    // omit an expiry or disable automatic pausing.
    account.expires_at = Math.trunc(expiresAt);
    account.auto_pause_on_expired = true;
  }
  return account;
}

export function buildSub2ApiExport(records, exportedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), settings = {}) {
  return {
    type: 'sub2api-data',
    version: SUB2API_SCHEMA_VERSION,
    exported_at: exportedAt,
    proxies: [],
    accounts: records.map(record => buildSub2ApiAccount(record, settings)),
  };
}

export function buildSub2ApiJson(record, settings = {}) {
  return buildSub2ApiExport([record], new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), settings);
}

/** Soft validation used by tests / export path. */
export function assertSub2ApiAccountShape(account, { requireRefreshToken = true } = {}) {
  if (!account || typeof account !== 'object') throw new Error('account must be object');
  if (account.platform !== 'openai') throw new Error('platform must be openai');
  if (account.type !== 'oauth') throw new Error('type must be oauth');
  const creds = account.credentials;
  if (!creds || typeof creds !== 'object' || Array.isArray(creds)) throw new Error('credentials 必须是对象');
  validateSchedulingCredentials(creds);
  if (creds.auth_mode) {
    if (!creds.agent_runtime_id || !creds.agent_private_key) {
      throw new Error('agent credentials require agent_runtime_id and agent_private_key');
    }
    return 'agent';
  }
  const hasToken = key => typeof creds[key] === 'string' && Boolean(creds[key].trim());
  if (!hasToken('access_token')) throw new Error('缺少有效的 credentials.access_token');
  if (requireRefreshToken && !hasToken('refresh_token')) throw new Error('缺少有效的 credentials.refresh_token');
  return hasToken('refresh_token') ? 'rt' : 'access-token';
}
