'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { RotatingLog, MAX_LOG_BYTES } = require('../src/logger.cjs');

function fixture(t, initial = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hmflow-logs-'));
  const writers = [];
  t.after(async () => { await Promise.all(writers.map(writer => writer.close())); fs.rmSync(directory, { recursive: true, force: true }); });
  for (const [name, data] of Object.entries(initial)) fs.writeFileSync(path.join(directory, name), data);
  return { directory, read: name => fs.readFileSync(path.join(directory, name), 'utf8'),
    writer(maxBytes = 64) { const writer = new RotatingLog(directory, { maxBytes }); writers.push(writer); return writer; } };
}
function assertFiles(directory, maxBytes) {
  const names = fs.readdirSync(directory).sort();
  assert.deepEqual(names, names.includes('client.log.1') ? ['client.log', 'client.log.1'] : ['client.log']);
  for (const name of names) {
    const data = fs.readFileSync(path.join(directory, name));
    assert.ok(data.length <= maxBytes);
    assert.doesNotThrow(() => new TextDecoder('utf-8', { fatal: true }).decode(data));
  }
}

test('写满后立即轮换，创建空的 client.log 并继续写入', async t => {
  const f = fixture(t), writer = f.writer();
  await writer.write('a'.repeat(63));
  assert.equal(f.read('client.log.1'), 'a'.repeat(63) + '\n');
  assert.equal(f.read('client.log'), '');
  await writer.write('新日志🙂');
  assert.equal(f.read('client.log'), '新日志🙂\n');
  assertFiles(f.directory, 64);
});

test('下一条记录将超限时先轮换，并替换旧备份', async t => {
  const f = fixture(t, { 'client.log.1': 'old backup\n' }), writer = f.writer();
  await writer.write('a'.repeat(39)); await writer.write('b'.repeat(29));
  assert.equal(f.read('client.log.1'), 'a'.repeat(39) + '\n');
  assert.equal(f.read('client.log'), 'b'.repeat(29) + '\n');
  assertFiles(f.directory, 64);
});

test('并发调用按提交顺序轮换，只留下最近两个文件', async t => {
  const f = fixture(t), writer = f.writer();
  const lines = Array.from({ length: 11 }, (_, i) => `${String(i).padStart(2, '0')}:${'x'.repeat(28)}`);
  await Promise.all(lines.map(line => writer.write(line)));
  assert.equal(f.read('client.log.1'), lines.slice(8, 10).join('\n') + '\n');
  assert.equal(f.read('client.log'), lines[10] + '\n');
  assertFiles(f.directory, 64);
});

test('按 UTF-8 字节计数，中文和表情不会因轮换而截断', async t => {
  const f = fixture(t), writer = f.writer();
  await writer.write('中'.repeat(10)); await writer.write('🙂'.repeat(8));
  assert.equal(fs.statSync(path.join(f.directory, 'client.log.1')).size, 64);
  assert.equal(f.read('client.log.1'), '中'.repeat(10) + '\n' + '🙂'.repeat(8) + '\n');
  await writer.write('继续'); assertFiles(f.directory, 64);
});

test('重启后复用已有日志和备份，不提前删除历史内容', async t => {
  const f = fixture(t, { 'client.log': 'before\n', 'client.log.1': 'older\n' });
  const first = f.writer(128); await first.write('first'); await first.close();
  const second = f.writer(128); await second.write('second');
  assert.equal(f.read('client.log'), 'before\nfirst\nsecond\n');
  assert.equal(f.read('client.log.1'), 'older\n'); assertFiles(f.directory, 128);
});

test('启动时限制历史超大日志，保留末尾完整的 UTF-8 行', async t => {
  const f = fixture(t, { 'client.log': '旧日志\n'.repeat(50) + '最新\n', 'client.log.1': '旧备份\n'.repeat(50) + '末尾\n' });
  await f.writer().flush();
  assert.ok(f.read('client.log').endsWith('最新\n')); assert.ok(f.read('client.log.1').endsWith('末尾\n'));
  assertFiles(f.directory, 64);
});

test('异常长的单条记录也不会突破单文件容量', async t => {
  const f = fixture(t), writer = f.writer(); await writer.write('中文🙂'.repeat(50));
  const content = fs.readdirSync(f.directory).map(name => f.read(name)).join('');
  assert.match(content, /日志已截断/); assertFiles(f.directory, 64);
});

test('关闭前排空待写队列，关闭后拒绝新记录', async t => {
  const f = fixture(t), writer = f.writer(4096);
  const lines = Array.from({ length: 50 }, (_, i) => `record ${i}`);
  const pending = lines.map(line => writer.write(line)); await writer.close(); await Promise.all(pending);
  assert.equal(f.read('client.log'), lines.join('\n') + '\n'); await assert.rejects(writer.write('too late'), /已关闭/);
});

test('一次文件错误不会阻塞后续日志，也不会递归删除目录', async t => {
  const f = fixture(t); fs.mkdirSync(path.join(f.directory, 'client.log.1')); const writer = f.writer();
  await assert.rejects(writer.write('failed'), /普通文件/);
  assert.equal(fs.statSync(path.join(f.directory, 'client.log.1')).isDirectory(), true);
  fs.rmdirSync(path.join(f.directory, 'client.log.1')); await writer.write('recovered');
  assert.equal(f.read('client.log'), 'recovered\n');
});

test('默认 25MB 上限包含换行，实际阈值正确', async t => {
  assert.equal(MAX_LOG_BYTES, 25 * 1024 * 1024);
  const f = fixture(t), file = path.join(f.directory, 'client.log'); const fd = fs.openSync(file, 'w');
  fs.ftruncateSync(fd, MAX_LOG_BYTES - 4); fs.closeSync(fd); await f.writer(MAX_LOG_BYTES).write('end');
  assert.equal(fs.statSync(path.join(f.directory, 'client.log.1')).size, MAX_LOG_BYTES);
  assert.equal(fs.statSync(file).size, 0);
  assert.deepEqual(fs.readdirSync(f.directory).sort(), ['client.log', 'client.log.1']);
});
