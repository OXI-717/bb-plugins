/** Where a check waited when its time ran out. `entry`: it had none left when Guard got it. */
export type LateStep='entry'|'pool_policy'|'hosts_list'|'read_state';
export interface LateCheck {
  handler:string;checkId?:string;step:LateStep;
  /** Time the check had already used before Guard got it; null where the caller does not tell. */
  beforeEntryMs:number|null;elapsedMs:number;
  /** Age of the machine read and how many ran, when the check waited for one. */
  readMs:number|null;reads:number|null;
}
/**
 * One line per series of late checks of a machine and per step, not one per check. An answer of
 * any kind ends the series. The line names no machine.
 */
export function lateLog(write:(check:LateCheck)=>void) {
  const series=new Map<string,Set<LateStep>>();
  return {
    late(hostId:string,check:LateCheck) {
      const steps=series.get(hostId)??new Set<LateStep>();
      if(steps.has(check.step))return;
      series.set(hostId,steps.add(check.step));
      try{write(check);}catch{/* Diagnostics never interrupt protection. */}
    },
    answered(hostId:string){series.delete(hostId);},
    retain(hostIds:readonly string[]){for(const id of series.keys())if(!hostIds.includes(id))series.delete(id);},
  };
}
