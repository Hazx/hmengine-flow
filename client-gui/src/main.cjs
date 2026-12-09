'use strict';
const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, nativeImage, net, session, shell, clipboard } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, X509Certificate } = require('node:crypto');
const { Store, portableRoot } = require('./store.cjs');
const { validate } = require('./model.cjs');
const { Core } = require('./core.cjs');
const { encodeLine, decodeLine, hasLineShare } = require('./line-share.cjs');
const { LineRetry } = require('./retry.cjs');
const { Rules } = require('./rules.cjs');
const { SystemProxy } = require('./system-proxy.cjs');
const { Autostart } = require('./autostart.cjs');
const { RotatingLog } = require('./logger.cjs');
let store, root, resources;
try {
  root = fs.realpathSync(portableRoot(process.execPath, process.platform));
  if (process.platform === 'darwin' && root.includes('/AppTranslocation/')) throw new Error('请将 ZIP 解压后的完整目录移动到固定可写位置，再启动 .app');
  resources = process.resourcesPath;
  store = new Store(path.join(root, 'data'));
  for (const folder of ['electron', 'session', 'logs', 'runtime', 'rules']) fs.mkdirSync(path.join(store.directory, folder), { recursive: true, mode: 0o700 });
  app.setPath('userData', path.join(store.directory, 'electron'));
  app.setPath('sessionData', path.join(store.directory, 'session'));
  app.setPath('crashDumps', path.join(store.directory, 'runtime'));
  app.setAppLogsPath(path.join(store.directory, 'logs'));
} catch (err) { dialog.showErrorBox('无法启动 HMengine-Flow', err.message); app.exit(1); }
if (!app.requestSingleInstanceLock()) app.exit(0);
let win, tray, core, rules, system, startup, retry, pendingConfig, clearingLogs, quitting = false, restarting = false, queue = Promise.resolve();
const logs = [];
const fileLog = store ? new RotatingLog(path.join(store.directory, 'logs')) : null;
function redact(text) {
  let result = String(text);
  const secrets = [store?.config, pendingConfig].filter(Boolean).flatMap(c => [c.localPassword, c.upstream.password, ...c.lines.map(l => l.password)]).filter(Boolean);
  const variants = [...new Set(secrets.flatMap(value => [value, JSON.stringify(value).slice(1, -1)]))];
  for (const secret of variants.sort((a, b) => b.length - a.length)) result = result.split(secret).join('[隐藏]');
  return result.replace(/(password|authorization|hmflow-root-pem)\s*[:=]\s*[^,\s]+/gi, '$1=[隐藏]').slice(0, 8192);
}
function log(level, message) {
  if (store && ((level === 'info' && store.config.logLevel !== 'info') || (level === 'warn' && store.config.logLevel === 'error'))) return;
  const entry = `${new Date().toISOString()} [${level}] ${redact(message)}`; logs.push(entry); if (logs.length > 500) logs.shift();
  if (clearingLogs) { clearingLogs.push(entry); if (clearingLogs.length > 500) clearingLogs.shift(); }
  fileLog?.write(entry).catch(() => {});
  if (win && !win.isDestroyed()) win.webContents.send('flow:log', entry);
}
function serialize(task) { const pending = queue.then(task); queue = pending.catch(() => {}); return pending; }
function state() { return { config: store.config, running: core.running, rules: rules.status(), directory: root, logs, version: '1.3.0' }; }
function notify() { refreshTray(); if (win && !win.isDestroyed()) win.webContents.send('flow:state', state()); }
function showWindow() { if (win) { win.show(); if (win.isMinimized()) win.restore(); win.focus(); } }
async function openLogDirectory() {
  const directory = path.join(store.directory, 'logs');
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  const error = await shell.openPath(directory);
  if (error) throw new Error(`无法打开日志目录：${error}`);
}
async function clearLogs() {
  if (!fileLog) throw new Error('日志写入不可用');
  const tail = [];
  clearingLogs = tail;
  try {
    await fileLog.clear();
    logs.splice(0, logs.length, ...tail);
    notify();
    return state();
  } finally { clearingLogs = null; }
}
function monitorLine() { if (core.running) retry?.watch(store.config.selected); }
async function start() { if (!core.running) { await core.start(store.config); log('info', '线路核心已启动'); } monitorLine(); }
async function stop() {
  retry?.cancel();
  try { await system.disable(); } finally {
    await core.stop(); store.save({ ...store.config, systemProxy: 'off' }); notify();
  }
}
async function restartCore() {
  retry?.cancel();
  const config = store.config;
  const wasRunning = core.running;
  let released = false;
  restarting = true;
  try {
    await system.disable();
    released = true;
    await core.stop();
    notify();
    await core.start(config);
    if (!core.running || !core.child) throw new Error('核心在重启过程中已退出');
    if (config.systemProxy !== 'off') await system.enable(config.port, config.rules.bypassLAN);
    if (!core.running || !core.child) throw new Error('核心在重启过程中已退出');
    log('info', wasRunning ? '线路核心已重启' : '线路核心已启动');
  } catch (err) {
    if (released) {
      try { await system.disable(); await core.stop(); }
      catch (restoreError) { throw new Error(`重启核心失败：${err.message}；恢复失败：${restoreError.message}`); }
    }
    throw err;
  } finally { restarting = false; monitorLine(); notify(); }
}
async function setMode(mode) {
  retry?.cancel();
  try {
    if (!['off', 'rule', 'global'].includes(mode)) throw new Error('代理模式无效');
    const old = store.config; const next = validate({ ...old, systemProxy: mode, routingMode: mode === 'off' ? old.routingMode : mode });
    if (mode === 'off') { await system.disable(); store.save(next); }
    else {
      const wasRunning = core.running;
      if (!wasRunning) await core.start(next); else await core.reload(next);
      try { await system.enable(next.port, next.rules.bypassLAN); store.save(next); }
      catch (err) { try { if (wasRunning) await core.reload(old); else await core.stop(); } catch {} throw err; }
    }
    notify();
  } finally { monitorLine(); }
}
async function saveConfig(raw) {
  const previous = store.config; const next = validate(raw);
  retry?.cancel();
  const wasRunning = core.running;
  const changedStartup = next.autostart !== await startup.enabled();
  pendingConfig = next;
  try {
    if (core.running) await core.reload(next);
    if (next.systemProxy === 'off') await system.disable();
    else { if (!core.running) await core.start(next); await system.enable(next.port, next.rules.bypassLAN); }
    if (changedStartup) await startup.set(next.autostart);
    store.save(next); notify(); return state();
  } catch (err) {
    if (core.running) try { await core.reload(previous); } catch {}
    try {
      if (previous.systemProxy === 'off') await system.disable();
      else if (core.running) await system.enable(previous.port, previous.rules.bypassLAN);
    } catch (rollbackError) { log('error', `系统代理恢复失败：${rollbackError.message}`); }
    if (!wasRunning && core.running) try { await core.stop(); } catch {}
    if (changedStartup) try { await startup.set(previous.autostart); } catch {}
    throw new Error(redact(err.message));
  } finally { pendingConfig = null; monitorLine(); }
}
function reorderLines(ids) {
  const lines = store.config.lines, byID = new Map(lines.map(line => [line.id, line]));
  if (!Array.isArray(ids) || ids.length !== lines.length || new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' || !byID.has(id))) {
    throw new Error('线路列表已变化或顺序无效，请重新排序');
  }
  if (ids.every((id, index) => id === lines[index].id)) return state();
  store.save({ ...store.config, lines: ids.map(id => byID.get(id)) });
  notify(); return state();
}
async function select(id) {
  retry?.cancel();
  try {
    if (!store.config.lines.some(l => l.id === id)) throw new Error('线路不存在');
    if (core.running) await core.select(id);
    store.save({ ...store.config, selected: id }); notify(); return state();
  } finally { monitorLine(); }
}
function action(task) { serialize(task).catch(err => { log('error', err.message); dialog.showErrorBox('操作失败', redact(err.message)); notify(); }); }
function refreshTray() {
  if (!tray) return;
  const c = store.config;
  tray.setToolTip(`HMengine-Flow · ${c.lines.find(l => l.id === c.selected)?.name || '未选择线路'} · ${c.port}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开主窗口', click: showWindow },
    { label: '切换线路', submenu: c.lines.length ? c.lines.map(l => ({ label: l.name, type: 'radio', checked: l.id === c.selected, click: () => action(() => select(l.id)) })) : [{ label: '请先添加线路', enabled: false }] },
    { label: '系统代理', submenu: [['off','关闭'],['rule','规则模式'],['global','全局模式']].map(([mode,label]) => ({ label, type:'radio', checked: c.systemProxy === mode, click: () => action(() => setMode(mode)) })) },
    { label: '开机启动', type: 'checkbox', checked: c.autostart, click: () => action(() => saveConfig({ ...store.config, autostart: !store.config.autostart })) },
    { label: '允许其他设备连入', type: 'checkbox', checked: c.allowLAN, click: () => action(() => saveConfig({ ...store.config, allowLAN: !store.config.allowLAN })) },
    { type: 'separator' }, { label: '退出', click: () => app.quit() }
  ]));
}
async function download(url) {
  if (!core.running) throw new Error('请先启动一条线路，再更新规则');
  const downloader = session.fromPartition(`rules-${core.key}`);
  await downloader.setProxy({ proxyRules: `http=127.0.0.1:${store.config.port};https=127.0.0.1:${store.config.port}`, proxyBypassRules: '<-loopback>' });
  return new Promise((resolve, reject) => {
    const req = net.request({ url, session: downloader }); let settled = false;
    const done = (error, text) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(text); };
    const timer = setTimeout(() => { req.abort(); done(new Error('规则下载超时')); }, 30000);
    req.on('login', (_auth, callback) => callback(store.config.localUsername, store.config.localPassword));
    req.on('redirect', (_status, _method, target) => { if (!target.startsWith('https://')) { req.abort(); done(new Error('规则更新拒绝非 HTTPS 重定向')); } });
    req.on('response', res => {
      if (res.statusCode !== 200) { req.abort(); return done(new Error(`规则下载失败：HTTP ${res.statusCode}`)); }
      const chunks = []; let bytes = 0;
      res.on('data', b => { bytes += b.length; if (bytes > 16 * 1024 * 1024) { req.abort(); done(new Error('规则下载超过大小限制')); } else chunks.push(b); });
      res.on('error', () => done(new Error('规则下载中断')));
      res.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', () => done(new Error('规则下载失败，请检查当前线路'))); req.end();
  });
}
async function updateRules() { const result = await rules.update(async () => { if (core.running) await core.reload(store.config); }); log('info', '规则更新完成'); notify(); return result; }
async function clipboardLineAvailable() {
  try { return hasLineShare(await clipboard.readText()); } catch { return false; }
}
async function copyLine(raw) {
  const text = encodeLine(raw);
  try { await clipboard.writeText(text); } catch { throw new Error('无法写入剪贴板，请重试'); }
}
async function importClipboardLine() {
  let text;
  try { text = await clipboard.readText(); } catch { throw new Error('无法读取剪贴板，请重试'); }
  return decodeLine(text);
}
function bindIPC() {
  const handlers = {
    state: () => state(), connections: () => core.connections(), save: value => saveConfig(value), reorderLines, clipboardLineAvailable, copyLine, importClipboardLine, openLogDirectory: () => openLogDirectory(), clearLogs: () => clearLogs(),
    start: async () => { await start(); notify(); return state(); },
    stop: async () => { await stop(); return state(); }, restart: async () => { await restartCore(); return state(); }, select,
    mode: async mode => { await setMode(mode); return state(); },
    latency: async id => { if (!store.config.lines.some(l => l.id === id)) throw new Error('线路不存在'); await start(); return core.latency(id); },
    updateRules,
    importCertificate: async () => {
      const choice = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'PEM 证书', extensions: ['pem','crt','cer'] }] });
      if (choice.canceled) return null;
      const file = choice.filePaths[0]; if (fs.statSync(file).size > 131072) throw new Error('证书文件过大');
      const pem = fs.readFileSync(file, 'utf8'); const cert = new X509Certificate(pem);
      return { pem, subject: cert.subject, serverName: cert.subjectAltName?.match(/(?:^|, )DNS:([a-zA-Z0-9.-]+)/)?.[1] || '', pin: require('node:crypto').createHash('sha256').update(cert.publicKey.export({ type:'spki', format:'der' })).digest('base64') };
    }, newID: () => randomUUID()
  };
  for (const [name, handler] of Object.entries(handlers)) ipcMain.handle(`flow:${name}`, async (event, value) => {
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) throw new Error('不允许的调用来源');
    try {
      if (['start','stop','restart','select','save','mode'].includes(name)) retry?.cancel();
      return { ok: true, value: await (name === 'connections' ? handler() : serialize(() => handler(value))) };
    }
    catch (err) {
      if (['start','stop','restart','select','save','mode'].includes(name)) monitorLine();
      if (name !== 'connections') log('error', err.message);
      return { ok: false, error: redact(err.message) };
    }
  });
}
app.on('second-instance', showWindow);
app.on('activate', showWindow);
app.on('window-all-closed', () => {});
app.on('before-quit', event => {
  if (quitting) return; event.preventDefault(); retry?.cancel();
  action(async () => { await system?.disable(); await core?.stop(); await fileLog?.close(); quitting = true; tray?.destroy(); app.quit(); });
});
app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  core = new Core({ directory: store.directory, resources, log });
  retry = new LineRetry({
    check: (id, signal) => core.health(id, signal),
    report: (text, success) => { log(success ? 'info' : 'warn', text); if (win && !win.isDestroyed()) win.webContents.send('flow:notice', { text, success: Boolean(success) }); },
    fault: err => log('error', `线路状态检查失败：${err.message}`),
    exhausted: (id, current) => serialize(async () => {
      if (!current() || store.config.selected !== id || !core.running) return;
      try { await stop(); } catch (err) { log('error', `自动停止核心时清理失败：${err.message}`); if (core.running) throw err; }
      return true;
    })
  });
  core.on('link-failure', id => { if (!restarting) retry.failure(id); });
  system = new SystemProxy(store.directory, core.key);
  startup = new Autostart(core.key, process.execPath);
  rules = new Rules(path.join(store.directory, 'rules'), path.join(resources, 'rules'), download); rules.init();
  try { await system.recover(); } catch (err) { log('error', `系统代理恢复失败：${err.message}`); }
  store.save({ ...store.config, autostart: await startup.enabled() });
  const iconPath = path.join(__dirname, '..', 'assets', 'icon.png');
  win = new BrowserWindow({ width: 1120, height: 800, minWidth: 900, minHeight: 650, title: 'HMengine-Flow （核心已停止）', icon: iconPath,
    show: !process.argv.includes('--background'), backgroundColor: '#f5f7fa',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_wc, _perm, callback) => callback(false));
  win.on('close', event => { if (!quitting) { event.preventDefault(); win.hide(); } });
  tray = new Tray(nativeImage.createFromPath(iconPath).resize({ width: 20, height: 20 }));
  tray.on('double-click', showWindow); tray.on('click', showWindow);
  bindIPC(); refreshTray(); await win.loadFile(path.join(__dirname, 'index.html'));
  if (store.migrationNotice) dialog.showMessageBox(win, { type: 'info', title: 'HMengine-Flow', message: '请检查统一的上游 HTTP 代理设置', detail: store.migrationNotice }).catch(() => {});
  core.on('exit', ({ deliberate }) => {
    retry?.cancel();
    if (deliberate || restarting) return;
    action(async () => { await system.disable(); if (store.config.systemProxy !== 'off') store.save({ ...store.config, systemProxy: 'off' }); notify(); });
  });
  if (store.config.connectOnLaunch && store.config.selected) {
    try { await start(); if (store.config.systemProxy !== 'off') await system.enable(store.config.port, store.config.rules.bypassLAN); } catch (err) { log('error', err.message); showWindow(); }
  } else if (store.config.systemProxy !== 'off') store.save({ ...store.config, systemProxy: 'off' });
  notify();
  const scheduledUpdate = () => {
    if (!store.config.rules.autoUpdate || !core.running || rules.busy) return;
    const last = Date.parse(rules.status().updatedAt || '') || 0;
    if (Date.now() - last >= store.config.rules.updateHours * 3600000) serialize(updateRules).catch(err => { log('error', err.message); notify(); });
  };
  setTimeout(scheduledUpdate, 3000).unref(); setInterval(scheduledUpdate, 3600000).unref();
}).catch(async err => { dialog.showErrorBox('启动失败', redact(err.message)); await fileLog?.close(); quitting = true; app.exit(1); });
