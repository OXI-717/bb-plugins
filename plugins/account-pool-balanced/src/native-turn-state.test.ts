import {expect,it,vi} from 'vitest';
import {DUE_SOON_MS,readTurnState} from './native-turn-state.js';

const NOW=1_000_000,scope={hostId:'host-one',projectId:'project-one',threadId:'thread-one'};
const later={sendAt:NOW+DUE_SOON_MS+1,failureReason:null,waitingOn:{kind:'time'}};
const read=async(change:object,rows:object[]|Error=[])=>{
  const list=vi.fn(async()=>{if(rows instanceof Error)throw rows;return rows;});
  const thread={id:'thread-one',projectId:'project-one',providerId:'acp-agy',status:'idle',queuedMessageCount:0,updatedAt:7,environment:{hostId:'host-one'},...change};
  const state=await readTurnState({threads:{get:async()=>thread,queue:{list}}} as never,scope,new AbortController().signal,()=>NOW);
  return {state,list};
};

it('takes a chat for idle whose only messages are for later',async()=>{
  const {state,list}=await read({queuedMessageCount:2},[later,{...later,sendAt:NOW+3_600_000}]);
  expect(state).toMatchObject({finished:true,held:false,since:7});
  expect(list).toHaveBeenCalledExactlyOnceWith({threadId:'thread-one',signal:expect.any(AbortSignal)});
  expect((await read({queuedMessageCount:1,status:'error'},[later])).state).toMatchObject({finished:false,failed:true,held:false});
});

it.each([
  ['is due soon',[{...later,sendAt:NOW+DUE_SOON_MS}]],
  ['is overdue',[{...later,sendAt:NOW-1}]],
  ['has no time',[{...later,sendAt:null}]],
  ['waits for the turn',[{sendAt:null,failureReason:null,waitingOn:{kind:'thread-busy'}}]],
  ['is held by a plugin until a time',[{...later,waitingOn:{kind:'plugin'}}]],
  ['waits for nothing named',[{...later,waitingOn:null}]],
  ['failed and is repeated later',[{...later,failureReason:'refused'}]],
  ['stands next to one for later',[later,{...later,sendAt:NOW}]],
  ['has just left the queue',[]],
])('keeps a chat whose message %s',async(_name,rows)=>{
  expect((await read({queuedMessageCount:1},rows)).state).toEqual({finished:false,failed:false,held:true,since:7});
});

it('asks about messages only when there are any and no turn runs',async()=>{
  const idle=await read({});
  expect(idle.state).toEqual({finished:true,failed:false,held:false,since:7});
  const running=await read({status:'active',queuedMessageCount:1});
  expect(running.state).toEqual({finished:false,running:true,since:7});
  for(const {list} of [idle,running])expect(list).not.toHaveBeenCalled();
});

it('proves nothing about a foreign chat or without an answer',async()=>{
  for(const change of [{id:'thread-two'},{projectId:'project-two'},{providerId:'acp-other'},{environment:{hostId:'host-two'}},{environment:null}])
    expect((await read(change)).state).toEqual({finished:false,since:7});
  expect((await read({queuedMessageCount:undefined})).state).toMatchObject({finished:false,failed:false});
  await expect(read({queuedMessageCount:1},Error('BB does not answer'))).rejects.toThrow('BB does not answer');
});
