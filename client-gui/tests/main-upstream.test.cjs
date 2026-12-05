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
  vm.runInContext('let pendingConfig, win, tray; let queue=Promise.resolve();\n' +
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
