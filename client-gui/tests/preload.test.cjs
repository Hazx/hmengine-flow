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
