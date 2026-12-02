import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { removedMessageIdentities, stageExcisionGuard } from '../lib/excision-guard.js';

const user = (id, time, seq) => ({type:'user/message',time,seq,surfaceOp:'append',data:{id,content:[{type:'text',text:'not for the sidecar'}]}});
const assistant = (id, time) => ({type:'assistant/message',time,surfaceOp:'append',data:{message:{id}}});
const sessionId = 'session-fixture-1';

test('compare stable message identities, not seq or text; exclude tombstones', () => {
  const keep = user('keep',1,5);
  const del = user('del',2,7);
  const reply = assistant('reply',3);
  const tomb = {...user('tomb',4,8),surfaceOp:{op:'replace'}};
  assert.deepEqual(removedMessageIdentities([keep,del,reply,tomb],[{...keep,seq:2}]),[
    {type:'user/message',time:2,id:'del'}, {type:'assistant/message',time:3,id:'reply'}
  ]);
});

test('sidecar contains only identities, merges, deduplicates, and supports rollback', () => {
  const home = mkdtempSync(join(tmpdir(),'dsh-guard-fixture-'));
  const file = join(home,'session-excision-guards',`${sessionId}.json`);
  const a = {type:'user/message',time:2,id:'del'};
  const b = {type:'assistant/message',time:3,id:'reply'};
  try {
    const undoFirst = stageExcisionGuard(home,sessionId,[a]);
    const undoSecond = stageExcisionGuard(home,sessionId,[a,b]);
    assert.deepEqual(JSON.parse(readFileSync(file)),{version:1,removed:[a,b]});
    undoSecond();
    assert.deepEqual(JSON.parse(readFileSync(file)),{version:1,removed:[a]});
    undoFirst();
    assert(!existsSync(file));
    assert.throws(()=>stageExcisionGuard(home,'../invalid',[a]),/invalid/);
  } finally { rmSync(home,{recursive:true,force:true}); }
});
