'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const fs=require('node:fs'); const path=require('node:path'); const os=require('node:os');
const {SystemProxy,WindowsProxy,same}=require('../src/system-proxy.cjs');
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


function windowsSetup(t, previous={flags:5,server:'old-proxy:8080',bypass:'old-bypass',pac:'https://example.invalid/proxy.pac'}) {
  const h=setup(t), writes=[], backend=new WindowsProxy();let value=structuredClone(previous);
  // 运行真实 Windows 目标生成和事务逻辑，仅替换 WinINet 系统调用。
  backend.call=async request=>{
    if(request.action==='set') {value=structuredClone(request.value);writes.push(structuredClone(value));}
    return structuredClone(value);
  };
  h.proxy.backend=backend;
  return {...h,backend,writes,previous,get value(){return value;}};
}

test('Windows 系统代理使用统一地址和独立可解析的监听端口',()=>{
  const backend=new WindowsProxy();
  for(const port of [2080,2082,65535]) for(const bypassLAN of [true,false]) {
    const target=backend.target(port,bypassLAN);
    assert.equal(target.server,`127.0.0.1:${port}`);
    assert.equal(target.flags,3);assert.equal(target.pac,'');
    const parsed=new URL(`http://${target.server}`);assert.equal(parsed.hostname,'127.0.0.1');assert.equal(Number(parsed.port),port);
    if(bypassLAN) {assert.ok(target.bypass.includes('<local>'));assert.ok(target.bypass.includes('192.168.*'));}
    else assert.equal(target.bypass,'');
  }
});

test('Windows 启用后修改监听端口同步写入，关闭时恢复最初快照',async t=>{
  const h=windowsSetup(t);await h.proxy.enable(2080,true);assert.equal(h.value.server,'127.0.0.1:2080');
  await h.proxy.enable(2082,false);assert.equal(h.value.server,'127.0.0.1:2082');assert.equal(h.value.bypass,'');
  const state=JSON.parse(fs.readFileSync(h.proxy.file,'utf8'));assert.deepEqual(state.previous,h.previous);assert.deepEqual(state.applied,h.value);
  await h.proxy.disable();assert.deepEqual(h.value,h.previous);assert.equal(fs.existsSync(h.proxy.file),false);
});

test('Windows 旧版分协议快照可以安全恢复后再应用统一地址',async t=>{
  const previous={flags:1,server:'',bypass:'',pac:''},h=windowsSetup(t,previous);
  const old={...previous,flags:3,server:'http=127.0.0.1:2082;https=127.0.0.1:2082'};
  await h.backend.write(old);
  fs.mkdirSync(path.dirname(h.proxy.file),{recursive:true});fs.writeFileSync(h.proxy.file,JSON.stringify({key:h.proxy.key,previous,applied:old}));
  await h.proxy.enable(2082,true);assert.equal(h.value.server,'127.0.0.1:2082');
  await h.proxy.disable();assert.deepEqual(h.value,previous);
});

test('Windows 写入后回查不一致时回滚，不留下失效的本地代理',async t=>{
  const h=windowsSetup(t),original=h.backend.call;
  h.backend.call=async req=>{
    if(req.action==='set' && req.value.server==='127.0.0.1:2082') return original({action:'set',value:{...req.value,server:'127.0.0.1:9999'}});
    return original(req);
  };
  await assert.rejects(h.proxy.enable(2082,true),/回查不一致/);
  assert.deepEqual(h.value,h.previous);assert.equal(h.proxy.owned,false);assert.equal(fs.existsSync(h.proxy.file),false);
});
