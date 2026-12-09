'use strict';
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HMFlowConnections = api;
})(typeof window === 'undefined' ? globalThis : window, () => {
  const ROW_HEIGHT = 28, RETAIN_MS = 3000;
  function formatBytes(bytes) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    let value = Math.max(0, bytes), unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return `${unit ? Number(value.toFixed(2)) : Math.floor(value)} ${units[unit]}`;
  }
  function formatDuration(milliseconds) {
    const seconds = Math.max(0, Math.floor(milliseconds / 1000));
    const pad = value => String(value).padStart(2, '0');
    if (seconds < 60) return `${seconds}秒`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}分${pad(seconds % 60)}秒`;
    return `${Math.floor(seconds / 3600)}小时${pad(Math.floor(seconds / 60) % 60)}分${pad(seconds % 60)}秒`;
  }
  class ConnectionHistory {
    constructor() { this.rows = []; this.byID = new Map(); this.generation = null; this.activeCount = 0; this.expires = Infinity; }
    disconnect(now) {
      for (const row of this.rows) if (row.closedAt === null) row.closedAt = now;
      this.activeCount = 0; this.expires = Math.min(this.expires, now + RETAIN_MS);
    }
    prune(now) {
      this.expires = Infinity;
      this.rows = this.rows.filter(row => {
        if (row.closedAt === null) return true;
        if (now - row.closedAt < RETAIN_MS) { this.expires = Math.min(this.expires, row.closedAt + RETAIN_MS); return true; }
        this.byID.delete(row.key); return false;
      });
    }
    apply(snapshot, now) {
      if (this.generation !== snapshot.generation) this.disconnect(now);
      this.generation = snapshot.generation;
      const seen = new Set(), additions = [];
      for (const item of snapshot.connections) {
        const key = `${snapshot.generation}|${item.id}`; seen.add(key);
        const row = this.byID.get(key);
        if (row) Object.assign(row, item, { closedAt: null });
        else additions.push({ ...item, key, closedAt: null });
      }
      additions.sort((a, b) => a.started - b.started || a.id.localeCompare(b.id));
      for (const row of additions) { this.rows.push(row); this.byID.set(row.key, row); }
      for (const row of this.rows) if (!seen.has(row.key) && row.closedAt === null) row.closedAt = now;
      this.activeCount = snapshot.connections.length;
      this.prune(now);
    }
  }
  class ConnectionsPage {
    constructor({ document, api, now = Date.now, schedule = (fn, ms) => setTimeout(fn, ms), cancel = id => clearTimeout(id) }) {
      Object.assign(this, { document, api, now, schedule, cancel });
      this.history = new ConnectionHistory(); this.active = false; this.visible = false; this.running = false;
      this.epoch = 0; this.timer = null; this.expiry = null; this.error = false; this.loading = false; this.cells = new Map();
      this.scroll = document.getElementById('connections-scroll');
      this.body = document.getElementById('connections-rows');
      this.status = document.getElementById('connections-status');
      this.empty = document.getElementById('connections-empty');
      this.table = document.getElementById('connections-table');
      this.header = document.getElementById('connections-header');
      this.scroll.onscroll = () => this.draw();
      document.addEventListener('visibilitychange', () => this.sync());
      document.defaultView?.addEventListener('resize', () => this.draw());
    }
    setActive(value) { this.active = value; this.sync(); }
    setRunning(value) {
      if (this.running === value) return;
      this.running = value; this.error = false;
      if (!value) this.history.disconnect(this.now());
      this.sync(true);
    }
    sync(restart = false) {
      const visible = this.active && this.document.visibilityState !== 'hidden';
      if (!visible) {
        if (this.visible) { this.epoch++; this.cancel(this.timer); this.cancel(this.expiry); }
        this.visible = false; return;
      }
      if (!this.visible || restart) {
        this.visible = true; this.epoch++; this.cancel(this.timer); this.cancel(this.expiry);
        this.loading = this.running; this.prune(); this.draw();
        if (this.running) void this.poll(this.epoch);
      } else this.draw();
    }
    anchor(change) {
      const index = Math.floor((this.scroll.scrollTop || 0) / ROW_HEIGHT), key = this.history.rows[index]?.key;
      const offset = (this.scroll.scrollTop || 0) % ROW_HEIGHT;
      change();
      if (key) { const next = this.history.rows.findIndex(row => row.key === key); if (next >= 0) this.scroll.scrollTop = next * ROW_HEIGHT + offset; }
    }
    prune() { this.anchor(() => this.history.prune(this.now())); }
    async poll(epoch) {
      this.loading = true;
      try {
        const snapshot = await this.api.connections();
        if (epoch !== this.epoch || !this.visible) return;
        this.error = false; this.loading = false;
        this.anchor(() => this.history.apply(snapshot, this.now()));
        if (!snapshot.running) { this.running = false; this.sync(true); return; }
      } catch {
        if (epoch !== this.epoch || !this.visible) return;
        this.error = true; this.loading = false;
      } finally {
        if (epoch === this.epoch && this.visible) {
          this.draw();
          if (this.running) this.timer = this.schedule(() => { void this.poll(epoch); }, 1000);
        }
      }
    }
    draw() {
      if (!this.visible) return;
      const now = this.now(), rows = this.history.rows;
      this.status.textContent = this.error ? '读取连接失败，保留上次结果' : this.loading && !rows.length ? '正在读取连接…' : `活动 ${this.history.activeCount} · 已断开 ${rows.length - this.history.activeCount}`;
      this.empty.hidden = rows.length !== 0;
      this.header.style.paddingRight = `${Math.max(0, (this.scroll.offsetWidth || 0) - (this.scroll.clientWidth || 0))}px`;
      this.body.style.height = `${rows.length * ROW_HEIGHT}px`;
      this.table.setAttribute('aria-rowcount', String(rows.length + 1));
      const height = this.scroll.clientHeight || 300;
      const top = Math.min(this.scroll.scrollTop || 0, Math.max(0, rows.length * ROW_HEIGHT - height));
      if (top !== (this.scroll.scrollTop || 0)) this.scroll.scrollTop = top;
      const first = Math.max(0, Math.floor(top / ROW_HEIGHT) - 6), last = Math.min(rows.length, Math.ceil((top + height) / ROW_HEIGHT) + 6);
      const nodes = [], keep = new Set();
      for (let index = first; index < last; index++) {
        const row = rows[index]; keep.add(row.key);
        let entry = this.cells.get(row.key);
        if (!entry) {
          const node = this.document.createElement('div'); node.setAttribute('role', 'row');
          const cells = Array.from({ length: 4 }, () => { const cell = this.document.createElement('span'); cell.setAttribute('role', 'cell'); node.append(cell); return cell; });
          entry = { node, cells }; this.cells.set(row.key, entry);
        }
        const { node, cells } = entry;
        node.className = 'connection-row' + (row.closedAt !== null ? ' disconnected' : '');
        node.style.transform = `translateY(${index * ROW_HEIGHT}px)`;
        node.setAttribute('aria-rowindex', String(index + 2));
        const values = [row.target, formatDuration((row.closedAt ?? now) - row.started), formatBytes(row.upload), formatBytes(row.download)];
        for (let i = 0; i < 4; i++) { cells[i].textContent = values[i]; cells[i].title = values[i]; }
        nodes.push(node);
      }
      for (const key of this.cells.keys()) if (!keep.has(key)) this.cells.delete(key);
      this.body.replaceChildren(...nodes);
      this.cancel(this.expiry);
      const expires = this.history.expires;
      if (expires !== Infinity) this.expiry = this.schedule(() => { this.prune(); this.draw(); }, Math.max(0, expires - now));
    }
  }
  return { ConnectionHistory, ConnectionsPage, formatBytes, formatDuration, ROW_HEIGHT };
});
