'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const os = require('node:os');
const { RotatingLog } = require('../src/logger.cjs');
const { defaults, validate } = require('../src/model.cjs');
const { encodeLine, decodeLine, hasLineShare } = require('../src/line-share.cjs');
const source = fs.readFileSync(path.join(__dirname, '../src/main.cjs'), 'utf8');

function setup() {
  const config = defaults();
  config.lines = [{ id:'12345678-1234-1234-1234-123456789012', name:'line', host:'203.0.113.1', port:8443, password:'line-secret', trust:'system' }];
  config.selected = config.lines[0].id;
  config.upstream = { enabled:true, host:'old.example', port:8080, username:'u', password:'old-credential' };
  const reloads = [], logs = [], selected = [];
  const store = { config:validate(config), save(value) { this.config = validate(value); } };
  const core = { running:true, async reload(c) { reloads.push(c.upstream.host); }, async select(id) { selected.push(id); } };
  const context = vm.createContext({ store, core, validate, encodeLine, decodeLine, hasLineShare, clipboard:{readText:async()=>'',writeText:async()=>{}}, root:'/portable', logs:[],
    rules:{status:()=>({})}, fileLog:{write:async line=>{logs.push(line);}},
    system:{disable:async()=>{},enable:async()=>{}}, startup:{enabled:async()=>false,set:async()=>{}} });
  // 执行实际主进程函数，OS 代理、自启动和核心仅替换为内存适配器。
  vm.runInContext('let pendingConfig, clearingLogs, win, tray, retry, restarting=false; let queue=Promise.resolve();\n' +
    source.slice(source.indexOf('function redact('), source.indexOf('async function download(')), context);
  const clipboardStart=source.lastIndexOf('\n',source.indexOf('function clipboardLineAvailable()'))+1;
  vm.runInContext(source.slice(clipboardStart,source.indexOf('function bindIPC()')),context);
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

test('打开日志目录固定使用当前实例目录，不接受调用方路径并处理错误',async()=>{
  const h=setup(),calls=[];h.store.directory=path.resolve('portable-instance','data');h.context.path=path;
  h.context.fs={promises:{mkdir:async(directory,options)=>{calls.push(['mkdir',directory,options.recursive]);}}};
  h.context.shell={openPath:async directory=>{calls.push(['open',directory]);return '';}};
  const expected=path.join(h.store.directory,'logs');
  await vm.runInContext('openLogDirectory("ignored-other-directory")',h.context);
  assert.deepEqual(calls,[['mkdir',expected,true],['open',expected]]);
  h.context.shell.openPath=async()=> 'fixture desktop error';
  await assert.rejects(vm.runInContext('openLogDirectory()',h.context),/无法打开日志目录.*fixture desktop error/);
  h.context.fs.promises.mkdir=async()=>{throw new Error('directory denied');};
  h.context.shell.openPath=async()=>assert.fail('folder opening should not run');
  await assert.rejects(vm.runInContext('openLogDirectory()',h.context),/directory denied/);
});

test('清空日志保留清空入队后产生的新日志，不更改核心或配置',async()=>{
  const h=setup(),previous=JSON.stringify(h.store.config);let release;
  h.context.fileLog.clear=()=>new Promise(resolve=>{release=resolve;});
  h.core.stop=async()=>assert.fail('core stopped');h.context.system.disable=async()=>assert.fail('system proxy changed');
  vm.runInContext('log("error","before clear")',h.context);
  const pending=vm.runInContext('clearLogs()',h.context);
  vm.runInContext('for(let i=0;i<550;i++)log("error","new record "+i)',h.context);
  release();const result=await pending;
  assert.equal(result.logs.length,500);assert.match(result.logs[0],/new record 50$/);assert.match(result.logs.at(-1),/new record 549$/);
  assert.ok(result.logs.every(line=>!line.includes('before clear')));assert.equal(h.core.running,true);
  assert.equal(JSON.stringify(h.store.config),previous);assert.equal(vm.runInContext('clearingLogs',h.context),null);
});

test('清空失败保留界面历史和新日志，后续仍能清空',async()=>{
  const h=setup();let reject;
  h.context.fileLog.clear=()=>new Promise((_resolve,fail)=>{reject=fail;});
  vm.runInContext('log("error","old")',h.context);const pending=vm.runInContext('clearLogs()',h.context);
  vm.runInContext('log("error","new")',h.context);reject(new Error('clear denied'));
  await assert.rejects(pending,/clear denied/);assert.equal(h.context.logs.length,2);
  assert.match(h.context.logs[0],/old$/);assert.match(h.context.logs[1],/new$/);
  assert.equal(vm.runInContext('clearingLogs',h.context),null);
  h.context.fileLog.clear=async()=>{};const result=await vm.runInContext('clearLogs()',h.context);
  assert.equal(result.logs.length,0);assert.equal(h.core.running,true);
});

test('主进程与真实日志队列配合清空时保留同一批新日志',async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hmflow-clear-integration-'));
  fs.writeFileSync(path.join(directory,'client.log.1'),'old backup\n');
  const writer=new RotatingLog(directory),h=setup();h.context.fileLog=writer;
  t.after(async()=>{await writer.close();fs.rmSync(directory,{recursive:true,force:true});});
  vm.runInContext('log("error","old record")',h.context);
  const pending=vm.runInContext('clearLogs()',h.context);
  vm.runInContext('log("error","new A");log("error","new B")',h.context);
  const result=await pending;await writer.flush();
  assert.equal(result.logs.length,2);assert.match(result.logs[0],/new A$/);assert.match(result.logs[1],/new B$/);
  assert.equal(fs.readFileSync(path.join(directory,'client.log'),'utf8'),result.logs.join('\n')+'\n');
  assert.equal(fs.existsSync(path.join(directory,'client.log.1')),false);assert.equal(h.core.running,true);
});


test('自动停核即使系统代理恢复报错也停止核心，旧线路任务不能停新线路', async()=>{
  const h=restartSetup();let options;
  h.context.LineRetry=class {constructor(value){options=value;} cancel(){}};
  h.core.on=()=>{};
  vm.runInContext(source.slice(source.indexOf('  retry = new LineRetry'),source.indexOf('  system = new SystemProxy')),h.context);
  await options.exhausted(h.store.config.selected,()=>false);assert.deepEqual(h.events,[]);
  await options.exhausted('different',()=>true);assert.deepEqual(h.events,[]);
  h.store.config.systemProxy='rule';
  h.context.system.disable=async()=>{h.events.push('disable');throw new Error('restore failed');};
  assert.equal(await options.exhausted(h.store.config.selected,()=>true),true);
  assert.equal(h.core.running,false);assert.equal(h.store.config.systemProxy,'off');
  assert.deepEqual(h.events,['disable','stop']);assert.equal(h.states.at(-1),false);
});

test('线路选择、参数保存、手动重启会取消旧任务并监控新配置',async()=>{
  for(const op of ['select','saveConfig','restartCore']) {
    const h=restartSetup(),calls=[];
    h.context.retryFixture={cancel:()=>calls.push('cancel'),watch:id=>calls.push(id)};
    vm.runInContext('retry=retryFixture',h.context);
    if(op==='select') { h.context.selectedID=h.store.config.selected;await vm.runInContext('select(selectedID)',h.context); }
    else if(op==='saveConfig')await h.save();else await h.restart();
    assert.equal(calls[0],'cancel');assert.equal(calls.at(-1),h.store.config.selected);
  }
});


test('系统代理已开启时保存监听端口，核心和系统代理同步更新为新端口',async()=>{
  const h=setup(),ports=[];h.store.config.systemProxy='rule';h.next.systemProxy='rule';h.next.port=2082;
  h.core.reload=async c=>ports.push(['core',c.port]);
  h.context.system.enable=async(port,bypassLAN)=>ports.push(['system',port,bypassLAN]);
  await h.save();assert.deepEqual(ports,[['core',2082],['system',2082,true]]);assert.equal(h.store.config.port,2082);
});


function sortingMainSetup() {
  const h=setup(),base=h.store.config.lines[0];
  h.store.config.lines.push({...base,id:'22345678-1234-1234-1234-123456789012',name:'B'},{...base,id:'32345678-1234-1234-1234-123456789012',name:'C'});
  const original=structuredClone(h.store.config),order=original.lines.map(line=>line.id).reverse();h.context.order=order;
  h.core.reload=h.core.start=h.core.stop=h.core.select=async()=>assert.fail('排序改变了核心');
  h.context.system.enable=h.context.system.disable=async()=>assert.fail('排序改变了系统代理');
  h.context.retrySpy={cancel:()=>assert.fail('排序取消了线路重试'),watch:()=>assert.fail('排序重置了线路重试')};vm.runInContext('retry=retrySpy',h.context);
  return {...h,original,order,sort:()=>vm.runInContext('reorderLines(order)',h.context)};
}

test('仅重排线路顺序并刷新托盘，保持选中线路及全部参数，不重载核心',async()=>{
  const h=sortingMainSetup();let menu;
  h.context.Menu={buildFromTemplate:items=>items};h.context.trayFixture={setToolTip(){},setContextMenu(value){menu=value;}};vm.runInContext('tray=trayFixture',h.context);
  await h.sort();assert.deepEqual(h.store.config.lines.map(line=>line.id),h.order);assert.equal(h.store.config.selected,h.original.selected);
  assert.deepEqual({...h.store.config,lines:h.original.lines},h.original);
  assert.deepEqual(Array.from(menu.find(item=>item.label==='切换线路').submenu,item=>item.label),['C','B','line']);
});

test('排序拒绝重复、缺失、未知和非字符串ID，不修改配置',async()=>{
  const h=sortingMainSetup();
  for(const order of [null,'bad',[],h.order.slice(1),[h.order[0],h.order[0],h.order[2]],[...h.order.slice(0,2),'unknown'],[...h.order.slice(0,2),{}]]) {
    h.context.order=order;assert.throws(()=>vm.runInContext('reorderLines(order)',h.context),/顺序无效/);assert.deepEqual(h.store.config,h.original);
  }
});

test('排序持久化后重启Store仍保持顺序，写入失败保留旧配置',async t=>{
  const {Store}=require('../src/store.cjs');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hmflow-order-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const h=sortingMainSetup(),store=new Store(dir);store.save(h.original);h.context.store=store;
  await h.sort();assert.deepEqual(new Store(dir).config.lines.map(line=>line.id),h.order);assert.equal(new Store(dir).config.selected,h.original.selected);
  store.save(h.original);store.file=dir;assert.throws(()=>vm.runInContext('reorderLines(order)',h.context));assert.deepEqual(store.config,h.original);
});


test('排序IPC只接受当前窗口调用且不干扰正在运行的核心和重试',async()=>{
  const h=sortingMainSetup(),handlers=new Map(),sender={mainFrame:{},send(){}};
  h.context.sender=sender;h.context.ipcMain={handle:(name,handler)=>handlers.set(name,handler)};h.context.updateRules=async()=>{};
  vm.runInContext('win={webContents:sender,isDestroyed:()=>false}',h.context);
  vm.runInContext(source.slice(source.indexOf('function bindIPC()'),source.indexOf("app.on('second-instance'")),h.context);vm.runInContext('bindIPC()',h.context);
  const handler=handlers.get('flow:reorderLines');assert.equal(typeof handler,'function');
  await assert.rejects(handler({sender:{},senderFrame:{}},h.order),/不允许的调用来源/);
  const result=await handler({sender,senderFrame:sender.mainFrame},h.order);assert.equal(result.ok,true);assert.equal(result.value.running,true);assert.deepEqual(h.store.config.lines.map(line=>line.id),h.order);
});


test('剪贴板复制导入使用真实加密，包含草稿，不保存配置或操作核心',async()=>{
  const h=sortingMainSetup();let text='unchanged',reads=0;const previous=JSON.stringify(h.store.config);
  h.context.clipboard={async readText(){reads++;return text;},async writeText(value){text=value;}};
  h.context.draft={...h.store.config.lines[0],name:'unsaved',password:'draft-password'};
  assert.equal(await vm.runInContext('clipboardLineAvailable()',h.context),false);
  await vm.runInContext('copyLine(draft)',h.context);assert.ok(text.startsWith('##HMFL##'));assert.ok(!text.includes('draft-password'));
  assert.equal(await vm.runInContext('clipboardLineAvailable()',h.context),true);const line=await vm.runInContext('importClipboardLine()',h.context);
  assert.equal(line.name,'unsaved');assert.equal(line.password,'draft-password');assert.equal(line.id,undefined);assert.equal(JSON.stringify(h.store.config),previous);assert.equal(reads,3);
  text='clipboard changed';await assert.rejects(async()=>vm.runInContext('importClipboardLine()',h.context),/没有可导入/);
});

test('非法草稿不覆盖剪贴板，系统剪贴板错误只返回固定诊断',async()=>{
  const h=setup();let writes=0;h.context.clipboard={async readText(){throw new Error('clipboard secret');},async writeText(){writes++;throw new Error('clipboard secret');}};
  h.context.draft={...h.store.config.lines[0],port:0};await assert.rejects(async()=>vm.runInContext('copyLine(draft)',h.context),/参数无效/);assert.equal(writes,0);
  assert.equal(await vm.runInContext('clipboardLineAvailable()',h.context),false);await assert.rejects(async()=>vm.runInContext('importClipboardLine()',h.context),/无法读取剪贴板/);
  h.context.draft={...h.store.config.lines[0]};await assert.rejects(async()=>vm.runInContext('copyLine(draft)',h.context),error=>error.message==='无法写入剪贴板，请重试');assert.equal(writes,1);
});


test('剪贴板IPC仅接受本窗口，返回标记检测布尔值并重新读取导入',async()=>{
  const h=sortingMainSetup(),handlers=new Map(),sender={mainFrame:{},send(){}};let text=encodeLine(h.store.config.lines[0]);
  h.context.clipboard={readText:async()=>text,writeText:async value=>{text=value;}};h.context.sender=sender;h.context.ipcMain={handle:(name,handler)=>handlers.set(name,handler)};h.context.updateRules=async()=>{};
  vm.runInContext('win={webContents:sender,isDestroyed:()=>false}',h.context);vm.runInContext(source.slice(source.indexOf('function bindIPC()'),source.indexOf("app.on('second-instance'")),h.context);vm.runInContext('bindIPC()',h.context);
  const event={sender,senderFrame:sender.mainFrame};for(const name of ['clipboardLineAvailable','copyLine','importClipboardLine'])await assert.rejects(handlers.get('flow:'+name)({sender:{},senderFrame:{}},{}),/不允许的调用来源/);
  assert.equal((await handlers.get('flow:clipboardLineAvailable')(event)).value,true);
  text='changed';const result=await handlers.get('flow:importClipboardLine')(event);assert.equal(result.ok,false);assert.match(result.error,/没有可导入/);
  const before=JSON.stringify(h.store.config);const copy=await handlers.get('flow:copyLine')(event,h.store.config.lines[0]);assert.equal(copy.ok,true);assert.ok(hasLineShare(text));assert.equal(JSON.stringify(h.store.config),before);
});


test('异步检测等待读取结果，不能把Promise当作剪贴板文本',async()=>{
  const h=setup();let release,settled=false;const text=encodeLine(h.store.config.lines[0]);
  h.context.clipboard={readText:()=>new Promise(resolve=>{release=resolve;})};
  const pending=Promise.resolve(vm.runInContext('clipboardLineAvailable()',h.context));pending.then(()=>{settled=true;});
  await new Promise(resolve=>setImmediate(resolve));
  try {assert.equal(settled,false,'检测在readText完成前已返回');} finally {release(text);}
  assert.equal(await pending,true);
});

test('复制等待异步写入完成后才能提示成功，随后检测和导入均读取新值',async()=>{
  const h=setup();let release,settled=false,text='old';h.context.draft={...h.store.config.lines[0],password:'async-secret'};
  h.context.clipboard={readText:async()=>text,writeText:value=>new Promise(resolve=>{release=()=>{text=value;resolve();};})};
  const pending=Promise.resolve(vm.runInContext('copyLine(draft)',h.context));pending.then(()=>{settled=true;});
  await new Promise(resolve=>setImmediate(resolve));
  try {assert.equal(settled,false,'写入完成前已返回复制成功');assert.equal(text,'old');} finally {release();}
  await pending;assert.equal(await vm.runInContext('clipboardLineAvailable()',h.context),true);
  assert.equal((await vm.runInContext('importClipboardLine()',h.context)).password,'async-secret');
});


test('连接读取IPC仅接受本窗口且不阻塞配置队列、不启动核心或改变配置',async()=>{
  const h=sortingMainSetup(),handlers=new Map(),sender={mainFrame:{},send(){}};let calls=0;
  h.core.connections=async()=>{calls++;return {running:false,generation:0,connections:[]};};h.context.sender=sender;h.context.ipcMain={handle:(name,handler)=>handlers.set(name,handler)};h.context.updateRules=async()=>{};
  vm.runInContext('win={webContents:sender,isDestroyed:()=>false}',h.context);vm.runInContext(source.slice(source.indexOf('function bindIPC()'),source.indexOf("app.on('second-instance'")),h.context);vm.runInContext('bindIPC();queue=new Promise(()=>{})',h.context);
  const handler=handlers.get('flow:connections');await assert.rejects(handler({sender:{},senderFrame:{}}),/不允许的调用来源/);
  const event={sender,senderFrame:sender.mainFrame};const result=await Promise.race([handler(event),new Promise((_,reject)=>setTimeout(()=>reject(Error('read blocked by configuration queue')),200))]);
  assert.equal(result.ok,true);assert.equal(calls,1);assert.deepEqual(h.store.config,h.original);
  h.core.connections=async()=>{throw Error('temporary');};assert.equal((await handler(event)).ok,false);assert.equal(h.logs.length,0);
});
