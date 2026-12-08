'use strict';
// 每个线路代次只保留一个检查/计时任务，取消后丢弃全部迟到结果。
class LineRetry {
  constructor({ check, exhausted, report = () => {}, fault = () => {}, schedule = setTimeout, unschedule = clearTimeout }) {
    Object.assign(this, { check, exhausted, report, fault, schedule, unschedule });
    this.active = null;
  }
  cancel() {
    const old = this.active; this.active = null;
    if (old) { this.unschedule(old.timer); old.controller?.abort(); }
  }
  watch(id) {
    this.cancel();
    if (!id) return;
    const current = this.active = { id, attempts: 0, pending: false };
    void this.probe(current);
  }
  failure(id) {
    const current = this.active;
    if (current?.id === id && !current.pending && !current.attempts) {
      this.unschedule(current.timer); void this.probe(current);
    }
  }
  arm(current, ms) {
    const timer = this.schedule(() => {
      if (current.timer === timer) void this.probe(current);
    }, ms);
    current.timer = timer; timer?.unref?.();
  }
  async probe(current) {
    if (this.active !== current || current.pending) return;
    current.timer = null; current.pending = true; current.controller = new AbortController();
    try {
      const ok = await this.check(current.id, current.controller.signal);
      if (this.active !== current) return;
      if (ok) {
        if (current.attempts) this.report(`线路已恢复连接（第 ${current.attempts} 次重试）`, true);
        current.attempts = 0;
        this.arm(current, 30000); return;
      }
      if (current.attempts === 3) {
        const stopped = await this.exhausted(current.id, () => this.active === current);
        if (stopped) this.report('线路重试 3 次仍失败，已停止核心');
        if (this.active === current) this.cancel();
        return;
      }
      const attempt = ++current.attempts;
      this.report(`线路连接失败，5 秒后进行第 ${attempt}/3 次重试`);
      this.arm(current, 5000);
    } catch (err) {
      if (this.active === current) { this.cancel(); this.fault(err); }
    } finally { current.pending = false; }
  }
}
module.exports = { LineRetry };
