'use strict';
const $ = id => document.getElementById(id);
let state, editing = null, certificate = '', busy = false;
let lineDrag = null, deferredRender = null;
const latencies = new Map();
const connectionsPage = new window.HMFlowConnections.ConnectionsPage({ document, api: window.flow });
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
function button(label, action, className = '') { const b = document.createElement('button'); b.textContent = label; b.className = className; b.onclick = () => task(() => action(b)); return b; }
function render(next, fillForms = false) {
  if (lineDrag) {
    if (next.config.lines.length === lineDrag.ids.length && next.config.lines.every((line, index) => line.id === lineDrag.ids[index])) {
      deferredRender = { next, fillForms: fillForms || deferredRender?.fillForms }; return;
    }
    finishLineDrag(false);
  }
  state = next; const c = state.config; connectionsPage.setRunning(Boolean(state.running));
  document.title = state.running ? 'HMengine-Flow' : 'HMengine-Flow （核心已停止）';
  $('version').textContent = state.version; $('mode').value = c.systemProxy;
  $('directory').textContent = `配置目录：${state.directory}/data`;
  $('log-output').textContent = state.logs.join('\n');
  $('empty').hidden = Boolean(c.lines.length); $('line-list').replaceChildren();
  for (const line of c.lines) {
    const row = document.createElement('div'); row.className = 'line' + (c.selected === line.id ? ' selected' : ''); row.dataset.lineId = line.id;
    const description = document.createElement('div'); const title = document.createElement('h3'); title.textContent = line.name;
    const host = document.createElement('p'); host.textContent = `${line.host}:${line.port}${c.upstream.enabled ? ' · HTTP 代理接入' : ''}`;
    description.append(title, host);
    const actions = document.createElement('div'); actions.className = 'line-actions';
    const latency = document.createElement('span'); latency.className = 'latency'; latency.textContent = latencies.get(line.id) || '—';
    const edit = button('编辑', trigger => editLine(line, trigger)); edit.dataset.editLine = line.id;
    actions.append(latency, button('测试', () => testLine(line.id)), button(c.selected === line.id ? '当前线路' : '选择', async () => render(await window.flow.select(line.id))), edit, button('删除', async () => {
      if (!confirm(`删除线路“${line.name}”？`)) return;
      const lines = c.lines.filter(l => l.id !== line.id); const selected = c.selected === line.id ? (lines[0]?.id || '') : c.selected;
      if (!lines.length && state.running) render(await window.flow.stop());
      render(await window.flow.save({ ...state.config, lines, selected }));
    }, 'danger'));
    actions.append(makeLineHandle(line, row));
    row.ondragover = event => markLineDrop(event, row);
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
function clearLineDropMarks() {
  for (const row of $('line-list').children) row.classList.remove('drop-before', 'drop-after');
}
function finishLineDrag(flush = true) {
  if (lineDrag) lineDrag.row.classList.remove('dragging');
  lineDrag = null; clearLineDropMarks();
  const deferred = deferredRender; deferredRender = null;
  if (flush && deferred) render(deferred.next, deferred.fillForms);
}
function makeLineHandle(line, row) {
  const handle = document.createElement('button');
  handle.type = 'button'; handle.className = 'line-drag-handle'; handle.draggable = true;
  handle.title = '拖动排序'; handle.setAttribute('aria-label', `拖动排序：${line.name}`);
  handle.dataset.dragLine = line.id;
  for (let i = 0; i < 6; i++) { const dot = document.createElement('span'); dot.setAttribute('aria-hidden', 'true'); handle.append(dot); }
  handle.ondragstart = event => {
    if (busy || !$('line-modal').hidden || state.config.lines.length < 2) { event.preventDefault(); return; }
    lineDrag = { id: line.id, ids: state.config.lines.map(item => item.id), row, target: null, after: false };
    event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', line.id);
    row.classList.add('dragging');
  };
  handle.ondragend = () => finishLineDrag();
  return handle;
}
function markLineDrop(event, row) {
  if (!lineDrag || busy) return;
  event.preventDefault(); event.dataTransfer.dropEffect = 'move';
  const rect = row.getBoundingClientRect();
  lineDrag.target = row.dataset.lineId; lineDrag.after = event.clientY >= rect.top + rect.height / 2;
  clearLineDropMarks(); row.classList.add(lineDrag.after ? 'drop-after' : 'drop-before');
}
$('line-list').ondragover = event => {
  if (event.target === $('line-list') && lineDrag) {
    const rows = [...$('line-list').children];
    const row = rows.find(item => event.clientY < item.getBoundingClientRect().bottom) || rows.at(-1);
    if (row) markLineDrop(event, row);
  }
};
$('line-list').ondrop = event => {
  if (!lineDrag) return;
  event.preventDefault();
  const { id, ids, target, after } = lineDrag;
  finishLineDrag();
  if (!target || id === target) return;
  const order = ids.filter(item => item !== id), index = order.indexOf(target);
  if (index < 0) return;
  order.splice(index + (after ? 1 : 0), 0, id);
  if (order.every((item, position) => item === ids[position])) return;
  return task(async () => { render(await window.flow.reorderLines(order)); message('线路顺序已保存', true); });
};
async function testLine(id) {
  latencies.set(id, '测试中'); render(state);
  try { const ms = await window.flow.latency(id); latencies.set(id, `${ms} ms`); }
  catch (err) { latencies.set(id, '失败'); message(err.message); }
  render(await window.flow.state());
}
let editorCloseTimer = null, editorReturnTarget = null, editorReturnLineID = '';
let editorEpoch = 0, editorShareMode = null;
function editorFocusables() {
  return [...$('line-editor').querySelectorAll('button,input,select,textarea,[tabindex]')].filter(x => !x.disabled && x.getClientRects().length);
}
function setPasswordVisible(visible) {
  $('line-editor').elements.password.type = visible ? 'text' : 'password';
  const toggle = $('toggle-line-password');
  toggle.setAttribute('aria-pressed', String(visible));
  toggle.setAttribute('aria-label', visible ? '隐藏密码' : '显示密码');
  toggle.title = visible ? '隐藏密码' : '显示密码';
}
function closeEditor(saved = false) {
  const modal = $('line-modal');
  if (modal.hidden || editorCloseTimer !== null || (busy && !saved)) return;
  editorEpoch++; editorShareMode = null;
  setPasswordVisible(false);
  modal.classList.add('leaving');
  const duration = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 180;
  editorCloseTimer = setTimeout(() => {
    editorCloseTimer = null; modal.hidden = true; modal.classList.remove('leaving');
    $('line-transfer').hidden = true;
    $('line-editor').hidden = true; $('line-editor').reset(); $('line-editor').elements.port.setCustomValidity(''); editing = null; certificate = '';
    $('app-sidebar').inert = false; $('app-main').inert = false;
    document.body.classList.remove('editor-open');
    const replacement = editorReturnLineID ? document.querySelector(`[data-edit-line="${editorReturnLineID}"]`) : null;
    const target = editorReturnTarget?.isConnected && !editorReturnTarget.disabled ? editorReturnTarget : replacement || $('add-line');
    editorReturnTarget = null; editorReturnLineID = '';
    target.focus({ preventScroll: true });
  }, duration);
}
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && lineDrag) { finishLineDrag(); return; }
  if ($('line-modal').hidden) return;
  if (event.key === 'Escape') { event.preventDefault(); closeEditor(); return; }
  if (event.key !== 'Tab') return;
  const fields = editorFocusables(), first = fields[0], last = fields.at(-1), active = document.activeElement;
  if (!fields.length) { event.preventDefault(); $('line-editor').focus(); }
  else if (event.shiftKey && (active === first || !$('line-editor').contains(active))) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && (active === last || !$('line-editor').contains(active))) { event.preventDefault(); first.focus(); }
});
document.addEventListener('focusin', () => {
  if (!$('line-modal').hidden && !$('line-editor').contains(document.activeElement) && document.activeElement !== $('message-close')) {
    (editorFocusables()[0] || $('line-editor')).focus({ preventScroll: true });
  }
});
async function editLine(line, trigger = document.activeElement) {
  const epoch = ++editorEpoch;
  const id = line?.id || await window.flow.newID();
  if (epoch !== editorEpoch) return;
  editing = id; certificate = line?.certificate || '';
  clearTimeout(editorCloseTimer); editorCloseTimer = null;
  editorReturnTarget = trigger; editorReturnLineID = line?.id || '';
  const form = $('line-editor'); form.reset(); setPasswordVisible(false);
  editorShareMode = line ? 'copy' : null;
  $('line-transfer').textContent = line ? '复制' : '导入'; $('line-transfer').hidden = !line;
  for (const k of ['name','host','port','password','sni','trust','pin']) if (line && line[k] !== undefined) form.elements[k].value = line[k];
  normalizeServerPort();
  $('editor-title').textContent = line ? `编辑线路：${line.name}` : '添加线路'; $('cert-summary').textContent = certificate ? '已导入证书' : '未导入证书';
  form.hidden = false; trustFields(); form.scrollTop = 0;
  $('line-modal').classList.remove('leaving'); $('line-modal').hidden = false;
  document.body.classList.add('editor-open');
  form.elements.name.focus({ preventScroll: true });
  $('app-sidebar').inert = true; $('app-main').inert = true;
  if (!line) {
    Promise.resolve().then(() => window.flow.clipboardLineAvailable()).then(available => {
      if (epoch !== editorEpoch || $('line-modal').hidden || editorCloseTimer !== null) return;
      editorShareMode = available ? 'import' : null; $('line-transfer').hidden = !available;
    }).catch(() => {});
  }
}
function normalizeServerPort(value = $('line-editor').elements.port.value) {
  const input = $('line-editor').elements.port;
  const digits = String(value).replace(/[^0-9]/g, '').replace(/^0+(?=[0-9])/, '');
  const limited = digits.length > 5 || Number(digits) > 65535 ? '65535' : digits;
  if (input.value !== limited) input.value = limited;
  input.setCustomValidity(limited !== '' && Number(limited) < 1 ? '服务端口必须为 1～65535 的整数' : '');
}
function trustFields() { const f = $('line-editor'); $('certificate-fields').hidden = f.elements.trust.value !== 'certificate'; $('pin-fields').hidden = f.elements.trust.value !== 'pin'; }
function upstreamFields() {
  const enabled = $('settings-form').elements.upstreamEnabled.checked;
  $('upstream-fields').hidden = !enabled;
  for (const input of $('upstream-fields').querySelectorAll('input')) input.disabled = !enabled;
}
for (const nav of document.querySelectorAll('[data-tab]')) nav.onclick = () => {
  for (const x of document.querySelectorAll('[data-tab]')) x.classList.toggle('active', x === nav);
  for (const x of ['lines','rules','connections','settings','logs']) $('tab-' + x).hidden = x !== nav.dataset.tab;
  $('title').textContent = nav.textContent;
  connectionsPage.setActive(nav.dataset.tab === 'connections');
  if (state) render(state, true);
};
$('add-line').onclick = () => task(() => editLine(null, $('add-line')));
$('cancel-line').onclick = () => closeEditor();
$('toggle-line-password').onclick = () => {
  if (busy || $('line-modal').hidden || editorCloseTimer !== null) return;
  setPasswordVisible($('line-editor').elements.password.type === 'password');
};
$('line-editor').elements.port.oninput = () => normalizeServerPort();
$('line-editor').elements.port.onpaste = event => {
  if (!event.clipboardData) return;
  event.preventDefault();
  const input = $('line-editor').elements.port;
  const start = input.selectionStart ?? 0, end = input.selectionEnd ?? input.value.length;
  normalizeServerPort(input.value.slice(0, start) + event.clipboardData.getData('text') + input.value.slice(end));
};
$('line-editor').elements.trust.onchange = trustFields;
$('settings-form').elements.upstreamEnabled.onchange = upstreamFields;
$('import-cert').onclick = () => task(async () => { const result = await window.flow.importCertificate(); if (result) { certificate = result.pem; $('line-editor').elements.pin.value = result.pin; if (!$('line-editor').elements.sni.value && result.serverName) $('line-editor').elements.sni.value = result.serverName; $('cert-summary').textContent = result.subject; } });
function editorLine() {
  const f = $('line-editor').elements;
  return { id: editing, name:f.name.value.trim(), host:f.host.value.trim(), port:+f.port.value, password:f.password.value,
    sni:f.sni.value.trim(), trust:f.trust.value, certificate, pin:f.pin.value.trim() };
}
$('line-transfer').onclick = () => task(async () => {
  if ($('line-modal').hidden || editorCloseTimer !== null || !editorShareMode) return;
  const epoch = editorEpoch;
  if (editorShareMode === 'copy') {
    await window.flow.copyLine(editorLine());
    if (epoch === editorEpoch) message('线路已复制', true);
  } else {
    const line = await window.flow.importClipboardLine();
    if (epoch !== editorEpoch || $('line-modal').hidden) return;
    const f = $('line-editor').elements;
    for (const key of ['name','host','port','password','sni','trust','pin']) f[key].value = line[key] ?? '';
    certificate = line.certificate || ''; $('cert-summary').textContent = certificate ? '已导入证书' : '未导入证书';
    setPasswordVisible(false); normalizeServerPort(); trustFields();
    message('线路已导入，请保存线路', true);
  }
});
$('line-editor').onsubmit = event => { event.preventDefault(); task(async () => {
  if ($('line-modal').hidden || editorCloseTimer !== null) return;
  const line = editorLine();
  const lines = state.config.lines.slice(), index = lines.findIndex(item => item.id === editing);
  if (index < 0) lines.push(line); else lines[index] = line;
  render(await window.flow.save({ ...state.config, lines, selected:state.config.selected || editing }));
  closeEditor(true); message('线路已保存', true);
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
window.flow.onNotice(notice => message(notice.text, notice.success));
window.flow.onLog(line => {
  const output = $('log-output');
  const list = state ? [...state.logs] : output.textContent.split('\n').filter(Boolean);
  list.push(line);
  const recent = list.slice(-500);
  if (state) state.logs = recent;
  output.textContent = recent.join('\n');
});
window.flow.state().then(next => render(next, true)).catch(err => message(err.message));
