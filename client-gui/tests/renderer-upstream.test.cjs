'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { defaults, validate } = require('../src/model.cjs');
const html = fs.readFileSync(path.join(__dirname, '../src/index.html'), 'utf8');
const source = fs.readFileSync(path.join(__dirname, '../src/renderer.cjs'), 'utf8');
async function submit(form) {
  form.onsubmit({preventDefault(){}});
  await new Promise(resolve=>setImmediate(resolve));
}

async function setup() {
  function element() { return { value:'',textContent:'',hidden:false,checked:false,disabled:false,
    children:[],append(...nodes){this.children.push(...nodes);},replaceChildren(){this.children=[];},
    reset(){},scrollIntoView(){},classList:{toggle(){}} }; }
  const nodes=new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(match=>[match[1],element()]));
  for(const match of html.matchAll(/<button[^>]*id="([^"]+)"[^>]*>([^<]*)<\/button>/g))nodes.get(match[1]).textContent=match[2];
  for(const id of ['line-editor','settings-form','rules-form']) {
    const body=html.match(new RegExp(`<form id="${id}"[\\s\\S]*?</form>`))[0];
    nodes.get(id).elements=Object.fromEntries([...body.matchAll(/\bname="([^"]+)"/g)].map(match=>[match[1],element()]));
  }
  const settings=nodes.get('settings-form').elements;
  nodes.get('upstream-fields').querySelectorAll=()=>['upstreamHost','upstreamPort','upstreamUsername','upstreamPassword'].map(k=>settings[k]);
  const c=defaults();c.lines=[{id:'12345678-1234-1234-1234-123456789012',name:'line',host:'203.0.113.1',port:8443,password:'secret',sni:'server.example',trust:'system'}];c.selected=c.lines[0].id;
  let state={config:validate(c),running:false,logs:[],rules:{},directory:'/portable',version:'1.0-r0'}, saved, onState, onLog;
  const flow={onState(fn){onState=fn;},onLog(fn){onLog=fn;},state:async()=>state,save:async raw=>{
    saved=validate(raw);state={...state,config:saved};return state;
  }};
  const document={title:'',getElementById(id){assert.ok(nodes.has(id),`missing DOM node ${id}`);return nodes.get(id);},
    createElement:element,querySelectorAll(query){return query==='[data-tab]'?[]:[...nodes.values()];}};
  const context=vm.createContext({document,window:{flow},confirm:()=>true});vm.runInContext(source,context);
  await new Promise(resolve=>setImmediate(resolve));
  return {nodes,settings,flow,context,document,get saved(){return saved;},get config(){return state.config;},
    get current(){return state;},emit(running){state={...state,running};onState(state);},log(line){onLog(line);}};
}

test('上游控件仅位于本机设置，开关只改变表单显示，保存时统一生效', async()=>{
  const h=await setup(),f=h.settings;
  assert.equal(h.nodes.get('line-editor').elements.upstreamEnabled,undefined);
  assert.equal(f.upstreamEnabled.checked,false);assert.equal(f.upstreamPort.value,8080);
  assert.equal(h.nodes.get('upstream-fields').hidden,true);assert.equal(f.upstreamHost.disabled,true);
  f.upstreamEnabled.checked=true;f.upstreamEnabled.onchange();
  assert.equal(h.nodes.get('upstream-fields').hidden,false);assert.equal(f.upstreamHost.disabled,false);assert.equal(h.saved,undefined);
  f.upstreamHost.value=' proxy.example ';f.upstreamPort.value='3128';f.upstreamUsername.value='u';f.upstreamPassword.value='global-password';
  await submit(h.nodes.get('settings-form'));
  assert.deepEqual(h.saved.upstream,{enabled:true,host:'proxy.example',port:3128,username:'u',password:'global-password'});
  assert.equal(h.saved.lines[0].upstream,undefined);
  f.upstreamEnabled.checked=false;f.upstreamEnabled.onchange();
  await submit(h.nodes.get('settings-form'));assert.equal(h.saved.upstream.enabled,false);
});

test('编辑和保存线路不读写独立上游字段', async()=>{
  const h=await setup();await vm.runInContext('editLine(state.config.lines[0])',h.context);
  const f=h.nodes.get('line-editor').elements;f.pin.value='';f.name.value='updated';
  await submit(h.nodes.get('line-editor'));
  assert.equal(h.saved.lines[0].name,'updated');assert.equal(h.saved.lines[0].upstream,undefined);
  assert.deepEqual(h.saved.upstream,defaults().upstream);
});

test('设置保存失败时保留当前统一配置并显示错误', async()=>{
  const h=await setup();h.settings.upstreamEnabled.checked=true;h.settings.upstreamHost.value='proxy.example';h.settings.upstreamPort.value='8080';
  h.flow.save=async()=>{throw new Error('reload failed');};
  await submit(h.nodes.get('settings-form'));
  assert.equal(h.config.upstream.enabled,false);assert.equal(h.nodes.get('message').textContent,'reload failed');
});

test('设置底部固定重启按钮通过单一入口启动或重启，保留未保存表单',async()=>{
  const h=await setup(),button=h.nodes.get('restart-core');let calls=0;
  assert.equal(h.nodes.has('connect'),false);assert.equal(button.textContent,'重启核心');
  h.settings.port.value='99999';h.flow.save=async()=>assert.fail('restart saved draft');
  h.flow.restart=async(...args)=>{assert.equal(args.length,0);calls++;h.emit(true);return h.current;};
  await button.onclick();assert.equal(calls,1);assert.equal(h.document.title,'HMengine-Flow');
  assert.equal(h.nodes.get('message').textContent,'核心已启动');assert.equal(h.settings.port.value,'99999');assert.equal(h.config.port,2079);
  await button.onclick();assert.equal(calls,2);assert.equal(h.nodes.get('message').textContent,'核心已重启');
  assert.equal(button.textContent,'重启核心');
});

test('重启期间禁用重复点击，失败后刷新标题和错误并恢复按钮',async()=>{
  const h=await setup(),button=h.nodes.get('restart-core');let calls=0,reject;
  h.emit(true);h.flow.restart=()=>{calls++;return new Promise((_resolve,fail)=>{reject=fail;});};
  const pending=button.onclick();assert.equal(button.disabled,true);await button.onclick();assert.equal(calls,1);
  h.emit(false);reject(new Error('restart failed'));await pending;
  assert.equal(h.document.title,'HMengine-Flow （核心已停止）');assert.equal(h.nodes.get('message').textContent,'restart failed');
  assert.equal(button.disabled,false);assert.equal(button.textContent,'重启核心');
});

test('日志目录按钮调用固定入口并显示打开失败原因，不清空日志',async()=>{
  const h=await setup();h.current.logs.push('keep');h.emit(false);let calls=0;
  h.flow.clearLogs=async()=>assert.fail('logs cleared');
  h.flow.openLogDirectory=async(...args)=>{assert.equal(args.length,0);calls++;};
  const button=h.nodes.get('open-log-directory');assert.equal(button.textContent,'日志目录');
  await button.onclick();assert.equal(calls,1);assert.equal(h.nodes.get('log-output').textContent,'keep');
  h.flow.openLogDirectory=async()=>{throw new Error('open denied');};await button.onclick();
  assert.equal(h.nodes.get('message').textContent,'open denied');assert.equal(button.disabled,false);
});

test('清空返回新日志后继续显示实时日志，重绘页面不恢复旧日志或丢失新日志',async()=>{
  const h=await setup();h.current.logs.push('old');h.emit(false);
  h.flow.clearLogs=async(...args)=>{assert.equal(args.length,0);h.log('during clear');return {...h.current,logs:['during clear']};};
  const button=h.nodes.get('clear-logs');assert.equal(button.textContent,'清空日志');await button.onclick();
  assert.equal(h.nodes.get('log-output').textContent,'during clear');assert.equal(h.nodes.get('message').textContent,'日志已清空');
  h.log('new\nmultiline');vm.runInContext('render(state)',h.context);
  assert.equal(h.nodes.get('log-output').textContent,'during clear\nnew\nmultiline');
  assert.equal(vm.runInContext('state.logs.length',h.context),2);
  for(let i=0;i<510;i++)h.log('record '+i);
  assert.equal(vm.runInContext('state.logs.length',h.context),500);
  assert.ok(h.nodes.get('log-output').textContent.startsWith('record 10\n'));
});

test('清空期间防止重复点击，失败保留历史和实时日志并恢复按钮',async()=>{
  const h=await setup();h.current.logs.push('old');h.emit(false);let calls=0,reject;
  h.flow.clearLogs=()=>{calls++;return new Promise((_resolve,fail)=>{reject=fail;});};
  const button=h.nodes.get('clear-logs'),pending=button.onclick();assert.equal(button.disabled,true);
  await button.onclick();assert.equal(calls,1);h.log('new');reject(new Error('clear denied'));await pending;
  assert.equal(h.nodes.get('log-output').textContent,'old\nnew');assert.equal(h.nodes.get('message').textContent,'clear denied');
  assert.equal(button.disabled,false);
});
