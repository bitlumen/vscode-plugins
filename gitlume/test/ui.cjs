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

async function openPage(t) {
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
  return {page, update, last, shot, errors};
}

test('提交图渲染一万条记录，处理筛选、键盘定位、父提交、比较基准和历史页切换', { timeout: 60000 }, async t => {
  const {page, update, last, shot, errors} = await openPage(t);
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
  await update({type:'focus', id:items[3].id});
  assert.equal((await last()).base, items[1].id);
  await showDetail(3, items[1].id);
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

test('从编辑器定位提交时清除比较、作者和未完成的搜索，显示目标提交详情', async t => {
  const {page, update, last, errors} = await openPage(t);
  const items = buildRows(12);
  await update({type:'init', info:{ repo:'sample', graph:true, refs:[], branch:'main', ref:'' }});
  await update({type:'page', items, more:true});
  const show = (i, base) => update({type:'detail', value:{commit:items[i], message:'body', base, changes:[]}});
  await show(0, items[0].parents[0]);
  await page.locator('.pin').click();
  await show(0, items[0].parents[0]);
  await page.getByRole('button', {name:'收起详情'}).click();
  const search = page.getByRole('searchbox', {name:'搜索提交'});
  await search.fill('no-matches');
  await page.locator('.author-select').selectOption('Sam Lee');
  await search.press('Enter');
  assert.equal((await last()).type, 'more');
  await update({type:'focus', id:items[1].id, external:true});
  await update({type:'busy', loading:false, locating:false});
  assert.deepEqual(await last(), {type:'select', id:items[1].id, base:undefined});
  await show(1, items[1].parents[0]);
  assert.equal(await page.locator('.summary h2').textContent(), items[1].subject);
  assert.equal(await search.inputValue(), '');
  assert.equal(await page.locator('.author-select').inputValue(), '');
  assert.equal(await page.locator('.notice').count(), 0);
  assert.deepEqual(errors, []);
});

test('变更树支持紧凑路径、键盘、筛选与恢复折叠，切换列表和比较版本保持原始索引', { timeout: 60000 }, async t => {
  const {page, update, last, shot, errors} = await openPage(t);
  const items = buildRows(6);
  const info = {repo:'sample', graph:true, refs:[], branch:'main', ref:''};
  const entry = path => ({path, mode:'100644', oid:'fake'});
  const old = '原始/<note> [1].txt';
  const moved = 'src/目录/项目 & 标签/同名.txt';
  const changes = [
    {status:'D', before:entry('test/同名.txt')},
    {status:'A', after:entry('README.md')},
    {status:'M', after:entry('src/目录/app.ts')},
    {status:'R100', before:entry(old), after:entry(moved)},
    {status:'M', after:entry('src/目录/项目 & 标签/中文.ts')},
  ];
  const start = async (options, pair) => {
    await update({type:'init', info:{...info, ...options}});
    await update({type:'page', items, more:false});
    await update({type:'busy', loading:false, locating:false});
    await update({type:'detail', value:{commit:items[0], message:'body', base:items[1].id, changes, pair}});
  };
  await start({});
  const folder = title => page.locator('.folder-row').filter({hasText:title}).first();
  const src = folder('src/目录');
  const search = page.getByRole('searchbox', {name:'筛选变更文件'});
  const button = name => page.getByRole('button', {name, exact:true});
  const file = path => page.locator('.file-path').filter({ hasText:path }).first();
  const count = () => page.locator('.change').count();
  const check = async (index, action) => assert.deepEqual(await last(), {
    type:'change', index, action, id:items[0].id, base:items[1].id,
  });
  assert.equal(await count(), 5);
  assert.equal(await src.getAttribute('aria-label'), 'src/目录 · 3 个变更文件');
  assert.equal(await src.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('.changes note').count(), 0);
  await shot('change-tree');
  await src.press('ArrowRight');
  assert.equal(await page.locator(':focus').getAttribute('title'), 'src/目录/项目 & 标签');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await count(), 3);
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.locator(':focus').getAttribute('title'), 'src/目录');
  await page.keyboard.press('Enter');
  assert.equal(await count(), 2);
  await search.fill('原始');
  assert.equal(await count(), 1);
  assert.equal(await page.locator('.folder-row').getAttribute('aria-expanded'), 'true');
  const renamed = file(old);
  assert.ok((await renamed.innerText()).includes(moved));
  await renamed.click();
  await check(3, 'diff');
  for (const [label, action] of [['打开历史版本','view'], ['与工作区比较','work'], ['查看文件历史','history']]) {
    await button(label).click();
    await check(3, action);
  }
  await search.press('Escape');
  assert.equal(await src.getAttribute('aria-expanded'), 'false');
  assert.equal(await count(), 2);
  await src.click();
  assert.equal(await folder('项目 & 标签').getAttribute('aria-expanded'), 'false');
  await button('全部折叠').click();
  assert.equal(await count(), 1);
  await file('README.md').click();
  await check(1, 'diff');
  const n = await page.evaluate(() => window.requests.length);
  await button('以列表查看').press('Enter');
  assert.equal(await page.locator(':focus').getAttribute('aria-label'), '以树形查看');
  assert.deepEqual(await page.evaluate(start => window.requests.slice(start), n), [{type:'changeView', mode:'list'}]);
  assert.equal(await page.locator('.folder-row').count(), 0);
  await file('test/同名.txt').click();
  await check(0, 'diff');
  await button('以树形查看').click();
  assert.deepEqual(await last(), {type:'changeView', mode:'tree'});
  assert.equal(await count(), 1);
  await button('全部展开').click();
  assert.equal(await count(), 5);
  await update({type:'changeView', mode:'list'});
  assert.equal(await page.locator('.folder-row').count(), 0);
  await page.setViewportSize({width:320, height:640});
  await start({graph:false, scope:{path:'原始', directory:true}, changeView:'list'});
  assert.equal(await button('以树形查看').count(), 1);
  assert.equal(await count(), 1);
  await renamed.click();
  await check(3, 'diff');
  await button('显示全部').click();
  assert.equal(await count(), 5);
  await button('以树形查看').click();
  await button('仅当前路径').click();
  assert.equal(await count(), 1);
  await shot('change-tree-narrow');
  assert.ok(await page.locator('.changes').evaluate(node =>
    [node, ...node.querySelectorAll('.changes-top,.file-list,.change,.folder-row')].every(el => el.scrollWidth <= el.clientWidth)));
  await start({graph:false, scope:{path:moved, directory:false}}, changes[3]);
  await renamed.press('Enter');
  await check(-1, 'diff');
  await button('以列表查看').click();
  await button('与工作区比较').click();
  await check(-1, 'work');
  await button('显示全部').click();
  await renamed.click();
  await check(3, 'diff');
  assert.deepEqual(errors, []);
});

test('大量文件分页渲染，越过 100 行或筛选到末项时保持文件和操作对应', async t => {
  const {page, update, last, errors} = await openPage(t);
  const items = buildRows(6);
  const changes = Array.from({length:5000}, (_, i) =>
    ({status:'M', after:{path:'lib/helpers/part-' + (5000-i) + '.ts', mode:'100644', oid:'fake'}}));
  await update({type:'init', info:{repo:'sample', graph:true, refs:[], branch:'main', ref:''}});
  await update({type:'page', items, more:false});
  await update({type:'detail', value:{commit:items[0], message:'body', base:items[1].id, changes}});
  assert.equal(await page.locator('.file-path').count(), 99);
  await page.locator('.file-path').last().press('ArrowDown');
  assert.equal(await page.locator('.file-path').count(), 199);
  assert.equal(await page.locator(':focus').innerText(), 'part-100.ts');
  await page.keyboard.press('Enter');
  assert.equal((await last()).index, 4900);
  await page.getByRole('button', {name:/继续显示/}).click();
  assert.equal(await page.locator(':focus').innerText(), 'part-200.ts');
  await page.getByRole('button', {name:'全部折叠'}).click();
  await page.getByRole('searchbox', {name:'筛选变更文件'}).fill('PART-1.TS');
  await page.locator('.file-path').click();
  assert.equal((await last()).index, 4999);
  await page.getByRole('button', {name:'以列表查看'}).click();
  await page.getByRole('button', {name:'查看文件历史'}).click();
  assert.equal((await last()).index, 4999);
  assert.deepEqual(errors, []);
});
