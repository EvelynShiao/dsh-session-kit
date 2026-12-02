import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
function block(start, end) {
  const a = src.indexOf(start), b = src.indexOf(end, a + start.length);
  assert(a >= 0 && b > a);
  return src.slice(a, b);
}
function fixture({physicalResult = {ok:true,stats:{removedRows:5}}, replayFlush = true} = {}) {
  const calls = [];
  const prompt = {type:'user/message',seq:3,surfaceOp:'append',data:{id:'stable',source:{kind:'user'},content:[{type:'text',text:'original'}]}};
  const events = [prompt];
  const session = {id:'session-fixture',surface:{nodes:[3]}};
  const agent = {session,runMaintenance:()=>{},followup:r=>calls.push(['followup',r])};
  const ctx = {sessions:{flush:async()=>{calls.push('flush');return calls.includes('excise') ? replayFlush : true;}}};
  const sandbox = vm.createContext({
    TurnsDelError: class extends Error { constructor(code,message,details){super(message);this.code=code;this.details=details;} },
    hasInboxPending:()=>false, sessionEvents:()=>events.slice(), turnEndSeq:()=>4, turnBracket:()=>({start:2,end:4}),
    isAppendSurfaceEvent:e=>e.surfaceOp==='append', completedTurnsFrom:()=>[2],
    physicallyExciseLive:async(_ctx,_id,_turns,options)=>{assert.equal(options.strict,true);calls.push('excise');return physicalResult;},
    handleTurnsDelAction:(_ctx,req,_res,decode,op)=>op(ctx,agent,decode(req)),
    decodeTurnRequest:x=>x, decodeEditRegenerateTurnRequest:x=>x,
    runAgentMaintenance:(_agent,f)=>f(new AbortController().signal),
    replayMessageIdForOperation:()=>undefined, regenerateThrottleAt:new Map(),
    createUserMessage:x=>({...x,id:'new-replay'}),
    deleteTurnsByTurn:()=>{throw new Error('legacy deletion invoked');},
    editRegenerateTurnsByTurn:()=>{throw new Error('legacy replay invoked');},
  });
  vm.runInContext(block('async function exciseRewriteSuffix(', 'function handleTurnsDel(ctx')+block('function requirePhysicalRequest(', 'function handleRegenerateTurns(')+block('function handleEditRegenerateTurnsByTurn(', 'class ArchiveError'),sandbox);
  return {calls,sandbox,ctx,input:{turn:2,promptId:'stable',promptSeq:3,physicalOnly:true,operationId:'fixture001',text:'new'}};
}

test('physical edit cuts before replay is queued', async()=>{
  const {sandbox,ctx,input,calls}=fixture();
  const result=await sandbox.handleEditRegenerateTurnsByTurn(ctx,input,null,true);
  assert.equal(result.deletion.physical.ok,true);
  assert.equal(result.replayMessageId,'new-replay');
  assert.deepEqual(calls.map(x=>Array.isArray(x)?x[0]:x),['flush','excise','followup','flush']);
});

test('physical recall rejects a stale prompt identity before writing',async()=>{
  const {sandbox,ctx,input,calls}=fixture();
  await assert.rejects(sandbox.handleTurnsDelTurn(ctx,{...input,promptId:'old'},null,true),{code:'TARGET_NOT_FOUND'});
  assert.deepEqual(calls,[]);
});

test('physical route requires explicit opt-in, with no legacy fallback',()=>{
  const {sandbox,ctx,input,calls}=fixture();
  assert.throws(()=>sandbox.handleTurnsDelTurn(ctx,{...input,physicalOnly:false},null,true),/physicalOnly/);
  assert.deepEqual(calls,[]);
});

test('strict original replay uses the validated durable prompt, not client text', async()=>{
  const {sandbox,ctx,input,calls}=fixture();
  await sandbox.handleEditRegenerateTurnsByTurn(ctx,{...input,text:undefined},null,true);
  assert.equal(calls.find(x=>Array.isArray(x))[1].content[0].text,'original');
});

test('post-write swap failure is flagged and cannot enqueue replay', async()=>{
  const {sandbox,ctx,input,calls}=fixture({physicalResult:{ok:false,fileWritten:true,reason:'swap'}});
  await assert.rejects(sandbox.handleEditRegenerateTurnsByTurn(ctx,input,null,true), error =>
    error.code==='PHYSICAL_COMMITTED_REFRESH_REQUIRED' && error.details.fileWritten===true);
  assert.deepEqual(calls,['flush','excise']);
});

test('post-write replay flush failure is not reported as an untouched refusal', async()=>{
  const {sandbox,ctx,input}=fixture({replayFlush:false});
  await assert.rejects(sandbox.handleEditRegenerateTurnsByTurn(ctx,input,null,true), error =>
    error.code==='PHYSICAL_COMMITTED_REPLAY_UNCONFIRMED' && error.details.fileWritten===true);
});
