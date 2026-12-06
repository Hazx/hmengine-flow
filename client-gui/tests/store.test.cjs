'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const fs=require('node:fs'); const path=require('node:path'); const os=require('node:os');
const {Store,portableRoot}=require('../src/store.cjs');
const {defaults}=require('../src/model.cjs');

function legacy() {
  const c=defaults();c.schema=1;delete c.upstream;
  c.lines=[{id:'12345678-1234-1234-1234-123456789012',name:'first',host:'203.0.113.1',port:8443,password:'secret',trust:'system',
    upstream:{enabled:true,host:'192.0.2.10',port:3128,username:'first-user',password:'first-password'}}];
  c.lines.push({...c.lines[0],id:'22345678-1234-1234-1234-123456789012',name:'second',upstream:{enabled:false,host:'',port:8080,username:'',password:''}});
  c.selected=c.lines[1].id;return c;
}
function directory(t) {
  const value=fs.mkdtempSync(path.join(os.tmpdir(),'hmflow-migrate-'));
  t.after(()=>fs.rmSync(value,{recursive:true,force:true}));return value;
}

test('缺少 schema 和线路字段的旧配置保留原有默认行为',t=>{
  const dir=directory(t);fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify({port:2090}));
  const store=new Store(dir);assert.equal(store.config.schema,2);assert.equal(store.config.port,2090);
  assert.deepEqual(store.config.lines,[]);assert.deepEqual(store.config.upstream,defaults().upstream);
});

test('旧配置按选中线路迁移、精确保留备份且重启不重复迁移',t=>{
  const dir=directory(t),input=legacy(),file=path.join(dir,'config.json');
  const original=Buffer.from(JSON.stringify(input,null,2)+'\r\n');fs.writeFileSync(file,original);
  const store=new Store(dir);assert.equal(store.config.schema,2);assert.deepEqual(store.config.upstream,input.lines[1].upstream);
  assert.ok(store.config.lines.every(l=>l.upstream===undefined));assert.match(store.migrationNotice,/不同的上游/);
  const backups=fs.readdirSync(dir).filter(n=>n.endsWith('.backup.json'));assert.equal(backups.length,1);
  assert.deepEqual(fs.readFileSync(path.join(dir,backups[0])),original);
  if(process.platform!=='win32') assert.equal(fs.statSync(path.join(dir,backups[0])).mode&0o777,0o600);
  const reloaded=new Store(dir);assert.deepEqual(reloaded.config,store.config);assert.equal(reloaded.migrationNotice,'');
  assert.equal(fs.readdirSync(dir).filter(n=>n.endsWith('.backup.json')).length,1);
});

test('未选中时采用第一条线路，一致代理无需冲突提示，既有备份不覆盖',t=>{
  const dir=directory(t),input=legacy();input.selected='';input.lines[1].upstream={...input.lines[0].upstream};
  const previous=path.join(dir,'config.schema-1.existing.backup.json');fs.writeFileSync(previous,'keep');
  fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify(input));const store=new Store(dir);
  assert.deepEqual(store.config.upstream,input.lines[0].upstream);assert.equal(store.migrationNotice,'');
  assert.equal(fs.readFileSync(previous,'utf8'),'keep');assert.equal(fs.readdirSync(dir).filter(n=>n.endsWith('.backup.json')).length,2);
});

test('无线路旧配置迁移为关闭上游，保存及拷贝后使用独立的统一配置',t=>{
  const dir=directory(t),input=legacy();input.lines=[];input.selected='';
  fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify(input));const store=new Store(dir);
  assert.deepEqual(store.config.upstream,defaults().upstream);
  store.save({...store.config,upstream:{enabled:true,host:'proxy.example',port:8080,username:'u',password:'global-pass'}});
  const copied=directory(t);fs.copyFileSync(store.file,path.join(copied,'config.json'));
  const other=new Store(copied);assert.deepEqual(other.config,store.config);
  other.save({...other.config,upstream:{...other.config.upstream,enabled:false}});
  assert.equal(new Store(dir).config.upstream.enabled,true);
});

test('不支持或无效的旧配置不改写原文件',t=>{
  const dir=directory(t),file=path.join(dir,'config.json');
  for(const schema of [99,1]) {
    const input=legacy();input.schema=schema;if(schema===1) input.lines[1].host='https://invalid';
    const original=JSON.stringify(input);fs.writeFileSync(file,original);
    assert.throws(()=>new Store(dir));assert.equal(fs.readFileSync(file,'utf8'),original);
  }
});

test('迁移备份或替换失败时保留原始配置',t=>{
  for(const stage of ['backup','replace']) {
    const dir=directory(t),file=path.join(dir,'config.json'),original=JSON.stringify(legacy());fs.writeFileSync(file,original);
    const method=stage==='backup'?'writeFileSync':'renameSync',previous=fs[method];
    fs[method]=function(...args) {
      if(stage==='replace'||String(args[0]).endsWith('.backup.json')) throw new Error('injected migration failure');
      return previous.apply(this,args);
    };
    try {assert.throws(()=>new Store(dir),/injected migration failure/);}
    finally {fs[method]=previous;}
    assert.equal(fs.readFileSync(file,'utf8'),original);
    assert.equal(fs.readdirSync(dir).some(n=>n.endsWith('.tmp')),false);
  }
});
test('数据只写入指定便携目录，配置可独立保存', t=> {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hmflow-store-')); t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const first=new Store(path.join(root,'one','data')); const second=new Store(path.join(root,'two','data'));
  first.save({...first.config,port:2090}); assert.equal(new Store(first.directory).config.port,2090); assert.equal(second.config.port,2079);
});

test('旧配置缺 DNS 策略时采用 UDP 优先，四种策略保存重载均保留',t=>{
  const dir=directory(t),input=defaults();delete input.dnsMode;
  fs.writeFileSync(path.join(dir,'config.json'),JSON.stringify(input));
  let store=new Store(dir);assert.equal(store.config.dnsMode,'udp-tcp');
  for(const mode of ['udp-tcp','tcp-udp','udp','tcp']) {
    store.save({...store.config,dnsMode:mode});store=new Store(dir);
    assert.equal(store.config.dnsMode,mode);
  }
});
test('macOS 数据目录在 app 外，不落到 Contents 中',()=> {
  if(process.platform!=='win32') assert.equal(portableRoot('/apps/Flow/HMengine-Flow.app/Contents/MacOS/HMengine-Flow','darwin'),'/apps/Flow');
  else assert.equal(portableRoot('C:\\Apps\\Flow\\HMengine-Flow.app\\Contents\\MacOS\\HMengine-Flow','darwin'),'C:\\Apps\\Flow');
});
