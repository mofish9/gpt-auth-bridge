export function savedWorkspaces(account) {
  const choices = new Map();
  const personal = account.openai_account_id;
  if (personal) choices.set(personal, `个人 · ${personal}`);
  const business = account.business_openai_account_id || account.business_workspace_id;
  if (business && !choices.has(business)) choices.set(business, `Business · ${business}`);
  for (const row of account.business_workspace_credentials || []) {
    const id = row.accountId || row.workspaceId;
    if (!id || id === personal) continue;
    if (row.status === 'left') choices.delete(id);
    else choices.set(id, `Business · ${id}`);
  }
  return choices;
}

export function storeSavedReauth(account, workspace, credentials) {
  if (!savedWorkspaces(account).has(workspace) || credentials?.chatgpt_account_id !== workspace || !credentials.access_token || !credentials.refresh_token
    || String(credentials.email || '').trim().toLowerCase() !== account.email.trim().toLowerCase()) throw new Error('本地账号已变化，未覆盖已有凭据。');
  const updated = { ...account, updatedAt: new Date().toISOString() };
  const expires = Number(credentials.expires_at) || 0;
  const patch = { rt: credentials.refresh_token, access_token: credentials.access_token, id_token: credentials.id_token || '', token_expires_at: expires };
  if (workspace === account.openai_account_id) {
    for (const [key, value] of Object.entries(patch)) updated[`openai_${key}`] = value;
  } else {
    if (workspace === (account.business_openai_account_id || account.business_workspace_id)) {
      for (const [key, value] of Object.entries(patch)) updated[`business_openai_${key}`] = value;
    }
    updated.business_workspace_credentials = (account.business_workspace_credentials || []).map(row =>
      (row.accountId || row.workspaceId) === workspace && row.status !== 'left' ? { ...row, refreshToken: patch.rt,
        accessToken: patch.access_token, idToken: patch.id_token, expiresAt: expires, status: 'rt_ready', error: '' } : row);
  }
  return updated;
}
