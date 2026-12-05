'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const http=require('node:http');const os=require('node:os');const path=require('node:path');const {randomUUID}=require('node:crypto');const {once}=require('node:events');
const {Core}=require('../src/core.cjs');

async function fixture(t) {
  const endpoint=process.platform==='win32'?`\\\\.\\pipe\\hmflow-probe-${randomUUID()}`:path.join(os.tmpdir(),`hf-${randomUUID().slice(0,12)}.sock`);
  const responses={status:200,body:{delay:31}},requests=[];
  const server=http.createServer((req,res)=>{
    requests.push(new URL(req.url,'http://localhost'));
    res.writeHead(responses.status,{'Content-Type':'application/json'});res.end(JSON.stringify(responses.body));
  });
  server.listen(endpoint);await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const core=Object.assign(Object.create(Core.prototype),{endpoint,running:true,child:{marker:'existing core'}});
  return {core,responses,requests};
}

test('测速仅请求指定线路的服务端内部端点，不改变运行核心或线路',async t=>{
  const {core,requests}=await fixture(t),child=core.child,id='12345678-1234-1234-1234-123456789012';
  assert.equal(await core.latency(id),31);
  assert.equal(requests.length,1);assert.equal(requests[0].pathname,`/proxies/${id}/delay`);
  assert.equal(requests[0].searchParams.get('url'),'http://latency.hmengine-flow.invalid/ping');
  assert.equal(requests[0].searchParams.get('expected'),'204');assert.equal(requests[0].searchParams.get('timeout'),'8000');
  assert.equal(core.child,child);assert.equal(core.running,true);
});

test('测速区分未启用端点、超时和不存在的线路，失败不结束核心',async t=>{
  const {core,responses}=await fixture(t),child=core.child;
  for(const [status,pattern] of [[503,/FLOW_LATENCY_ENABLED/],[504,/超时/],[404,/线路不存在/],[500,/HTTP 500/]]) {
    responses.status=status;
    await assert.rejects(core.latency('test-line'),pattern);
    assert.equal(core.child,child);assert.equal(core.running,true);
  }
});

test('测速拒绝缺失、零或非整数延迟',async t=>{
  const {core,responses}=await fixture(t);
  for(const value of [undefined,0,-1,1.5,'31',70000]) {
    responses.body={delay:value};await assert.rejects(core.latency('test-line'),/响应无效/);
  }
});
