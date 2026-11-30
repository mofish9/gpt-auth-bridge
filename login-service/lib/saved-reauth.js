const callback = 'http://localhost:1455/auth/callback';
const reject = message => { throw Object.assign(new Error(message), { validation: true }); };

async function findExisting(client, settings, email, workspace) {
  if (typeof email !== 'string' || !email.includes('@') || typeof workspace !== 'string' || !workspace.trim()
    || !Array.isArray(settings.groupIds) || !settings.groupIds.length || !settings.groupIds.every(id => Number.isSafeInteger(id) && id > 0)) {
    reject('需要已保存的邮箱、工作区 ID 和目标分组。');
  }
  const matches = await client.matchingAccounts({ credentials: { email, chatgpt_account_id: workspace } }, settings.groupIds);
  if (matches.length !== 1) reject(matches.length ? '匹配到多个远端账号，未写入。' : '所选分组中没有匹配的账号，不会新建。');
  return matches[0];
}

export async function startSavedReauth(client, { settings, email, workspace }) {
  const row = await findExisting(client, settings, email, workspace);
  const result = await client.request('POST', 'openai/generate-auth-url', { redirect_uri: callback, proxy_id: row.proxy_id || null });
  const url = new URL(result.auth_url);
  if (url.origin !== 'https://auth.openai.com' || url.pathname !== '/oauth/authorize' || url.username || url.password
    || url.searchParams.get('redirect_uri') !== callback || !url.searchParams.get('state') || !result.session_id) reject('未收到有效的 OpenAI 授权链接。');
  return { ok: true, remoteId: row.id, url: url.href, sessionId: result.session_id };
}

export async function finishSavedReauth(client, { settings, email, workspace, remoteId, sessionId, callbackUrl }) {
  let url;
  try { url = new URL(callbackUrl); } catch { reject('请粘贴授权完成后的完整回调地址。'); }
  if (url.origin + url.pathname !== callback || url.username || url.password || url.hash || url.searchParams.has('error')
    || !url.searchParams.get('code') || !url.searchParams.get('state') || !sessionId) reject('回调地址无效或授权未完成。');
  const row = await findExisting(client, settings, email, workspace);
  if (row.id !== remoteId) reject('远端账号已变化，请重新发起授权。');
  const info = await client.request('POST', 'openai/exchange-code', { session_id: sessionId, code: url.searchParams.get('code'),
    state: url.searchParams.get('state'), redirect_uri: callback, proxy_id: row.proxy_id || null });
  if (!info?.access_token || !info.refresh_token || String(info.email || '').trim().toLowerCase() !== email.trim().toLowerCase()
    || info.chatgpt_account_id !== workspace) reject('本次授权的邮箱或工作区不匹配，或未取得完整凭据；没有更新账号。');
  const credentials = Object.fromEntries(['email', 'chatgpt_account_id', 'chatgpt_user_id', 'organization_id', 'client_id', 'plan_type',
    'expires_at', 'access_token', 'refresh_token', 'id_token'].filter(key => info[key] != null && info[key] !== '').map(key => [key, info[key]]));
  const updated = await client.request('POST', `accounts/${row.id}/apply-oauth-credentials`, { type: 'oauth', credentials });
  if (updated?.id !== remoteId) reject('未收到原账号的更新确认，请在 Sub2API 核对后再操作。');
  return { ok: true, remoteId, credentials };
}
