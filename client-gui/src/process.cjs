'use strict';
const { spawn } = require('node:child_process');
function run(command, args, input, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, LANG: 'C', LC_ALL: 'C' } });
    let stdout = '', stderr = '', settled = false;
    const done = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(value); };
    const timer = setTimeout(() => { child.kill(); done(new Error(`${command} 操作超时`)); }, timeout);
    child.on('error', error => done(new Error(`无法运行 ${command}：${error.code || '失败'}`)));
    child.stdout.on('data', b => { stdout += b.toString(); if (stdout.length > 1024 * 1024) { child.kill(); done(new Error('系统工具输出过大')); } });
    child.stderr.on('data', b => { stderr += b.toString(); });
    child.on('close', code => done(code === 0 ? null : new Error(`${command} 操作失败（${code}），请检查权限与桌面环境`), stdout.trim()));
    child.stdin.on('error', () => {}); child.stdin.end(input || '');
  });
}
module.exports = { run };
