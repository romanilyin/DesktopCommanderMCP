// Local-only, payload-free RPC boundary trace. The SDK's send resolution is
// stdout accepted/drained, not receipt by the tunnel or cloud.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import lockfile from 'proper-lockfile';

const PATCH = Symbol.for('desktop-commander-local.rpc-trace');
const METHODS = new Set([
  'initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/call', 'server/discover',
  'resources/list', 'resources/templates/list', 'resources/read', 'resources/subscribe',
  'resources/unsubscribe', 'prompts/list', 'prompts/get', 'completion/complete',
  'logging/setLevel', 'notifications/cancelled', 'notifications/progress',
  'notifications/message', 'notifications/tools/list_changed',
  'notifications/resources/list_changed', 'notifications/resources/updated',
  'notifications/prompts/list_changed', 'roots/list', 'sampling/createMessage',
  'elicitation/create',
]);
const methodOf = value => typeof value === 'string' && METHODS.has(value) ? value : 'other';
const has = (obj, key) => obj != null && Object.hasOwn(obj, key);
const validId = id => (typeof id === 'string' && id.length <= 256) ||
  (typeof id === 'number' && Number.isSafeInteger(id));
const idClass = id => id === null ? 1 : typeof id === 'string' ? 2 : typeof id === 'number' ? 3 : 4;
const rpcCode = value => Number.isInteger(value) &&
  ([-32700, -32600, -32601, -32602, -32603].includes(value) || (value >= -32099 && value <= -32000))
  ? value : 0;
const localCode = error => {
  try {
  switch (error?.code) {
    case 'EPIPE': return 1;
    case 'ECONNRESET': return 2;
    case 'ERR_STREAM_DESTROYED': return 3;
    case 'ERR_STREAM_WRITE_AFTER_END': return 4;
    default: return 0;
  }
  } catch { return 0; }
};
async function acquireTraceLock(directory) {
  let valid = true;
  const release = await lockfile.lock(directory, {realpath:false,stale:5000,update:1000,retries:0,onCompromised:()=>{valid=false;}});
  release.valid = () => valid;
  return release;
}
const ms = value => Math.max(0, Math.round(value * 1000) / 1000);

// All writers share four fixed files via an async, short-lived, interprocess
// directory lock. File work never runs in the MCP callback or stdout path.
// On contention/IO failure retain a bounded queue and retry later, never block RPC.
export function createTraceSink(directory, {
  maxBytes = 2 * 1024 * 1024, maxFiles = 4, maxQueue = 256,
  batchSize = 32, retryMs = 250, acquire = acquireTraceLock,
} = {}) {
  const queue = [];
  let dropped = 0, reported = 0, busy = false, timer = null, failures = 0, reportedFailures = 0, streak = 0, stopped = false;
  const file = n => path.join(directory, 'rpc-trace' + (n ? '.' + n : '') + '.jsonl');
  const schedule = (retry = false) => {
    if (stopped || busy || timer || (!queue.length && dropped === reported)) return;
    if (retry) {
      timer = setTimeout(() => { timer = null; void drain(); }, Math.min(5000, retryMs * 2 ** Math.min(5, streak)));
      timer.unref(); // A failed logger must not keep the server alive.
    } else {
      timer = setImmediate(() => { timer = null; void drain(); });
    }
  };
  async function rotate() {
    // All names are fixed; no payload-derived path. Rename only while holding lock.
    await fs.rm(file(maxFiles - 1), { force: true });
    for (let i = maxFiles - 2; i >= 0; --i) {
      try { await fs.rename(file(i), file(i + 1)); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  }
  async function drain() {
    if (stopped || busy) return;
    busy = true;
    let release, succeeded = false;
    try {
      await fs.mkdir(directory, { recursive: true });
      if (!(await fs.lstat(directory)).isDirectory()) throw new Error();
      release = await acquire(directory);
      let size = 0;
      try {
        const current = await fs.lstat(file(0));
        if (!current.isFile() || current.nlink !== 1) throw new Error();
        size = current.size;
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
      // Fixed diagnostic names only. Repair a crash-truncated final JSONL line
      // while holding the writer lock; never re-emit unknown partial contents.
      let repaired = 0;
      if (size > maxBytes) { repaired = size; await fs.truncate(file(0), 0); size = 0; }
      if (size) {
        const handle = await fs.open(file(0), 'r+');
        try {
          const bytes = Math.min(size, 1024), tail = Buffer.alloc(bytes);
          const read = await handle.read(tail, 0, bytes, size - bytes);
          if (read.bytesRead !== bytes) throw new Error();
          if (tail[bytes - 1] !== 10) {
            const last = tail.lastIndexOf(10);
            const retained = last < 0 ? 0 : size - bytes + last + 1;
            repaired += size - retained; await handle.truncate(retained); size = retained;
          }
        } finally { await handle.close(); }
      }
      const batch = queue.splice(0, batchSize);
      if (repaired) batch.unshift(JSON.stringify({utc:new Date().toISOString(),event:'sink_partial_tail',bytes:repaired})+'\n');
      if (failures !== reportedFailures) {
        batch.unshift(JSON.stringify({utc:new Date().toISOString(),event:'sink_recovery',count:failures-reportedFailures})+'\n');
        reportedFailures=failures;
      }
      if (dropped !== reported) {
        const count = dropped - reported;
        batch.unshift(JSON.stringify({ utc: new Date().toISOString(), event: 'sink_drop', count }) + '\n');
        reported = dropped;
      }
      for (let i = 0; i < batch.length; i++) {
        const line = batch[i], bytes = Buffer.byteLength(line);
        try {
          if (release.valid && !release.valid()) throw new Error();
          if (bytes > maxBytes) { dropped++; continue; }
          if (size + bytes > maxBytes) { await rotate(); size = 0; }
          await fs.appendFile(file(0), line, { encoding: 'utf8', mode: 0o600 });
          size += bytes;
        } catch (e) {
          // A partial write may have happened. Do not retry an uncertain line.
          dropped += batch.length - i;
          throw e;
        }
      }
      succeeded = true; streak = 0;
    } catch { failures++; streak++; }
    finally {
      if (release) { try { await release(); } catch { failures++; streak++; } }
      busy = false;
      schedule(!succeeded);
    }
  }
  return {
    write(record) {
      if(stopped)return;
      try {
        const line = JSON.stringify(record) + '\n';
        if (queue.length >= maxQueue || Buffer.byteLength(line) > Math.min(1024, maxBytes)) dropped++;
        else queue.push(line);
        schedule();
      } catch { dropped++; }
    },
    stop() { stopped = true; if (timer) { clearTimeout(timer); clearImmediate(timer); timer = null; } queue.length = 0; },
    stats: () => ({ queued: queue.length, dropped, reported, failures, busy }),
    // Tests and explicit offline callers only. No transport path awaits this.
    async settle(timeoutMs = 2000) {
      const deadline = performance.now() + timeoutMs;
      while ((queue.length || busy || dropped !== reported) && performance.now() < deadline) {
        schedule();
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      return !queue.length && !busy && dropped === reported;
    },
  };
}

export function patchRpcTransport(Transport, sink, {
  maxInFlight = 256, maxAgeMs = 15 * 60 * 1000, clock = () => performance.now(),
  run = randomBytes(8).toString('hex'), heartbeatMs = 0,
} = {}) {
  const proto = Transport.prototype;
  if (proto[PATCH]) return false;
  const states = new WeakMap();
  let next = 0;
  const startTime = clock();
  const processStartSeconds = Math.floor((Date.now() - process.uptime() * 1000) / 1000);
  const state = t => {
    if (!states.has(t)) states.set(t, { requests: new Map(), transport: ++next, drops: 0,
      callbacks: false, sends: 0, lastActive: clock(), timer: null, closed: false });
    return states.get(t);
  };
  function event(t, name, fields = {}) {
    try {
      const s = state(t);
      if (name !== 'transport_idle') s.lastActive = clock();
      sink.write({ utc: new Date().toISOString(), run, transport: s.transport,
        elapsedMs: ms(clock() - startTime), event: name, ...fields });
    } catch {} // No diagnostics exception may affect the SDK.
  }
  // Positive evidence only: missing correlations, outstanding work, EOF or
  // a stalled event loop must never look like an idle child to the watchdog.
  function startIdleTimer(t) {
    const s = state(t);
    if (!heartbeatMs || s.closed || s.timer) return;
    s.timer = setInterval(() => {
      try {
        const idleMs = Math.floor(clock() - s.lastActive);
        // A partial JSON line never reaches onmessage. Inspect lengths only.
        // A changed SDK buffer layout disables this optional recovery signal.
        const tail = t._readBuffer?._buffer;
        if (Buffer.isBuffer(tail) && tail.length === 0 && t._stdin?.readableLength === 0 &&
            t._stdout?.writableLength === 0 && !t._stdin.destroyed && !t._stdout.destroyed &&
            idleMs >= 120_000 && !s.drops && !s.requests.size && !s.sends && !s.closed)
          event(t, 'transport_idle', { processPid: process.pid, processStartSeconds, idleMs });
      } catch {}
    }, heartbeatMs);
    s.timer.unref();
  }
  function stopIdleTimer(t) {
    const s = state(t);
    s.closed = true;
    clearInterval(s.timer);
  }
  function incoming(t, msg) {
    const s = state(t), now = clock(), method = methodOf(msg?.method);
    if (!has(msg, 'method')) {
      event(t, 'stdin_message', { kind: 'response_or_other' });
      return;
    }
    const fields = { method };
    if (has(msg, 'id')) {
      for (const [k, item] of s.requests) {
        if (now - item.at > maxAgeMs) { s.requests.delete(k); s.drops++; }
      }
      if (!validId(msg.id)) { fields.idClass = idClass(msg.id); s.drops++; }
      else if (s.requests.has(msg.id)) {
        // Duplicate ID is ambiguous: intentionally discard old association.
        s.requests.get(msg.id).ambiguous = true; fields.duplicateId = true; s.drops++;
      } else if (s.requests.size >= maxInFlight) { fields.inFlightFull = true; s.drops++; }
      else {
        const entry = { seq: ++next, at: now, method };
        s.requests.set(msg.id, entry); fields.seq = entry.seq;
      }
    }
    event(t, 'stdin_message', { ...fields, inFlight: s.requests.size, droppedCorrelation: s.drops });
  }
  function outgoing(t, msg) {
    const s = state(t), fields = {};
    if (has(msg, 'id') && !has(msg, 'method')) {
      fields.kind = has(msg, 'error') ? 'rpc_error' : 'response';
      if (has(msg, 'error')) fields.rpcCode = rpcCode(msg.error?.code);
      if (msg?.result?.isError === true) fields.toolError = true;
      if (validId(msg.id)) {
        const entry = s.requests.get(msg.id);
        if (entry && !entry.ambiguous) {
          s.requests.delete(msg.id);
          fields.seq = entry.seq; fields.method = entry.method;
          fields.requestMs = ms(clock() - entry.at);
        } else fields.unmatched = true;
      } else fields.idClass = idClass(msg.id);
    } else {
      fields.kind = has(msg, 'id') ? 'server_request' : 'notification';
      // Outbound request lifetimes are not correlated by this observer.
      if (fields.kind === 'server_request') stopIdleTimer(t);
      fields.method = methodOf(msg?.method);
    }
    return fields;
  }
  function listenPromise(result, success, failure) {
    try {
      if (result && typeof result.then === 'function')
        result.then(value => { try { success(value); } catch {} },
          error => { try { failure(error); } catch {} });
      else success(result);
    } catch {} // Return original value/promise unchanged.
  }
  function wrapCallback(t, key, observer) {
    const original = t[key];
    t[key] = function (...args) {
      try { observer(...args); } catch {}
      if (typeof original === 'function') return Reflect.apply(original, this, args);
    };
  }
  const originalStart = proto.start;
  proto.start = function (...args) {
    const t = this;
    try {
      const s = state(t);
      if (!s.callbacks) {
        s.callbacks = true;
        wrapCallback(t, 'onmessage', msg => incoming(t, msg));
        wrapCallback(t, 'onerror', error => {
          stopIdleTimer(t);
          event(t, 'protocol_error', { localCode: localCode(error) });
        });
        wrapCallback(t, 'onclose', () => {
          stopIdleTimer(t);
          event(t, 'transport_close', { inFlight: s.requests.size, droppedCorrelation: s.drops });
          s.requests.clear();
        });
        // SDK close need not be triggered by EOF. Passive lifecycle only.
        t._stdin?.once?.('end', () => { stopIdleTimer(t); event(t, 'stdin_end', { inFlight: s.requests.size }); });
        t._stdin?.once?.('close', () => { stopIdleTimer(t); event(t, 'stdin_close', { inFlight: s.requests.size }); });
      }
      event(t, 'transport_start');
    } catch {}
    let result;
    try { result = Reflect.apply(originalStart, t, args); }
    catch (e) { event(t, 'transport_start_reject', { localCode: localCode(e) }); throw e; }
    listenPromise(result, () => { event(t, 'transport_started'); startIdleTimer(t); },
      e => event(t, 'transport_start_reject', { localCode: localCode(e) }));
    return result;
  };
  const originalSend = proto.send;
  proto.send = function (...args) {
    const t = this;
    let fields = {}, at = 0;
    try { state(t).sends++; fields = outgoing(t, args[0]); at = clock(); event(t, 'stdout_send_begin', fields); } catch {}
    let result;
    try { result = Reflect.apply(originalSend, t, args); }
    catch (e) { event(t, 'stdout_send_reject', { ...fields, localCode: localCode(e) }); throw e; }
    listenPromise(result, () => {
      state(t).sends--;
      event(t, 'stdout_handoff', { ...fields, sendMs: ms(clock() - at) });
    },
      e => event(t, 'stdout_send_reject', { ...fields, sendMs: ms(clock() - at), localCode: localCode(e) }));
    return result;
  };
  Object.defineProperty(proto, PATCH, { value: true });
  return true;
}

export async function installRpcTrace(directory, environment = process.env) {
  // Default only for our local entry point; direct dist/npm server unchanged.
  if (/^(0|false|off)$/i.test(environment.SGG_LOCAL_RPC_TRACE ?? '')) return null;
  try {
    const sink = createTraceSink(directory), run = randomBytes(8).toString('hex'), at = performance.now();
    const allowed = new Set(['local_launch','sdk_trace_installed','sdk_trace_refused','windows_async_stdout','server_import_begin','server_import_complete','server_import_reject']);
    const mark = event => { try { if (allowed.has(event)) sink.write({ utc:new Date().toISOString(), run, elapsedMs:ms(performance.now()-at), event }); } catch {} };
    mark('local_launch');
    try {
      const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
      mark(patchRpcTransport(StdioServerTransport, sink, {run, heartbeatMs: 10_000})?'sdk_trace_installed':'sdk_trace_refused');
    } catch { mark('sdk_trace_refused'); }
    return mark;
  } catch { return null; }
}
