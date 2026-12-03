'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const fs=require('node:fs'); const path=require('node:path'); const os=require('node:os'); const net=require('node:net'); const {spawn}=require('node:child_process'); const {once}=require('node:events');
const {Core,coreEnvironment,availablePort}=require('../src/core.cjs'); const {defaults}=require('../src/model.cjs');
async function setup(t){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hmflow-ipc-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const core=new Core({directory,resources:directory,log:()=>{},spawnProcess:(_binary,args,options)=>spawn(process.execPath,[path.join(__dirname,'fake-core.cjs'),...args],options)});core.binary=process.execPath;
 t.after(()=>core.stop());
 const c=defaults(); const port=net.createServer();port.listen(0,'127.0.0.1');await once(port,'listening');c.port=port.address().port;await new Promise(r=>port.close(r));
 c.lines=[{id:'12345678-1234-1234-1234-123456789012',name:'test',host:'203.0.113.1',port:8443,password:'secret',trust:'system',upstream:{enabled:false}}];c.selected=c.lines[0].id;
 return {core,c,directory};
}
test('核心进程通过 IPC 就绪、选择线路、测延迟并重载',async t=>{
 const {core,c,directory}=await setup(t);await core.start(c);assert.equal(core.running,true);await core.select(c.selected);assert.equal(JSON.parse(fs.readFileSync(path.join(directory,'selected.json'),'utf8')).name,c.selected);assert.equal(await core.latency(c.selected),47);await core.reload(c);const exited=once(core,'exit');await core.stop();assert.equal((await exited)[0].deliberate,true);assert.equal(core.running,false);
});
test('异常退出不误报为正常停止',async t=>{
 const {core,c}=await setup(t);await core.start(c);const exited=once(core,'exit');core.child.kill();assert.equal(Boolean((await exited)[0].deliberate),false);assert.equal(core.running,false);
});
test('GUI stdin 关闭后核心退出，不遗留端口',async t=>{
 const {core,c}=await setup(t);await core.start(c);const exited=once(core,'exit');core.child.stdin.end();await exited;assert.equal(core.running,false);
});
test('核心不继承外部代理与 CLASH 环境覆盖',()=>{
 const keys=['HTTP_PROXY','CLASH_HOME_DIR','HMFLOW_PARENT_WATCH']; const before=keys.map(k=>process.env[k]);try{for(const k of keys)process.env[k]='test';const env=coreEnvironment();for(const k of keys)assert.equal(env[k],undefined);}finally{keys.forEach((k,i)=>{if(before[i]===undefined)delete process.env[k];else process.env[k]=before[i]});}
});
test('监听端口冲突明确报错，释放后可用',async()=>{
 const listener=net.createServer(); listener.listen(0,'127.0.0.1'); await once(listener,'listening'); const port=listener.address().port;
 try { await assert.rejects(availablePort(port,false),/端口已被/); } finally { await new Promise(r=>listener.close(r)); }
 await availablePort(port,false);
});
