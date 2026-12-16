type Circuit = { early:number; late:number; level:number; until:number; probe:boolean };
export type HealthOutcome = 'completed' | 'early' | 'late' | 'neutral';

// Per hub, bounded across configuration changes. The aggregate catches
// consecutive failures on different models without touching quota holds.
export class CodexHealth {
  private entries = new Map<string,Circuit>();
  constructor(private now:()=>number) {}

  private keys(project:string, account:string, model:string) {
    return [JSON.stringify([project,account]),JSON.stringify([project,account,model])];
  }

  blocked(project:string, account:string, model:string) {
    return this.keys(project,account,model).some(key=>{
      const c=this.entries.get(key);
      return c && (c.probe || c.until>this.now());
    });
  }

  begin(project:string, account:string, model:string, enforce:boolean) {
    if (enforce && this.blocked(project,account,model)) return null;
    const keys=this.keys(project,account,model);
    const probes=new Set<Circuit>();
    for (const key of keys) {
      const c=this.entries.get(key);
      if (enforce && c?.level) { c.probe=true; probes.add(c); }
    }
    let finished=false;
    return (outcome:HealthOutcome)=>{
      if (finished) return;
      finished=true;
      let opened=false;
      for (const key of keys) {
        const c=this.entries.get(key) ?? {early:0,late:0,level:0,until:0,probe:false};
        // Stale in-flight completions cannot close an open circuit.
        if (c.level && !probes.has(c) && !(outcome==='completed' && !enforce && !c.probe)) continue;
        c.probe=false;
        if (outcome==='neutral') continue;
        if (outcome==='completed') {this.entries.delete(key); continue;}
        if (outcome==='early') c.early++;
        else {c.early=0; c.late++;}
        if (c.level || c.early>=2 || c.late>=3) {
          const delay=[30,60,120,300][Math.min(3,c.level)]!;
          c.until=this.now()+Math.round(delay*1000*(1+Math.random()*0.1));
          opened=true;
          c.level=Math.min(4,c.level+1);
        }
        this.entries.delete(key);
        if (this.entries.size>=1024) {
          const victim=Array.from(this.entries).find(([,entry])=>!entry.probe);
          if (!victim) continue;
          this.entries.delete(victim[0]);
        }
        this.entries.set(key,c);
      }
      return opened;
    };
  }
}
