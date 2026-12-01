import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import time

from playwright.sync_api import expect, sync_playwright
from background_tasks import ROOT, TOKEN, port


def run(artifacts):
    artifacts.mkdir(parents=True, exist_ok=False)
    home = artifacts / 'home'
    config = home / '.pmbrain'
    config.mkdir(parents=True)
    root = artifacts / '测试资料'
    meetings = root / '会议纪要'
    meetings.mkdir(parents=True)
    first_file = meetings / '甲.md'
    second_file = meetings / '乙.md'
    first_file.write_text('# 项目甲\n\n隔离资料甲。', encoding='utf-8')
    second_file.write_text('# 项目乙\n\n隔离资料乙。', encoding='utf-8')
    (meetings / '扫描件.pdf').write_bytes(b'local-only-test')
    (config / 'config.json').write_text(json.dumps({
        'engine': 'pglite', 'database_path': str(home / 'db'),
        'model_usage': {'embedding_enabled': False, 'generative_enabled': False},
    }), encoding='utf-8')
    env = {key: value for key, value in os.environ.items()
           if not key.startswith(('PMBRAIN_', 'GBRAIN_')) and not key.endswith('_API_KEY') and key != 'DATABASE_URL'}
    env.update(PMBRAIN_HOME=str(home), GBRAIN_HOME=str(home), PMBRAIN_ADMIN_BOOTSTRAP_TOKEN=TOKEN)
    bun = shutil.which('bun')
    init = ('import {PGLiteEngine} from "./src/core/pglite-engine.ts"; import {loadConfig} from "./src/core/config.ts"; '
            'const engine=new PGLiteEngine(); await engine.connect(loadConfig()); await engine.initSchema(); '
            'await engine.putPage("control", {type:"note",title:"保留资料",compiled_truth:"本次批量操作的对照资料"}); '
            'await engine.disconnect();')
    with (artifacts / 'init.log').open('w', encoding='utf-8') as log:
        subprocess.run([bun, '--eval', init], cwd=ROOT, env=env, stdout=log, stderr=log, check=True, timeout=60)
    service_port = port()
    origin = f'http://127.0.0.1:{service_port}'
    with (artifacts / 'service.log').open('w', encoding='utf-8') as log:
        service = subprocess.Popen([bun, 'src/cli.ts', 'serve', '--http', '--port', str(service_port), '--suppress-bootstrap-token'],
                                   cwd=ROOT, env=env, stdout=log, stderr=log)
        try:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(channel='msedge', headless=True)
                context = browser.new_context(viewport={'width': 1440, 'height': 950})
                deadline = time.time() + 50
                while time.time() < deadline:
                    try:
                        if context.request.post(origin + '/admin/login', data={'token': TOKEN}, timeout=1500).ok:
                            break
                    except Exception:
                        pass
                    if service.poll() is not None:
                        raise AssertionError('隔离服务启动失败')
                    time.sleep(0.2)
                else:
                    raise AssertionError('隔离服务启动超时')
                page = context.new_page()
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.goto(origin + '/admin/#data')
                print('Opened', origin + '/admin/#data', flush=True)
                tree = page.get_by_role('navigation', name='资料目录')
                expect(tree.get_by_role('button', name='全部资料')).to_be_visible()
                expect(page.get_by_role('tab', name='原始资料')).to_have_attribute('aria-selected', 'true')
                expect(page.get_by_text('保留资料', exact=True)).to_be_visible()
                page.evaluate("document.documentElement.dataset.theme = 'dark'")
                page.screenshot(path=str(artifacts / 'library.png'))
                page.get_by_role('button', name='连接文件夹').click()
                page.get_by_label('本机文件夹路径').fill(str(root))
                tree.get_by_role('button', name='连接', exact=True).click()
                tree.get_by_role('button', name='会议纪要', exact=True).click()
                expect(page.get_by_role('row', name='查看 项目甲').get_by_text('已入库')).to_be_visible(timeout=45000)
                expect(page.get_by_role('row', name='查看 项目乙').get_by_text('已入库')).to_be_visible()
                expect(page.get_by_text('扫描件.pdf').locator('xpath=ancestor::tr').get_by_text('仅本地')).to_be_visible()
                page.get_by_role('button', name='批量删除').click()
                page.get_by_role('checkbox', name='全选当前页资料').check()
                expect(page.get_by_text('已选 2 份', exact=True)).to_be_visible()
                tree.get_by_role('button', name='全部资料').click()
                expect(page.get_by_text('已选 0 份', exact=True)).to_be_visible()
                tree.get_by_role('button', name='会议纪要', exact=True).click()
                page.get_by_role('checkbox', name='全选当前页资料').check()
                page.get_by_role('button', name='移到回收站').click()
                confirmation = page.get_by_role('dialog', name='将 2 份资料移到回收站？')
                expect(confirmation.get_by_text('项目甲', exact=True)).to_be_visible()
                page.keyboard.press('Escape')
                expect(page.get_by_text('已选 2 份', exact=True)).to_be_visible()
                page.get_by_role('button', name='移到回收站').click()
                confirmation.get_by_role('button', name='移到回收站').click()
                expect(page.get_by_text('已移出知识库', exact=True)).to_have_count(2)
                print('Initial sync and batch trash passed', flush=True)
                assert first_file.exists() and second_file.exists()
                (meetings / '新增.md').write_text('# 新增资料\n\n观察后台增量同步。', encoding='utf-8')
                expect(page.get_by_role('row', name='查看 新增资料').get_by_text('已入库')).to_be_visible(timeout=55000)
                expect(page.get_by_text('已移出知识库', exact=True)).to_have_count(2)
                page.get_by_role('tab', name='回收站').click()
                page.get_by_role('row', name='查看 项目甲').click()
                page.get_by_role('button', name='撤销删除').click()
                page.get_by_role('tab', name='原始资料').click()
                expect(page.get_by_role('row', name='查看 项目甲')).to_be_visible()
                page.reload()
                expect(tree.get_by_role('button', name='测试资料', exact=True)).to_be_visible()
                expect(page.get_by_text('保留资料', exact=True)).to_be_visible()
                page.set_viewport_size({'width': 1100, 'height': 780})
                page.get_by_role('button', name='一次性导入', exact=True).click()
                expect(page.get_by_role('button', name='关闭添加资料')).to_be_visible()
                assert not errors, errors
                browser.close()
        finally:
            service.terminate()
            try:
                service.wait(timeout=8)
            except subprocess.TimeoutExpired:
                service.kill()
                service.wait()
    print('PASS: live folder connection, automatic initial and incremental imports, scoped batch trash, recycle restore and reload')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--artifacts-dir', type=Path, required=True)
    run(parser.parse_args().artifacts_dir.resolve())
