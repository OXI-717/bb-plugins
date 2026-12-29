/** After a restart BB answers for its machines one after another, so the first question often comes too early. */
export const INTERRUPTED_CHECK_MS=2_000;
/** Asks about the sessions that a restart has interrupted right away and every two seconds, as long as there are any.
 * After that the ordinary check goes on alone. A pass does not wait for the answers of the one before. */
export function watchInterrupted(check:()=>{left:boolean;done:Promise<number>},released:(count:number)=>void,failed:()=>void):()=>void{
  const pass=()=>{
    const {left,done}=check();
    if(!left)clearInterval(timer);
    void done.then(count=>{if(count)released(count);}).catch(failed);
  };
  const timer=setInterval(pass,INTERRUPTED_CHECK_MS);
  timer.unref?.();
  pass();
  return ()=>clearInterval(timer);
}
