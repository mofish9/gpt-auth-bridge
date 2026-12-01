"""Isolated scheduler UI: no real server or remote accounts are used."""
import copy
import runpy
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
fixture_page = runpy.run_path(str(ROOT / 'tests/browser-durability.py'))['fixture_page']


def check(browser):
    seed = {'state': {'format': 'protocol-login', 'browserSettings': {'sub2apiSettings': {
        'baseUrl': 'https://fixture.invalid', 'adminApiKey': 'fixture-only-key', 'groupIds': [7]}}}, 'fields': []}
    context, page, errors, _ = fixture_page(browser, seed)
    calls = []
    reject_status = False
    state = {'enabled': False, 'configured': False, 'config': None, 'history': [], 'drain': None}
    plan = {'leadIds': [1], 'actions': [{'id': 1, 'name': 'fixture', 'before': {'priority': 10}, 'patch': {'priority': 1}, 'reason': '优先使用快到期账号'}],
            'warnings': ['非主力仍有会话，等待后续请求选号'], 'headroom': 97, 'fallbackConcurrency': 12,
            'accounts': [{'id': 1, 'name': 'fixture@example.test', 'priority': 10, 'health': .99, 'usage': 40, 'currentConcurrency': 3, 'concurrency': 100, 'expiresAt': None}]}

    def api(route):
        nonlocal reject_status
        action = route.request.url.rsplit('/', 1)[-1]
        body = route.request.post_data_json
        calls.append((action, body))
        assert body['connection']['adminApiKey'] == 'fixture-only-key'
        assert route.request.headers['x-pool-scheduler'] == '1'
        if action == 'status' and reject_status:
            route.fulfill(status=400, json={'ok': False, 'error': '当前调度器由另一套 Sub2API 连接配置管理，请使用原配置'})
            return
        result = state
        if action == 'discover':
            result = {'groups': [{'id': 7, 'name': '稳定组'}, {'id': 8, 'name': '福利组'}],
                      'fallbacks': [{'id': 99, 'name': 'API兜底'}] if body.get('stableGroupId') == 7 else []}
        elif action == 'preview':
            result = plan
        elif action == 'configure':
            state.update(config=body['config'], configured=True, enabled=False, lastPlan=plan)
        elif action == 'enable':
            state['enabled'] = body['enabled']
        elif action == 'run':
            state.update(lastPlan={**plan, 'actions': []}, lastRunAt=1796000000000)
        elif action == 'connection':
            reject_status = False
            state.update(enabled=False, observation=None, drain=None)
        route.fulfill(json={'ok': True, 'result': copy.deepcopy(result)})

    page.route('**/api/pool-scheduler/*', api)
    try:
        page.locator('#open-pool-scheduler').click()
        expect(page.locator('#pool-scheduler-dialog')).to_be_visible()
        expect(page.locator('#pool-enable')).to_be_disabled()
        page.locator('#pool-stable').select_option('7')
        expect(page.locator('#pool-fallback option[value="99"]')).to_have_count(1)
        page.locator('#pool-welfare').select_option('8')
        page.locator('#pool-fallback').select_option('99')
        page.locator('#pool-preview').click()
        expect(page.locator('#pool-actions')).to_contain_text('优先使用快到期账号')
        assert not any(action in ['enable', 'configure', 'run'] for action, _ in calls)
        page.locator('#pool-intervalSeconds').fill('30')
        page.locator('#pool-observationSeconds').fill('90')
        page.locator('#pool-save').click()
        expect(page.locator('#pool-enable')).to_be_enabled()
        assert state['config']['intervalSeconds'] == 30 and state['config']['observationSeconds'] == 90 and not state['enabled']
        page.locator('#pool-enable').click()
        expect(page.locator('#pool-enable')).to_have_text('关闭并恢复临时并发')
        expect(page.locator('#pool-stable')).to_be_disabled()
        page.locator('#pool-run').click()
        expect(page.locator('#pool-actions')).to_contain_text('无需修改')
        state['observation'] = {'deadline': 1796000090000}
        page.locator('#pool-refresh').click()
        expect(page.locator('#pool-status')).to_contain_text('正在观察反弹')
        state.update(observation=None, drainBlockedReason='恢复后流量反弹或效果未确认，已暂停后续压流')
        page.locator('#pool-refresh').click()
        expect(page.locator('#pool-status')).to_contain_text('自动回流已暂停')
        page.locator('#pool-close').click()
        assert state['enabled'] is True, 'Closing the dialog must not stop the server scheduler'
        reject_status = True
        page.locator('#open-pool-scheduler').click()
        expect(page.locator('#pool-feedback')).to_contain_text('另一套')
        expect(page.locator('#pool-connection')).to_be_enabled()
        page.locator('#pool-connection').click()
        expect(page.locator('#pool-feedback')).to_have_text('已完成')
        assert state['enabled'] is False and any(action == 'connection' for action, _ in calls)
        expect(page.locator('#pool-intervalSeconds')).to_have_value('30')
        expect(page.locator('#pool-observationSeconds')).to_have_value('90')
        expect(page.locator('#pool-stable')).to_be_enabled()
        page.locator('#pool-intervalSeconds').fill('45')
        expect(page.locator('#pool-enable')).to_be_disabled()
        for width in [1280, 390, 320]:
            page.set_viewport_size({'width': width, 'height': 900})
            for selector in ['#pool-config', '#pool-fields', '.pool-buttons']:
                assert page.locator(selector).evaluate('(node) => node.scrollWidth <= node.clientWidth + 1'), selector
            assert page.locator('#pool-scheduler-dialog').bounding_box()['width'] <= width
            page.locator('#pool-scheduler-dialog').screenshot(path=str(ROOT / 'runtime' / f'pool-scheduler-{width}.png'))
        snapshot = page.evaluate('() => browserWorkspace.read()')
        assert all(not field.get('id', '').startswith('pool-') for field in snapshot['fields'])
        assert not errors, errors
    finally:
        context.close()


if __name__ == '__main__':
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            check(browser)
        finally:
            browser.close()
    print('PASS: scheduler configuration, preview, explicit enable, background observation, key rotation after auth failure, dirty guard and mobile layout')
