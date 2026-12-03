'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { defaults, validate } = require('./model.cjs');
function atomicJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 }); fs.renameSync(temp, file); }
  finally { try { fs.unlinkSync(temp); } catch {} }
}
function portableRoot(executable, platform) {
  if (platform !== 'darwin') return path.dirname(executable);
  const marker = `${path.sep}Contents${path.sep}MacOS${path.sep}`;
  const offset = executable.lastIndexOf(marker);
  if (offset < 0) throw new Error('macOS 程序必须从 .app 启动');
  return path.dirname(executable.slice(0, offset));
}
class Store {
  constructor(directory) {
    this.directory = directory;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const probe = path.join(directory, `.write-${process.pid}`);
    try { fs.writeFileSync(probe, '', { mode: 0o600 }); fs.unlinkSync(probe); }
    catch { throw new Error('程序目录不可写，请将整个程序目录移动到可写位置后启动。'); }
    this.file = path.join(directory, 'config.json');
    this.config = fs.existsSync(this.file) ? validate(JSON.parse(fs.readFileSync(this.file, 'utf8'))) : defaults();
  }
  save(value) { const next = validate(value); atomicJSON(this.file, next); this.config = next; return next; }
}
module.exports = { Store, portableRoot, atomicJSON };
