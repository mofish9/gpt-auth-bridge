export function configuredExpiry(settings = {}) {
  const seconds = Number(settings.expiresAt);
  return settings.longLived !== true && Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
}

export function prepareSub2apiPushAccount(account, settings) {
  const expiresAt = configuredExpiry(settings);
  const prepared = { ...account };
  if (expiresAt !== null) prepared.expires_at = expiresAt;
  else {
    delete prepared.expires_at;
    const name = String(account.name || account.credentials?.email || '').trim();
    if (name && !name.startsWith('长效-')) prepared.name = `长效-${name}`;
  }
  return prepared;
}

export function historyExpired(account, now = Date.now()) {
  const seconds = account.historyExpiresAt;
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= Math.floor(now / 1000);
}
