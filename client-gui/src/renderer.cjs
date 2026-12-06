'use strict';
const $ = id => document.getElementById(id);
let state, editing = null, certificate = '', busy = false;
const latencies = new Map();
let messageTimer = null, messageFadeTimer = null, messageRemaining = 0, messageStarted = 0;
function clearMessageTimers() {
  clearTimeout(messageTimer); clearTimeout(messageFadeTimer);
  messageTimer = messageFadeTimer = null;
}
function closeMessage() {
  clearMessageTimers(); messageRemaining = 0;
  $('message').hidden = true; $('message').classList.remove('leaving');
  $('message-text').textContent = '';
}
function fadeMessage() {
  messageTimer = null; messageRemaining = 0;
  $('message').classList.add('leaving');
  messageFadeTimer = setTimeout(closeMessage, 250);
}
function resumeMessage() {
  if ($('message').hidden || messageTimer !== null || messageFadeTimer !== null) return;
  messageStarted = performance.now();
  messageTimer = setTimeout(fadeMessage, messageRemaining);
}
function pauseMessage() {
  if ($('message').hidden) return;
  if (messageTimer !== null) messageRemaining = Math.max(0, messageRemaining - (performance.now() - messageStarted));
  clearMessageTimers(); $('message').classList.remove('leaving');
}
function message(text, success = false) {
  clearMessageTimers();
  if (!text) { closeMessage(); return; }
  const popup = $('message');
  $('message-text').textContent = text;
  popup.className = success ? 'success' : ''; popup.hidden = false;
  messageRemaining = 5000;
  if (!popup.matches(':hover')) resumeMessage();
}
$('message').onmouseenter = pauseMessage;
$('message').onmouseleave = resumeMessage;
$('message-close').onclick = closeMessage;
async function task(fn) {
  if (busy) return; busy = true;
  const controls = [...document.querySelectorAll('button,select')].filter(x => x !== $('message-close')); controls.forEach(x => x.disabled = true);
  try { await fn(); } catch (err) { message(err.message); }
  finally { busy = false; controls.forEach(x => x.disabled = false); }
}
function button(label, action, className = '') { const b = document.createElement('button'); b.textContent = label; b.className = className; b.onclick = () => task(action); return b; }
function render(next, fillForms = false) {
  state = next; const c = state.config;
  document.title = state.running ? 'HMengine-Flow' : 'HMengine-Flow （核心已停止）';
  $('version').textContent = state.version; $('mode').value = c.systemProxy;
  $('directory').textContent = `配置目录：${state.directory}/data`;
  $('log-output').textContent = state.logs.join('\n');
  $('empty').hidden = Boolean(c.lines.length); $('line-list').replaceChildren();
  for (const line of c.lines) {
    const row = document.createElement('div'); row.className = 'line' + (c.selected === line.id ? ' selected' : '');
    const description = document.createElement('div'); const title = document.createElement('h3'); title.textContent = line.name;
    const host = document.createElement('p'); host.textContent = `${line.host}:${line.port}${c.upstream.enabled ? ' · HTTP 代理接入' : ''}`;
    description.append(title, host);
    const actions = document.createElement('div'); actions.className = 'line-actions';
    const latency = document.createElement('span'); latency.className = 'latency'; latency.textContent = latencies.get(line.id) || '—';
    actions.append(latency, button('测试', () => testLine(line.id)), button(c.selected === line.id ? '当前线路' : '选择', async () => render(await window.flow.select(line.id))), button('编辑', () => editLine(line)), button('删除', async () => {
      if (!confirm(`删除线路“${line.name}”？`)) return;
      const lines = c.lines.filter(l => l.id !== line.id); const selected = c.selected === line.id ? (lines[0]?.id || '') : c.selected;
      if (!lines.length && state.running) render(await window.flow.stop());
      render(await window.flow.save({ ...state.config, lines, selected }));
    }, 'danger'));
    row.append(description, actions); $('line-list').append(row);
  }
  const status = state.rules;
  $('rule-status').textContent = `${status.updatedAt ? '上次更新：' + new Date(status.updatedAt).toLocaleString() : '当前使用随程序提供的规则快照'}${status.error ? '；更新失败：' + status.error : ''}`;
  if (fillForms) {
    const settings = $('settings-form');
    for (const k of ['port','dns','dnsMode','logLevel','localUsername','localPassword']) settings.elements[k].value = c[k];
    for (const k of ['allowLAN','autostart','connectOnLaunch']) settings.elements[k].checked = c[k];
    settings.elements.upstreamEnabled.checked = c.upstream.enabled;
    for (const [key, field] of [['host','upstreamHost'],['port','upstreamPort'],['username','upstreamUsername'],['password','upstreamPassword']]) settings.elements[field].value = c.upstream[key];
    upstreamFields();
    const rules = $('rules-form');
    for (const k of ['bypassLAN','bypassDomains','bypassIPs','cnDomain','cnIP','autoUpdate']) rules.elements[k].checked = c.rules[k];
    rules.elements.updateHours.value = c.rules.updateHours;
    for (const k of ['domains','ips']) rules.elements[k].value = c.rules[k].join('\n');
  }
}
async function testLine(id) {
  latencies.set(id, '测试中'); render(state);
  try { const ms = await window.flow.latency(id); latencies.set(id, `${ms} ms`); }
  catch (err) { latencies.set(id, '失败'); message(err.message); }
  render(await window.flow.state());
}
async function editLine(line) {
  editing = line?.id || await window.flow.newID(); certificate = line?.certificate || '';
  const form = $('line-editor'); form.reset();
  for (const k of ['name','host','port','password','sni','trust','pin']) if (line && line[k] !== undefined) form.elements[k].value = line[k];
  $('editor-title').textContent = line ? '编辑线路' : '添加线路'; $('cert-summary').textContent = certificate ? '已导入证书' : '未导入证书';
  form.hidden = false; trustFields(); form.scrollIntoView({ behavior: 'smooth', block:'start' });
}
function trustFields() { const f = $('line-editor'); $('certificate-fields').hidden = f.elements.trust.value !== 'certificate'; $('pin-fields').hidden = f.elements.trust.value !== 'pin'; }
function upstreamFields() {
  const enabled = $('settings-form').elements.upstreamEnabled.checked;
  $('upstream-fields').hidden = !enabled;
  for (const input of $('upstream-fields').querySelectorAll('input')) input.disabled = !enabled;
}
for (const nav of document.querySelectorAll('[data-tab]')) nav.onclick = () => {
  for (const x of document.querySelectorAll('[data-tab]')) x.classList.toggle('active', x === nav);
  for (const x of ['lines','rules','settings','logs']) $('tab-' + x).hidden = x !== nav.dataset.tab;
  $('title').textContent = nav.textContent;
  if (state) render(state, true);
};
$('add-line').onclick = () => task(() => editLine(null));
$('cancel-line').onclick = () => { $('line-editor').hidden = true; editing = null; };
$('line-editor').elements.trust.onchange = trustFields;
$('settings-form').elements.upstreamEnabled.onchange = upstreamFields;
$('import-cert').onclick = () => task(async () => { const result = await window.flow.importCertificate(); if (result) { certificate = result.pem; $('line-editor').elements.pin.value = result.pin; if (!$('line-editor').elements.sni.value && result.serverName) $('line-editor').elements.sni.value = result.serverName; $('cert-summary').textContent = result.subject; } });
$('line-editor').onsubmit = event => { event.preventDefault(); task(async () => {
  const f = $('line-editor').elements;
  const line = { id: editing, name:f.name.value.trim(), host:f.host.value.trim(), port:+f.port.value, password:f.password.value,
    sni:f.sni.value.trim(), trust:f.trust.value, certificate, pin:f.pin.value.trim() };
  const lines = state.config.lines.filter(l => l.id !== editing); lines.push(line);
  render(await window.flow.save({ ...state.config, lines, selected:state.config.selected || editing }));
  $('line-editor').hidden = true; message('线路已保存', true);
}); };
$('settings-form').onsubmit = event => { event.preventDefault(); task(async () => {
  const f = $('settings-form').elements; const next = { ...state.config };
  for (const k of ['allowLAN','autostart','connectOnLaunch']) next[k] = f[k].checked;
  for (const k of ['dns','dnsMode','logLevel','localUsername','localPassword']) next[k] = f[k].value;
  next.upstream = { enabled:f.upstreamEnabled.checked, host:f.upstreamHost.value.trim(), port:+f.upstreamPort.value, username:f.upstreamUsername.value, password:f.upstreamPassword.value };
  next.port = +f.port.value; render(await window.flow.save(next), true); message('设置已保存', true);
}); };
$('rules-form').onsubmit = event => { event.preventDefault(); task(async () => {
  const f = $('rules-form').elements; const rules = { ...state.config.rules };
  for (const k of ['bypassLAN','bypassDomains','bypassIPs','cnDomain','cnIP','autoUpdate']) rules[k] = f[k].checked;
  for (const k of ['domains','ips']) rules[k] = f[k].value.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  rules.updateHours = +f.updateHours.value; render(await window.flow.save({ ...state.config, rules }), true); message('规则已保存', true);
}); };
$('mode').onchange = () => task(async () => { try { render(await window.flow.mode($('mode').value)); } catch (err) { $('mode').value = state.config.systemProxy; throw err; } });
$('restart-core').onclick = () => task(async () => {
  const wasRunning = state.running;
  try {
    render(await window.flow.restart());
    message(wasRunning ? '核心已重启' : '核心已启动', true);
  } catch (err) {
    try { render(await window.flow.state()); } catch {}
    throw err;
  }
});
$('test-all').onclick = () => task(async () => { for (const line of state.config.lines) await testLine(line.id); });
$('update-rules').onclick = () => task(async () => { await window.flow.updateRules(); render(await window.flow.state()); message('规则已更新', true); });
$('open-log-directory').onclick = () => task(async () => { await window.flow.openLogDirectory(); });
$('clear-logs').onclick = () => task(async () => { render(await window.flow.clearLogs()); message('日志已清空', true); });
window.flow.onState(next => render(next));
window.flow.onLog(line => {
  const output = $('log-output');
  const list = state ? [...state.logs] : output.textContent.split('\n').filter(Boolean);
  list.push(line);
  const recent = list.slice(-500);
  if (state) state.logs = recent;
  output.textContent = recent.join('\n');
});
window.flow.state().then(next => render(next, true)).catch(err => message(err.message));
