"""Account lifetime, single-row delivery and local expiry with isolated browser data."""
import json
import runpy
import time
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
fixture_page = runpy.run_path(str(ROOT / 'tests/browser-durability.py'))['fixture_page']


def main():
    now = int(time.time())
    legacy = {'id': 'legacy', 'email': 'legacy@example.com', 'openai_rt': 'fixture-rt',
              'openai_access_token': 'fixture-access', 'openai_account_id': 'fixture-personal'}
    seed = {'state': {'format': 'protocol-login', 'browserAccounts': [legacy,
        {'id': 'expired', 'email': 'expired@example.com', 'password': 'expired-fixture-only', 'historyExpiresAt': now - 1},
        {'id': 'later', 'email': 'later@example.com', 'historyExpiresAt': now + 600},
        {'id': 'forever', 'email': 'forever@example.com', 'historyExpiresAt': None}],
        'browserSettings': {'sub2apiSettings': {'baseUrl': 'https://fixture.invalid', 'adminApiKey': 'fixture-only',
            'groupIds': [7], 'expiresAt': now + 86400, 'longLived': True}},
        'cpaSettings': {'baseUrl': 'https://fixture.invalid', 'managementKey': 'fixture-only'}}, 'fields': []}
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        context, page, errors, _ = fixture_page(browser, seed)
        try:
            writes = []
            def export(route):
                body = route.request.post_data_json
                assert body['ids'] == ['legacy'] and [row['id'] for row in body['browserState']['accounts']] == ['legacy']
                assert body['rtKind'] == 'all' and body['validateSession'] is False
                items = [{'name': legacy['email'], 'platform': 'openai', 'type': 'oauth', 'expires_at': 888,
                          'credentials': {'email': legacy['email'], 'access_token': 'fixture-access', 'refresh_token': 'fixture-rt',
                                          'plan_type': 'free', 'chatgpt_account_id': 'fixture-personal'}}]
                route.fulfill(json={'accounts': items, 'browserState': {'accounts': [legacy], 'settings': {}}})

            def push(route):
                body = route.request.post_data_json
                writes.append(body)
                route.fulfill(json={'ok': True, 'operationId': body['operationId'], 'imported': 1, 'failed': 0,
                                    'results': [{'index': 0, 'itemId': body['itemIds'][0], 'status': 'success', 'retryable': False}]})

            reauth_writes = []
            page.route('**/api/push/sub2api/reauth/start', lambda route: route.fulfill(json={
                'ok': True, 'remoteId': 71, 'sessionId': 'fixture', 'url': 'https://auth.openai.com/oauth/authorize?state=fixture'}))
            def reauthorize(route):
                body = route.request.post_data_json
                assert body['remoteId'] == 71 and body['email'] == legacy['email'] and body['workspace'] == 'fixture-personal'
                reauth_writes.append(body['remoteId'])
                route.fulfill(json={'ok': True, 'remoteId': 71, 'credentials': {'email': legacy['email'],
                    'chatgpt_account_id': 'fixture-personal', 'access_token': 'fixture-renewed-at', 'refresh_token': 'fixture-renewed-rt'}})
            page.route('**/api/push/sub2api/reauth/finish', reauthorize)

            page.route('**/api/v2/accounts/export-sub2api', export)
            page.route('**/api/push/sub2api/proxies', lambda route: route.fulfill(json={'proxies': []}))
            for target in ('cpa', 'sub2api'):
                page.route('**/api/push/' + target, push)
            row = page.locator('tr').filter(has=page.locator('[data-saved-push-account="legacy"]'))
            expect(row).to_contain_text('未记录')
            expect(page.locator('[data-saved-push-account="forever"]')).to_be_disabled()
            expect(page.locator('[data-saved-delete-account="expired"]')).to_have_count(0)
            page.wait_for_function('async () => !(await browserWorkspace.read()).state.browserAccounts.some(row => row.id === "expired")')
            assert 'expired-fixture-only' not in json.dumps(page.evaluate('() => browserWorkspace.read()'))

            def deliver():
                with page.expect_response(lambda response: '/api/push/' in response.url and response.request.method == 'POST'):
                    row.get_by_role('button', name='推送', exact=True).click()
                expect(page.locator('#saved-accounts-status')).to_contain_text('成功 1')
                return writes[-1]['accounts'][0]

            first = deliver()
            assert first['name'] == '长效-' + legacy['email'] and 'expires_at' not in first
            assert first['credentials']['email'] == legacy['email'] and writes[-1]['upsert'] and not writes[-1]['recoverState']
            expect(row).to_contain_text('长效')
            page.locator('#open-sub2-push-config').click()
            if not page.locator('.push-account-options').evaluate('(el) => el.open'):
                page.locator('.push-account-options summary').click()
            expiry = page.locator('#login-sub2-expires-at')
            expect(expiry).to_be_disabled()
            page.locator('#login-sub2-long-lived').uncheck()
            expect(expiry).to_be_enabled()
            assert expiry.input_value()
            page.locator('#save-login-sub2-config').click()
            expect(page.locator('#sub2-push-dialog')).not_to_be_visible()
            dated = deliver()
            assert dated['expires_at'] > now and dated['name'] == legacy['email']
            page.locator('#open-sub2-push-config').click()
            expiry.fill('')
            page.locator('#save-login-sub2-config').click()
            expect(page.locator('#sub2-push-dialog')).not_to_be_visible()
            cleared = deliver()
            assert cleared['name'] == first['name'] and 'expires_at' not in cleared
            page.locator('input[name="push-target"][value="cpa"]').check()
            cpa = deliver()
            assert cpa['type'] == 'codex' and cpa['email'] == legacy['email'] and cpa['refresh_token'] == 'fixture-rt'
            relogin = row.get_by_role('button', name='重登', exact=True)
            expect(relogin).to_be_disabled()
            page.locator('input[name="push-target"][value="sub2api"]').check()
            relogin.click()
            expect(page.locator('#saved-reauth-link')).to_be_visible()
            page.keyboard.press('Escape')
            expect(page.locator('#saved-reauth-dialog')).to_be_hidden()
            assert not reauth_writes
            relogin.click()
            page.locator('#saved-reauth-callback').fill('http://localhost:1455/auth/callback?state=wrong&code=fixture')
            page.locator('#saved-reauth-submit').click()
            expect(page.locator('#saved-reauth-status')).to_contain_text('不属于本次登录')
            page.locator('#saved-reauth-callback').fill('http://localhost:1455/auth/callback?state=fixture&code=fixture')
            page.locator('#saved-reauth-submit').click()
            expect(page.locator('#saved-accounts-status')).to_contain_text('已更新 Sub2API 原账号 #71')
            assert reauth_writes == [71]
            snapshot = page.evaluate('() => browserWorkspace.read()')
            assert 'callback?state=' not in json.dumps(snapshot)
            assert [row['openai_rt'] for row in snapshot['state']['browserAccounts'] if row['id'] == 'legacy'] == ['fixture-renewed-rt']
            page.clock.install()
            page.reload()
            expect(row).to_contain_text('长效')
            expect(page.locator('[data-saved-delete-account="later"]')).to_be_visible()
            page.clock.fast_forward(601_000)
            expect(page.locator('[data-saved-delete-account="later"]')).to_have_count(0)
            page.wait_for_function('async () => !(await browserWorkspace.read()).state.browserAccounts.some(row => row.id === "later")')
            page.reload()
            expect(page.locator('[data-saved-delete-account="later"]')).to_have_count(0)
            expect(page.locator('[data-saved-delete-account="forever"]')).to_be_visible()
            assert not errors, errors
        finally:
            context.close()
            browser.close()
    print('PASS: account expiry, retention across reload, single RT delivery to Sub2API/CPA and save dialogs')


if __name__ == '__main__':
    main()
