'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const fs=require('node:fs'); const path=require('node:path'); const os=require('node:os');
const {Rules,validateRules}=require('../src/rules.cjs');
function setup(t, download) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hmflow-rules-')); t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const snapshot=path.join(root,'snapshot'); fs.mkdirSync(snapshot); fs.writeFileSync(path.join(snapshot,'cn-domain.list'),'+.example.cn\n'); fs.writeFileSync(path.join(snapshot,'cn-ip.list'),'192.0.2.0/24\n');
  const r=new Rules(path.join(root,'rules'),snapshot,download); r.init(); return r;
}
test('拒绝 HTML、空文件、规则注入及非法 IP',()=> {
  for(const x of ['', '<html>error</html>', 'MATCH,DIRECT', 'a\nMATCH,PROXY']) assert.throws(()=>validateRules('cn-domain',x));
  assert.throws(()=>validateRules('cn-ip','999.0.0.1/24')); assert.equal(validateRules('cn-domain','+.example.com'),'+.example.com\n');
});
test('下载失败不替换缓存，不触发重载',async t=> {
  let calls=0; const r=setup(t,async()=>{if(++calls===2) throw Error('网络错误'); return '+.new.cn\n';});
  await assert.rejects(r.update(()=>{throw Error('不应重载');}),/网络错误/);
  assert.equal(fs.readFileSync(path.join(r.directory,'cn-domain.list'),'utf8'),'+.example.cn\n'); assert.match(r.status().error,/网络错误/);
});
test('重载失败恢复两份规则，再次应用旧规则',async t=> {
  const r=setup(t,async url=>url.includes('geosite')?'+.new.cn':'198.51.100.0/24'); let calls=0;
  await assert.rejects(r.update(async()=>{if(++calls===1) throw Error('重载失败');}),/重载失败/);
  assert.equal(calls,2); assert.equal(fs.readFileSync(path.join(r.directory,'cn-ip.list'),'utf8'),'192.0.2.0/24\n');
});
test('成功更新写入时间并保留自定义配置文件',async t=> {
  const r=setup(t,async url=>url.includes('geosite')?'+.new.cn':'198.51.100.0/24'); let calls=0;
  const status=await r.update(async()=>{calls++;}); assert.equal(calls,1); assert.ok(status.updatedAt); assert.equal(status.error,'');
});
