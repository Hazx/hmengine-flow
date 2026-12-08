'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { LineRetry } = require('../src/retry.cjs');
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function fixture(results = []) {
  const timers = [], calls = [], reports = [], faults = [], stopped = [];
  const retry = new LineRetry({
    check: async (id, signal) => { calls.push({id, signal}); const value = results.shift(); return typeof value === 'function' ? value(signal) : value; },
    report: (...args) => reports.push(args), fault: err => faults.push(err),
    exhausted: async (id, current) => { if (current()) { stopped.push(id); return true; } },
    schedule: (fn, ms) => { const timer = {fn, ms}; timers.push(timer); return timer; },
    unschedule: timer => { if (timer) timer.cancelled = true; }
  });
  return { retry, calls, reports, faults, stopped, timers,
    async next() { let timer; do { timer = timers.shift(); } while (timer?.cancelled); assert.ok(timer); assert.equal(timer.ms,5000); timer.fn(); await flush(); }
  };
}
test('首次失败后恰好重试三次，每次失败结束后等待5秒，随后仅停止一次', async () => {
  const h=fixture([false,false,false,false]); h.retry.watch('line'); await flush();
  assert.equal(h.calls.length,1); assert.equal(h.stopped.length,0);
  for(let i=0;i<3;i++) { h.retry.failure('line'); assert.equal(h.calls.length,i+1); await h.next(); }
  assert.equal(h.calls.length,4); assert.deepEqual(h.stopped,['line']); assert.equal(h.timers.length,0);
  assert.match(h.reports.at(-1)[0],/已停止核心/); h.retry.failure('line'); await flush(); assert.equal(h.calls.length,4);
});
test('成功清零计数，之后的独立故障重新拥有三次重试', async () => {
  const h=fixture([false,true,false,false,false,false]);h.retry.watch('line');await flush();await h.next();
  assert.equal(h.retry.active.attempts,0);assert.equal(h.reports.at(-1)[1],true);
  h.retry.failure('other');await flush();assert.equal(h.calls.length,2);
  h.retry.failure('line');await flush();for(let i=0;i<3;i++)await h.next();assert.deepEqual(h.stopped,['line']);
});
test('检查未结束时不开始计时，多个业务失败不会并行重试', async () => {
  let finish; const h=fixture([()=>new Promise(resolve=>{finish=resolve;})]);h.retry.watch('line');
  h.retry.failure('line');h.retry.failure('line');assert.equal(h.calls.length,1);assert.equal(h.timers.length,0);
  finish(false);await flush();assert.equal(h.timers.length,1);h.retry.cancel();
});
test('取消或切线路中断在途检查，迟到失败不计数、不停新线路', async () => {
  let finish;const h=fixture([()=>new Promise(resolve=>{finish=resolve;}),true]);h.retry.watch('old');const old=h.calls[0];
  h.retry.watch('new');assert.equal(old.signal.aborted,true);finish(false);await flush();
  assert.equal(h.retry.active.id,'new');assert.equal(h.timers.filter(x=>!x.cancelled).length,1);assert.equal(h.stopped.length,0);
  h.retry.cancel();assert.equal(h.retry.active,null);
});
test('等待期间手动取消使已排队的旧计时回调失效', async()=>{
  const h=fixture([false]);h.retry.watch('line');await flush();const timer=h.timers[0];h.retry.cancel();
  assert.equal(timer.cancelled,true);timer.fn();await flush();assert.equal(h.calls.length,1);assert.equal(h.stopped.length,0);
});
test('核心管理接口故障单独报告，不当作远端线路失败反复停核', async()=>{
  const h=fixture([()=>{throw new Error('bad IPC');}]);h.retry.watch('line');await flush();
  assert.equal(h.faults[0].message,'bad IPC');assert.equal(h.retry.active,null);assert.equal(h.stopped.length,0);assert.equal(h.timers.length,0);
});
test('最终停核排队期间取消使守卫失效，不显示过期停核提示',async()=>{
  const h=fixture([false,false,false,false]);let finish,current;
  h.retry.exhausted=async(_id,guard)=>{current=guard;return new Promise(resolve=>{finish=resolve;});};
  h.retry.watch('old');await flush();await h.next();await h.next();await h.next();assert.equal(current(),true);
  h.retry.cancel();assert.equal(current(),false);finish(false);await flush();assert.ok(!h.reports.some(x=>x[0].includes('已停止核心')));
});


test('正常运行每30秒检测一次，静默断线也进入5秒重试且不访问目标网站',async()=>{
  const h=fixture([true,false,true]);h.retry.watch('line');await flush();const poll=h.timers.shift();assert.equal(poll.ms,30000);
  poll.fn();await flush();assert.equal(h.timers[0].ms,5000);await h.next();assert.equal(h.retry.active.attempts,0);h.retry.cancel();
});


test('业务失败抢先取消已到期轮询，迟到的旧回调不能重复检查',async()=>{
  const h=fixture([true,true]);h.retry.watch('line');await flush();const old=h.timers.shift();
  h.retry.failure('line');await flush();old.fn();await flush();assert.equal(h.calls.length,2);h.retry.cancel();
});
