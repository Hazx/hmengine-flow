'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { run } = require('./process.cjs');
const { atomicJSON } = require('./store.cjs');
const { instanceKey } = require('./model.cjs');
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
function canonical(v) { return v && typeof v === 'object' ? (Array.isArray(v) ? v.map(canonical) : Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])]))) : v; }
const quote = s => "'" + String(s).replace(/'/g, "'\\''") + "'";
const appleQuote = s => '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
class WindowsProxy {
  async read() { return this.call({ action: 'get' }); }
  async write(value) { await this.call({ action: 'set', value }); }
  target(port, bypassLAN) { return { flags: 3, server: `http=127.0.0.1:${port};https=127.0.0.1:${port}`, bypass: bypassLAN ? '<local>;localhost;127.*;10.*;192.168.*;169.254.*;[::1];*.local;*.lan;' + Array.from({length:16}, (_,i)=>`172.${i+16}.*`).join(';') : '', pac: '' }; }
  async call(value) { return JSON.parse(await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'platform', 'windows-proxy.ps1')], JSON.stringify(value))); }
}
class GnomeProxy {
  constructor() { this.keys = { 'org.gnome.system.proxy': ['mode', 'autoconfig-url', 'ignore-hosts'], 'org.gnome.system.proxy.http': ['host', 'port', 'use-authentication'], 'org.gnome.system.proxy.https': ['host', 'port'], 'org.gnome.system.proxy.socks': ['host', 'port'] }; }
  async read() {
    const out = {};
    for (const [schema, keys] of Object.entries(this.keys)) for (const key of keys) out[`${schema}/${key}`] = await run('gsettings', ['get', schema, key]);
    return out;
  }
  async write(value) { for (const [full, v] of Object.entries(value)) { const i = full.lastIndexOf('/'); await run('gsettings', ['set', full.slice(0, i), full.slice(i+1), v]); } }
  target(port, bypassLAN, previous) {
    if (previous['org.gnome.system.proxy.http/use-authentication'] === 'true') throw new Error('现有系统代理使用认证，请先在系统设置中关闭后再接管');
    return { ...previous, 'org.gnome.system.proxy/mode': "'manual'", 'org.gnome.system.proxy/autoconfig-url': "''",
      'org.gnome.system.proxy/ignore-hosts': bypassLAN ? "['localhost', '127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '::1', 'fc00::/7', 'fe80::/10', '*.local', '*.lan']" : '@as []',
      'org.gnome.system.proxy.http/host': "'127.0.0.1'", 'org.gnome.system.proxy.http/port': String(port), 'org.gnome.system.proxy.http/use-authentication': 'false',
      'org.gnome.system.proxy.https/host': "'127.0.0.1'", 'org.gnome.system.proxy.https/port': String(port),
      'org.gnome.system.proxy.socks/host': "''", 'org.gnome.system.proxy.socks/port': '0' };
  }
}
class KDEProxy {
  constructor(version) { this.version = version; this.keys = ['ProxyType', 'httpProxy', 'httpsProxy', 'socksProxy', 'NoProxyFor', 'ReversedException', 'Proxy Config Script']; }
  async read() { const out = {}; for (const key of this.keys) out[key] = await run(`kreadconfig${this.version}`, ['--file','kioslaverc','--group','Proxy Settings','--key',key]); return out; }
  async write(value) {
    for (const [key, val] of Object.entries(value)) await run(`kwriteconfig${this.version}`, ['--file','kioslaverc','--group','Proxy Settings','--key',key,val]);
    try { await run(`qdbus${this.version === 6 ? '6' : ''}`, ['org.kde.KIO.Scheduler','/KIO/Scheduler','org.kde.KIO.Scheduler.reparseSlaveConfiguration','']); } catch {}
  }
  target(port, bypassLAN, previous) { return { ...previous, ProxyType: '1', httpProxy: `http://127.0.0.1 ${port}`, httpsProxy: `http://127.0.0.1 ${port}`, socksProxy: '', NoProxyFor: bypassLAN ? 'localhost,127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,::1,*.local,*.lan' : '', ReversedException: 'false', 'Proxy Config Script': '' }; }
}
class MacProxy {
  async read() {
    const names = (await run('/usr/sbin/networksetup', ['-listallnetworkservices'])).split('\n').slice(1).filter(x => x && !x.startsWith('*'));
    const result = {};
    for (const name of names) {
      const state = {};
      for (const [key, command] of [['http','-getwebproxy'],['https','-getsecurewebproxy'],['socks','-getsocksfirewallproxy'],['pac','-getautoproxyurl']]) {
        const text = await run('/usr/sbin/networksetup', [command, name]); const values = {};
        for (const line of text.split('\n')) { const i = line.indexOf(':'); if (i >= 0) values[line.slice(0,i)] = line.slice(i+1).trim(); }
        state[key] = values;
      }
      state.discovery = await run('/usr/sbin/networksetup', ['-getproxyautodiscovery', name]);
      const bypass = await run('/usr/sbin/networksetup', ['-getproxybypassdomains', name]);
      state.bypass = bypass.startsWith('There aren') ? [] : bypass.split('\n').filter(Boolean);
      result[name] = state;
    }
    if (!names.length) throw new Error('没有可配置的 macOS 网络服务'); return result;
  }
  target(port, bypassLAN, previous) {
    const result = structuredClone(previous);
    for (const state of Object.values(result)) {
      if (['http','https','socks'].some(k => state[k]['Authenticated Proxy Enabled'] === '1')) throw new Error('现有系统代理使用认证，请先在系统设置中关闭后再接管');
      for (const k of ['http','https']) state[k] = { ...state[k], Enabled: 'Yes', Server: '127.0.0.1', Port: String(port) };
      state.socks.Enabled = 'No'; state.pac.Enabled = 'No'; state.discovery = 'Auto Proxy Discovery: Off';
      state.bypass = bypassLAN ? ['localhost','127.0.0.0/8','10.0.0.0/8','172.16.0.0/12','192.168.0.0/16','169.254.0.0/16','::1','fc00::/7','fe80::/10','*.local','*.lan'] : [];
    }
    return result;
  }
  async write(value) {
    const commands = [];
    const add = args => commands.push(['/usr/sbin/networksetup', ...args].map(quote).join(' '));
    for (const [name, state] of Object.entries(value)) {
      for (const [key, set, enable] of [['http','-setwebproxy','-setwebproxystate'], ['https','-setsecurewebproxy','-setsecurewebproxystate'], ['socks','-setsocksfirewallproxy','-setsocksfirewallproxystate']]) {
        if (state[key].Server && +state[key].Port > 0) add([set,name,state[key].Server,state[key].Port]);
        add([enable,name,state[key].Enabled === 'Yes' ? 'on' : 'off']);
      }
      if (state.pac.URL && state.pac.URL !== '(null)') add(['-setautoproxyurl',name,state.pac.URL]);
      add(['-setautoproxystate',name,state.pac.Enabled === 'Yes' ? 'on' : 'off']);
      add(['-setproxyautodiscovery',name,/\bOn\b/.test(state.discovery) ? 'on' : 'off']);
      add(['-setproxybypassdomains',name,...(state.bypass.length ? state.bypass : ['Empty'])]);
    }
    await run('/usr/bin/osascript', ['-e', `do shell script ${appleQuote('set -e\n'+commands.join('\n'))} with administrator privileges`], undefined, 120000);
  }
}
function adapter() {
  if (process.platform === 'win32') return new WindowsProxy();
  if (process.platform === 'darwin') return new MacProxy();
  const desktop = process.env.XDG_CURRENT_DESKTOP || '';
  if (/KDE/i.test(desktop)) return new KDEProxy(Number(process.env.KDE_SESSION_VERSION) === 5 ? 5 : 6);
  if (/GNOME|Unity|Cinnamon/i.test(desktop)) return new GnomeProxy();
  throw new Error('当前 Linux 桌面没有系统代理适配，请在应用中手动设置本机代理端口');
}
class SystemProxy {
  constructor(directory, key, backend) {
    this.file = path.join(directory, 'runtime', 'system-proxy.json'); this.key = key; this.backend = backend;
    const user = typeof process.getuid === 'function' ? String(process.getuid()) : instanceKey(os.userInfo().username);
    this.lock = path.join(os.tmpdir(), `hmflow-system-proxy-${user}.lock`); this.owned = false;
  }
  getBackend() { return this.backend || (this.backend = adapter()); }
  async recover() {
    if (!fs.existsSync(this.file)) return;
    const state = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (state.key !== this.key) { fs.unlinkSync(this.file); return; }
    const current = await this.getBackend().read();
    if (same(current, state.applied)) await this.getBackend().write(state.previous);
    fs.unlinkSync(this.file);
    this.release();
  }
  async acquire() {
    for (let i = 0; i < 2; i++) {
      try { const fd = fs.openSync(this.lock, 'wx', 0o600); fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, key: this.key })); fs.closeSync(fd); this.owned = true; return; }
      catch (err) {
        if (err.code !== 'EEXIST') throw err;
        let owner; try { owner = JSON.parse(fs.readFileSync(this.lock, 'utf8')); } catch { throw new Error('系统代理锁异常，请检查其他实例是否仍在运行'); }
        let alive = true; try { process.kill(owner.pid, 0); } catch (e) { if (e.code === 'ESRCH') alive = false; }
        if (alive) throw new Error('另一个实例正在管理系统代理，请先在该实例关闭系统代理');
        if (owner.snapshot) {
          const backend = this.getBackend();
          if (same(await backend.read(), owner.snapshot.applied)) await backend.write(owner.snapshot.previous);
        }
        fs.unlinkSync(this.lock);
      }
    }
    throw new Error('无法取得系统代理控制权');
  }
  release() { try { const owner = JSON.parse(fs.readFileSync(this.lock, 'utf8')); if (owner.key === this.key && (owner.pid === process.pid || !isAlive(owner.pid))) fs.unlinkSync(this.lock); } catch {} this.owned = false; }
  async enable(port, bypassLAN) {
    const backend = this.getBackend();
    if (!this.owned) { await this.recover(); await this.acquire(); }
    try {
    const current = await backend.read();
    let saved = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : null;
    if (saved && !same(current, saved.applied)) { this.release(); throw new Error('系统代理已被其他程序修改，请关闭系统代理后重试'); }
    const previous = saved ? saved.previous : current;
    const desired = backend.target(port, bypassLAN, current);
    atomicJSON(this.file, { key: this.key, previous, applied: desired });
    atomicJSON(this.lock, { pid: process.pid, key: this.key, snapshot: { previous, applied: desired } });
    try {
      await backend.write(desired);
      const actual = await backend.read();
      if (!same(actual, desired)) throw new Error('系统代理设置回查不一致');
      atomicJSON(this.file, { key: this.key, previous, applied: actual });
      atomicJSON(this.lock, { pid: process.pid, key: this.key, snapshot: { previous, applied: actual } });
    } catch (err) {
      try { await backend.write(previous); fs.unlinkSync(this.file); } catch {}
      this.release(); throw err;
    }
    } catch (err) { this.release(); throw err; }
  }
  async disable() {
    try { await this.recover(); } finally { this.release(); }
  }
}
module.exports = { SystemProxy, WindowsProxy, GnomeProxy, KDEProxy, MacProxy, same };
function isAlive(pid) { try { process.kill(pid, 0); return true; } catch (err) { return err.code !== 'ESRCH'; } }
