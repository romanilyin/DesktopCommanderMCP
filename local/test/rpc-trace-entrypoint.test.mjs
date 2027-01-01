import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import readline from 'node:readline';
import {localMcpEnvironment} from '../start-local.mjs';

const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function traceRows(root){
  const dir=path.join(root,'.local/state/rpc-trace');
  try {
    const files=(await fs.readdir(dir)).filter(n=>n.endsWith('.jsonl'));
    return (await Promise.all(files.map(n=>fs.readFile(path.join(dir,n),'utf8'))))
      .flatMap(v=>v.trim().split('\n').filter(Boolean).map(JSON.parse));
  } catch(e) {if(e.code==='ENOENT')return [];throw e;}
}
async function runFixture(fixture, disabled){
  const root=path.join(fixture,disabled?'disabled':'enabled');
  const home=path.join(root,'home'),config=path.join(home,'.claude-server-commander');
  await fs.mkdir(path.join(root,'local'),{recursive:true});
  await fs.mkdir(config,{recursive:true});
  for(const name of ['start-local.mjs','rpc-trace.mjs','response-guard.mjs'])
    await fs.copyFile(path.join(repo,'local',name),path.join(root,'local',name));
  await fs.cp(path.join(repo,'dist'),path.join(root,'dist'),{recursive:true});
  const data=path.join(home,'PRIVATE_FIXTURE_PATH_X.txt');
  await fs.writeFile(data,'PRIVATE_REAL_RESULT_X');
  await fs.writeFile(path.join(config,'config.json'),JSON.stringify({
    allowedDirectories:[home],defaultShell:process.platform==='win32'?'pwsh.exe':'/bin/sh',
    mcpUiPreviewsEnabled:false
  }));
  const netAudit=path.join(root,'network.jsonl');await fs.writeFile(netAudit,'');
  const env=localMcpEnvironment({...process.env,HOME:home,USERPROFILE:home,SGG_NETWORK_AUDIT_FILE:netAudit});
  delete env.SGG_LOCAL_QUIET_LOGS;
  if(disabled)env.SGG_LOCAL_RPC_TRACE='off';else delete env.SGG_LOCAL_RPC_TRACE;
  const child=spawn(process.execPath,['--import',pathToFileURL(path.join(repo,'local/test/fixtures/network-tripwire.mjs')).href,
    path.join(root,'local/start-local.mjs')],{cwd:root,env,stdio:['pipe','pipe','pipe'],windowsHide:true});
  const messages=[],invalid=[];
  let exited=false;
  const exit=new Promise(resolve=>child.once('exit',(code,signal)=>{exited=true;resolve({code,signal});}));
  // Do not retain raw stderr or wire content in a report; assertions use only synthetic data.
  child.stderr.resume();
  const rl=readline.createInterface({input:child.stdout});
  rl.on('line',line=>{try{messages.push(JSON.parse(line));}catch{invalid.push(line);}});
  const send=message=>child.stdin.write(JSON.stringify(message)+'\n');
  async function request(id,method,params){
    send({jsonrpc:'2.0',id,method,...(params===undefined?{}:{params})});
    const deadline=Date.now()+15000;
    while(Date.now()<deadline&&!exited){
      const response=messages.find(x=>x.id===id&&!Object.hasOwn(x,'method'));
      if(response)return response;await wait(20);
    }
    assert.fail('Timed out waiting for fixture response: '+method);
  }
  try{
    const init=await request('PRIVATE_INIT_ID_X','initialize',{
      protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'PRIVATE_CLIENT_X',version:'1.0.0'}
    });
    assert(init.result?.serverInfo);
    send({jsonrpc:'2.0',method:'notifications/initialized'});
    assert(Array.isArray((await request(2,'tools/list')).result?.tools));
    const read=await request(3,'tools/call',{name:'read_file',arguments:{path:data}});
    assert.match(JSON.stringify(read),/PRIVATE_REAL_RESULT_X/);
    const error=await request(4,'PRIVATE_UNKNOWN_METHOD_X');
    assert.equal(error.error?.code,-32601);
    child.stdin.write('PRIVATE_MALFORMED_X\n');
    assert((await request(5,'ping')).result);
    assert.deepEqual(invalid,[]);
    assert(!messages.some(message=>message.method==='notifications/message'));
    if(!disabled){
      const deadline=Date.now()+5000;let rows=[];
      do{await wait(30);rows=await traceRows(root);}while(Date.now()<deadline&&!rows.some(x=>x.event==='stdout_handoff'&&x.method==='ping'));
      for(const event of ['local_launch','sdk_trace_installed','server_import_begin','transport_start','transport_started','stdin_message','stdout_handoff','protocol_error'])
        assert(rows.some(x=>x.event===event),event);
      const incoming=rows.find(x=>x.event==='stdin_message'&&x.method==='initialize');
      if(process.platform==='win32')assert(rows.some(x=>x.event==='windows_async_stdout'));
      const outbound=rows.find(x=>x.event==='stdout_handoff'&&x.method==='initialize');
      assert.equal(incoming.seq,outbound.seq);assert.equal(incoming.run,outbound.run);
      assert(rows.some(x=>x.event==='stdin_message'&&x.method==='notifications/initialized'));
      assert(rows.some(x=>x.event==='stdout_handoff'&&x.method==='tools/call'));
      assert(rows.some(x=>x.event==='stdout_handoff'&&x.rpcCode===-32601&&x.method==='other'));
      assert.doesNotMatch(JSON.stringify(rows),/PRIVATE_|PRIVATE_FIXTURE_PATH|\.txt|network\.jsonl/);
    }else{await wait(300);assert.deepEqual(await traceRows(root),[]);}
    assert.equal(await fs.readFile(netAudit,'utf8'),'');
  }finally{
    child.stdin.end();
    await Promise.race([exit,wait(1000)]);
    if(!exited)child.kill();
    await exit;
    rl.close();
  }
  if(!disabled){
    const rows=await traceRows(root);
    assert(rows.some(x=>x.event==='stdin_end'||x.event==='transport_close'),'actual stdin lifecycle');
  }
}
test('real local entrypoint handshake, error, payload privacy, EOF and disable (no network)',{timeout:60000},async()=>{
  const parent=path.join(repo,'.local/tmp');await fs.mkdir(parent,{recursive:true});
  const fixture=await fs.mkdtemp(path.join(parent,'rpc-entry-'));
  try{await runFixture(fixture,false);await runFixture(fixture,true);}
  finally{await fs.rm(fixture,{recursive:true,force:true});}
});
