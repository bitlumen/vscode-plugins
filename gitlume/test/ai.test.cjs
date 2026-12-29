const {test} = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { fixture } = require('./repository.cjs');
const { staged } = require('../out/commit/state');
const { reviewDiff, suspectedSecret } = require('../out/ai/diff');
const { endpoint, secretId, buildPayload, complete } = require('../out/ai/model');
const { UserError, Cancelled } = require('../out/git/client');
const { previewHtml, groupsHtml } = require('../out/ai/reviewPage');
const { validateGroups } = require('../out/commit/split');

test('拆分说明在 JSON 解码后仍须检查当前密钥，不能进入分组预览', async t => {
  const key = 'test-key-marker';
  const content = JSON.stringify({groups: [
    { message: 'ordinary', files: [0] }, { message: 'second ' + key, files: [1] }
  ]}).replace('test-', '\\u0074est-');
  const url = await server(t, (_, res) => res.end(JSON.stringify({ choices: [{ message: { content } }] })));
  const message = await complete(url, key, {}, 2500, new AbortController().signal);
  assert.throws(() => validateGroups(message, [0, 1], key), error =>
    error instanceof UserError && !error.message.includes(key) && error.message.includes('凭据'));
  assert.equal(validateGroups(message, [0, 1], 'unrelated')[1].message, 'second ' + key);
});

const prefs = {
  excludes:['**/private/**'], maxChars:2400, language:'English', ticket:true,
  prompt:'team instructions', template:'type: summary',
};
const model = {name:'mock',model:'unit-test',baseUrl:'http://localhost:11434/v1'};

test('预览和分组编辑页面按纯文本显示文件名、差异、服务信息和模型输出',()=>{
  const marker = '<data>example & note</data>';
  const nonce = 'test-page';
  const page = previewHtml({
    root:marker, url:marker, mode:'draft', total:2,
    reviewed:{diff:marker,included:[0],skipped:[{file:marker,reason:'excluded'}]},
    payload:buildPayload({...model,model:marker},prefs,'main',marker,'draft'),
  },nonce);
  const groups = groupsHtml(marker,[{status:'M',after:{path:marker}}],[{message:marker,files:[0]}],nonce);
  for (const html of [page,groups]) {
    assert.ok(html.includes('&lt;data&gt;example &amp; note&lt;/data&gt;'));
    assert.ok(!html.includes(marker));
    assert.ok(html.includes("default-src 'none'"));
    assert.ok(html.includes("script-src 'nonce-test-page'"));
  }
});

async function server(t, handler) {
  const instance = http.createServer(handler);
  await new Promise(resolve=>instance.listen(0,'127.0.0.1',resolve));
  t.after(()=>{ instance.closeAllConnections(); instance.close(); });
  return 'http://127.0.0.1:' + instance.address().port;
}

test('模型地址限制、凭据隔离、语言、模板及需求编号',()=>{
  assert.equal(endpoint(model.baseUrl),'http://localhost:11434/v1/chat/completions');
  assert.equal(endpoint('https://service.example.invalid/v1/chat/completions/'),'https://service.example.invalid/v1/chat/completions');
  assert.equal(endpoint('http://[::1]:8888/',true),'http://[::1]:8888/v1/chat/completions');
  for(const url of ['file:///data','http://example.invalid','https://name:pw@example.invalid','https://example.invalid/?secret=value','http://localhost.example.invalid']) {
    assert.throws(()=>endpoint(url), UserError);
  }
  assert.throws(()=>endpoint('https://example.invalid',true),UserError);
  assert.notEqual(secretId(model),secretId({...model,baseUrl:'https://example.invalid'}));
  assert.notEqual(secretId(model),secretId({...model,name:'second'}));
  const prompt=buildPayload(model,prefs,'feature/ABC-123/work','diff','draft').messages[0].content;
  for(const text of ['team instructions','English','type: summary','ABC-123'])assert.ok(prompt.includes(text));
  assert.ok(!prompt.includes('feature/'));
  assert.ok(suspectedSecret('Authorization: Bearer abcdefghijk'));
});

test('只发送审核后的暂存差异，排除未暂存内容、环境变量、密钥、二进制、锁文件、私有目录和产物',async t=>{
  const { git, run, write, commit } = fixture(t);
  write('code.ts','base\n'); commit('initial');
  write('code.ts','included\n');
  write('.env.local','env-only');
  write('sub/credentials.json','private-only');
  write('keys.txt','password = "sensitive-test-value"');
  write('sub/private/info','explicit-only');
  write('demo.pem','key-only');
  write('package-lock.json','lock-only');
  write('dist/ui.js','build-only');
  write('a.bin',Buffer.from([0,1,2,3]));
  run('add','-f','.');
  write('code.ts','unstaged-only\n');
  const state = await staged(git);
  const reviewed = await reviewDiff(git,state,prefs,false);
  assert.equal(reviewed.included.length,1);
  assert.equal(reviewed.skipped.length,8);
  let seen;
  const url = await server(t,async(req,res)=>{
    let data='';
    for await(const chunk of req)data+=chunk;
    seen={body:JSON.parse(data),auth:req.headers.authorization,path:req.url};
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({choices:[{message:{content:'fix: handle updates'}}]}));
  });
  const payload = buildPayload(model,prefs,'main',reviewed.diff,'draft');
  assert.equal(await complete(url,'dummy-test-value',payload,5000,new AbortController().signal),'fix: handle updates');
  assert.equal(seen.path,'/v1/chat/completions');
  assert.equal(seen.auth,'Bearer dummy-test-value');
  assert.deepEqual(seen.body,payload);
  assert.match(seen.body.messages[1].content,/included/);
  assert.doesNotMatch(JSON.stringify(seen.body),/only|sensitive-test-value|dummy-test-value|\.env|pem|a\.bin/);
  await assert.rejects(reviewDiff(git,state,prefs,true),/至少两项/);
});

test('自定义排除规则无效时停止处理，不将配置错误当作允许发送', async () => {
  const state = { head: '', changes: [{ status: 'A', after: { path: 'demo.txt' } }] };
  const git = { text: async () => 'diff --git a/demo.txt b/demo.txt\n+test' };
  for (const excludes of [['**/[broken'], ['**/a/**', 42], ['  '], 'private/**']) {
    await assert.rejects(reviewDiff(git, state, { ...prefs, excludes }, false),
      error => error instanceof UserError && /排除规则/.test(error.message));
  }
  await assert.rejects(reviewDiff(git, state, { ...prefs, maxChars: NaN }, false), /输入上限/);
});

test('模型请求排除凭据目录、容器登录配置和自定义的仓库根路径', async t => {
  const { git, run, write } = fixture(t);
  const files = ['.ssh/config', 'home/.aws/config', '.docker/config.json', '.kube/config',
    'prod.env', 'private/data.txt', 'src/service-account-dev.json'];
  for (const file of files) write(file, 'private-content');
  write('src/visible.ts', 'public-content');
  run('add', '-f', '.');
  const reviewed = await reviewDiff(git, await staged(git), { ...prefs, excludes: ['/private/**'] }, false);
  assert.equal(reviewed.skipped.length, files.length);
  assert.match(reviewed.diff, /public-content/);
  assert.doesNotMatch(reviewed.diff, /private-content/);
});

test('文件替换成同名目录时不通过父路径带出被排除的子文件',async t=>{
  const {git,run,write,commit}=fixture(t);
  write('settings','base'); commit('initial');
  run('rm','settings');
  write('settings/.env','private-nested-content');
  write('settings/a.ts','inside-folder');
  write('settings-extra.ts','safe-neighbor');
  run('add','-f','.');
  const review=await reviewDiff(git,await staged(git),prefs,false);
  assert.equal(review.included.length,1);
  assert.equal(review.skipped.length,3);
  assert.match(review.diff,/safe-neighbor/);
  assert.doesNotMatch(review.diff,/private-nested-content|inside-folder|\.env/);
});

test('改名前后的敏感路径都过滤，截断前检查整份差异，全部排除时不发起请求',async t=>{
  const { git, run, write, commit } = fixture(t);
  write('.env','secret value');
  run('add','-f','.env');
  commit('test');
  run('mv','.env','normal.txt');
  write('large.txt','a'.repeat(4000)+'\napi_key="not-for-transmission"\n');
  run('add','large.txt');
  await assert.rejects(reviewDiff(git,await staged(git),prefs,false),/没有可发送/);
  write('large.txt','b'.repeat(4000));
  run('add','large.txt');
  const review = await reviewDiff(git,await staged(git),prefs,false);
  assert.ok(review.diff.length<=prefs.maxChars);
  assert.match(review.diff,/截断/);
  assert.doesNotMatch(review.diff,/secret value/);
});

test('模型明确标记为未完成、拒绝或工具调用的结果不能用作提交说明', async t => {
  const content = 'private partial output';
  const replies = [
    { choices: [{ finish_reason: 'length', message: { content } }] },
    { choices: [{ finish_reason: 'content_filter', message: { content } }] },
    { choices: [{ message: { content, refusal: 'declined' } }] },
    { choices: [{ message: { content, tool_calls: [{ id: 'tool' }] } }] },
    { choices: [{ message: { content, function_call: { name: 'tool' } } }] },
    { error: { message: content }, choices: [{ message: { content } }] },
  ];
  let next = 0;
  const url = await server(t, (_, res) => {
    if (next === replies.length) {
      return res.end(Buffer.concat([Buffer.from('{"choices":[{"message":{"content":"'), Buffer.from([0xff]),
        Buffer.from('"}}]}')]));
    }
    res.end(JSON.stringify(replies[next++]));
  });
  const payload = buildPayload(model, prefs, 'main', 'example', 'auto');
  for (const _ of replies) {
    await assert.rejects(complete(url, undefined, payload, 3000, new AbortController().signal),
      error => error instanceof UserError && !error.message.includes(content));
  }
  await assert.rejects(complete(url, undefined, payload, 3000, new AbortController().signal), /UTF-8/);
});

test('服务重定向、空消息、错误响应、超时和用户取消不回填也不泄露错误正文',async t=>{
  const calls=[];
  const url=await server(t,(req,res)=>{
    calls.push(req.url);
    if(req.url.startsWith('/timeout'))return;
    if(req.url.startsWith('/fence')) {
      res.end(JSON.stringify({choices:[{message:{content:'```text\n \n```'}}]}));
      return;
    }
    if(req.url.startsWith('/redirect'))res.writeHead(302,{Location:'/destination'});
    if(req.url.startsWith('/fail'))res.writeHead(403);
    res.end(req.url.startsWith('/empty')?'{}':'private server response');
  });
  const payload=buildPayload(model,prefs,'main','hello','draft');
  const run=(p,ms=3000,signal=new AbortController().signal)=>complete(url+'/'+p,undefined,payload,ms,signal);
  await assert.rejects(run('redirect'),/重定向/);
  assert.ok(!calls.includes('/destination'));
  await assert.rejects(run('fail'),e=>e.message.includes('403')&&!e.message.includes('private'));
  await assert.rejects(run('empty'),/模型回复/);
  await assert.rejects(run('fence'),/有效的提交说明/);
  await assert.rejects(run('timeout',50),/超时/);
  const abort=new AbortController();
  const pending=run('timeout',5000,abort.signal);
  abort.abort();
  await assert.rejects(pending,Cancelled);
});
