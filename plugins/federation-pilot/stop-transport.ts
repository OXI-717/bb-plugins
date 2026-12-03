import {threadIdSchema} from './configuration.ts';

export async function requestStop(port: number, threadId: string, signal: AbortSignal): Promise<{acknowledged:boolean}> {
  threadIdSchema.parse(threadId);
  const response=await fetch(`http://127.0.0.1:${port}/api/v1/threads/${threadId}/stop`,{
    method:'POST',redirect:'error',signal,
  });
  // The pinned handler replies with a tiny JSON acknowledgement.
  const reader=response.body?.getReader();
  if(!reader)return {acknowledged:false};
  const chunks:Uint8Array[]=[];let size=0;
  try{
    for(;;){
      const part=await reader.read();if(part.done)break;
      if((size+=part.value.length)>4096){await reader.cancel();return {acknowledged:false};}
      chunks.push(part.value);
    }
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return {acknowledged:response.status===200&&body?.ok===true};
  }catch{return {acknowledged:false};}
  finally{reader.releaseLock();}
}
