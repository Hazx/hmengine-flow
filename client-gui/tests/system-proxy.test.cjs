'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const fs=require('node:fs'); const path=require('node:path'); const os=require('node:os');
const {SystemProxy,same}=require('../src/system-proxy.cjs');
function setup(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hmflow-proxy-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const backend={ value:{server:'original'},async read(){return structuredClone(this.value);},async write(v){this.value=structuredClone(v);},target(port){return {server:`127.0.0.1:${port}`};}};
  const proxy=new SystemProxy(dir,'test-key',backend); proxy.lock=path.join(dir,'proxy.lock'); return {dir,backend,proxy};
}
test('退出恢复原代理，修改本机端口仍只保存最初快照',async t=> {
  const {backend,proxy}=setup(t); await proxy.enable(2079,true); await proxy.enable(2081,true);
  assert.equal(backend.value.server,'127.0.0.1:2081'); await proxy.disable(); assert.equal(backend.value.server,'original');
});
test('其他软件改动后退出不覆盖其代理设置',async t=> {
  const {backend,proxy}=setup(t); await proxy.enable(2079,true); backend.value={server:'another-tool'}; await proxy.disable(); assert.equal(backend.value.server,'another-tool');
});
test('第二个实例不能接管第一个实例的代理',async t=> {
  const {dir,backend,proxy}=setup(t); await proxy.enable(2079,true);
  const other=new SystemProxy(path.join(dir,'copy'),'other-key',backend); other.lock=proxy.lock;
  await assert.rejects(other.enable(2080,true),/另一个实例/); await proxy.disable();
});
test('平台快照比较不依赖对象键顺序',()=>assert.equal(same({a:1,b:2},{b:2,a:1}),true));
test('复制运行目录不会恢复原实例持有的系统代理',async t=> {
  const {dir,backend,proxy}=setup(t); await proxy.enable(2079,true);
  const other=new SystemProxy(path.join(dir,'copy'),'copy-key',backend); other.lock=proxy.lock;
  fs.mkdirSync(path.dirname(other.file),{recursive:true}); fs.copyFileSync(proxy.file,other.file);
  await other.recover(); assert.equal(backend.value.server,'127.0.0.1:2079'); assert.ok(fs.existsSync(proxy.lock)); await proxy.disable();
});
test('接管已退出实例时先恢复快照，避免退出后指回死端口',async t=> {
  const {backend,proxy}=setup(t); backend.value={server:'127.0.0.1:9999'};
  fs.writeFileSync(proxy.lock,JSON.stringify({pid:2147483647,key:'dead',snapshot:{previous:{server:'original'},applied:{server:'127.0.0.1:9999'}}}));
  await proxy.enable(2079,true); await proxy.disable(); assert.equal(backend.value.server,'original');
});
