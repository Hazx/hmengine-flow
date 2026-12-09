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
  const listeners=new Map();let reducedMotion=false;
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
  function disconnect(node) {node.isConnected=false;for(const child of node.children)disconnect(child);}
  function element() { const node={ value:'',textContent:'',className:'',hidden:false,checked:false,disabled:false,hovered:false,inert:false,isConnected:true,dataset:{},style:{},
    children:[],append(...nodes){for(const n of nodes){n.parentNode=this;this.children.push(n);}},replaceChildren(){for(const n of this.children)disconnect(n);this.children=[];},
    setAttribute(name,value){this.attributes??={};this.attributes[name]=String(value);},getAttribute(name){return this.attributes?.[name]??null;},
    setCustomValidity(value){this.validationMessage=value;},
    reset(){},scrollIntoView(){},matches(selector){return selector===':hover'&&this.hovered;},
    focus(){document.activeElement=this;for(const listener of listeners.get('focusin')||[])listener({target:this});},
    contains(other){for(let n=other;n;n=n.parentNode)if(n===this)return true;return false;},
    getClientRects(){for(let n=this;n;n=n.parentNode)if(n.hidden)return [];return [{}];} };
    node.classList={contains(name){return node.className.split(/\s+/).includes(name);},
      add(name){if(!this.contains(name))node.className=(node.className+' '+name).trim();},
      remove(...names){node.className=node.className.split(/\s+/).filter(x=>!names.includes(x)).join(' ');},
      toggle(name,on){if(on??!this.contains(name))this.add(name);else this.remove(name);} };
    return node;
  }
  const nodes=new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(match=>[match[1],element()]));
  nodes.get('message').hidden=true;
  nodes.get('line-modal').hidden=true;nodes.get('line-editor').hidden=true;nodes.get('line-editor').parentNode=nodes.get('line-modal');
  const navigation=[...html.matchAll(/<button data-tab="([^"]+)"[^>]*>([^<]*)<\/button>/g)].map(match=>Object.assign(element(),{dataset:{tab:match[1]},textContent:match[2]}));
  for(const match of html.matchAll(/<button[^>]*id="([^"]+)"[^>]*>([^<]*)<\/button>/g))nodes.get(match[1]).textContent=match[2];
  for(const id of ['line-editor','settings-form','rules-form']) {
    const body=html.match(new RegExp(`<form id="${id}"[\\s\\S]*?</form>`))[0];
    nodes.get(id).elements=Object.fromEntries([...body.matchAll(/\bname="([^"]+)"/g)].map(match=>[match[1],element()]));
    for(const field of Object.values(nodes.get(id).elements))field.parentNode=nodes.get(id);
  }
  const editor=nodes.get('line-editor'),lineSave=element();lineSave.parentNode=editor;nodes.get('cancel-line').parentNode=editor;nodes.get('toggle-line-password').parentNode=editor;nodes.get('line-transfer').parentNode=editor;nodes.get('line-transfer').hidden=true;
  nodes.get('import-cert').parentNode=nodes.get('certificate-fields');nodes.get('certificate-fields').parentNode=editor;
  nodes.get('pin-fields').parentNode=editor;editor.elements.pin.parentNode=nodes.get('pin-fields');
  editor.reset=()=>{for(const [name,field] of Object.entries(editor.elements))field.value=name==='port'?'8443':name==='trust'?'certificate':'';};
  editor.querySelectorAll=()=>[...Object.values(editor.elements),nodes.get('toggle-line-password'),nodes.get('import-cert'),nodes.get('line-transfer'),nodes.get('cancel-line'),lineSave];
  const settings=nodes.get('settings-form').elements;
  nodes.get('upstream-fields').querySelectorAll=()=>['upstreamHost','upstreamPort','upstreamUsername','upstreamPassword'].map(k=>settings[k]);
  const c=defaults();c.lines=[{id:'12345678-1234-1234-1234-123456789012',name:'line',host:'203.0.113.1',port:8443,password:'secret',sni:'server.example',trust:'system'}];c.selected=c.lines[0].id;
  let state={config:validate(c),running:false,logs:[],rules:{},directory:'/portable',version:'1.3.0'}, saved, onState, onLog, onNotice;
  const flow={clipboardLineAvailable:async()=>false,copyLine:async()=>{},importClipboardLine:async()=>{throw new Error('没有可导入的线路');},reorderLines:async ids=>{saved=validate({...state.config,lines:ids.map(id=>state.config.lines.find(line=>line.id===id))});state={...state,config:saved};return state;},newID:async()=>'22345678-1234-1234-1234-123456789012',onNotice(fn){onNotice=fn;},onState(fn){onState=fn;},onLog(fn){onLog=fn;},state:async()=>state,save:async raw=>{
    saved=validate(raw);state={...state,config:saved};return state;
  }};
  const body=element();
  const document={title:'',body,activeElement:body,addEventListener(name,fn){if(!listeners.has(name))listeners.set(name,[]);listeners.get(name).push(fn);},
    querySelector(query){const id=query.match(/^\[data-edit-line="([^"]+)"\]$/)?.[1];const find=node=>{if(node.dataset.editLine===id)return node;for(const c of node.children){const result=find(c);if(result)return result;}return null;};return id?find(nodes.get('line-list')):null;},
    getElementById(id){assert.ok(nodes.has(id),`missing DOM node ${id}`);return nodes.get(id);},
    createElement:element,querySelectorAll(query){return query==='[data-tab]'?navigation:[...nodes.values()];}};
  const context=vm.createContext({document,window:{flow,matchMedia:()=>({matches:reducedMotion})},confirm:()=>true,setTimeout,clearTimeout,performance:{now:()=>now}});vm.runInContext(fs.readFileSync(path.join(__dirname,'../src/connections.cjs'),'utf8'),context);vm.runInContext(source,context);
  await new Promise(resolve=>setImmediate(resolve));
  return {nodes,settings,flow,context,document,navigation,advance,lineSave,reduceMotion(){reducedMotion=true;},key(key,shiftKey=false){const e={key,shiftKey,prevented:false,preventDefault(){this.prevented=true;}};for(const fn of listeners.get('keydown')||[])fn(e);return e;},get timerCount(){return timers.size;},get saved(){return saved;},get config(){return state.config;},
    get current(){return state;},emit(running){state={...state,running};onState(state);},notice(text,success=false){onNotice({text,success});},log(line){onLog(line);}};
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

test('添加线路打开独立模态层，聚焦名称并锁住背景，取消淡出后清理和恢复焦点',async()=>{
  const h=await setup(),modal=h.nodes.get('line-modal'),form=h.nodes.get('line-editor'),add=h.nodes.get('add-line');
  add.focus();await add.onclick();
  assert.equal(modal.hidden,false);assert.equal(form.hidden,false);assert.equal(h.nodes.get('editor-title').textContent,'添加线路');
  assert.equal(h.document.activeElement,form.elements.name);assert.equal(form.elements.port.value,'8443');
  assert.equal(h.nodes.get('app-sidebar').inert,true);assert.equal(h.nodes.get('app-main').inert,true);
  assert.equal(h.document.body.classList.contains('editor-open'),true);
  form.elements.password.value='unsaved secret';h.nodes.get('cancel-line').onclick();
  assert.equal(modal.hidden,false);assert.equal(modal.classList.contains('leaving'),true);
  h.advance(179);assert.equal(h.nodes.get('app-main').inert,true);h.advance(1);
  assert.equal(modal.hidden,true);assert.equal(form.hidden,true);assert.equal(form.elements.password.value,'');
  assert.equal(h.nodes.get('app-main').inert,false);assert.equal(h.nodes.get('app-sidebar').inert,false);
  assert.equal(h.document.body.classList.contains('editor-open'),false);assert.equal(h.document.activeElement,add);
  assert.equal(h.saved,undefined);
});

test('编辑保存成功淡出，重绘后焦点回到对应新按钮，淡出期间不重复保存',async()=>{
  const h=await setup(),id=h.config.lines[0].id;
  const trigger=h.document.querySelector(`[data-edit-line="${id}"]`);trigger.focus();await trigger.onclick();
  const form=h.nodes.get('line-editor');assert.equal(form.elements.name.value,'line');assert.equal(form.elements.host.value,'203.0.113.1');
  assert.equal(h.nodes.get('editor-title').textContent,'编辑线路：line');form.elements.name.value='renamed';
  let calls=0;const save=h.flow.save;h.flow.save=async value=>{calls++;return save(value);};
  await submit(form);assert.equal(h.config.lines[0].name,'renamed');assert.equal(h.nodes.get('line-modal').classList.contains('leaving'),true);
  assert.equal(h.nodes.get('message-text').textContent,'线路已保存');assert.equal(trigger.isConnected,false);
  await submit(form);assert.equal(calls,1);
  h.advance(180);const replacement=h.document.querySelector(`[data-edit-line="${id}"]`);
  assert.notEqual(replacement,trigger);assert.equal(h.document.activeElement,replacement);assert.equal(h.nodes.get('line-modal').hidden,true);
});

test('保存期间 Escape 和取消不关闭，失败保留输入及浮动错误，之后可按 Escape 淡出',async()=>{
  const h=await setup();await vm.runInContext('editLine(state.config.lines[0])',h.context);
  const form=h.nodes.get('line-editor');form.elements.host.value='updated.example';let reject;
  h.flow.save=()=>new Promise((_resolve,fail)=>{reject=fail;});await submit(form);
  assert.equal(h.nodes.get('cancel-line').disabled,true);assert.equal(h.key('Escape').prevented,true);
  h.nodes.get('cancel-line').onclick();assert.equal(h.nodes.get('line-modal').classList.contains('leaving'),false);
  reject(new Error('line reload failed'));await new Promise(resolve=>setImmediate(resolve));
  assert.equal(form.elements.host.value,'updated.example');assert.equal(h.config.lines[0].host,'203.0.113.1');
  assert.equal(h.nodes.get('message-text').textContent,'line reload failed');assert.equal(h.nodes.get('line-modal').hidden,false);
  assert.equal(h.nodes.get('app-main').inert,true);assert.equal(h.nodes.get('cancel-line').disabled,false);
  h.key('Escape');h.advance(180);assert.equal(h.nodes.get('line-modal').hidden,true);assert.equal(h.nodes.get('app-main').inert,false);
});

test('模态层 Tab 双向循环，背景焦点被限制，提示关闭按钮仍可操作',async()=>{
  const h=await setup();await vm.runInContext('editLine(state.config.lines[0])',h.context);
  const first=h.nodes.get('line-editor').elements.name;
  assert.equal(h.key('Tab',true).prevented,true);assert.equal(h.document.activeElement,h.lineSave);
  assert.equal(h.key('Tab').prevented,true);assert.equal(h.document.activeElement,first);
  h.nodes.get('add-line').focus();assert.equal(h.document.activeElement,first);
  h.nodes.get('message-close').focus();assert.equal(h.document.activeElement,h.nodes.get('message-close'));
  h.key('Tab');assert.equal(h.document.activeElement,first);
  assert.equal(h.key('a').prevented,false);
});

test('关闭动画中重新打开不会被旧回调关闭，减少动态效果时立即完成清理',async()=>{
  const h=await setup();await h.nodes.get('add-line').onclick();h.nodes.get('cancel-line').onclick();h.advance(90);
  await vm.runInContext('editLine(state.config.lines[0])',h.context);h.advance(300);
  assert.equal(h.nodes.get('line-modal').hidden,false);assert.equal(h.nodes.get('line-modal').classList.contains('leaving'),false);
  assert.equal(h.nodes.get('editor-title').textContent,'编辑线路：line');assert.equal(h.nodes.get('app-main').inert,true);
  h.reduceMotion();h.key('Escape');h.advance(0);
  assert.equal(h.nodes.get('line-modal').hidden,true);assert.equal(h.nodes.get('app-main').inert,false);
  assert.equal(h.nodes.get('app-sidebar').inert,false);assert.equal(h.timerCount,0);
});


test('后台重试通知复用浮动提示和五秒渐退，不插入页面正文',async()=>{
  const h=await setup();h.notice('线路连接失败，5 秒后进行第 1/3 次重试');
  assert.equal(h.nodes.get('message-text').textContent,'线路连接失败，5 秒后进行第 1/3 次重试');assert.equal(h.nodes.get('message').hidden,false);
  h.advance(5000);assert.equal(h.nodes.get('message').classList.contains('leaving'),true);h.advance(250);assert.equal(h.nodes.get('message').hidden,true);
  h.notice('线路已恢复连接',true);assert.equal(h.nodes.get('message').className,'success');
});


test('服务密码默认隐藏，眼睛按钮切换明文和可访问状态，不修改输入',async()=>{
  const h=await setup();await vm.runInContext('editLine(state.config.lines[0])',h.context);
  const input=h.nodes.get('line-editor').elements.password,toggle=h.nodes.get('toggle-line-password');
  assert.equal(input.value,'secret');assert.equal(input.type,'password');assert.equal(toggle.getAttribute('aria-pressed'),'false');
  assert.equal(toggle.getAttribute('aria-label'),'显示密码');assert.equal(toggle.title,'显示密码');
  toggle.onclick();assert.equal(input.type,'text');assert.equal(input.value,'secret');assert.equal(toggle.getAttribute('aria-pressed'),'true');
  assert.equal(toggle.getAttribute('aria-label'),'隐藏密码');assert.equal(h.saved,undefined);
  toggle.onclick();assert.equal(input.type,'password');assert.equal(input.value,'secret');
});

test('添加保存后重新编辑可显示原服务密码，每次打开及关闭立即恢复隐藏',async()=>{
  const h=await setup();await h.nodes.get('add-line').onclick();const form=h.nodes.get('line-editor');
  form.elements.name.value='new';form.elements.host.value='server.example';form.elements.trust.value='system';form.elements.password.value='Saved<&密码';
  h.nodes.get('toggle-line-password').onclick();assert.equal(form.elements.password.type,'text');
  await submit(form);assert.equal(form.elements.password.type,'password');h.advance(180);
  await vm.runInContext('editLine(state.config.lines.find(l=>l.name==="new"))',h.context);
  assert.equal(form.elements.password.type,'password');assert.equal(form.elements.password.value,'Saved<&密码');
  h.nodes.get('toggle-line-password').onclick();assert.equal(form.elements.password.type,'text');
  h.nodes.get('cancel-line').onclick();assert.equal(form.elements.password.type,'password');h.advance(180);assert.equal(form.elements.password.value,'');
  await h.nodes.get('add-line').onclick();assert.equal(form.elements.password.type,'password');assert.equal(form.elements.password.value,'');
});

test('密码切换在保存忙状态和关闭动画中不生效，失败时保留原输入',async()=>{
  const h=await setup();await vm.runInContext('editLine(state.config.lines[0])',h.context);
  const input=h.nodes.get('line-editor').elements.password,toggle=h.nodes.get('toggle-line-password');
  let reject;h.flow.save=()=>new Promise((_resolve,fail)=>{reject=fail;});
  const pending=submit(h.nodes.get('line-editor'));toggle.onclick();assert.equal(input.type,'password');
  reject(new Error('save failed'));await pending;assert.equal(input.value,'secret');assert.equal(h.nodes.get('line-modal').hidden,false);
  toggle.onclick();assert.equal(input.type,'text');h.nodes.get('cancel-line').onclick();toggle.onclick();assert.equal(input.type,'password');
});


test('服务端口只保留数字和最多五位，超过65535自动限制，编辑时允许清空',async()=>{
  const h=await setup();await h.nodes.get('add-line').onclick();const port=h.nodes.get('line-editor').elements.port;
  for(const [value,want] of [['65535','65535'],['65536','65535'],['100000','65535'],['999999999999999999','65535'],['12abc34','1234'],['',''],['00080','80'],['0','0'],['1','1']]) {
    port.value=value;port.oninput();assert.equal(port.value,want);
    assert.equal(Boolean(port.validationMessage),want==='0');
  }
  const settings=h.settings.port;settings.value='70000';port.value='8443';port.oninput();assert.equal(settings.value,'70000');
});

test('服务端口粘贴按完整内容限制，支持替换选区和光标位置插入',async()=>{
  const h=await setup();await h.nodes.get('add-line').onclick();const port=h.nodes.get('line-editor').elements.port;
  for(const [value,start,end,pasted,want] of [['8443',0,4,'100000','65535'],['8443',0,4,'65536','65535'],['8443',0,4,'123abc','123'],['1234',1,3,'80','1804'],['80',2,2,'80','8080']]) {
    port.value=value;port.selectionStart=start;port.selectionEnd=end;let prevented=false;
    port.onpaste({clipboardData:{getData:()=>pasted},preventDefault(){prevented=true;}});
    assert.equal(prevented,true);assert.equal(port.value,want);
  }
});

test('服务端口零值不能保存，关闭再打开清除错误，65535可保存并回填',async()=>{
  const h=await setup();await vm.runInContext('editLine(state.config.lines[0])',h.context);
  const port=h.nodes.get('line-editor').elements.port;port.value='0';port.oninput();await submit(h.nodes.get('line-editor'));
  assert.equal(h.saved,undefined);assert.match(h.nodes.get('message-text').textContent,/1～65535/);
  h.nodes.get('cancel-line').onclick();h.advance(180);assert.equal(port.validationMessage,'');
  await vm.runInContext('editLine(state.config.lines[0])',h.context);assert.equal(port.validationMessage,'');
  port.value='65535';port.oninput();await submit(h.nodes.get('line-editor'));assert.equal(h.saved.lines[0].port,65535);h.advance(180);
  await vm.runInContext('editLine(state.config.lines[0])',h.context);assert.equal(Number(port.value),65535);
});


async function sortingSetup() {
  const h=await setup(),base=h.config.lines[0];
  h.config.lines.push({...base,id:'22345678-1234-1234-1234-123456789012',name:'B'},{...base,id:'32345678-1234-1234-1234-123456789012',name:'C'});h.emit(true);
  const original=h.config.lines.map(line=>line.id);
  const list=h.nodes.get('line-list');
  function transfer(){return {setData(){},effectAllowed:'',dropEffect:''};}
  function start(index){const row=list.children[index],handle=row.children.at(-1).children.at(-1);handle.ondragstart({dataTransfer:transfer(),preventDefault(){}});return handle;}
  function over(index,after=false){const row=list.children[index];row.getBoundingClientRect=()=>({top:index*100,height:90,bottom:index*100+90});row.ondragover({clientY:index*100+(after?80:10),dataTransfer:transfer(),preventDefault(){}});}
  return Object.assign(h,{original,list,start,over,drop:()=>list.ondrop({preventDefault(){}})});
}

test('右侧手柄拖动可向下或向上排序，只提交完整ID顺序并保持当前线路',async()=>{
  const h=await sortingSetup(),selected=h.config.selected;
  const handle=h.start(0);assert.equal(handle.className,'line-drag-handle');assert.equal(handle.draggable,true);assert.equal(handle.type,'button');assert.equal(handle.children.length,6);
  h.over(2,true);assert.equal(h.list.children[2].classList.contains('drop-after'),true);await h.drop();
  assert.deepEqual(h.config.lines.map(l=>l.id),[h.original[1],h.original[2],h.original[0]]);assert.equal(h.config.selected,selected);
  h.start(2);h.over(0);await h.drop();assert.deepEqual(h.config.lines.map(l=>l.id),h.original);
});

test('取消拖拽、原地放下或外部拖入不保存，保存失败保持原顺序',async()=>{
  const h=await sortingSetup();let calls=0;h.flow.reorderLines=async()=>{calls++;throw new Error('write failed');};
  await h.drop();assert.equal(calls,0);
  const handle=h.start(0);h.over(2);handle.ondragend();await h.drop();assert.equal(calls,0);
  h.start(0);h.over(0);await h.drop();assert.equal(calls,0);
  h.start(0);h.over(2,true);await h.drop();assert.equal(calls,1);assert.deepEqual(h.config.lines.map(l=>l.id),h.original);assert.equal(h.nodes.get('message-text').textContent,'write failed');
});

test('拖拽期间同列表状态刷新保留DOM，线路集合变化取消旧拖拽',async()=>{
  const h=await sortingSetup();const handle=h.start(0),first=h.list.children[0];
  h.emit(false);assert.equal(h.list.children[0],first);h.over(2);handle.ondragend();assert.equal(h.current.running,false);assert.notEqual(h.list.children[0],first);
  h.start(0);h.config.lines.pop();h.emit(false);await h.drop();assert.equal(h.config.lines.length,2);assert.equal(h.saved,undefined);
});

test('排序保存期间不开始第二次拖拽，Escape取消不写入',async()=>{
  const h=await sortingSetup();h.start(0);h.over(2);h.key('Escape');await h.drop();assert.equal(h.saved,undefined);
  let finish;const original=h.flow.reorderLines;h.flow.reorderLines=ids=>new Promise(resolve=>{finish=async()=>resolve(await original(ids));});
  h.start(0);h.over(2,true);const saving=h.drop();let prevented=false;
  h.list.children[1].children.at(-1).children.at(-1).ondragstart({preventDefault(){prevented=true;}});assert.equal(prevented,true);await finish();await saving;
});

test('编辑线路保留排序位置，新增线路追加末尾',async()=>{
  const h=await sortingSetup();await vm.runInContext('editLine(state.config.lines[0])',h.context);h.nodes.get('line-editor').elements.name.value='updated';
  await submit(h.nodes.get('line-editor'));assert.deepEqual(h.config.lines.map(l=>l.id),h.original);assert.equal(h.config.lines[0].name,'updated');
  h.advance(180);h.flow.newID=async()=> '42345678-1234-1234-1234-123456789012';await h.nodes.get('add-line').onclick();h.nodes.get('line-editor').elements.name.value='D';h.nodes.get('line-editor').elements.host.value='server.example';h.nodes.get('line-editor').elements.password.value='pass';h.nodes.get('line-editor').elements.trust.value='system';
  await submit(h.nodes.get('line-editor'));assert.deepEqual(h.config.lines.slice(0,3).map(l=>l.id),h.original);assert.equal(h.config.lines.at(-1).name,'D');
});


test('编辑窗格左侧显示复制，复制包含未保存草稿但不保存线路',async()=>{
  const h=await setup();let probes=0,copied;h.flow.clipboardLineAvailable=async()=>{probes++;return true;};h.flow.copyLine=async line=>{copied=line;};
  await vm.runInContext('editLine(state.config.lines[0])',h.context);const transfer=h.nodes.get('line-transfer'),f=h.nodes.get('line-editor').elements;
  assert.equal(transfer.hidden,false);assert.equal(transfer.textContent,'复制');assert.equal(probes,0);f.name.value='draft';f.password.value='draft-secret';
  await transfer.onclick();assert.equal(copied.name,'draft');assert.equal(copied.password,'draft-secret');assert.equal(h.saved,undefined);assert.equal(h.config.lines[0].name,'line');assert.equal(h.nodes.get('message-text').textContent,'线路已复制');
});

test('添加窗格只在剪贴板标记匹配时显示导入，导入仅回填且保存使用新ID',async()=>{
  const h=await setup();await h.nodes.get('add-line').onclick();await new Promise(resolve=>setImmediate(resolve));assert.equal(h.nodes.get('line-transfer').hidden,true);
  h.nodes.get('cancel-line').onclick();h.advance(180);h.flow.clipboardLineAvailable=async()=>true;
  h.flow.importClipboardLine=async()=>({name:'Imported',host:'import.example',port:65535,password:'import-secret',sni:'import.example',trust:'pin',pin:'A'.repeat(43)+'='});
  await h.nodes.get('add-line').onclick();await new Promise(resolve=>setImmediate(resolve));const button=h.nodes.get('line-transfer'),form=h.nodes.get('line-editor');
  assert.equal(button.hidden,false);assert.equal(button.textContent,'导入');await button.onclick();assert.equal(h.saved,undefined);assert.equal(form.elements.name.value,'Imported');assert.equal(form.elements.password.type,'password');assert.equal(form.elements.password.value,'import-secret');assert.equal(Number(form.elements.port.value),65535);assert.equal(h.nodes.get('pin-fields').hidden,false);
  await submit(form);assert.equal(h.config.lines.length,2);assert.equal(h.config.lines.at(-1).name,'Imported');assert.notEqual(h.config.lines.at(-1).id,h.config.lines[0].id);assert.equal(h.config.selected,h.config.lines[0].id);
});

test('剪贴板检测迟到结果不会影响已关闭或重新编辑的窗格',async()=>{
  const h=await setup();let complete;h.flow.clipboardLineAvailable=()=>new Promise(resolve=>{complete=resolve;});await h.nodes.get('add-line').onclick();
  h.nodes.get('cancel-line').onclick();h.advance(180);await vm.runInContext('editLine(state.config.lines[0])',h.context);complete(true);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.nodes.get('line-transfer').textContent,'复制');assert.equal(h.nodes.get('line-transfer').hidden,false);
  h.nodes.get('cancel-line').onclick();h.advance(180);assert.equal(h.nodes.get('line-transfer').hidden,true);
});

test('导入时重新读取，失败保留草稿和线路，检测读取错误时保持隐藏',async()=>{
  const h=await setup();h.flow.clipboardLineAvailable=async()=>true;await h.nodes.get('add-line').onclick();await new Promise(resolve=>setImmediate(resolve));
  const form=h.nodes.get('line-editor');form.elements.name.value='Keep';form.elements.password.value='keep-password';h.flow.importClipboardLine=async()=>{throw new Error('线路内容已损坏或无法解密');};
  await h.nodes.get('line-transfer').onclick();assert.equal(form.elements.name.value,'Keep');assert.equal(form.elements.password.value,'keep-password');assert.equal(h.saved,undefined);assert.match(h.nodes.get('message-text').textContent,/无法解密/);
  h.nodes.get('cancel-line').onclick();h.advance(180);h.flow.clipboardLineAvailable=async()=>{throw new Error('unavailable');};await h.nodes.get('add-line').onclick();await new Promise(resolve=>setImmediate(resolve));assert.equal(h.nodes.get('line-transfer').hidden,true);
});

test('导入证书线路回填证书摘要，复制导入忙状态防止重复点击',async()=>{
  const h=await setup();h.flow.clipboardLineAvailable=async()=>true;await h.nodes.get('add-line').onclick();await new Promise(resolve=>setImmediate(resolve));
  let finish,calls=0;h.flow.importClipboardLine=()=>{calls++;return new Promise(resolve=>{finish=resolve;});};
  const button=h.nodes.get('line-transfer'),pending=button.onclick();await button.onclick();h.nodes.get('cancel-line').onclick();assert.equal(h.nodes.get('line-modal').classList.contains('leaving'),false);assert.equal(calls,1);
  finish({name:'Cert',host:'cert.example',port:8443,password:'secret',sni:'cert.example',trust:'certificate',certificate:'test PEM'});await pending;
  assert.equal(h.nodes.get('cert-summary').textContent,'已导入证书');assert.equal(h.nodes.get('certificate-fields').hidden,false);assert.equal(vm.runInContext('certificate',h.context),'test PEM');assert.equal(button.disabled,false);
});


test('复制按钮在180ms淡出期间保持可见但失效，动画结束后才隐藏',async()=>{
  const h=await setup();let copies=0;h.flow.copyLine=async()=>{copies++;};await vm.runInContext('editLine(state.config.lines[0])',h.context);
  const transfer=h.nodes.get('line-transfer');assert.equal(transfer.hidden,false);h.nodes.get('cancel-line').onclick();
  assert.equal(transfer.hidden,false);assert.equal(h.nodes.get('line-modal').classList.contains('leaving'),true);
  await transfer.onclick();assert.equal(copies,0);h.advance(179);assert.equal(transfer.hidden,false);assert.equal(h.nodes.get('line-modal').hidden,false);
  h.advance(1);assert.equal(transfer.hidden,true);assert.equal(h.nodes.get('line-modal').hidden,true);
});

test('导入按钮随窗格淡出，关闭期间迟到的检测不会重新显示',async()=>{
  const h=await setup();h.flow.clipboardLineAvailable=async()=>true;await h.nodes.get('add-line').onclick();await new Promise(resolve=>setImmediate(resolve));
  const transfer=h.nodes.get('line-transfer');assert.equal(transfer.hidden,false);h.nodes.get('cancel-line').onclick();h.advance(90);assert.equal(transfer.hidden,false);h.advance(90);assert.equal(transfer.hidden,true);
  let complete;h.flow.clipboardLineAvailable=()=>new Promise(resolve=>{complete=resolve;});await h.nodes.get('add-line').onclick();h.nodes.get('cancel-line').onclick();complete(true);await new Promise(resolve=>setImmediate(resolve));assert.equal(transfer.hidden,true);h.advance(180);assert.equal(transfer.hidden,true);
});

test('关闭中重新打开不被旧计时器隐藏，减少动态效果时按钮与窗格一起关闭',async()=>{
  const h=await setup();await vm.runInContext('editLine(state.config.lines[0])',h.context);h.nodes.get('cancel-line').onclick();
  h.advance(90);await vm.runInContext('editLine(state.config.lines[0])',h.context);h.advance(200);assert.equal(h.nodes.get('line-transfer').hidden,false);assert.equal(h.nodes.get('line-modal').hidden,false);
  h.reduceMotion();h.nodes.get('cancel-line').onclick();h.advance(0);assert.equal(h.nodes.get('line-transfer').hidden,true);assert.equal(h.nodes.get('line-modal').hidden,true);
});


test('当前连接导航位于设置前，进入读取、离开暂停，不改变其他页面表单',async()=>{
  const h=await setup();let calls=0;h.flow.connections=async()=>{calls++;return {running:true,generation:1,connections:[]};};
  assert.deepEqual(h.navigation.map(node=>node.dataset.tab),['lines','rules','connections','settings','logs']);
  h.settings.port.value='9999';h.emit(true);h.navigation.find(node=>node.dataset.tab==='connections').onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);assert.equal(h.nodes.get('tab-connections').hidden,false);assert.equal(h.nodes.get('tab-settings').hidden,true);assert.equal(h.document.title,'HMengine-Flow');
  h.navigation.find(node=>node.dataset.tab==='settings').onclick();h.advance(3000);assert.equal(calls,1);assert.equal(h.nodes.get('tab-connections').hidden,true);
});
