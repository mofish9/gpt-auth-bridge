"""Manual single-account protocol recovery; every request uses synthetic fixtures."""
import copy
import json
import runpy
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
fixture_page = runpy.run_path(str(ROOT / 'tests/browser-durability.py'))['fixture_page']


def seed(target='sub2api', configured=True):
    account = {'id': 'saved', 'email': 'saved@example.test', 'password': 'fixture-password',
               'two_factor_secret': 'fixture-totp', 'openai_rt': 'old-fixture-rt',
               'openai_account_id': 'personal', 'createdAt': '2026-01-02T03:04:05.000Z',
               'session_access_token': 'old-fixture-session', 'session_health': 'session_invalid', 'historyExpiresAt': None}
    accounts = [account, {**account, 'id': 'other', 'email': 'other@example.test'},
                {'id': 'missing', 'email': 'missing@example.test'},
                {**account, 'id': 'pending', 'email': 'pending@example.test', 'totp_reset_pending': {'phase': 'prepared'}}]
    settings = {'baseUrl': 'https://fixture.invalid', 'adminApiKey': 'fixture-key', 'groupIds': [7]}
    return {'state': {'format': 'protocol-login', 'browserAccounts': accounts, 'loginProxyMode': 'direct',
                     'monitorEnabled': False, 'monitorOwner': '11111111-1111-4111-8111-111111111111',
                     'monitorStopped': {'saved': 'password_invalid'}, 'monitorRetries': {'saved': {'attempts': 2, 'after': 9999999999999}},
                     'browserSettings': {'sub2apiSettings': settings if configured else {}},
                     'cpaSettings': {'baseUrl': 'https://fixture.invalid', 'managementKey': 'fixture-key'} if configured else {}},
            'fields': [{'name': 'push-target', 'value': target, 'type': 'radio', 'checked': True},
                       {'name': 'login-workspace-mode', 'value': 'session', 'type': 'radio', 'checked': True}]}


def run_case(browser, target='sub2api', outcome='success', selected=None, viewport=1200):
    initial = seed(selected or target)
    if outcome == 'no-old-rt':
        del initial['state']['browserAccounts'][0]['openai_rt']
    context, page, errors, _ = fixture_page(browser, initial)
    calls, held = [], []
    try:
        page.set_viewport_size({'width': viewport, 'height': 900})
        row = page.locator('tr').filter(has=page.locator('[data-saved-relogin-account="saved"]'))
        button = row.get_by_role('button', name='重登', exact=True)
        expect(button).to_be_enabled()
        expect(page.locator('[data-saved-relogin-account="missing"]')).to_be_disabled()
        expect(page.locator('[data-saved-relogin-account="pending"]')).to_be_disabled()
        expect(page.locator('#saved-reauth-dialog')).to_have_count(0)
        other = copy.deepcopy(initial['state']['browserAccounts'][1])

        def pipeline(route):
            body = route.request.post_data_json
            calls.append(('login', body))
            assert body['ids'] == ['saved'] and body['workspaceMode'] == 'all'
            assert body['proxyMode'] == 'direct' and not body.get('monitorOwner')
            assert len(body['browserState']['accounts']) == 1
            snapshot = body['browserState']
            account = snapshot['accounts'][0]
            assert account['session_access_token'] == ''
            assert account['password'] == 'fixture-password' and account['two_factor_secret'] == 'fixture-totp'
            ok = outcome != 'login-failed'
            if ok:
                account.update(openai_rt='fresh-fixture-rt', openai_access_token='fresh-fixture-access', updatedAt='2026-11-30T00:00:00.000Z')
            result = {'id': 'saved', 'email': account['email'], 'ok': ok, 'personalOk': ok, 'businessSuccess': 0}
            if not ok:
                result.update(error='invalid_username_or_password', terminalReason='password_invalid')
            events = [('account_start', {'id': 'saved', 'email': account['email']}), ('browser_state', snapshot),
                      ('account_done', result), ('summary', {'ok': True, 'results': [result], 'accounts': [{'id': 'saved', 'email': account['email']}],
                                                           'success': int(ok), 'failed': int(not ok)})]
            response = ''.join(f'event: {name}\ndata: {json.dumps(data)}\n\n' for name, data in events)
            held.append((route, response))

        def export(route):
            body = route.request.post_data_json
            calls.append(('export', body))
            assert body['ids'] == ['saved'] and body['validateSession'] is False
            assert [a['id'] for a in body['browserState']['accounts']] == ['saved']
            assert body['browserState']['accounts'][0]['openai_rt'] == 'fresh-fixture-rt'
            persisted = page.evaluate('() => browserWorkspace.read()')
            assert persisted['state']['browserAccounts'][0]['openai_rt'] == 'fresh-fixture-rt'
            plan = 'free' if outcome == 'free' else 'plus'
            account = {'platform': 'openai', 'type': 'oauth', 'name': 'saved@example.test', 'credentials': {
                'email': 'saved@example.test', 'chatgpt_account_id': 'personal', 'plan_type': plan,
                'access_token': 'fresh-fixture-access', 'refresh_token': 'fresh-fixture-rt'}}
            route.fulfill(json={'ok': True, 'accounts': [account], 'browserState': body['browserState']})

        def push(route):
            body = route.request.post_data_json
            calls.append(('push', body))
            assert body['upsert'] is True and body['recoverState'] is True
            assert 'monitorOwner' not in body, 'Manual login must not send an unclaimed monitor lease'
            assert len(body['accounts']) == 1
            credentials = body['accounts'][0]['credentials'] if target == 'sub2api' else body['accounts'][0]
            assert credentials['email'] == 'saved@example.test' and credentials['refresh_token'] == 'fresh-fixture-rt'
            if outcome == 'push-failed':
                route.abort('failed')
                return
            route.fulfill(json={'ok': True, 'operationId': body['operationId'], 'imported': 1, 'failed': 0, 'unknown': 0,
                                'results': [{'index': 0, 'itemId': body['itemIds'][0], 'status': 'success', 'retryable': False}]})

        page.route('**/api/v2/accounts/protocol-login-pipeline', pipeline)
        page.route('**/api/v2/accounts/export-sub2api', export)
        page.route('**/api/push/' + target, push)
        def release_lease(route):
            assert route.request.post_data_json['action'] == 'release'
            route.fulfill(json={'ok': True})
        page.route('**/api/v2/accounts/monitor-lease', release_lease)
        button.click()
        expect(row.get_by_role('button', name='重登中…', exact=True)).to_be_disabled()
        expect(page.locator('[data-saved-relogin-account="other"]')).to_be_disabled()
        expect(row.get_by_role('button', name='推送', exact=True)).to_be_disabled()
        expect(row.get_by_role('button', name='删除', exact=True)).to_be_disabled()
        expect(page.locator('#start-protocol-login')).to_be_disabled()
        # Even an event dispatched twice cannot queue a second login.
        page.locator('[data-saved-relogin-account="saved"]').dispatch_event('click')
        for _ in range(100):
            if held:
                break
            page.wait_for_timeout(20)
        assert len(held) == 1
        if outcome == 'clear':
            page.locator('#clear-login-data').click()
            expect(page.locator('#browser-storage-status')).to_have_text('登录数据已清空，配置已保留')
        held[0][0].fulfill(content_type='text/event-stream', body=held[0][1])
        if outcome == 'clear':
            page.wait_for_timeout(150)
            assert page.evaluate('async () => (await browserWorkspace.read()).state.browserAccounts') == []
            assert [name for name, _ in calls] == ['login']
            return
        expect(button).to_be_enabled()
        expect(page.locator('#start-protocol-login')).to_be_enabled()
        status = page.locator('#saved-accounts-status')
        if outcome == 'login-failed':
            expect(status).to_contain_text('重登未完成')
            assert [name for name, _ in calls] == ['login']
        elif outcome == 'push-failed':
            expect(status).to_contain_text('协议重登成功')
            expect(status).to_contain_text('核对')
        elif outcome == 'free':
            expect(status).to_contain_text('已跳过自动推送')
            assert [name for name, _ in calls] == ['login', 'export']
        else:
            expect(status).to_contain_text('协议重登成功')
            expect(status).to_contain_text('成功 1')
        persisted = page.evaluate('() => browserWorkspace.read()')['state']
        assert len(persisted['browserAccounts']) == 4
        saved = next(a for a in persisted['browserAccounts'] if a['id'] == 'saved')
        assert saved['createdAt'] == initial['state']['browserAccounts'][0]['createdAt']
        assert next(a for a in persisted['browserAccounts'] if a['id'] == 'other') == other
        if outcome == 'login-failed':
            assert saved['openai_rt'] == 'old-fixture-rt'
            assert persisted['monitorStopped']['saved'] == 'password_invalid'
            assert not persisted.get('monitorRevivalHistory', {}).get('saved')
        else:
            assert saved['openai_rt'] == 'fresh-fixture-rt'
            assert 'saved' not in persisted['monitorStopped'] and 'saved' not in persisted['monitorRetries']
            revival = persisted['monitorRevivalHistory']['saved'][-1]
            assert revival['source'] == 'manual' and revival['target'] == target and revival['at'] > 0
            assert revival['push'] == ('failed' if outcome == 'push-failed' else 'skipped' if outcome == 'free' else 'success')
            if outcome == 'push-failed':
                assert persisted['pushOperations'][-1]['items'][0]['status'] == 'unknown'
            expect(row).to_contain_text('复活 1 次')
        assert row.evaluate('(el) => el.scrollWidth <= el.clientWidth + 1')
        assert page.locator('.saved-accounts-table-wrap').evaluate('(el) => el.scrollWidth <= el.clientWidth + 1')
        if outcome == 'success':
            page.locator('.saved-accounts-panel').screenshot(path=str(ROOT / 'runtime' / f'relogin-{viewport}.png'))
        page.reload()
        expect(button).to_be_enabled()
        assert len([name for name, _ in calls if name == 'login']) == 1
        assert not errors, errors
    finally:
        context.close()


def check_guards(browser):
    for configured in [False, True]:
        context, page, errors, _ = fixture_page(browser, seed(configured=configured))
        try:
            if configured:
                page.evaluate("""() => {
                    window.lockHeld = new Promise(ready => {
                        navigator.locks.request('session-converter-monitor', async () => {
                            ready(); await new Promise(resolve => { window.releaseMonitorLock = resolve; });
                        });
                    });
                    return window.lockHeld;
                }""")
            page.locator('[data-saved-relogin-account="saved"]').click()
            expect(page.locator('#saved-accounts-status')).to_contain_text('其他标签页' if configured else '配置并保存')
            if configured:
                page.evaluate('() => window.releaseMonitorLock()')
            assert not errors, errors
        finally:
            context.close()


def main():
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            run_case(browser)
            run_case(browser, target='cpa', viewport=390)
            run_case(browser, selected='none', outcome='no-old-rt', viewport=320)
            for outcome in ['login-failed', 'push-failed', 'free', 'clear']:
                run_case(browser, outcome=outcome)
            check_guards(browser)
        finally:
            browser.close()
    print('PASS: saved-account protocol relogin, isolated selection, upsert, failure retention, busy/clear guards, history and responsive layout')


if __name__ == '__main__':
    main()
