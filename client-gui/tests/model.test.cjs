'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { defaults, validate, makeCore, cidr, domainRule, instanceKey } = require('../src/model.cjs');
function config() {
  const c = defaults();
  c.lines = [{ id: '12345678-1234-1234-1234-123456789012', name: '美国线路', host: '203.0.113.1', port: 8443, password: 'secret', sni: 'server.example', trust: 'system' }];
  c.selected = c.lines[0].id; return c;
}
test('默认单个混合端口、关闭局域网、不开 TCP 管理或 DNS 端口', () => {
  const m = makeCore(config(), '/tmp/test.sock', '/data/rules');
  assert.equal(m['mixed-port'],2079); assert.equal(m['allow-lan'],false);
  assert.equal(m.port,undefined); assert.equal(m['socks-port'],undefined);
  assert.equal(m['external-controller'],undefined); assert.equal(m.dns.listen,undefined);
  assert.equal(m.dns.nameserver[0].startsWith('udp://'),true);
});
test('规则优先级与全局模式绕过语义', () => {
  const c=config(); c.rules.domains=['example.com','=exact.example']; c.rules.ips=['192.0.2.0/24'];
  const m=makeCore(c,'pipe','/rules');
  assert.ok(m.rules.indexOf('DOMAIN-SUFFIX,local,DIRECT') < m.rules.indexOf('DOMAIN-SUFFIX,example.com,DIRECT'));
  assert.ok(m.rules.indexOf('DOMAIN,exact.example,DIRECT') < m.rules.indexOf('RULE-SET,cn-domain,DIRECT'));
  assert.equal(m.rules.at(-1),'MATCH,FLOW');
  c.routingMode='global'; const global=makeCore(c,'pipe','/rules');
  assert.ok(global.rules.includes('DOMAIN-SUFFIX,example.com,DIRECT')); assert.deepEqual(global['rule-providers'],{});
});
test('各类绕过规则可独立关闭', () => {
  const c=config(); Object.assign(c.rules,{bypassLAN:false,bypassDomains:false,bypassIPs:false,cnDomain:false,cnIP:false,domains:['example.com'],ips:['192.0.2.0/24']});
  assert.deepEqual(makeCore(c,'pipe','/rules').rules,['MATCH,FLOW']);
});
test('AnyTLS 经 HTTP CONNECT，TLS 不接受任意证书', () => {
  const c=config(); Object.assign(c.upstream,{enabled:true,host:'127.0.0.1',port:8080,username:'user',password:'pass'});
  const m=makeCore(c,'pipe','/rules'); const any=m.proxies.find(p=>p.type==='anytls');
  assert.equal(any['dialer-proxy'],'UPSTREAM'); assert.equal(any['skip-cert-verify'],false); assert.equal(any['hmflow-min-tls'],true); assert.deepEqual(any.alpn,['http/1.1']); assert.equal(any.udp,true);
});
test('公钥固定不会误用证书指纹字段', () => {
  const c=config(); c.lines[0].trust='pin'; c.lines[0].pin=Buffer.alloc(32,1).toString('base64');
  const p=makeCore(c,'pipe','/rules').proxies[0];
  assert.equal(p['hmflow-spki'],c.lines[0].pin); assert.equal(p.fingerprint,undefined);
  c.lines[0].pin='012345'; assert.throws(()=>validate(c),/公钥指纹/);
});
test('验证配置，拒绝线路重名标识、非法 CIDR、命令注入地址和非法端口', () => {
  for (const value of [-1,0,65536,1.2]) { const c=config(); c.port=value; assert.throws(()=>validate(c)); }
  for (const value of ['$(id)','a\n.example','https://example.com','localhost:80']) { const c=config(); c.lines[0].host=value; assert.throws(()=>validate(c)); }
  const c=config(); c.lines.push({...c.lines[0]}); assert.throws(()=>validate(c),/重复/);
  assert.throws(()=>cidr('192.0.2.1/33')); assert.throws(()=>cidr('::1/129')); assert.throws(()=>cidr('1.2.3.4/-1'));
  assert.equal(cidr('::1'),'::1/128'); assert.equal(domainRule('*.Example.com'),'example.com'); assert.equal(domainRule('=example.com'),'=example.com');
});
test('不同目录的实例标识不同，复制配置不复制目录身份', () => {
  assert.notEqual(instanceKey('/one'),instanceKey('/two')); assert.equal(instanceKey('/one'),instanceKey('/one'));
});
test('界面 warn 转换为 mihomo warning，保存配置及其他等级保持不变', () => {
  const c = config();
  assert.equal(c.logLevel, 'warn');
  for (const [ui, core] of [['warn', 'warning'], ['info', 'info'], ['error', 'error']]) {
    c.logLevel = ui;
    assert.equal(makeCore(c, '/tmp/test.sock', '/data/rules')['log-level'], core);
    assert.equal(validate(c).logLevel, ui);
    assert.equal(c.logLevel, ui);
  }
});

test('统一上游默认关闭，所有线路共用一个节点，切换线路不改变引导代理', () => {
  const c=config(); assert.deepEqual(c.upstream,{enabled:false,host:'',port:8080,username:'',password:''});
  c.lines.push({...c.lines[0],id:'22345678-1234-1234-1234-123456789012',host:'server.example'});
  Object.assign(c.upstream,{enabled:true,host:'192.0.2.10',port:3128,username:'user',password:'upstream-pass'});
  for(const selected of c.lines.map(l=>l.id)) {
    const core=makeCore(c,'pipe','/rules',selected);
    assert.equal(core.proxies.filter(p=>p.type==='http').length,1);
    for(const proxy of core.proxies.filter(p=>p.type==='anytls')) assert.equal(proxy['dialer-proxy'],'UPSTREAM');
    assert.deepEqual(core.dns['proxy-server-nameserver'],['udp://223.5.5.5:53#UPSTREAM&hmflow-dns=udp-tcp']);
    assert.equal(core['proxy-groups'][0].proxies[0],selected);
  }
  c.upstream.enabled=false;const direct=makeCore(c,'pipe','/rules');
  assert.equal(direct.proxies.some(p=>p.type==='http'),false);
  assert.ok(direct.proxies.every(p=>p['dialer-proxy']===undefined));
  assert.deepEqual(direct.dns['proxy-server-nameserver'],['udp://223.5.5.5:53#hmflow-dns=udp-tcp']);
  c.upstream.enabled=true;c.upstream.host='proxy.example';
  assert.deepEqual(makeCore(c,'pipe','/rules').dns['proxy-server-nameserver'],['udp://223.5.5.5:53#hmflow-dns=udp-tcp']);
  c.upstream.host='2001:db8::10';
  assert.deepEqual(makeCore(c,'pipe','/rules').dns['proxy-server-nameserver'],['udp://223.5.5.5:53#UPSTREAM&hmflow-dns=udp-tcp']);
});

test('上游参数校验并清理线路内旧字段，不接收未知全局字段', () => {
  const c=config();c.upstream.enabled=true;c.upstream.host='proxy.example';
  c.upstream.path='/arbitrary';c.lines[0].upstream={enabled:true,password:'ignored'};
  const clean=validate(c);assert.equal(clean.lines[0].upstream,undefined);assert.equal(clean.upstream.path,undefined);
  for(const changes of [{host:'http://proxy.example'},{port:0},{username:'bad:name'},{password:'bad\npass'},{enabled:'true'}]) {
    assert.throws(()=>validate({...c,upstream:{...c.upstream,...changes}}));
  }
  assert.throws(()=>validate({...c,schema:99}));
  const disabled={enabled:false,host:'http://incomplete',port:0,username:'incomplete:name',password:'incomplete\npassword'};
  assert.deepEqual(validate({...c,upstream:disabled}).upstream,disabled);
});

test('四种 DNS 策略只生成单个顺序查询客户端，业务和引导保持原代理路径',()=>{
  for(const mode of ['udp-tcp','tcp-udp','udp','tcp']) {
    const c=config();c.dnsMode=mode;c.dns='2001:db8::53';
    const scheme=mode.startsWith('udp')?'udp':'tcp',base=`${scheme}://[2001:db8::53]:53#`;
    const m=makeCore(c,'pipe','/rules');
    assert.deepEqual(m.dns.nameserver,[`${base}FLOW&hmflow-dns=${mode}`]);
    assert.deepEqual(m.dns['default-nameserver'],[`${base}hmflow-dns=${mode}`]);
    assert.deepEqual(m.dns['proxy-server-nameserver'],[`${base}hmflow-dns=${mode}`]);
    assert.equal(m.dns.fallback,undefined);
    Object.assign(c.upstream,{enabled:true,host:'192.0.2.10'});
    const via=makeCore(c,'pipe','/rules');
    assert.deepEqual(via.dns.nameserver,m.dns.nameserver);
    assert.deepEqual(via.dns['proxy-server-nameserver'],[`${base}UPSTREAM&hmflow-dns=${mode}`]);
    c.upstream.host='proxy.example';
    assert.deepEqual(makeCore(c,'pipe','/rules').dns['proxy-server-nameserver'],m.dns['proxy-server-nameserver']);
  }
});

test('DNS 策略默认 UDP 优先，缺字段旧配置沿用默认，未知策略拒绝保存',()=>{
  assert.equal(defaults().dnsMode,'udp-tcp');
  const old=config();delete old.dnsMode;
  assert.equal(validate(old).dnsMode,'udp-tcp');
  for(const mode of ['',null,1,'auto','udp,tcp','UDP'])assert.throws(()=>validate({...old,dnsMode:mode}),/DNS 查询方式/);
  assert.throws(()=>validate({...old,dns:'https://dns.example'}),/DNS 地址必须为 IP/);
});

module.exports={config};
