const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('playwright-core');
const { LaneLayout } = require('../out/graph/lanes');

function buildRows(n) {
  const layout = new LaneLayout();
  const subjects = [
    'feat(editor): 支持文件按目录查看历史',
    'Merge branch release into main',
    'fix(search): allow escaped characters in search terms',
    'perf(graph): 缓存分支轨道并减少重复计算',
    'refactor: extract formatting helpers',
    'docs: 补充快捷键和配置说明',
  ];
  const id = i => (0xc81d5a2e - 1234567 * i).toString(16).padEnd(40, '0');
  return Array.from({ length: n }, (_, i) => {
    const parents = i === n - 1 ? [] : i % 6 === 1 ? [id(i+2),id(i+1)] : i % 6 === 2 ? [id(i+2)] : [id(i+1)];
    const commit = { id: id(i), subject: subjects[i % 6], author: ['梁安','Ariel Yu','Sam Lee'][i%3],
      parents, time: 1724000000000 - i * 21600000 };
    return { ...commit, lane: layout.append(commit) };
  });
}

test('提交图渲染一万条记录，处理筛选、键盘定位、父提交、比较基准和历史页切换', { timeout: 60000 }, async t => {
  const browser = await chromium.launch({
    channel: process.env.GITLUME_BROWSER ? undefined : (process.platform === 'win32' ? 'msedge' : 'chrome'),
    executablePath: process.env.GITLUME_BROWSER,
    headless: true,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1190, height: 740 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  const css = fs.readFileSync('dist/ui/main.css', 'utf8');
  const js = fs.readFileSync('dist/ui/main.js', 'utf8');
  await page.setContent(`<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'nonce-ui-test'">
    <style>${css}</style><div id="app"></div>
    <script nonce="ui-test">
      window.requests = [];
      window.acquireVsCodeApi = () => ({postMessage: data => window.requests.push(data)});
    </script><script nonce="ui-test">${js.replaceAll('</script>', '<\\/script>')}</script>`);
  const update = data => page.evaluate(msg => window.dispatchEvent(new MessageEvent('message', { data: msg })), data);
  const last = () => page.evaluate(() => window.requests.at(-1));
  const shot = async name => {
    if (process.env.GITLUME_SCREENSHOTS) {
      await page.screenshot({ path: path.join(process.env.GITLUME_SCREENSHOTS, name + '.png') });
    }
  };
  assert.deepEqual(await last(), {type: 'ready'});
  const items = buildRows(10000);
  const refs = ['HEAD', 'main', 'origin/main', 'v2.0.0'].map((label,i) => ({
    label, id: items[i === 3 ? 3 : 0].id, kind: ['head','branch','remote','tag'][i], full: 'ref-' + i,
  }));
  const info = { repo: 'workbench', graph: true, refs, branch: 'main', ref: '' };
  await update({ type: 'init', info });
  await update({ type: 'page', items, more: false });
  await update({ type: 'busy', loading: false, locating: false });
  const changes = ['src/components/History.vue', 'src/app.ts', 'tests/history.spec.ts'].map((path, i) =>
    ({status: i === 2 ? 'A' : 'M', after:{ path, oid:'fake', mode:'100644' }}));
  const showDetail = async (i, base = items[i].parents[0]) => update({type: 'detail',
    value: { commit: items[i], message: items[i].subject + '\n\n增加目录过滤入口，保留选择的提交。', base, changes }});
  await showDetail(0);
  await page.locator('.details').waitFor();
  assert.ok(await page.locator('.item').count() < 55);
  await shot('graph');
  await page.getByRole('button', { name: '打开历史版本' }).first().click();
  assert.equal((await last()).action, 'view');
  await page.getByRole('button', {name: '与工作区比较'}).first().click();
  assert.equal((await last()).action, 'work');
  await page.locator('.file-path').first().click();
  assert.equal((await last()).action, 'diff');
  await page.locator('.item').nth(1).click();
  assert.equal((await last()).id, items[1].id);
  await showDetail(1);
  await page.locator('.meta select').selectOption(items[1].parents[1]);
  assert.equal((await last()).base, items[1].parents[1]);
  await showDetail(1);
  await page.locator('.pin').click();
  await page.locator('.item').nth(2).click();
  assert.equal((await last()).base, items[1].id);
  await showDetail(2, items[1].id);
  await page.keyboard.press('Escape');
  await page.locator('.author-select').selectOption('Ariel Yu');
  assert.ok(await page.locator('.item.dim').count() > 0);
  await page.getByRole('button', {name:'下个匹配'}).click();
  assert.equal((await last()).id, items[4].id);
  await update({type:'focus',id:items[9300].id});
  await page.locator('.item.selected').waitFor();
  assert.equal((await last()).id,items[9300].id);
  assert.ok(await page.locator('.item').count() < 55);
  await page.setViewportSize({width:410, height:640});
  await update({type:'init', info:{ ...info, graph:false, scope:{directory:true,path:'src'} }});
  await update({type:'page', items:items.slice(0,80).map(r=>({...r,lane:undefined})), more:true});
  await showDetail(0);
  await page.locator('.details').waitFor();
  await shot('narrow');
  await page.getByRole('button',{name:'提交图'}).click();
  assert.equal((await last()).type, 'graph');
  await page.locator('.scroll').evaluate(el => el.scrollTop = el.scrollHeight);
  await page.waitForFunction(() => window.requests.at(-1)?.type === 'more');
  await page.getByRole('listbox', { name: '提交列表' }).press('Enter');
  assert.equal((await last()).type, 'select');
  await page.getByRole('button', { name: '加载更多提交' }).press('Enter');
  assert.equal((await last()).type, 'more');
  assert.deepEqual(errors, []);
});
