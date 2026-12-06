'use strict';
const net = require('node:net');
const { createHash, X509Certificate } = require('node:crypto');
const { domainToASCII } = require('node:url');
const RULE_SOURCES = Object.freeze({
  'cn-domain': 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/cn.list',
  'cn-ip': 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geoip/cn.list'
});
const LAN_IPS = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '::/128', '::1/128', 'fc00::/7', 'fe80::/10'];
function defaults() {
  return { schema: 2, port: 2079, allowLAN: false, localUsername: '', localPassword: '',
    systemProxy: 'off', routingMode: 'rule', autostart: false, connectOnLaunch: false,
    logLevel: 'warn', selected: '', lines: [], dns: '223.5.5.5', dnsMode: 'udp-tcp',
    upstream: { enabled: false, host: '', port: 8080, username: '', password: '' },
    rules: { bypassLAN: true, bypassDomains: true, bypassIPs: true, cnDomain: true, cnIP: true,
      domains: [], ips: [], autoUpdate: true, updateHours: 24 } };
}
function check(ok, message) { if (!ok) throw new Error(message); }
function upstream(raw = {}) {
  check(raw && typeof raw === 'object' && !Array.isArray(raw), '上游代理配置无效');
  const value = { ...defaults().upstream, ...raw };
  check(typeof value.enabled === 'boolean', '上游代理开关无效');
  check(typeof value.host === 'string', '上游代理地址无效');
  check(typeof value.username === 'string', '上游用户名无效');
  check(typeof value.password === 'string', '上游密码无效');
  if (value.enabled) {
    value.host = hostname(value.host); port(value.port, '上游代理端口');
    check(!/[\r\n:]/.test(value.username), '上游用户名无效');
    check(!/[\r\n]/.test(value.password), '上游密码无效');
  }
  return Object.fromEntries(Object.keys(defaults().upstream).map(key => [key, value[key]]));
}
function migrateLegacy(input) {
  check(input && (input.schema === undefined || input.schema === 1), '不支持此配置版本');
  const lines = input.lines === undefined ? [] : input.lines;
  check(Array.isArray(lines), '线路配置无效');
  const selected = lines.find(line => line.id === input.selected) || lines[0];
  const common = upstream(selected?.upstream);
  const conflict = lines.some(line => JSON.stringify(upstream(line.upstream)) !== JSON.stringify(common));
  return { config: validate({ ...input, lines, schema: 2, upstream: common }), conflict };
}
function port(value, label) { check(Number.isInteger(value) && value > 0 && value <= 65535, `${label}必须为 1～65535 的整数`); return value; }
function hostname(value) {
  check(typeof value === 'string' && value.length <= 253 && value.length > 0 && !/[\s\x00-\x1f\x7f]/.test(value), '地址不能为空或包含空白控制字符');
  if (net.isIP(value)) return value;
  const v = domainToASCII(value.toLowerCase());
  check(v.length > 0 && v.split('.').every(x => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(x)), '地址必须为 IP 或域名，不包含协议、端口或路径');
  return v;
}
function cidr(value) {
  check(typeof value === 'string', 'IP 范围格式错误');
  const [host, bits, ...rest] = value.trim().split('/');
  const family = net.isIP(host);
  check(family && !rest.length && (bits === undefined || (/^\d+$/.test(bits) && +bits <= (family === 4 ? 32 : 128))), `无效 IP 范围：${value}`);
  return `${host}/${bits === undefined ? (family === 4 ? 32 : 128) : +bits}`;
}
function domainRule(value) {
  check(typeof value === 'string', '域名规则格式错误');
  const exact = value.startsWith('=');
  const host = hostname(value.replace(/^(=|\*\.|\+\.|\.)/, ''));
  check(!net.isIP(host), '域名规则不能填写 IP');
  return `${exact ? '=' : ''}${host}`;
}
function validate(input) {
  check(input && typeof input === 'object' && !Array.isArray(input), '配置必须是对象');
  const base = defaults();
  const c = { ...base, ...input, rules: { ...base.rules, ...input.rules } };
  for (const key of ['allowLAN', 'autostart', 'connectOnLaunch']) check(typeof c[key] === 'boolean', `${key} 必须为布尔值`);
  check(c.schema === 2, '不支持此配置版本'); port(c.port, '监听端口');
  c.upstream = upstream(c.upstream);
  check(['off', 'rule', 'global'].includes(c.systemProxy), '系统代理模式无效');
  check(['rule', 'global'].includes(c.routingMode), '分流模式无效');
  check(['info', 'warn', 'error'].includes(c.logLevel), '日志级别无效');
  check(net.isIP(c.dns), 'DNS 地址必须为 IP');
  check(['udp-tcp', 'tcp-udp', 'udp', 'tcp'].includes(c.dnsMode), 'DNS 查询方式无效');
  for (const k of ['localUsername', 'localPassword']) check(typeof c[k] === 'string' && c[k].length <= 256 && !/[\r\n:]/.test(c[k]), '本地认证不能包含冒号或换行');
  check(Boolean(c.localUsername) === Boolean(c.localPassword), '本地认证用户名与密码须同时填写');
  check(Array.isArray(c.lines) && c.lines.length <= 200, '最多保存 200 条线路');
  const ids = new Set();
  c.lines = c.lines.map(raw => {
    const l = { ...raw };
    check(typeof l.id === 'string' && /^[a-f0-9-]{16,64}$/.test(l.id) && !ids.has(l.id), '线路标识无效或重复'); ids.add(l.id);
    check(typeof l.name === 'string' && l.name.trim().length > 0 && l.name.length <= 80, '线路名称长度须为 1～80');
    l.host = hostname(l.host); port(l.port, '服务端口');
    check(typeof l.password === 'string' && l.password.length > 0 && l.password.length <= 4096, 'AnyTLS 密码不能为空');
    l.sni = hostname(l.sni || l.host);
    check(['certificate', 'system', 'pin'].includes(l.trust), 'TLS 信任方式无效');
    if (l.trust === 'certificate') { check(typeof l.certificate === 'string' && l.certificate.length < 131072, '请导入服务器证书'); new X509Certificate(l.certificate); }
    if (l.trust === 'pin') check(typeof l.pin === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(l.pin) && Buffer.from(l.pin, 'base64').length === 32, '公钥指纹必须是 Base64 编码的 SHA-256 SPKI');
    return l;
  });
  check(!c.selected || ids.has(c.selected), '选中的线路不存在');
  for (const k of ['bypassLAN', 'bypassDomains', 'bypassIPs', 'cnDomain', 'cnIP', 'autoUpdate']) check(typeof c.rules[k] === 'boolean', `规则开关 ${k} 无效`);
  check(Number.isInteger(c.rules.updateHours) && c.rules.updateHours >= 1 && c.rules.updateHours <= 720, '更新间隔须为 1～720 小时');
  for (const k of ['domains', 'ips']) check(Array.isArray(c.rules[k]) && c.rules[k].length <= 10000, '自定义规则数量超限');
  c.rules.domains = [...new Set(c.rules.domains.filter(Boolean).map(domainRule))];
  c.rules.ips = [...new Set(c.rules.ips.filter(Boolean).map(cidr))];
  // 只保存公开配置结构，不接收渲染器传入的文件路径或控制地址。
  const clean = Object.fromEntries(Object.keys(base).map(k => [k, c[k]]));
  clean.rules = Object.fromEntries(Object.keys(base.rules).map(k => [k, c.rules[k]]));
  clean.lines = c.lines.map(l => Object.fromEntries(['id', 'name', 'host', 'port', 'password', 'sni', 'trust', 'certificate', 'pin'].map(k => [k, l[k]])));
  return clean;
}
function instanceKey(directory) { return createHash('sha256').update(directory).digest('hex').slice(0, 20); }
function makeCore(c, endpoint, rulesDirectory, selection = c.selected) {
  c = validate(c);
  check(c.lines.length && c.lines.some(l => l.id === selection), '请先配置并选择一条线路');
  const path = require('node:path');
  const proxies = [];
  if (c.upstream.enabled) proxies.push({ name: 'UPSTREAM', type: 'http', server: c.upstream.host, port: c.upstream.port,
    username: c.upstream.username, password: c.upstream.password, tls: false });
  for (const l of c.lines) {
    proxies.push({ name: l.id, type: 'anytls', server: l.host, port: l.port, password: l.password, udp: true,
      sni: l.sni, alpn: ['http/1.1'], 'skip-cert-verify': false, 'hmflow-min-tls': true,
      ...(l.trust === 'certificate' ? { 'hmflow-root-pem': l.certificate } : {}),
      ...(l.trust === 'pin' ? { 'hmflow-spki': l.pin } : {}),
      ...(c.upstream.enabled ? { 'dialer-proxy': 'UPSTREAM' } : {}) });
  }
  const rules = [];
  if (c.rules.bypassLAN) {
    rules.push('DOMAIN,localhost,DIRECT', 'DOMAIN-SUFFIX,local,DIRECT', 'DOMAIN-SUFFIX,lan,DIRECT', 'DOMAIN-REGEX,^[^.]+$,DIRECT');
    for (const ip of LAN_IPS) rules.push(`${ip.includes(':') ? 'IP-CIDR6' : 'IP-CIDR'},${ip},DIRECT`);
  }
  if (c.rules.bypassDomains) for (const d of c.rules.domains) rules.push(`${d.startsWith('=') ? 'DOMAIN' : 'DOMAIN-SUFFIX'},${d.replace(/^=/, '')},DIRECT`);
  if (c.rules.bypassIPs) for (const ip of c.rules.ips) rules.push(`${ip.includes(':') ? 'IP-CIDR6' : 'IP-CIDR'},${ip},DIRECT`);
  const providers = {};
  if (c.routingMode === 'rule') {
    for (const [enabled, name, behavior] of [[c.rules.cnDomain, 'cn-domain', 'domain'], [c.rules.cnIP, 'cn-ip', 'ipcidr']]) {
      if (enabled) { providers[name] = { type: 'file', behavior, format: 'text', path: path.join(rulesDirectory, `${name}.list`) }; rules.push(`RULE-SET,${name},DIRECT`); }
    }
  }
  rules.push('MATCH,FLOW');
  const dnsHost = net.isIP(c.dns) === 6 ? `[${c.dns}]` : c.dns;
  const dnsServer = proxy => `${c.dnsMode.startsWith('udp') ? 'udp' : 'tcp'}://${dnsHost}:53#${proxy ? proxy + '&' : ''}hmflow-dns=${c.dnsMode}`;
  const bootstrap = dnsServer(c.upstream.enabled && net.isIP(c.upstream.host) ? 'UPSTREAM' : '');
  return { 'mixed-port': c.port, 'allow-lan': c.allowLAN, 'bind-address': c.allowLAN ? '*' : '127.0.0.1',
    authentication: c.localUsername ? [`${c.localUsername}:${c.localPassword}`] : [],
    // 局域网认证与系统代理共存，本机回环不要求认证。
    'skip-auth-prefixes': ['127.0.0.0/8', '::1/128'], 'lan-allowed-ips': LAN_IPS,
    mode: 'rule', ipv6: true, 'log-level': c.logLevel === 'warn' ? 'warning' : c.logLevel, 'find-process-mode': 'off',
    ...(process.platform === 'win32' ? { 'external-controller-pipe': endpoint } : { 'external-controller-unix': endpoint }),
    profile: { 'store-selected': false }, 'geodata-loader': 'memconservative',
    dns: { enable: true, ipv6: true, 'enhanced-mode': 'redir-host', 'use-hosts': true,
      nameserver: [dnsServer('FLOW')], 'default-nameserver': [dnsServer('')],
      'proxy-server-nameserver': [bootstrap] },
    proxies, 'proxy-groups': [{ name: 'FLOW', type: 'select', proxies: [selection, ...c.lines.map(l => l.id).filter(id => id !== selection)] }],
    'rule-providers': providers, rules };
}
module.exports = { defaults, validate, migrateLegacy, makeCore, instanceKey, domainRule, cidr, RULE_SOURCES, LAN_IPS };
