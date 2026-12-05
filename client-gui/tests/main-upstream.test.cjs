'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { defaults, validate } = require('../src/model.cjs');
const source = fs.readFileSync(path.join(__dirname, '../src/main.cjs'), 'utf8');

function setup() {
  const config = defaults();
  config.lines = [{ id:'12345678-1234-1234-1234-123456789012', name:'line', host:'203.0.113.1', port:8443, password:'line-secret', trust:'system' }];
  config.selected = config.lines[0].id;
  config.upstream = { enabled:true, host:'old.example', port:8080, username:'u', password:'old-credential' };
  const reloads = [], logs = [], selected = [];
  const store = { config:validate(config), save(value) { this.config = validate(value); } };
  const core = { running:true, async reload(c) { reloads.push(c.upstream.host); }, async select(id) { selected.push(id); } };
  const context = vm.createContext({ store, core, validate, root:'/portable', logs:[],
    rules:{status:()=>({})}, fileLog:{write:async line=>{logs.push(line);}},
    system:{disable:async()=>{},enable:async()=>{}}, startup:{enabled:async()=>false,set:async()=>{}} });
  // 执行实际主进程函数，OS 代理、自启动和核心仅替换为内存适配器。
  vm.runInContext('let pendingConfig, win, tray, restarting=false; let queue=Promise.resolve();\n' +
    source.slice(source.indexOf('function redact('), source.indexOf('async function download(')), context);
  const next = { ...store.config, upstream:{...store.config.upstream,host:'new.example',password:'new "credential'} };
  context.input = next;
  return {context,store,core,reloads,logs,selected,next,save:()=>vm.runInContext('saveConfig(input)',context)};
}

test('统一上游保存后重载运行核心并保留新版配置', async()=>{
  const h=setup();await h.save();
  assert.deepEqual(h.reloads,['new.example']);assert.equal(h.store.config.upstream.host,'new.example');
  assert.equal(vm.runInContext('pendingConfig',h.context),null);
});

test('统一上游重载失败后恢复原配置并脱敏待保存密码', async()=>{
  const h=setup();h.core.reload=async c=>{
    h.reloads.push(c.upstream.host);
    if(c.upstream.host==='new.example') {
      h.context.currentPassword=c.upstream.password;
      vm.runInContext('log("core", "password=" + currentPassword)',h.context);
      throw new Error('failed: '+JSON.stringify(c.upstream.password)+'; previous: old-credential');
    }
  };
  await assert.rejects(h.save(),err=>{
    assert.match(err.message,/隐藏/);assert.ok(!err.message.includes(h.next.upstream.password));
    assert.ok(!err.message.includes(JSON.stringify(h.next.upstream.password).slice(1,-1)));
    assert.ok(!err.message.includes('old-credential'));return true;
  });
  assert.deepEqual(h.reloads,['new.example','old.example']);assert.equal(h.store.config.upstream.host,'old.example');
  assert.ok(h.logs.every(line=>!line.includes('credential')));
  assert.equal(vm.runInContext('pendingConfig',h.context),null);
});

test('上游更新后系统代理应用失败也恢复原核心与配置', async()=>{
  const h=setup();h.store.config.systemProxy='rule';h.next.systemProxy='rule';let calls=0;
  h.context.system.enable=async()=>{if(++calls===1) throw new Error('system proxy failed');};
  await assert.rejects(h.save(),/system proxy failed/);
  assert.deepEqual(h.reloads,['new.example','old.example']);assert.equal(calls,2);
  assert.equal(h.store.config.upstream.host,'old.example');
});

test('核心停止时只保存统一配置，切换线路保留同一上游', async()=>{
  const h=setup();h.core.running=false;await h.save();assert.deepEqual(h.reloads,[]);
  const line={...h.store.config.lines[0],id:'22345678-1234-1234-1234-123456789012'};
  h.store.save({...h.store.config,lines:[...h.store.config.lines,line]});h.core.running=true;h.context.target=line.id;
  await vm.runInContext('select(target)',h.context);
  assert.deepEqual(h.selected,[line.id]);assert.equal(h.store.config.upstream.host,'new.example');
});

test('测速非当前线路不改变选择、系统代理或运行核心', async()=>{
  const h=setup(),original=h.store.config.selected;
  const line={...h.store.config.lines[0],id:'22345678-1234-1234-1234-123456789012'};
  h.store.save({...h.store.config,lines:[...h.store.config.lines,line]});
  const handlers=new Map(),sender={mainFrame:{},send(){}};
  h.context.ipcMain={handle:(name,handler)=>handlers.set(name,handler)};
  h.context.windowFixture={webContents:sender,isDestroyed:()=>false};
  h.context.updateRules=async()=>{};
  const calls=[];h.core.latency=async id=>{calls.push(id);return 29;};
  h.context.system={enable:async()=>assert.fail('system proxy changed'),disable:async()=>assert.fail('system proxy changed')};
  vm.runInContext('win=windowFixture;'+source.slice(source.indexOf('function bindIPC()'),source.indexOf("app.on('second-instance'")),h.context);
  vm.runInContext('bindIPC()',h.context);
  const event={sender,senderFrame:sender.mainFrame};
  const result=await handlers.get('flow:latency')(event,line.id);
  assert.equal(result.ok,true);assert.equal(result.value,29);assert.deepEqual(calls,[line.id]);
  assert.equal(h.store.config.selected,original);assert.deepEqual(h.selected,[]);assert.equal(h.core.running,true);
  h.core.latency=async()=>{throw new Error('fixture probe failed');};
  assert.equal((await handlers.get('flow:latency')(event,line.id)).ok,false);
  assert.equal(h.store.config.selected,original);assert.equal(h.core.running,true);
});

function restartSetup() {
  const h=setup(),events=[],states=[];
  h.core.child={pid:1};
  const sender={mainFrame:{},send(name,state){if(name==='flow:state')states.push(state.running);}};
  h.context.windowFixture={webContents:sender,isDestroyed:()=>false};
  vm.runInContext('win=windowFixture',h.context);
  h.context.system={disable:async()=>{events.push('disable');},enable:async(port,bypass)=>{events.push(['enable',port,bypass]);}};
  h.core.stop=async()=>{events.push('stop');h.core.running=false;h.core.child=null;};
  h.core.start=async c=>{events.push('start');assert.equal(c,h.store.config);h.core.running=true;h.core.child={pid:2};};
  return {...h,events,states,restart:()=>vm.runInContext('restartCore()',h.context)};
}

test('运行中重启等待停止完成并保持已保存线路及代理模式',async()=>{
  for(const mode of ['off','rule','global']) {
    const h=restartSetup();h.store.config.systemProxy=mode;
    const previous=JSON.stringify(h.store.config);
    let release;const gate=new Promise(resolve=>{release=resolve;});
    h.core.stop=async()=>{h.events.push('stop');await gate;h.core.running=false;};
    const restarting=h.restart();await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(h.events,['disable','stop']);assert.equal(vm.runInContext('restarting',h.context),true);
    release();await restarting;
    assert.deepEqual(h.events,mode==='off'?['disable','stop','start']:['disable','stop','start',['enable',2079,true]]);
    assert.equal(JSON.stringify(h.store.config),previous);assert.equal(h.core.running,true);
    assert.deepEqual(h.states,[false,true]);assert.equal(vm.runInContext('restarting',h.context),false);
  }
});

test('关闭状态下重启可启动核心，不写入未保存配置',async()=>{
  const h=restartSetup();h.core.running=false;h.store.config.systemProxy='rule';
  h.context.input={...h.store.config,port:9999};
  h.store.save=()=>assert.fail('restart saved configuration');
  await h.restart();assert.equal(h.core.running,true);assert.equal(h.store.config.port,2079);
  assert.deepEqual(h.events,['disable','stop','start',['enable',2079,true]]);
});

test('启动失败恢复系统代理和停止状态，事务内异常退出不覆盖原代理模式',async()=>{
  const h=restartSetup();h.store.config.systemProxy='global';let exit;
  h.core.on=(_name,handler)=>{exit=handler;};
  vm.runInContext(source.slice(source.indexOf("  core.on('exit'"),source.indexOf('  if (store.config.connectOnLaunch')),h.context);
  h.core.start=async()=>{h.events.push('start');exit({deliberate:false});throw new Error('fixture start failed');};
  await assert.rejects(h.restart(),/fixture start failed/);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.core.running,false);assert.equal(h.store.config.systemProxy,'global');
  assert.deepEqual(h.events,['disable','stop','start','disable','stop']);assert.equal(h.states.at(-1),false);
  assert.equal(vm.runInContext('restarting',h.context),false);
});

test('系统代理重新启用失败时关闭新核心并恢复系统代理',async()=>{
  const h=restartSetup();h.store.config.systemProxy='rule';
  h.context.system.enable=async()=>{h.events.push('enable');throw new Error('fixture proxy failed');};
  await assert.rejects(h.restart(),/fixture proxy failed/);
  assert.deepEqual(h.events,['disable','stop','start','enable','disable','stop']);
  assert.equal(h.core.running,false);assert.equal(h.store.config.systemProxy,'rule');
});

test('核心在启动完成或启用代理期间退出时清理系统代理',async()=>{
  for(const phase of ['start','proxy']) {
    const h=restartSetup();h.store.config.systemProxy='rule';
    if(phase==='start')h.core.start=async()=>{h.core.running=true;h.core.child=null;};
    else h.context.system.enable=async()=>{h.core.running=false;h.core.child=null;};
    await assert.rejects(h.restart(),/重启过程中已退出/);
    assert.equal(h.core.running,false);assert.equal(h.core.child,null);assert.equal(h.states.at(-1),false);
    assert.equal(h.store.config.systemProxy,'rule');
  }
});

test('初始代理恢复失败不停止原核心，清理失败保留具体错误和实际状态',async()=>{
  const h=restartSetup();h.context.system.disable=async()=>{throw new Error('cannot restore');};
  await assert.rejects(h.restart(),/cannot restore/);assert.deepEqual(h.events,[]);assert.equal(h.core.running,true);
  const failed=restartSetup();let count=0;
  failed.context.system.disable=async()=>{if(++count===2)throw new Error('cleanup denied');};
  failed.core.start=async()=>{throw new Error('start denied');};
  await assert.rejects(failed.restart(),/start denied.*恢复失败.*cleanup denied/);
  assert.equal(failed.states.at(-1),false);assert.equal(vm.runInContext('restarting',failed.context),false);
});

test('重启 IPC 返回新状态并脱敏失败原因，只接受本窗口来源',async()=>{
  const h=restartSetup(),handlers=new Map();
  h.context.ipcMain={handle:(name,handler)=>handlers.set(name,handler)};h.context.updateRules=async()=>{};
  vm.runInContext(source.slice(source.indexOf('function bindIPC()'),source.indexOf("app.on('second-instance'")),h.context);
  vm.runInContext('bindIPC()',h.context);
  const sender=h.context.windowFixture.webContents,event={sender,senderFrame:sender.mainFrame};
  const handler=handlers.get('flow:restart');assert.equal(typeof handler,'function');
  const result=await handler(event);assert.equal(result.ok,true);assert.equal(result.value.running,true);
  await assert.rejects(handler({sender:{},senderFrame:{}}),/不允许的调用来源/);
  h.core.start=async()=>{throw new Error('start failed old-credential');};
  const failed=await handler(event);assert.equal(failed.ok,false);assert.match(failed.error,/隐藏/);
  assert.ok(!failed.error.includes('old-credential'));assert.equal(h.core.running,false);
});
