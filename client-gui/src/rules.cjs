'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { cidr, RULE_SOURCES } = require('./model.cjs');
const { atomicJSON } = require('./store.cjs');
function validateRules(name, input) {
  if (typeof input !== 'string' || Buffer.byteLength(input) > 16 * 1024 * 1024 || !input.trim()) throw new Error('规则内容为空或超过 16 MiB');
  const entries = input.split(/\r?\n/).map(x => x.trim()).filter(x => x && !x.startsWith('#') && !x.startsWith('//'));
  if (!entries.length) throw new Error('规则没有有效条目');
  if (name === 'cn-ip') for (const entry of entries) cidr(entry);
  else for (const entry of entries) if (entry.length > 300 || !/^(?:\+\.|\*\.)?[a-zA-Z0-9_.*-]+\.?$/.test(entry)) throw new Error('域名规则格式不正确');
  return input.endsWith('\n') ? input : input + '\n';
}
class Rules {
  constructor(directory, snapshot, download) { Object.assign(this, { directory, snapshot, download }); this.busy = false; }
  init() {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    for (const name of Object.keys(RULE_SOURCES)) {
      const file = path.join(this.directory, `${name}.list`);
      if (!fs.existsSync(file)) fs.writeFileSync(file, validateRules(name, fs.readFileSync(path.join(this.snapshot, `${name}.list`), 'utf8')), { mode: 0o600 });
      else validateRules(name, fs.readFileSync(file, 'utf8'));
    }
  }
  status() { try { return JSON.parse(fs.readFileSync(path.join(this.directory, 'status.json'), 'utf8')); } catch { return {}; } }
  async update(reload) {
    if (this.busy) throw new Error('规则正在更新');
    this.busy = true; const previous = {}; const next = {};
    try {
      // 两个集合全部获取、校验成功后再进入提交阶段。
      for (const [name, url] of Object.entries(RULE_SOURCES)) { next[name] = validateRules(name, await this.download(url)); previous[name] = fs.readFileSync(path.join(this.directory, `${name}.list`)); }
      try {
        for (const [name, text] of Object.entries(next)) { const file = path.join(this.directory, `${name}.list`); fs.writeFileSync(file + '.tmp', text, { mode: 0o600 }); fs.renameSync(file + '.tmp', file); }
        await reload();
      } catch (err) {
        for (const [name, text] of Object.entries(previous)) fs.writeFileSync(path.join(this.directory, `${name}.list`), text, { mode: 0o600 });
        try { await reload(); } catch {}
        throw err;
      }
      atomicJSON(path.join(this.directory, 'status.json'), { updatedAt: new Date().toISOString(), error: '' });
    } catch (err) {
      atomicJSON(path.join(this.directory, 'status.json'), { ...this.status(), error: err.message }); throw err;
    } finally { this.busy = false; }
    return this.status();
  }
}
module.exports = { Rules, validateRules };
