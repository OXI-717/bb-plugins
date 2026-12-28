// Adapted from plugins/vpn-guard/linked-signal.ts in this repository (MIT). Keep both copies in step.
// One signal for an operation that ends with the first of several others, one of which may live as
// long as the plugin. `AbortSignal.any` is not for that: in Node 22 the long-lived signal keeps a
// record of every signal ever made from it, and together with `AbortSignal.timeout` the signal
// itself. After a garbage collection Node walks these records, and the whole server stands still.
// Here the sources hold only plain listeners, and the end of the operation removes them.
type Source=AbortSignal|null|undefined;

/** Aborts `controller` with the first of the sources. The returned function ends that; call it when the work is over. */
export function followSignals(controller:AbortController,sources:readonly Source[]):()=>void {
  let undo:(()=>void)[]=[];
  const release=()=>{const all=undo;undo=[];for(const remove of all)remove();};
  for(const source of new Set(sources)) {
    if(!source)continue;
    const abort=()=>{release();controller.abort(source.reason);};
    if(source.aborted){abort();break;}
    source.addEventListener('abort',abort,{once:true});
    undo.push(()=>source.removeEventListener('abort',abort));
  }
  return release;
}

export interface LinkedSignal {signal:AbortSignal;
  /** Call it when the work is over. For a response that is the end of its body, not the arrival of its headers. */
  release:()=>void}
export function linkSignals(...sources:Source[]):LinkedSignal {
  const controller=new AbortController();
  return {release:followSignals(controller,sources),signal:controller.signal};
}

/** For work that is over when its promise settles. */
export async function withSignals<T>(sources:readonly Source[],work:(signal:AbortSignal)=>Promise<T>|T):Promise<T> {
  const {signal,release}=linkSignals(...sources);
  try{return await work(signal);}finally{release();}
}
