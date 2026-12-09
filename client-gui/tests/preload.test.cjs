'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');const vm=require('node:vm');
test('预加载桥接暴露重启入口并保留 IPC 错误',async()=>{
  let api,fail=false;const calls=[];
  const electron={contextBridge:{exposeInMainWorld(name,value){assert.equal(name,'flow');api=value;}},
    ipcRenderer:{on(){},async invoke(channel,value){calls.push([channel,value]);return fail?{ok:false,error:'restart failed'}:{ok:true,value:{running:true}};}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/preload.cjs'),'utf8'),{require:name=>{assert.equal(name,'electron');return electron;}});
  assert.equal((await api.restart()).running,true);assert.deepEqual(calls,[['flow:restart',undefined]]);
  fail=true;await assert.rejects(api.restart(),/restart failed/);
});

test('日志目录和清空日志使用独立 IPC 入口并传播错误',async()=>{
  let api,fail=false;const calls=[];
  const electron={contextBridge:{exposeInMainWorld(_name,value){api=value;}},ipcRenderer:{on(){},async invoke(channel,value){
    calls.push([channel,value]);return fail?{ok:false,error:'log action failed'}:{ok:true,value:channel==='flow:clearLogs'?{logs:[]}:undefined};
  }}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/preload.cjs'),'utf8'),{require:()=>electron});
  await api.openLogDirectory();assert.deepEqual((await api.clearLogs()).logs,[]);
  assert.deepEqual(calls,[['flow:openLogDirectory',undefined],['flow:clearLogs',undefined]]);
  fail=true;await assert.rejects(api.openLogDirectory(),/log action failed/);await assert.rejects(api.clearLogs(),/log action failed/);
});


test('线路排序桥接只传递ID顺序并传播保存错误',async()=>{
  let api,fail=false;const calls=[];
  const electron={contextBridge:{exposeInMainWorld(_name,value){api=value;}},ipcRenderer:{on(){},async invoke(name,value){calls.push([name,value]);return fail?{ok:false,error:'write failed'}:{ok:true,value:{running:true}};}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/preload.cjs'),'utf8'),{require:()=>electron});
  const ids=['B','A'];assert.equal((await api.reorderLines(ids)).running,true);assert.deepEqual(calls,[['flow:reorderLines',ids]]);
  fail=true;await assert.rejects(api.reorderLines(ids),/write failed/);
});


test('分享桥接仅开放线路复制、检测和导入，不暴露通用剪贴板读写',async()=>{
  let api;const calls=[];const electron={contextBridge:{exposeInMainWorld(_name,value){api=value;}},ipcRenderer:{on(){},async invoke(name,value){calls.push([name,value]);return {ok:true,value:name==='flow:clipboardLineAvailable'};}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/preload.cjs'),'utf8'),{require:()=>electron});
  assert.equal(await api.clipboardLineAvailable(),true);await api.copyLine({name:'draft'});await api.importClipboardLine();assert.deepEqual(calls.map(item=>item[0]),['flow:clipboardLineAvailable','flow:copyLine','flow:importClipboardLine']);assert.equal(api.readText,undefined);assert.equal(api.writeText,undefined);
});


test('连接页面桥接使用只读连接接口并传播读取错误',async()=>{
  let api,fail=false;const calls=[];const electron={contextBridge:{exposeInMainWorld(_name,value){api=value;}},ipcRenderer:{on(){},async invoke(name){calls.push(name);return fail?{ok:false,error:'temporary'}:{ok:true,value:{running:true,generation:1,connections:[]}};}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/preload.cjs'),'utf8'),{require:()=>electron});assert.equal((await api.connections()).running,true);assert.deepEqual(calls,['flow:connections']);fail=true;await assert.rejects(api.connections(),/temporary/);
});
