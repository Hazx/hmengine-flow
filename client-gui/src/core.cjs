'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { StringDecoder } = require('node:string_decoder');
const { stripVTControlCharacters } = require('node:util');
const { instanceKey, makeCore } = require('./model.cjs');
const { atomicJSON } = require('./store.cjs');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
class Core extends EventEmitter {
  constructor({ directory, resources, log, spawnProcess = spawn }) {
    super(); Object.assign(this, { directory, resources, log, spawnProcess });
    this.key = instanceKey(fs.realpathSync(directory));
    const user = typeof process.getuid === 'function' ? process.getuid() : require('node:crypto').createHash('sha256').update(os.userInfo().username).digest('hex').slice(0, 12);
    const socketDir = path.join(os.tmpdir(), `hmflow-${user}`);
    if (process.platform !== 'win32') { fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 }); fs.chmodSync(socketDir, 0o700); }
    this.endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\hmflow-${user}-${this.key}` : path.join(socketDir, `${this.key}.sock`);
    this.binary = path.join(resources, 'core', process.platform === 'win32' ? 'mihomo.exe' : 'mihomo');
    this.running = false; this.child = null; this.stderr = ''; this.connectionGeneration = 0; this.connectionQuery = null;
    this.outputClosed = Promise.resolve();
  }
  request(method, route, data, timeout = 12000, signal, maxBytes = 4 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const body = data === undefined ? undefined : JSON.stringify(data);
      const req = http.request({ socketPath: this.endpoint, path: route, method, signal,
        headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {} }, res => {
        let text = '', received = 0; res.setEncoding('utf8');
        res.on('data', part => { text += part; received += Buffer.byteLength(part); if (received > maxBytes) req.destroy(new Error('核心响应过大')); });
        res.on('error', reject); res.on('aborted', () => reject(new Error('核心响应中断')));
        res.on('end', () => { if (res.statusCode >= 400) return reject(Object.assign(new Error(`核心接口失败：HTTP ${res.statusCode}`), { statusCode: res.statusCode }));
          try { resolve(text ? JSON.parse(text) : null); } catch { reject(new Error('核心响应格式错误')); } });
      });
      req.setTimeout(timeout, () => req.destroy(new Error('核心请求超时'))); req.on('error', reject); req.end(body);
    });
  }
  writeConfig(config) {
    const file = path.join(this.directory, 'runtime', 'mihomo.json');
    atomicJSON(file, makeCore(config, this.endpoint, path.join(this.directory, 'rules')));
    return file;
  }
  checkConfig(file, config, timeout = 30000) {
    return new Promise((resolve, reject) => {
      const check = this.spawnProcess(this.binary, ['-t', '-d', this.directory, '-f', file],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: coreEnvironment() });
      const output = { stdout: [], stderr: [] };
      let bytes = 0, overflow = false;
      for (const name of ['stdout', 'stderr']) check[name].on('data', part => {
        bytes += part.length;
        if (bytes > 65536) { overflow = true; output.stdout.length = output.stderr.length = 0; }
        else output[name].push(part);
      });
      const timer = setTimeout(() => { check.kill('SIGKILL'); reject(new Error('核心配置检查超时')); }, timeout);
      check.once('error', err => { clearTimeout(timer); reject(new Error(`无法执行核心配置检查：${err.code || '启动失败'}`)); });
      // close 在 stdout/stderr 结束后触发，避免丢失最后一条诊断。
      check.once('close', (code, signal) => {
        clearTimeout(timer);
        if (code === 0) { resolve(); return; }
        const status = signal ? `信号 ${signal}` : `退出码 ${code}`;
        const details = overflow ? '诊断输出超过 64 KiB 上限，已省略' : checkDetails(output, config);
        reject(new Error(`核心配置检查失败（${status}）${details ? '：\n' + details : '，请检查线路、证书或规则文件'}`));
      });
    });
  }
  async start(config) {
    if (this.child) throw new Error('核心已经运行');
    if (!fs.existsSync(this.binary)) throw new Error('缺少对应平台的 mihomo 核心，请使用完整 ZIP');
    await availablePort(config.port, config.allowLAN);
    if (process.platform !== 'win32' && fs.existsSync(this.endpoint)) {
      if (!fs.lstatSync(this.endpoint).isSocket()) throw new Error('核心 IPC 路径被其他文件占用');
      const active = await new Promise((resolve, reject) => {
        const socket = net.connect(this.endpoint);
        socket.setTimeout(500, () => { socket.destroy(); reject(new Error('核心 IPC 状态检查超时')); });
        socket.once('connect', () => { socket.destroy(); resolve(true); });
        socket.once('error', err => ['ECONNREFUSED', 'ENOENT'].includes(err.code) ? resolve(false) : reject(err));
      });
      if (active) throw new Error('该目录仍有核心进程运行，请稍后重试');
      try { fs.unlinkSync(this.endpoint); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    const file = this.writeConfig(config);
    await this.checkConfig(file, config);
    const child = this.spawnProcess(this.binary, ['-d', this.directory, '-f', file], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...coreEnvironment(), HMFLOW_PARENT_WATCH: '1' } });
    child.stdin.on('error', () => {});
    this.child = child; this.connectionGeneration++;
    this.outputClosed = new Promise(resolve => child.once('close', resolve));
    child.on('error', err => this.log('error', `核心进程错误：${err.code || '启动失败'}`));
    pipeLogs(child.stdout, line => this.receiveLine(child, line));
    pipeLogs(child.stderr, line => this.receiveLine(child, line));
    child.once('exit', (code, signal) => {
      if (this.child === child) { this.child = null; this.running = false; this.emit('exit', { code, signal, deliberate: this.stopping }); }
    });
    try {
      for (let attempt = 0; attempt < 80; attempt++) {
        if (this.child !== child) throw new Error('核心启动失败，请检查端口占用及日志');
        try { await this.request('GET', '/version', undefined, 500); this.running = true; this.currentPort = config.port; return; } catch {}
        await delay(100);
      }
      throw new Error('核心启动超时');
    } catch (err) { await this.stop(); throw err; }
  }
  async stop() {
    const child = this.child; if (!child) { await this.outputClosed; return; }
    this.stopping = true;
    await new Promise(resolve => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); }, 5000);
      this.outputClosed.then(() => { clearTimeout(timer); resolve(); });
      child.kill();
    });
    this.running = false;
    if (this.child === child) this.child = null;
    this.stopping = false;
  }
  async reload(config) {
    if (config.port !== this.currentPort) await availablePort(config.port, config.allowLAN);
    await this.request('PUT', '/configs?force=true', { path: this.writeConfig(config) }, 30000);
    this.currentPort = config.port;
  }
  async select(id) { await this.request('PUT', '/proxies/FLOW', { name: id }); }
  receiveLine(child, line) {
    if (line.startsWith('HMFLOW_LINK_FAILURE ')) {
      if (child !== this.child || this.stopping) return;
      try { const id = JSON.parse(line.slice(20)); if (typeof id === 'string') this.emit('link-failure', id); } catch {}
      return;
    }
    this.log('core', line);
  }
  async health(id, signal) {
    const result = await this.request('GET', `/proxies/${encodeURIComponent(id)}/hmflow-health`, undefined, 10000, signal);
    if (typeof result?.ok !== 'boolean') throw new Error('核心线路状态响应无效');
    return result.ok;
  }
  async connections() {
    const child = this.child, generation = this.connectionGeneration || 0;
    if (!this.running || !child) return { running: false, generation, connections: [] };
    if (this.connectionQuery?.child === child) return this.connectionQuery.promise;
    const promise = (async () => {
      const snapshot = await this.request('GET', '/connections', undefined, 2000, undefined, 32 * 1024 * 1024);
      if (this.child !== child || !this.running) throw new Error('核心状态已变化，请重新读取连接');
      return { running: true, generation, connections: normalizeConnections(snapshot) };
    })();
    const query = { child, promise }; this.connectionQuery = query;
    try { return await promise; } finally { if (this.connectionQuery === query) this.connectionQuery = null; }
  }
  async latency(id) {
    try {
      const target = 'http://latency.hmengine-flow.invalid/ping';
      const result = await this.request('GET', `/proxies/${encodeURIComponent(id)}/delay?timeout=8000&expected=204&url=${encodeURIComponent(target)}`, undefined, 10000);
      if (!Number.isInteger(result?.delay) || result.delay < 1 || result.delay > 65535) throw new Error('服务端测速响应无效');
      return result.delay;
    } catch (err) {
      if (err.statusCode === 503) throw new Error('服务端测速端点不可用（HTTP 503），请确认服务端已更新并开启 FLOW_LATENCY_ENABLED，且线路认证成功');
      if (err.statusCode === 504 || err.message === '核心请求超时') throw new Error('服务端测速超时，正在使用的线路保持不变');
      if (err.statusCode === 404) throw new Error('测速线路不存在，请刷新线路列表');
      throw err;
    }
  }
}
function normalizeConnections(snapshot) {
  const rows = snapshot?.connections === null ? [] : snapshot?.connections;
  if (!Array.isArray(rows) || rows.length > 100000) throw new Error('核心连接列表格式或数量无效');
  const ids = new Set();
  return rows.map(row => {
    const metadata = row?.metadata, id = row?.id;
    const rawPort = metadata?.destinationPort;
    const port = typeof rawPort === 'string' && /^[0-9]{1,5}$/.test(rawPort) ? Number(rawPort) : rawPort;
    let host = typeof metadata?.host === 'string' ? metadata.host : '';
    if (!host) { host = metadata?.destinationIP; if (typeof host !== 'string' || !net.isIP(host)) throw new Error('核心连接目标无效'); }
    const started = typeof row?.start === 'string' ? Date.parse(row.start) : NaN;
    if (typeof id !== 'string' || !id || id.length > 128 || ids.has(id) || !Number.isFinite(started) || host.length > 1024 || /[\x00-\x20\x7f]/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535 || !Number.isSafeInteger(row.upload) || row.upload < 0 || !Number.isSafeInteger(row.download) || row.download < 0) throw new Error('核心连接数据无效');
    ids.add(id);
    const address = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    const target = `${net.isIP(address) === 6 ? '[' + address + ']' : address}:${port}`;
    return { id, target, started, upload: row.upload, download: row.download };
  });
}
function checkDetails(output, config) {
  let text = ['stderr', 'stdout'].map(name => Buffer.concat(output[name]).toString('utf8')).filter(Boolean).join('\n');
  const secrets = [config.localPassword, config.upstream?.password, ...(config.lines || []).flatMap(line => [line.password, line.certificate])];
  const variants = [...new Set(secrets.filter(value => typeof value === 'string' && value).flatMap(value => [value, JSON.stringify(value).slice(1, -1)]))];
  for (const value of variants.sort((a, b) => b.length - a.length)) text = text.split(value).join('[隐藏]');
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim().slice(0, 4096);
}
function pipeLogs(stream, log) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const receive = text => {
    buffer += text;
    const lines = buffer.split(/\r?\n/); buffer = lines.pop();
    for (const line of lines) log(line);
    if (buffer.length > 65536) buffer = buffer.slice(-65536);
  };
  stream.on('data', part => receive(decoder.write(part)));
  stream.once('end', () => { receive(decoder.end()); if (buffer) log(buffer.replace(/\r$/, '')); buffer = ''; });
}
function coreEnvironment() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(k) || /^(CLASH_|MIHOMO_|HMFLOW_PARENT_WATCH$)/i.test(k)) delete env[k];
  return env;
}
async function availablePort(port, allowLAN) {
  await new Promise((resolve, reject) => {
    const probe = net.connect({ port, host: '127.0.0.1' });
    probe.setTimeout(500, () => { probe.destroy(); reject(new Error(`端口 ${port} 的本机连通性检查超时`)); });
    probe.once('connect', () => { probe.destroy(); reject(new Error(`无法监听端口 ${port}：端口已被其他实例或程序占用`)); });
    probe.once('error', err => err.code === 'ECONNREFUSED' ? resolve() : reject(new Error(`无法检查端口 ${port}：${err.code}`)));
  });
  return new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.once('error', err => reject(new Error(`无法监听端口 ${port}：${err.code === 'EADDRINUSE' ? '端口已被其他实例或程序占用' : err.code}`)));
    listener.listen({ port, host: allowLAN ? '0.0.0.0' : '127.0.0.1', exclusive: true }, () => listener.close(resolve));
  });
}
module.exports = { Core, coreEnvironment, availablePort, pipeLogs };
