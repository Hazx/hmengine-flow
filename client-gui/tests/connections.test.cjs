'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const http = require('node:http'), os = require('node:os'), path = require('node:path');
const { randomUUID } = require('node:crypto'), { once } = require('node:events');
const { Core } = require('../src/core.cjs');
const { ConnectionHistory, ConnectionsPage, formatBytes, formatDuration } = require('../src/connections.cjs');
const entry = (id, started = 1000) => ({ id, started, target: `${id}.example:443`, upload: 1024, download: 2048 });
const snapshot = (connections, generation = 1) => ({ running:true, generation, connections });
const raw = (id, metadata = {}) => ({ id, start:'2026-12-09T00:00:00Z', upload:1024, download:2048,
  metadata:{host:'example.com',destinationIP:'203.0.113.1',destinationPort:'443',...metadata}, chains:['DIRECT'], rule:'test', process:'not-exported' });
const flush = async () => { for (let i=0;i<12;i++) await Promise.resolve(); };

async function fixture(t, body) {
  const endpoint=process.platform==='win32'?`\\\\.\\pipe\\hmflow-connections-${randomUUID()}`:path.join(os.tmpdir(),`hfc-${randomUUID().slice(0,12)}.sock`);
  const replies={body,status:200},requests=[];
  const server=http.createServer((req,res)=>{
    requests.push(req.url);res.writeHead(replies.status,{'Content-Type':'application/json'});
    const text=JSON.stringify(replies.body);let offset=0;
    const send=()=>{if(res.destroyed)return;if(offset>=text.length){res.end();return;}
      const part=text.slice(offset,offset+16384);offset+=part.length;
      if(res.write(part))setImmediate(send);else res.once('drain',send);};send();
  });
  server.listen(endpoint);await once(server,'listening');t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const core=Object.assign(Object.create(Core.prototype),{endpoint,running:true,child:{},connectionGeneration:1});
  return {core,replies,requests};
}
test('连接接口经本机IPC读取，目标优先域名，IPv4/IPv6和字符串端口正常，仅返回需要字段',async t=>{
  const h=await fixture(t,{connections:[raw('domain'),raw('ipv4',{host:''}),raw('ipv6',{host:'',destinationIP:'2001:db8::1',destinationPort:8443})]});
  const result=await h.core.connections();assert.deepEqual(h.requests,['/connections']);assert.equal(result.generation,1);
  assert.deepEqual(result.connections.map(row=>row.target),['example.com:443','203.0.113.1:443','[2001:db8::1]:8443']);
  assert.deepEqual(Object.keys(result.connections[0]).sort(),['download','id','started','target','upload']);assert.equal(result.connections[0].upload,1024);
});
test('空连接兼容null，接口错误或畸形快照不能伪装成正常空列表',async t=>{
  const h=await fixture(t,{connections:null});assert.deepEqual((await h.core.connections()).connections,[]);
  for(const body of [{},{connections:{}},{connections:[raw('a'),raw('a')]},{connections:[raw('bad',{destinationPort:'1e3'})]},{connections:[{...raw('bad'),upload:-1}]},{connections:[{...raw('bad'),start:'bad'}]}]) {
    h.replies.body=body;await assert.rejects(h.core.connections());
  }
  h.replies.status=500;await assert.rejects(h.core.connections(),/HTTP 500/);
});
test('大量连接可超过普通4MiB响应限制，连接专用接口仍完整读取',{timeout:5000},async t=>{
  const rows=Array.from({length:4500},(_,index)=>({...raw(String(index)),metadata:{...raw('x').metadata,process:'x'.repeat(1100)}}));
  const h=await fixture(t,{connections:rows});await assert.rejects(h.core.request('GET','/connections'),/响应过大/);
  const result=await h.core.connections();assert.equal(result.connections.length,4500);assert.ok(result.connections.every(row=>!Object.hasOwn(row,'metadata')));
});
test('停止核心时不启动进程，不并发堆积读取，旧核心响应被丢弃',async()=>{
  let calls=0,finish;const core=Object.assign(Object.create(Core.prototype),{running:false,child:null,connectionGeneration:1});
  core.request=async()=>{calls++;return new Promise(resolve=>{finish=resolve;});};assert.equal((await core.connections()).running,false);assert.equal(calls,0);
  core.running=true;core.child={};const a=core.connections(),b=core.connections();assert.equal(calls,1);finish({connections:[]});assert.deepEqual(await a,await b);
  const stale=core.connections();core.child={};core.connectionGeneration=2;finish({connections:[raw('old')]});await assert.rejects(stale,/状态已变化/);
});

test('新连接按建立顺序追加，流量更新不重排，重复快照不重复新增',()=>{
  const h=new ConnectionHistory();h.apply(snapshot([entry('b',2000),entry('a',1000)]),3000);
  h.apply(snapshot([entry('c',3000),{...entry('a'),upload:9000},entry('b',2000)]),4000);
  assert.deepEqual(h.rows.map(row=>row.id),['a','b','c']);assert.equal(h.rows[0].upload,9000);assert.equal(h.activeCount,3);
});
test('断开时冻结时长及流量，2999ms保留、3000ms移除，再出现可恢复活动状态',()=>{
  const h=new ConnectionHistory();h.apply(snapshot([entry('a')]),2000);h.apply(snapshot([]),5000);
  assert.equal(h.rows[0].closedAt,5000);assert.equal(formatDuration(h.rows[0].closedAt-h.rows[0].started),'4秒');h.prune(7999);assert.equal(h.rows.length,1);h.prune(8000);assert.equal(h.rows.length,0);
  h.apply(snapshot([entry('a')]),9000);h.apply(snapshot([]),10000);h.apply(snapshot([entry('a')]),11000);assert.equal(h.rows.length,1);assert.equal(h.rows[0].closedAt,null);
});
test('核心重启的同ID连接独立计时，旧记录变灰且不影响新记录',()=>{
  const h=new ConnectionHistory();h.apply(snapshot([entry('a')]),2000);h.apply(snapshot([entry('a',3000)],2),3000);
  assert.equal(h.rows.length,2);assert.equal(h.rows[0].closedAt,3000);assert.equal(h.rows[1].closedAt,null);h.prune(6000);assert.equal(h.rows.length,1);assert.equal(h.rows[0].started,3000);
});
test('流量单位自适应，连接时间为时长并包含秒/分/小时',()=>{
  for(const [bytes,want] of [[0,'0 B'],[1023,'1023 B'],[1024,'1 KB'],[1536,'1.5 KB'],[1024**2,'1 MB'],[1024**3,'1 GB'],[1024**4,'1 TB']])assert.equal(formatBytes(bytes),want);
  for(const [ms,want] of [[-1,'0秒'],[5000,'5秒'],[135000,'2分15秒'],[3800000,'1小时03分20秒']])assert.equal(formatDuration(ms),want);
});

function pageFixture() {
  let time=100000,seq=0;const jobs=new Map(),events=new Map();
  const nodes=new Map();function node(){return {style:{},children:[],hidden:false,scrollTop:0,clientHeight:280,attributes:{},setAttribute(k,v){this.attributes[k]=v;},append(child){this.children.push(child);},replaceChildren(...children){this.children=children;}};}
  for(const id of ['connections-scroll','connections-rows','connections-status','connections-empty','connections-table','connections-header'])nodes.set(id,node());
  const document={visibilityState:'visible',getElementById:id=>nodes.get(id),createElement:()=>node(),addEventListener:(name,fn)=>events.set(name,fn)};
  let data=snapshot([entry('a',95000)]),calls=0,fail=false;
  const api={connections:async()=>{calls++;if(fail)throw Error('temporary');return data;}};
  const page=new ConnectionsPage({document,api,now:()=>time,schedule:(fn,ms)=>{const id=++seq;jobs.set(id,{at:time+ms,fn});return id;},cancel:id=>jobs.delete(id)});
  return {page,nodes,document,events,api,get calls(){return calls;},set data(value){data=value;},set fail(value){fail=value;},
    async advance(ms){const end=time+ms;for(;;){const next=[...jobs].filter(([,job])=>job.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];if(!next)break;jobs.delete(next[0]);time=next[1].at;next[1].fn();await flush();}time=end;await flush();}};
}
test('只在页面和窗口可见时读取，离开暂停，返回立即更新；错误保留活动连接',async()=>{
  const h=pageFixture();h.page.setRunning(true);await flush();assert.equal(h.calls,0);h.page.setActive(true);await flush();assert.equal(h.calls,1);
  h.fail=true;await h.advance(1000);assert.equal(h.page.history.rows[0].closedAt,null);assert.match(h.nodes.get('connections-status').textContent,/读取连接失败/);
  h.page.setActive(false);await h.advance(5000);assert.equal(h.calls,2);h.fail=false;h.page.setActive(true);await flush();assert.equal(h.calls,3);
  h.document.visibilityState='hidden';h.events.get('visibilitychange')();await h.advance(5000);assert.equal(h.calls,3);h.document.visibilityState='visible';h.events.get('visibilitychange')();await flush();assert.equal(h.calls,4);
});
test('断开记录变灰并在独立的3秒期限移除，核心停止后仍执行清理',async()=>{
  const h=pageFixture();h.page.setRunning(true);h.page.setActive(true);await flush();h.data=snapshot([]);await h.advance(1000);
  assert.match(h.nodes.get('connections-rows').children[0].className,/disconnected/);const duration=h.nodes.get('connections-rows').children[0].children[1].textContent;
  h.page.setRunning(false);assert.equal(h.nodes.get('connections-status').textContent,'活动 0 · 已断开 1');await h.advance(2999);assert.equal(h.page.history.rows.length,1);assert.equal(h.nodes.get('connections-rows').children[0].children[1].textContent,duration);
  await h.advance(1);assert.equal(h.page.history.rows.length,0);assert.equal(h.nodes.get('connections-empty').hidden,false);
});
test('关闭页面/停止核心后的迟到读取不能覆盖新状态',async()=>{
  const h=pageFixture();let finish;h.api.connections=()=>new Promise(resolve=>{finish=resolve;});h.page.setRunning(true);h.page.setActive(true);
  h.page.setRunning(false);finish(snapshot([entry('stale')]));await flush();assert.equal(h.page.history.rows.length,0);assert.equal(h.page.running,false);
});
test('两万连接仅渲染可见行和少量缓冲，滚动可到末尾，目标按纯文本输出',async()=>{
  const h=pageFixture();const rows=Array.from({length:20000},(_,i)=>entry(String(i),i));rows[0].target='<script>:443';h.data=snapshot(rows);
  h.page.setRunning(true);h.page.setActive(true);await flush();const body=h.nodes.get('connections-rows');assert.ok(body.children.length<=22);assert.equal(body.style.height,'560000px');assert.equal(body.children[0].children[0].textContent,'<script>:443');
  h.nodes.get('connections-scroll').scrollTop=559700;h.nodes.get('connections-scroll').onscroll();assert.ok(body.children.length<=22);assert.equal(body.children.at(-1).children[0].textContent,'19999.example:443');assert.equal(h.nodes.get('connections-table').attributes['aria-rowcount'],'20001');
});


test('默认定时器保持浏览器原生调用语义，不把页面控制器作为接收对象',async()=>{
  const fs=require('node:fs'),vm=require('node:vm');const h=pageFixture(),context=vm.createContext({module:{exports:{}}});
  vm.runInContext(`globalThis.setTimeout=function(){'use strict';if(this!==undefined&&this!==globalThis)throw Error('Illegal invocation');return 1;};globalThis.clearTimeout=function(){'use strict';if(this!==undefined&&this!==globalThis)throw Error('Illegal invocation');};`,context);
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../src/connections.cjs'),'utf8'),context);
  const Page=context.module.exports.ConnectionsPage,page=new Page({document:h.document,api:{connections:async()=>snapshot([])}});
  page.setRunning(true);page.setActive(true);await flush();assert.equal(page.error,false);assert.equal(page.visible,true);page.setActive(false);
});
