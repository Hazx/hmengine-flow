'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { defaults, validate, makeCore, cidr, domainRule, instanceKey } = require('../src/model.cjs');
function config() {
  const c = defaults();
  c.lines = [{ id: '12345678-1234-1234-1234-123456789012', name: '美国线路', host: '203.0.113.1', port: 8443, password: 'secret', sni: 'server.example', trust: 'system', upstream: { enabled: false } }];
  c.selected = c.lines[0].id; return c;
}
test('默认单个混合端口、关闭局域网、不开 TCP 管理或 DNS 端口', () => {
  const m = makeCore(config(), '/tmp/test.sock', '/data/rules');
  assert.equal(m['mixed-port'],2079); assert.equal(m['allow-lan'],false);
  assert.equal(m.port,undefined); assert.equal(m['socks-port'],undefined);
  assert.equal(m['external-controller'],undefined); assert.equal(m.dns.listen,undefined);
  assert.equal(m.dns.nameserver[0].startsWith('tcp://'),true);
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
  const c=config(); Object.assign(c.lines[0].upstream,{enabled:true,host:'127.0.0.1',port:8080,username:'user',password:'pass'});
  const m=makeCore(c,'pipe','/rules'); const any=m.proxies.find(p=>p.type==='anytls');
  assert.equal(any['dialer-proxy'],`up-${c.selected}`); assert.equal(any['skip-cert-verify'],false); assert.equal(any['hmflow-min-tls'],true); assert.deepEqual(any.alpn,['http/1.1']); assert.equal(any.udp,true);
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

module.exports={config};
