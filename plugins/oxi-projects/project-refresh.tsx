import {useEffect, useRef, useState} from 'react';
import {useRpc} from '@get-bb/plugin-sdk/app';
import {date as displayDate} from './autopilot/view';
import {taskboardRpcContract, type WorkSourceStatus} from './contract';
import {Button} from './components/ui/button';
import {serverText} from './server-text';
import {useCopy} from './use-copy';

type Props = {projectId:string; onRefreshed?:()=>void};

export function ProjectRefresh(props: Props) {
 return <RefreshStatus key={props.projectId} {...props}/>;
}

function RefreshStatus({projectId,onRefreshed}: Props) {
 const t = useCopy(), texts = t.refresh;
 const rpc = useRpc<typeof taskboardRpcContract>();
 const [sources, setSources] = useState<WorkSourceStatus[]>([]);
 const [failure,setFailure] = useState('');
 const [busy,setBusy] = useState(false);
 const revision = useRef(0);
 useEffect(() => {
   const current = ++revision.current;
   rpc.call('status',{projectId}).then(result => {
     if (current === revision.current) setSources(result.sources);
   }, error => { if (current === revision.current) setFailure(String(error)); });
   return () => { revision.current++; };
 }, [rpc,projectId]);
 async function refresh() {
   const current = ++revision.current;
   setBusy(true);
   try {
     const result = await rpc.call('refresh',{projectId});
     if (current !== revision.current) return;
     setSources(result.sources);
     setFailure('');
     onRefreshed?.();
   } catch (error) {
     if (current === revision.current) setFailure(String(error));
   } finally {
     if (current === revision.current) setBusy(false);
   }
 }
 const latest = sources.map(s=>s.lastSyncedAt).filter(Boolean).sort().at(-1);
 const message = failure || sources.map(s=>s.message).filter(Boolean).join(' · ');
 const degraded = failure || sources.some(s=>s.available === false);
 return <div className="flex flex-wrap items-center gap-2 text-xs font-normal">
   <span className="text-muted-foreground">{latest ? (degraded?texts.cached:texts.data)(displayDate(t,latest)) : degraded ? texts.unknown : texts.empty}</span>
   <Button size="sm" variant="outline" disabled={busy} aria-label={texts.project(projectId)} onClick={refresh}>{busy?t.common.refreshing:t.common.refresh}</Button>
   {message && <span role="alert" className="text-destructive">{serverText(t,message)}</span>}
 </div>;
}
