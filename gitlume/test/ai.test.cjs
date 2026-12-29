const {test} = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { fixture } = require('./repository.cjs');
const { staged } = require('../out/commit/state');
const { reviewDiff, suspectedSecret } = require('../out/ai/diff');
const { endpoint, secretId, buildPayload, complete } = require('../out/ai/model');
const { UserError, Cancelled } = require('../out/git/client');
const { previewHtml, groupsHtml } = require('../out/ai/reviewPage');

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
