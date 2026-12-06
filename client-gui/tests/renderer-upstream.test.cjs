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
  let now=0, timerID=0; const timers=new Map();
  function setTimeout(fn,ms) { const id=++timerID;timers.set(id,{fn,at:now+ms});return id; }
  function clearTimeout(id) { timers.delete(id); }
  function advance(ms) {
    const end=now+ms;
    while(true) {
      const next=[...timers].filter(([,t])=>t.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];
      if(!next)break;
      timers.delete(next[0]);now=next[1].at;next[1].fn();
    }
    now=end;
  }
  function element() { const node={ value:'',textContent:'',className:'',hidden:false,checked:false,disabled:false,hovered:false,
    children:[],append(...nodes){this.children.push(...nodes);},replaceChildren(){this.children=[];},
    reset(){},scrollIntoView(){},matches(selector){return selector===':hover'&&this.hovered;} };
    node.classList={contains(name){return node.className.split(/\s+/).includes(name);},
      add(name){if(!this.contains(name))node.className=(node.className+' '+name).trim();},
      remove(name){node.className=node.className.split(/\s+/).filter(x=>x!==name).join(' ');},
      toggle(name,on){if(on??!this.contains(name))this.add(name);else this.remove(name);} };
    return node;
  }
  const nodes=new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(match=>[match[1],element()]));
  nodes.get('message').hidden=true;
  const navigation=[...html.matchAll(/<button data-tab="([^"]+)"[^>]*>([^<]*)<\/button>/g)].map(match=>Object.assign(element(),{dataset:{tab:match[1]},textContent:match[2]}));
  for(const match of html.matchAll(/<button[^>]*id="([^"]+)"[^>]*>([^<]*)<\/button>/g))nodes.get(match[1]).textContent=match[2];
  for(const id of ['line-editor','settings-form','rules-form']) {
    const body=html.match(new RegExp(`<form id="${id}"[\\s\\S]*?</form>`))[0];
    nodes.get(id).elements=Object.fromEntries([...body.matchAll(/\bname="([^"]+)"/g)].map(match=>[match[1],element()]));
  }
  const settings=nodes.get('settings-form').elements;
  nodes.get('upstream-fields').querySelectorAll=()=>['upstreamHost','upstreamPort','upstreamUsername','upstreamPassword'].map(k=>settings[k]);
  const c=defaults();c.lines=[{id:'12345678-1234-1234-1234-123456789012',name:'line',host:'203.0.113.1',port:8443,password:'secret',sni:'server.example',trust:'system'}];c.selected=c.lines[0].id;
  let state={config:validate(c),running:false,logs:[],rules:{},directory:'/portable',version:'1.0.5'}, saved, onState, onLog;
  const flow={onState(fn){onState=fn;},onLog(fn){onLog=fn;},state:async()=>state,save:async raw=>{
    saved=validate(raw);state={...state,config:saved};return state;
  }};
  const document={title:'',getElementById(id){assert.ok(nodes.has(id),`missing DOM node ${id}`);return nodes.get(id);},
    createElement:element,querySelectorAll(query){return query==='[data-tab]'?navigation:[...nodes.values()];}};
  const context=vm.createContext({document,window:{flow},confirm:()=>true,setTimeout,clearTimeout,performance:{now:()=>now}});vm.runInContext(source,context);
  await new Promise(resolve=>setImmediate(resolve));
  return {nodes,settings,flow,context,document,navigation,advance,get timerCount(){return timers.size;},get saved(){return saved;},get config(){return state.config;},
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
  assert.equal(h.config.upstream.enabled,false);assert.equal(h.nodes.get('message-text').textContent,'reload failed');
});

test('设置底部固定重启按钮通过单一入口启动或重启，保留未保存表单',async()=>{
  const h=await setup(),button=h.nodes.get('restart-core');let calls=0;
  assert.equal(h.nodes.has('connect'),false);assert.equal(button.textContent,'重启核心');
  h.settings.port.value='99999';h.flow.save=async()=>assert.fail('restart saved draft');
  h.flow.restart=async(...args)=>{assert.equal(args.length,0);calls++;h.emit(true);return h.current;};
  await button.onclick();assert.equal(calls,1);assert.equal(h.document.title,'HMengine-Flow');
  assert.equal(h.nodes.get('message-text').textContent,'核心已启动');assert.equal(h.settings.port.value,'99999');assert.equal(h.config.port,2079);
  await button.onclick();assert.equal(calls,2);assert.equal(h.nodes.get('message-text').textContent,'核心已重启');
  assert.equal(button.textContent,'重启核心');
});

test('重启期间禁用重复点击，失败后刷新标题和错误并恢复按钮',async()=>{
  const h=await setup(),button=h.nodes.get('restart-core');let calls=0,reject;
  h.emit(true);h.flow.restart=()=>{calls++;return new Promise((_resolve,fail)=>{reject=fail;});};
  const pending=button.onclick();assert.equal(button.disabled,true);await button.onclick();assert.equal(calls,1);
  h.emit(false);reject(new Error('restart failed'));await pending;
  assert.equal(h.document.title,'HMengine-Flow （核心已停止）');assert.equal(h.nodes.get('message-text').textContent,'restart failed');
  assert.equal(button.disabled,false);assert.equal(button.textContent,'重启核心');
});

test('日志目录按钮调用固定入口并显示打开失败原因，不清空日志',async()=>{
  const h=await setup();h.current.logs.push('keep');h.emit(false);let calls=0;
  h.flow.clearLogs=async()=>assert.fail('logs cleared');
  h.flow.openLogDirectory=async(...args)=>{assert.equal(args.length,0);calls++;};
  const button=h.nodes.get('open-log-directory');assert.equal(button.textContent,'日志目录');
  await button.onclick();assert.equal(calls,1);assert.equal(h.nodes.get('log-output').textContent,'keep');
  h.flow.openLogDirectory=async()=>{throw new Error('open denied');};await button.onclick();
  assert.equal(h.nodes.get('message-text').textContent,'open denied');assert.equal(button.disabled,false);
});

test('清空返回新日志后继续显示实时日志，重绘页面不恢复旧日志或丢失新日志',async()=>{
  const h=await setup();h.current.logs.push('old');h.emit(false);
  h.flow.clearLogs=async(...args)=>{assert.equal(args.length,0);h.log('during clear');return {...h.current,logs:['during clear']};};
  const button=h.nodes.get('clear-logs');assert.equal(button.textContent,'清空日志');await button.onclick();
  assert.equal(h.nodes.get('log-output').textContent,'during clear');assert.equal(h.nodes.get('message-text').textContent,'日志已清空');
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
  assert.equal(h.nodes.get('log-output').textContent,'old\nnew');assert.equal(h.nodes.get('message-text').textContent,'clear denied');
  assert.equal(button.disabled,false);
});

test('成功和错误提示共用浮层，显示五秒后渐隐且清理计时器',async()=>{
  const h=await setup(),popup=h.nodes.get('message'),text=h.nodes.get('message-text');
  assert.equal(popup.hidden,true);assert.equal(h.timerCount,0);
  await submit(h.nodes.get('settings-form'));
  assert.equal(text.textContent,'设置已保存');assert.equal(popup.className,'success');assert.equal(popup.hidden,false);
  h.advance(4999);assert.equal(popup.classList.contains('leaving'),false);
  h.advance(1);assert.equal(popup.classList.contains('leaving'),true);assert.equal(popup.hidden,false);
  h.advance(249);assert.equal(popup.hidden,false);
  h.advance(1);assert.equal(popup.hidden,true);assert.equal(text.textContent,'');assert.equal(h.timerCount,0);
  h.flow.save=async()=>{throw new Error('保存失败');};await submit(h.nodes.get('settings-form'));
  assert.equal(text.textContent,'保存失败');assert.equal(popup.className,'');assert.equal(popup.hidden,false);
});

test('悬停暂停剩余时间，多次移入移出不增加或缩短显示时长',async()=>{
  const h=await setup(),popup=h.nodes.get('message');
  await submit(h.nodes.get('settings-form'));h.advance(2000);
  popup.hovered=true;popup.onmouseenter();assert.equal(h.timerCount,0);
  h.advance(20000);assert.equal(popup.hidden,false);assert.equal(popup.classList.contains('leaving'),false);
  popup.hovered=false;popup.onmouseleave();h.advance(1000);
  popup.hovered=true;popup.onmouseenter();h.advance(10000);
  popup.hovered=false;popup.onmouseleave();popup.onmouseleave();assert.equal(h.timerCount,1);
  h.advance(1999);assert.equal(popup.classList.contains('leaving'),false);
  h.advance(1);assert.equal(popup.classList.contains('leaving'),true);
  h.advance(250);assert.equal(popup.hidden,true);
});

test('渐隐过程中悬停恢复可见，移开后继续关闭',async()=>{
  const h=await setup(),popup=h.nodes.get('message');
  await submit(h.nodes.get('settings-form'));h.advance(5100);
  popup.hovered=true;popup.onmouseenter();assert.equal(popup.classList.contains('leaving'),false);
  h.advance(10000);assert.equal(popup.hidden,false);assert.equal(h.timerCount,0);
  popup.hovered=false;popup.onmouseleave();h.advance(250);assert.equal(popup.hidden,true);
});

test('新提示替换正文和类型，取消旧显示及渐隐计时，悬停期间替换仍暂停',async()=>{
  const h=await setup(),popup=h.nodes.get('message'),text=h.nodes.get('message-text');
  await submit(h.nodes.get('settings-form'));h.advance(5100);
  h.flow.save=async()=>{throw new Error('new error');};await submit(h.nodes.get('settings-form'));
  assert.equal(text.textContent,'new error');assert.equal(popup.className,'');assert.equal(h.timerCount,1);
  h.advance(4999);assert.equal(popup.classList.contains('leaving'),false);
  popup.hovered=true;popup.onmouseenter();
  h.flow.save=async()=>h.current;await submit(h.nodes.get('settings-form'));
  assert.equal(text.textContent,'设置已保存');assert.equal(popup.className,'success');assert.equal(h.timerCount,0);
  h.advance(20000);assert.equal(popup.hidden,false);
  popup.hovered=false;popup.onmouseleave();h.advance(4999);assert.equal(popup.classList.contains('leaving'),false);
  h.advance(251);assert.equal(popup.hidden,true);
});

test('关闭按钮在异步任务期间保持可用，关闭后旧计时器不会影响新提示',async()=>{
  const h=await setup(),popup=h.nodes.get('message'),close=h.nodes.get('message-close');
  await submit(h.nodes.get('settings-form'));h.advance(1000);
  let resolve;h.flow.restart=()=>new Promise(done=>{resolve=done;});
  const pending=h.nodes.get('restart-core').onclick();
  assert.equal(h.nodes.get('restart-core').disabled,true);assert.equal(close.disabled,false);
  close.onclick();assert.equal(popup.hidden,true);assert.equal(h.timerCount,0);
  h.advance(10000);resolve(h.current);await pending;
  assert.equal(h.nodes.get('message-text').textContent,'核心已启动');assert.equal(popup.hidden,false);
  h.advance(5000);close.onclick();assert.equal(popup.hidden,true);assert.equal(h.timerCount,0);
  h.advance(10000);assert.equal(popup.hidden,true);
});

test('页面切换、状态重绘和无提示操作不提前清除浮层，正文按纯文本显示',async()=>{
  const h=await setup(),popup=h.nodes.get('message'),text=h.nodes.get('message-text');
  const content='<img src=x onerror=alert(1)>\n'+'long-domain.'.repeat(100);
  h.flow.save=async()=>{throw new Error(content);};await submit(h.nodes.get('settings-form'));
  assert.equal(text.textContent,content);h.advance(1000);
  h.navigation.find(x=>x.dataset.tab==='rules').onclick();h.emit(false);
  assert.equal(popup.hidden,false);assert.equal(text.textContent,content);
  h.flow.mode=async()=>h.current;await h.nodes.get('mode').onchange();
  h.flow.openLogDirectory=async()=>{};await h.nodes.get('open-log-directory').onclick();
  assert.equal(popup.hidden,false);assert.equal(text.textContent,content);
  h.advance(3999);assert.equal(popup.classList.contains('leaving'),false);
  h.advance(251);assert.equal(popup.hidden,true);
});

test('DNS 查询方式在设置页回填和保存，四种选择均持久化且失败保留当前配置',async()=>{
  const h=await setup(),field=h.settings.dnsMode;
  assert.equal(field.value,'udp-tcp');
  for(const mode of ['udp-tcp','tcp-udp','udp','tcp']) {
    field.value=mode;await submit(h.nodes.get('settings-form'));
    assert.equal(h.saved.dnsMode,mode);assert.equal(h.config.dnsMode,mode);assert.equal(field.value,mode);
    h.emit(false);assert.equal(field.value,mode);
  }
  h.flow.save=async()=>{throw new Error('DNS reload failed');};
  field.value='udp';await submit(h.nodes.get('settings-form'));
  assert.equal(h.config.dnsMode,'tcp');assert.equal(field.value,'udp');
  assert.equal(h.nodes.get('message-text').textContent,'DNS reload failed');
});
