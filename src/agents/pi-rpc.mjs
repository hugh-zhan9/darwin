import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

// Pi uses JSONL on stdio; Codex's websocket transport cannot be reused here.
export class PiRpc {
  constructor(bin, args, { cwd, env, timeoutMs = 15000, event = () => {}, ipc = () => {}, exited = () => {} }) {
    this.timeoutMs = timeoutMs; this.pending = new Map(); this.closed = false;
    this.child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
    this.done = new Promise(resolve => { this.resolveDone = resolve; });
    let buffer = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > 48 * 1024 * 1024) return this.fail();
      let end;
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        let value;
        try {
          value = JSON.parse(line);
          if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.type !== 'string') throw new Error('invalid record');
          if (value.type === 'response') this.response(value);
          else event(value);
        } catch { this.fail(); return; }
      }
    });
    this.child.stderr.on('data', () => {}); // Drain; raw diagnostics may contain credentials.
    this.child.stdin.on('error', () => this.fail());
    this.child.on('message', value => {
      try {
        if (value?.type === 'god_response') this.response(value);
        else ipc(value);
      } catch { this.fail(); }
    });
    const finish = () => { if (this.closed) return; this.closed = true; this.rejectPending(); this.resolveDone(); exited(); };
    this.child.on('error', () => { if (!this.child.pid) finish(); else this.rejectPending(); });
    this.child.on('close', finish);
  }
  rejectPending() {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer); request.reject(new Error('pi 进程已退出或连接失败；执行结果请查询原会话。'));
    }
    this.pending.clear();
  }
  fail() { this.rejectPending(); this.child.kill('SIGKILL'); }
  response(value) {
    if (typeof value.success !== 'boolean') throw new Error('invalid response');
    const request = this.pending.get(value.id);
    if (!request) return;
    this.pending.delete(value.id); clearTimeout(request.timer);
    if (value.success) request.resolve(value.data);
    else request.reject(Object.assign(new Error(`pi ${request.type} 被拒绝；任务可能已结束，请 /status 查询。`), { rejected: true }));
  }
  request(type, fields = {}, control = false) {
    if (this.closed) return Promise.reject(new Error('pi 进程已关闭。'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(`pi ${type} 结果未确认；不要重发，请 /status 查询或 /stop。`), { uncertain: true }));
      }, this.timeoutMs);
      this.pending.set(id, { type, resolve, reject, timer });
      const command = { ...fields, type, id };
      if (control) this.send(command);
      else this.child.stdin.write(JSON.stringify(command) + '\n', error => { if (error) this.fail(); });
    });
  }
  control(type, fields) { return this.request(type, fields, true); }
  send(value) { if (this.child.connected) this.child.send(value, () => {}); }
  async close() {
    if (this.closed) return;
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill('SIGKILL'), this.timeoutMs);
    try { await this.done; } finally { clearTimeout(timer); }
  }
}
