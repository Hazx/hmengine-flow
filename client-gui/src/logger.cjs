'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_LOG_BYTES = 25 * 1024 * 1024;
const TRUNCATED = Buffer.from('…[日志已截断]\n');

class RotatingLog {
  constructor(directory, { maxBytes = MAX_LOG_BYTES } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 64) throw new Error('日志容量上限无效');
    this.directory = directory;
    this.file = path.join(directory, 'client.log');
    this.backup = this.file + '.1';
    this.maxBytes = maxBytes;
    this.size = 0;
    this.ready = false;
    this.closed = false;
    this.queue = Promise.resolve();
    this.enqueue(() => this.prepare()).catch(() => {});
  }
  enqueue(task) {
    const pending = this.queue.then(task);
    // 一次 I/O 失败不阻塞后续写入；下次重新读取磁盘状态。
    this.queue = pending.catch(() => { this.ready = false; });
    return pending;
  }
  async stat(file) {
    try {
      const info = await fs.lstat(file);
      if (!info.isFile()) throw new Error('日志路径不是普通文件');
      return info;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  async boundExisting(file) {
    const info = await this.stat(file);
    if (!info || info.size <= this.maxBytes) return;
    // 仅迁移已有超大文件时整理末尾完整行；日常轮换不搬移内容。
    const handle = await fs.open(file, 'r');
    let tail;
    try {
      const buffer = Buffer.allocUnsafe(this.maxBytes);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, info.size - this.maxBytes + offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      tail = buffer.subarray(0, offset);
      const first = tail.indexOf(10), last = tail.lastIndexOf(10);
      tail = first >= 0 ? tail.subarray(first + 1, last + 1) : Buffer.alloc(0);
    } finally { await handle.close(); }
    await fs.writeFile(file, tail, { mode: 0o600 });
  }
  async prepare() {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.boundExisting(this.backup);
    await this.boundExisting(this.file);
    await fs.writeFile(this.file, '', { flag: 'a', mode: 0o600 });
    this.size = (await this.stat(this.file)).size;
    if (this.size >= this.maxBytes) await this.rotate();
    this.ready = true;
  }
  async rotate() {
    await fs.rm(this.backup, { force: true });
    await fs.rename(this.file, this.backup);
    await fs.writeFile(this.file, '', { flag: 'wx', mode: 0o600 });
    this.size = 0;
  }
  write(entry) {
    if (this.closed) return Promise.reject(new Error('日志写入已关闭'));
    let data = Buffer.from(String(entry) + '\n');
    if (data.length > this.maxBytes) {
      let end = this.maxBytes - TRUNCATED.length;
      while (end > 0 && (data[end] & 0xc0) === 0x80) end--;
      data = Buffer.concat([data.subarray(0, end), TRUNCATED]);
    }
    return this.enqueue(async () => {
      if (!this.ready) await this.prepare();
      if (this.size + data.length > this.maxBytes) await this.rotate();
      await fs.appendFile(this.file, data, { mode: 0o600 });
      this.size += data.length;
      if (this.size >= this.maxBytes) await this.rotate();
    });
  }
  clear() {
    if (this.closed) return Promise.reject(new Error('日志写入已关闭'));
    return this.enqueue(async () => {
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
      // 先验证两个固定路径，禁止递归删除或清空符号链接指向的文件。
      await this.stat(this.file);
      await this.stat(this.backup);
      await fs.rm(this.backup, { force: true });
      await fs.writeFile(this.file, '', { mode: 0o600 });
      this.size = 0;
      this.ready = true;
    });
  }
  flush() { return this.queue; }
  close() { this.closed = true; return this.flush(); }
}

module.exports = { RotatingLog, MAX_LOG_BYTES };
