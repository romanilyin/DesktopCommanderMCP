import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { patchRpcTransport, createTraceSink } from '../rpc-trace.mjs';

const records = () => {
  const events = [];
  return { events, sink: { write: v => events.push(v) } };
};
const sdkRecords=records();
const req = (id, method = 'tools/call') => ({ jsonrpc: '2.0', id, method,
  params: { arguments: { path: 'PRIVATE_PATH_X', key: 'PRIVATE_KEY_X' } } });
const response = id => ({ jsonrpc: '2.0', id, result: { content: [{ text: 'PRIVATE_RESULT_X' }] } });

test('preserves receiver, original return/promise, exceptions and correlates safe metadata', async () => {
  const {events, sink} = records();
  let resolveSend;
  const promise = new Promise(resolve => { resolveSend = resolve; });
  const start = Promise.resolve('start-value');
  const error = Object.assign(new Error('PRIVATE_ERROR_X'), {code:'EPIPE'});
  class Fake {
    start(...args) { assert.equal(this, t); assert.deepEqual(args, [42]); return start; }
    send(msg) { assert.equal(this, t); if (msg.throw) throw error; return promise; }
  }
  assert(patchRpcTransport(Fake, sink, {run:'test'}));
  assert.equal(patchRpcTransport(Fake, sink), false);
  const t = new Fake();
  t.onmessage = function(msg) { assert.equal(this, t); return msg; };
  t.onerror = function(msg) { assert.equal(this, t); return msg; };
  t.onclose = function() { assert.equal(this,t); return 5; };
  assert.equal(t.start(42), start);
  const a = req('PRIVATE_ID_X', 'initialize');
  assert.equal(t.onmessage(a), a);
  assert.equal(t.onmessage({method:'notifications/initialized'}).method, 'notifications/initialized');
  const b = response(a.id);
  assert.equal(t.send(b), promise);
  resolveSend('send-value');
  assert.equal(await promise, 'send-value');
  await start;
  assert.equal(t.onerror(error), error);
  assert.throws(() => t.send({throw:true}), err => err === error);
  assert.equal(t.onclose(), 5);
  const begin = events.find(x => x.event==='stdout_send_begin');
  const handoff = events.find(x => x.event==='stdout_handoff');
  const inbound = events.find(x=>x.event==='stdin_message' && x.method==='initialize');
  assert.equal(begin.seq, inbound.seq);
  assert.equal(handoff.seq, inbound.seq);
  assert.equal(handoff.method,'initialize');
  assert.equal(typeof handoff.requestMs,'number');
  assert.equal(typeof handoff.sendMs,'number');
  assert(events.some(x=>x.event==='protocol_error'&&x.localCode===1));
  assert(events.some(x=>x.event==='stdout_send_reject'&&x.localCode===1));
  assert(events.some(x=>x.event==='transport_close'));
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_/);
});

test('IDs bounded, ambiguous duplicate uncorrelated, unknown method and arbitrary numeric error redacted', async () => {
  const {events,sink} = records();
  class Fake { start() {} send() {} }
  let now=0;
  patchRpcTransport(Fake,sink,{maxInFlight:2,maxAgeMs:100,clock:()=>now});
  const t=new Fake();t.start();
  t.onmessage(req('x'.repeat(10000), 'PRIVATE_METHOD_X'));
  t.onmessage(req(null));t.onmessage(req({private:'PRIVATE_OBJECT_ID'}));
  t.onmessage(req(1));t.onmessage(req(1));t.onmessage(req(1));
  t.onmessage(req(2));t.onmessage(req(3)); // cap
  t.send({id:1,error:{code:987654321,message:'PRIVATE_ERROR_X'}});
  t.send({id:1,error:{code:-32601,message:'PRIVATE_ERROR_X'}});
  t.send({id:2,result:{isError:true,content:'PRIVATE_RESULT_X'}});
  now=101;
  t.onmessage(req(4));t.send(response(4));
  const reads=events.filter(x=>x.event==='stdin_message');
  assert(reads.some(x=>x.method==='other'&&x.idClass===2));
  assert(reads.some(x=>x.duplicateId));
  assert(reads.some(x=>x.inFlightFull));
  assert(reads.every(x=>x.inFlight<=2));
  const sends=events.filter(x=>x.event==='stdout_handoff');
  assert.equal(sends[0].rpcCode,0); assert.equal(sends[1].rpcCode,-32601);
  assert.equal(sends[0].seq,undefined);assert.equal(sends[1].seq,undefined);
  assert.equal(sends[2].toolError,true);assert.equal(typeof sends[3].seq,'number');
  assert.doesNotMatch(JSON.stringify(events),/PRIVATE_|987654321|x{100}/);
});

test('idle heartbeat requires a quiet live transport with complete correlations and drained sends', async context => {
  const {events, sink} = records();
  let now = 0, release;
  const wait = () => new Promise(resolve => setTimeout(resolve, 40));
  const idle = () => events.filter(x => x.event === 'transport_idle');
  class Fake {
    _readBuffer = { _buffer: Buffer.alloc(0) };
    _stdin = { readableLength: 0 };
    _stdout = { writableLength: 0 };
    start() {}
    send() { return new Promise(resolve => { release = resolve; }); }
  }
  patchRpcTransport(Fake, sink, { heartbeatMs: 5, clock: () => now });
  const t = new Fake();
  t.start();
  context.after(() => t.onclose());
  now = 119999;
  await wait();
  assert.equal(idle().length, 0);
  t.onmessage(req(1));
  now += 121000;
  await wait();
  assert.equal(idle().length, 0);
  const pending = t.send(response(1));
  now += 121000;
  await wait();
  assert.equal(idle().length, 0);
  release();
  await pending;
  await wait();
  assert.equal(idle().length, 0);
  t._readBuffer._buffer = Buffer.from('{"id":"PRIVATE_UNTERMINATED');
  now += 120000;
  await wait();
  assert.equal(idle().length, 0);
  t._readBuffer._buffer = Buffer.alloc(0);
  t._stdout.writableLength = 1;
  await wait();
  assert.equal(idle().length, 0);
  t._stdout.writableLength = 0;
  await wait();
  const count = idle().length;
  assert(count > 0);
  assert.equal(idle()[0].idleMs, 120000);
  assert.equal(idle()[0].transport, 1);
  assert.equal(idle()[0].processPid, process.pid);
  assert(Number.isSafeInteger(idle()[0].processStartSeconds));
  assert.match(idle()[0].run, /^[0-9a-f]{16}$/);
  t.onmessage(req('x'.repeat(300)));
  now += 121000;
  await wait();
  assert.equal(idle().length, count);
  const outbound = new Fake();
  outbound.start();
  const send = outbound.send(req(1, 'roots/list'));
  release();
  await send;
  now += 121000;
  await wait();
  outbound.onclose();
  assert.equal(idle().length, count);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_|x{100}/);
});

test('actual SDK backpressure waits for drain; trace does not alter wire bytes or parser error', async () => {
  const {events,sink}=sdkRecords;
  // Patch actual SDK base class once in this test process.
  patchRpcTransport(StdioServerTransport,sink,{run:'sdk'});
  const input=new PassThrough();
  let finishWrite;
  let wire='';
  const output=new Writable({highWaterMark:1,write(chunk,_encoding,cb) {
    wire+=chunk.toString();finishWrite=cb;
  }});
  const transport=new StdioServerTransport(input,output);
  const parsed=[];
  transport.onmessage=msg=>parsed.push(msg);
  transport.onerror=()=>{};
  await transport.start();
  input.write(JSON.stringify(req(11,'initialize'))+'\n');
  input.write('not-json:PRIVATE_PARSE_X\n');
  assert.equal(parsed.length,1);
  const msg=response(11);
  const send=transport.send(msg);
  assert(events.some(x=>x.event==='stdout_send_begin'));
  assert(!events.some(x=>x.event==='stdout_handoff'));
  finishWrite();await send;
  assert.equal(wire,JSON.stringify(msg)+'\n');
  assert(events.some(x=>x.event==='stdout_handoff'));
  assert(events.some(x=>x.event==='protocol_error'));
  await transport.close();
  assert(events.some(x=>x.event==='transport_close'));
  assert.doesNotMatch(JSON.stringify(events),/PRIVATE_/);
});

test('bounded rotation, shared writers, dropped queue and disk failure fail-open',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mcp-rpc-trace-test-'));
  try {
    const a=createTraceSink(dir,{maxBytes:512,maxFiles:4,maxQueue:8,batchSize:4,retryMs:10});
    const b=createTraceSink(dir,{maxBytes:512,maxFiles:4,maxQueue:8,batchSize:4,retryMs:10});
    for(let i=0;i<80;i++){a.write({event:'fixture',seq:i});b.write({event:'fixtureB',seq:i});}
    assert(await a.settle(5000));assert(await b.settle(5000));
    assert(a.stats().dropped>0);assert(b.stats().dropped>0);
    for(let i=0;i<40;i++){a.write({event:'fixture',seq:i,text:'x'.repeat(100)});assert(await a.settle(1000));}
    const files=(await fs.readdir(dir)).filter(n=>n.endsWith('.jsonl'));
    assert.equal(files.length,4);
    let total=0;
    for(const n of files){const f=path.join(dir,n);const v=await fs.readFile(f,'utf8');total+=Buffer.byteLength(v);assert(Buffer.byteLength(v)<=512);v.trim().split('\n').forEach(line=>JSON.parse(line));}
    assert(total<=2048);
    const denied=createTraceSink(path.join(dir,'bad'),{maxQueue:2,retryMs:10,acquire:async()=>{throw Error('PRIVATE_DISK_X')}});
    assert.doesNotThrow(()=>{for(let i=0;i<40;i++)denied.write({event:'fixture',seq:i});});
    assert.equal(await denied.settle(50),false);
    assert(denied.stats().queued<=2);assert(denied.stats().dropped>0);denied.stop();
  } finally {await fs.rm(dir,{recursive:true,force:true});}
});

test('async rejection and callback exceptions stay original, observer throwing is fail-open',async()=>{
  const {events,sink}=records();
  const e=Object.assign(new Error('PRIVATE_ASYNC_X'),{code:'ECONNRESET'});
  class F {start(){return Promise.reject(e);}send(){return Promise.reject(e);}}
  patchRpcTransport(F,sink);
  const t=new F();t.onmessage=()=>{throw e;};
  await assert.rejects(t.start(),x=>x===e);
  assert.throws(()=>t.onmessage(req(7)),x=>x===e);
  await assert.rejects(t.send(response(7)),x=>x===e);
  assert(events.some(x=>x.event==='transport_start_reject'&&x.localCode===2));
  assert(events.some(x=>x.event==='stdout_send_reject'&&x.localCode===2));
  assert.doesNotMatch(JSON.stringify(events),/PRIVATE_/);
  class BadSink {start(){return 9;}send(){return 12;}}
  patchRpcTransport(BadSink,{write(){throw e;}});
  const bad=new BadSink();assert.equal(bad.start(),9);assert.equal(bad.send(response(8)),12);
});

test('actual response guard remains outside trace: final bounded protocol error is observed',async()=>{
  const {installResponseGuard}=await import('../response-guard.mjs');
  await installResponseGuard();
  const input=new PassThrough(), output=new PassThrough();let wire='';output.on('data',data=>wire+=data.toString());
  const transport=new StdioServerTransport(input,output);transport.onmessage=()=>{};await transport.start();
  input.write(JSON.stringify(req(88,'resources/read'))+'\n');
  await transport.send({jsonrpc:'2.0',id:88,result:{contents:'PRIVATE_OVERSIZE_X'.repeat(150000)}});
  const msg=JSON.parse(wire);assert.equal(msg.id,88);assert.equal(msg.error.code,-32000);assert(wire.length<1024);
  assert(sdkRecords.events.some(x=>x.event==='stdout_handoff'&&x.method==='resources/read'&&x.rpcCode===-32000));
  assert.doesNotMatch(JSON.stringify(sdkRecords.events),/PRIVATE_/);
  await transport.close();
});
test('partial diagnostic tail repair keeps prior complete line and records numeric count',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mcp-rpc-tail-test-'));
  try{
    const p=path.join(dir,'rpc-trace.jsonl');await fs.writeFile(p,'{"event":"prior"}\n{"PRIVATE_PARTIAL_X');
    const sink=createTraceSink(dir);sink.write({event:'next'});assert(await sink.settle());
    const raw=await fs.readFile(p,'utf8');const rows=raw.trim().split('\n').map(JSON.parse);
    assert.deepEqual(rows.map(x=>x.event),['prior','sink_partial_tail','next']);
    assert.equal(rows[1].bytes,19);assert.doesNotMatch(raw,/PRIVATE_/);
  }finally{await fs.rm(dir,{recursive:true,force:true});}
});
test('hardlinked diagnostic target refuses writes to unrelated source',async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mcp-rpc-link-test-'));
  try{
    const source=path.join(dir,'source');await fs.writeFile(source,'untouched');
    const logs=path.join(dir,'logs');await fs.mkdir(logs);await fs.link(source,path.join(logs,'rpc-trace.jsonl'));
    const sink=createTraceSink(logs,{retryMs:10});sink.write({event:'fixture'});
    assert.equal(await sink.settle(50),false);sink.stop();
    assert.equal(await fs.readFile(source,'utf8'),'untouched');
  }finally{await fs.rm(dir,{recursive:true,force:true});}
});
