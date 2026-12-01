const fields = [
  ['intervalSeconds', '执行周期（秒）', 60, 10, 3600],
  ['healthThreshold', '转福利健康度阈值', 0.85, 0.01, 1, 0.01],
  ['usageThreshold', '启用第二号的 7d 使用率（%）', 90, 1, 100],
  ['standbyPriority', '普通 OAuth 优先级', 10, 2, 9999],
  ['fallbackPriority', 'API 兜底优先级', 100, 3, 10000],
  ['healthMaxAgeSeconds', '健康度最长有效时间（秒）', 900, 60, 3600],
  ['usageMaxAgeSeconds', '用量最长有效时间（秒）', 900, 60, 3600],
  ['fallbackTrigger', 'API 并发触发阈值', 10, 1, 10000],
  ['fallbackLowConcurrency', '回流期间 API 最大并发', 1, 1, 1000],
  ['fallbackNormalConcurrency', 'API 恢复最大并发', 500, 1, 10000],
  ['drainSeconds', '回流观察上限（秒）', 120, 20, 600],
  ['observationSeconds', '恢复正常并发后的观察时间（秒）', 120, 30, 600],
  ['cooldownSeconds', '两次回流的最短间隔（秒）', 300, 30, 86400],
];
const date = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—';

export function initializePoolScheduler({ getConnection, request = fetch }) {
  const open = document.getElementById('open-pool-scheduler');
  if (!open) return;
  const dialog = document.getElementById('pool-scheduler-dialog');
  const node = id => document.getElementById(`pool-${id}`);
  let status, busy = false, poll, loaded = false, dirty = false;
  node('fields').innerHTML = fields.map(([key, label, value, min, max, step = 1]) =>
    `<label>${label}<input data-private id="pool-${key}" type="number" value="${value}" min="${min}" max="${max}" step="${step}"></label>`).join('');
  const config = () => ({ ...Object.fromEntries(fields.map(([key]) => [key, Number(node(key).value)])),
    stableGroupId: Number(node('stable').value), welfareGroupId: Number(node('welfare').value), fallbackAccountId: Number(node('fallback').value),
    drainEnabled: node('drain').checked });
  async function api(action, body = {}) {
    const response = await request(`/api/pool-scheduler/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pool-Scheduler': '1' },
      body: JSON.stringify({ connection: getConnection(), ...body }) });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || '调度请求失败');
    return data.result;
  }
  function options(select, items, chosen, placeholder) {
    select.replaceChildren(new Option(placeholder, ''), ...items.map(item => new Option(`${item.name} (#${item.id})`, String(item.id))));
    if (chosen && !items.some(item => item.id === Number(chosen))) select.add(new Option(`当前配置 #${chosen}（未在本次列表中）`, String(chosen)));
    select.value = chosen ? String(chosen) : '';
  }
  async function discover() {
    const selected = config();
    const result = await api('discover', { stableGroupId: selected.stableGroupId });
    options(node('stable'), result.groups, selected.stableGroupId, '选择稳定组');
    options(node('welfare'), result.groups, selected.welfareGroupId, '选择福利组');
    options(node('fallback'), result.fallbacks, selected.fallbackAccountId, '选择 API 兜底账号');
  }
  function fill(value) {
    for (const [key, , fallback] of fields) node(key).value = String(value?.[key] ?? fallback);
    node('drain').checked = value?.drainEnabled ?? true;
    for (const [key, name] of [['stableGroupId', 'stable'], ['welfareGroupId', 'welfare'], ['fallbackAccountId', 'fallback']]) {
      options(node(name), [], value?.[key], '请读取远端列表');
    }
  }
  function controls() {
    const locked = busy || Boolean(status?.enabled || status?.drain);
    node('config').querySelectorAll('input, select').forEach(input => { input.disabled = locked; });
    node('discover').disabled = locked;
    node('save').disabled = locked;
    node('preview').disabled = busy;
    node('enable').disabled = busy || !status?.configured || (!status.enabled && (Boolean(status.drain) || dirty));
    node('enable').textContent = status?.enabled ? '关闭并恢复临时并发' : '开启调度';
    node('run').disabled = busy || !status?.enabled;
    node('refresh').disabled = busy;
    node('connection').disabled = busy;
  }
  function textList(parent, items) {
    parent.replaceChildren(...items.map(text => { const li = document.createElement('li'); li.textContent = text; return li; }));
  }
  function renderPlan(plan) {
    if (!plan) return;
    node('plan-summary').textContent = `主力：${plan.leadIds.map(id => `#${id}`).join('、') || '暂无'}；OAuth 剩余并发 ${plan.headroom}；API 当前并发 ${plan.fallbackConcurrency ?? '未知'}。`;
    textList(node('actions'), plan.actions.map(action => `#${action.id} ${action.name}：${action.reason}；${JSON.stringify(action.before)} → ${JSON.stringify(action.patch)}`));
    if (!plan.actions.length) textList(node('actions'), ['当前分组和优先级已符合规则，无需修改。']);
    textList(node('warnings'), plan.warnings);
    const tbody = node('accounts');
    tbody.replaceChildren(...plan.accounts.map(account => {
      const tr = document.createElement('tr');
      for (const value of [`${account.name} (#${account.id})`, account.priority, account.health == null ? '未知' : account.health.toFixed(3),
        account.usage == null ? '未知' : `${account.usage}%`, `${account.currentConcurrency ?? '?'}/${account.concurrency}`,
        account.expiresAt ? date(typeof account.expiresAt === 'number' ? account.expiresAt * 1000 : account.expiresAt) : '长效']) {
        const td = document.createElement('td'); td.textContent = String(value); tr.append(td);
      }
      return tr;
    }));
  }
  function render(value) {
    status = value;
    const message = `${value.enabled ? '运行中' : '已关闭'}${value.running ? ' · 正在执行' : ''}${value.drain ? ` · 临时限流中，到期 ${date(value.drain.deadline)} 发起恢复` : ''}${value.observation ? ' · 已恢复正常并发，正在观察反弹' : ''}${value.drainBlockedReason ? ' · 自动回流已暂停' : ''}`;
    node('status').textContent = `${message}。上次执行：${date(value.lastRunAt)}；下次：${value.enabled ? date(value.nextAt) : '—'}。${value.activePushes ? '推送进行中，暂缓轮换；并发恢复继续。' : ''}${value.lastError || ''}${value.drainBlockedReason || ''}`;
    node('summary').textContent = `定制调度：${message}`;
    textList(node('history'), [...(value.history || [])].reverse().slice(0, 30).map(entry => `${date(entry.at)} · ${entry.reason}${entry.id ? ` #${entry.id}` : ''}${entry.outcome ? ` · ${entry.outcome === 'confirmed' ? '已确认' : '待核对'}` : ''}`));
    controls();
  }
  async function perform(work) {
    if (busy) return;
    busy = true; controls(); node('feedback').textContent = '正在处理…';
    try { await work(); node('feedback').textContent = '已完成'; }
    catch (error) {
      node('feedback').textContent = error.message;
      if (loaded) await api('status').then(render).catch(() => {});
    }
    finally { busy = false; controls(); }
  }
  open.addEventListener('click', () => {
    dialog.showModal();
    void perform(async () => {
      const value = await api('status'); dirty = false; render(value); fill(value.config); loaded = true;
      await discover(); renderPlan(value.lastPlan);
    });
    clearInterval(poll);
    poll = setInterval(() => { if (!busy && loaded && dialog.open) void api('status').then(render).catch(() => {}); }, 5000);
  });
  node('close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => clearInterval(poll));
  node('discover').addEventListener('click', () => { void perform(discover); });
  node('stable').addEventListener('change', () => { node('fallback').value = ''; void perform(discover); });
  node('preview').addEventListener('click', () => { void perform(async () => renderPlan(await api('preview', { config: config() }))); });
  node('save').addEventListener('click', () => { void perform(async () => { const saved = await api('configure', { config: config() }); dirty = false; render(saved); renderPlan(status.lastPlan); }); });
  node('config').addEventListener('input', () => { dirty = true; controls(); });
  node('config').addEventListener('change', () => { dirty = true; controls(); });
  node('enable').addEventListener('click', () => { void perform(async () => render(await api('enable', { enabled: !status.enabled }))); });
  node('run').addEventListener('click', () => { void perform(async () => { render(await api('run')); renderPlan(status.lastPlan); }); });
  node('refresh').addEventListener('click', () => { void perform(async () => { render(await api('status')); renderPlan(status.lastPlan); }); });
  node('connection').addEventListener('click', () => { void perform(async () => {
    const value = await api('connection'); loaded = true; dirty = false; render(value); fill(value.config);
    await discover(); renderPlan(value.lastPlan);
  }); });
}
