'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const fs=require('node:fs'); const path=require('node:path'); const os=require('node:os'); const net=require('node:net'); const {spawn}=require('node:child_process'); const {once}=require('node:events');
const {Core,coreEnvironment,availablePort}=require('../src/core.cjs'); const {defaults}=require('../src/model.cjs');
const {pipeLogs}=require('../src/core.cjs');
const {PassThrough}=require('node:stream'); const {EventEmitter}=require('node:events');

function checker(script) {
 return Object.assign(Object.create(Core.prototype), {binary:process.execPath,directory:os.tmpdir(),
  spawnProcess:(_binary,args,options)=>{
   assert.equal(args[0],'-t');assert.deepEqual(options.stdio,['ignore','pipe','pipe']);
   return spawn(process.execPath,['-e',script],options);
  }});
}

test('配置检查读取双流诊断，脱敏原文和 JSON 转义密码并保留错误原因', async()=> {
 const config={localPassword:'local-credential',upstream:{password:'parent-"credential'},
  lines:[{password:'line-credential',certificate:'PEM\ncertificate'}]};
 const details='\x1b[31minvalid log-level\x1b[0m 中文🙂\n'+JSON.stringify(config)+'\n'+config.lines[0].certificate;
 const script=`process.stdout.write('stdout diagnostic\\n');const b=Buffer.from(${JSON.stringify(details)});for(let i=0;i<b.length;i+=2)process.stderr.write(b.subarray(i,i+2));process.exitCode=1;`;
 await assert.rejects(checker(script).checkConfig('config.json',config),err=>{
  assert.match(err.message,/invalid log-level/);assert.match(err.message,/中文🙂/);assert.match(err.message,/stdout diagnostic/);
  assert.match(err.message,/退出码 1/);assert.match(err.message,/隐藏/);assert.ok(!err.message.includes('\x1b'));
  for(const secret of [config.localPassword,config.lines[0].password,config.upstream.password,config.lines[0].certificate]) {
   assert.ok(!err.message.includes(secret));assert.ok(!err.message.includes(JSON.stringify(secret).slice(1,-1)));
  }
  return true;
 });
});

test('配置检查成功时不报错，失败且无输出时保留退出码', async()=> {
 await checker("process.stdout.write('configuration valid');").checkConfig('config.json',{});
 await assert.rejects(checker('process.exitCode=2;').checkConfig('config.json',{}),/核心配置检查失败.*退出码 2/);
});

test('配置检查在 close 后读取末尾诊断，不在 exit 时提前结束', async()=> {
 const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough()});
 const core=Object.assign(Object.create(Core.prototype),{spawnProcess:()=>child});
 const checked=core.checkConfig('config.json',{});let finished=false;checked.catch(()=>{finished=true;});
 child.emit('exit',1,null);await new Promise(resolve=>setImmediate(resolve));assert.equal(finished,false);
 child.stderr.end('last diagnostic');await once(child.stderr,'end');child.stdout.end();child.emit('close',1,null);
 await assert.rejects(checked,/last diagnostic/);
});

test('配置检查限制诊断容量，超量输出不泄露截断的凭据', async()=> {
 const script="require('node:fs').writeSync(2,'x'.repeat(128*1024));process.exitCode=1;";
 await assert.rejects(checker(script).checkConfig('config.json',{}),err=>{
  assert.match(err.message,/诊断输出.*上限/);assert.ok(err.message.length<1024);assert.ok(!err.message.includes('xxxxx'));return true;
 });
});

test('配置检查超时结束进程，启动失败返回明确错误', async()=> {
 const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough(),kill(signal){
  assert.equal(signal,'SIGKILL');process.nextTick(()=>this.emit('close',null,signal));return true;
 }});
 const core=Object.assign(Object.create(Core.prototype),{spawnProcess:()=>child});
 await assert.rejects(core.checkConfig('config.json',{},10),/核心配置检查超时/);
 const missing=Object.assign(Object.create(Core.prototype),{spawnProcess:(_b,_a,options)=>spawn(path.join(os.tmpdir(),'hmflow-missing-core-executable'),[],options)});
 await assert.rejects(missing.checkConfig('config.json',{}),/无法执行核心配置检查.*ENOENT/);
});

test('核心日志跨分块解码中文和表情，并保留未换行的最后一条', async()=> {
 const stream=new PassThrough(), lines=[]; pipeLogs(stream,line=>lines.push(line));
 const data=Buffer.from('启动中文🙂\r\n最后一条中文🙂');
 for(let offset=0;offset<data.length;offset+=2)stream.write(data.subarray(offset,offset+2));
 const ended=once(stream,'end');stream.end();await ended;
 assert.deepEqual(lines,['启动中文🙂','最后一条中文🙂']);
});

test('停止核心等待输出流关闭，而不仅是收到 exit', async()=> {
 const child=new EventEmitter();child.kill=()=>{process.nextTick(()=>child.emit('exit',0,null));return true;};
 const outputClosed=new Promise(resolve=>child.once('close',resolve));
 const core=Object.assign(Object.create(Core.prototype),{child,outputClosed,running:true});
 const stopped=core.stop();let finished=false;stopped.then(()=>{finished=true;});
 try {await once(child,'exit');assert.equal(finished,false);}
 finally {child.emit('close');await stopped;}
 assert.equal(core.child,null);assert.equal(core.running,false);
});
async function setup(t){
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'hmflow-ipc-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const core=new Core({directory,resources:directory,log:()=>{},spawnProcess:(_binary,args,options)=>spawn(process.execPath,[path.join(__dirname,'fake-core.cjs'),...args],options)});core.binary=process.execPath;
 t.after(()=>core.stop());
 const c=defaults(); const port=net.createServer();port.listen(0,'127.0.0.1');await once(port,'listening');c.port=port.address().port;await new Promise(r=>port.close(r));
 c.lines=[{id:'12345678-1234-1234-1234-123456789012',name:'test',host:'203.0.113.1',port:8443,password:'secret',trust:'system'}];c.selected=c.lines[0].id;
 return {core,c,directory};
}
test('核心进程通过 IPC 就绪、选择线路、测延迟并重载',async t=>{
 const {core,c,directory}=await setup(t);await core.start(c);assert.equal(core.running,true);await core.select(c.selected);assert.equal(JSON.parse(fs.readFileSync(path.join(directory,'selected.json'),'utf8')).name,c.selected);assert.equal(await core.latency(c.selected),47);await core.reload(c);const exited=once(core,'exit');await core.stop();assert.equal((await exited)[0].deliberate,true);assert.equal(core.running,false);
});

test('停止完成后可在原端口重新启动核心子进程',async t=>{
 const {core,c}=await setup(t);await core.start(c);const first=core.child.pid;
 await core.stop();assert.equal(core.child,null);assert.equal(core.running,false);
 await core.start(c);assert.notEqual(core.child.pid,first);assert.equal(core.running,true);
 assert.equal(await core.latency(c.selected),47);
});
test('启动校验失败时返回具体原因，且不启动运行核心',async t=>{
 const {core,c}=await setup(t);let calls=0;
 core.spawnProcess=(_binary,args,options)=>{
  calls++;assert.equal(args[0],'-t');
  const file=args[args.indexOf('-f')+1];assert.equal(JSON.parse(fs.readFileSync(file,'utf8'))['log-level'],'warning');
  return spawn(process.execPath,['-e',"process.stderr.write('rule provider file is missing');process.exitCode=1;"],options);
 };
 await assert.rejects(core.start(c),/rule provider file is missing/);
 assert.equal(calls,1);assert.equal(core.child,null);assert.equal(core.running,false);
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
