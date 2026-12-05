import {expect, it} from 'vitest';
import {snapshotSchema, sourcesSchema} from './model';
it('reads additional stored source metadata while validating known fields and settings', () => {
 const source = {id:'sample', label:'Example', hostId:'host', executable:'/bin/example', taskRunnerHome:'/example', extra:'old'};
 const snapshot = {source, attemptedAt:'today', updatedAt:null, error:null, data:null};
 expect(snapshotSchema.parse(snapshot).source).toHaveProperty('extra','old');
 expect(snapshotSchema.safeParse({...snapshot,source:{...source,label:42}}).success).toBe(false);
 expect(sourcesSchema.safeParse([source]).success).toBe(false);
});

it('retains a nullable collection result and observation timestamp across the status RPC', async () => {
 const {rpcContract} = await import('./contract');
 const {normalizeRun} = await import('./work');
 const run = normalizeRun({});
 const source = {id:'sample',label:'Example',hostId:'host',executable:'/example',taskRunnerHome:'/example',annotation:42};
 const {projectSchema} = await import('./model');
 const project = projectSchema.parse({name:'one',host:'sample',state:'enabled',issues:1,autoPrs:0,devPrs:0,partial:false,engines:[]});
 const status = {projects:[{...project,annotation:[{sample:true}]}],alerts:[],budgets:[],lastCycle:null};
 const snapshot = {source,attemptedAt:'today',updatedAt:null,error:null,data:{status,pipelines:[],pipelineError:null,runs:[run],runsError:null}};
 const result = {snapshots:[snapshot],projectObservations:[{sourceId:'sample',project:'example',at:'now',rows:[],lastCycle:null}],refreshing:false,configurationError:null,now:'today'};
 expect(run.scanComplete).toBeNull();
 expect(rpcContract.status.output.parse(result)).toEqual(result);
});
