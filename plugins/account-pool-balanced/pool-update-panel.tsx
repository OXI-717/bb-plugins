import {useCallback,useEffect,useRef,useState} from 'react';
import type {ReactNode} from 'react';
import {useRpc} from '@get-bb/plugin-sdk/app';
import type {z} from 'zod';
import type {updateStatusSchema} from './src/pool-update-wire.js';
import type {accountPoolRpcContract} from './src/rpc.js';
import {version} from './package.json';
import {Button} from './ui/components/ui/button';

const labels = {
  starting:'Запускаю обновление…', running:'Подготовка и обновление выполняются. Работа возобновится автоматически.',
  cancelled:'Ожидание отменено. Очередь разблокирована, обновление не запускалось.',
  succeeded:'Операция завершена. Pooler готов к работе.',
  failed:'Обновление не завершено. Подробности — в терминале «Pool update» на машине сервера.',
  unknown:'Проверяется состояние запуска. Не запускайте обновление повторно; проверьте терминал «Pool update».',
};
const startErrors = {
  'server-unavailable': 'Запуск обновления недоступен на этом сервере.',
  'maintenance-unavailable': 'Обновление не запущено. Включите плагин обслуживания сессий.',
  'updater-unavailable': 'Обновление не запущено. Скрипты обновления недоступны на сервере.',
};
type Operation=z.infer<typeof updateStatusSchema>;
const isActive=(op:Operation)=>op!==null&&!['succeeded','failed','cancelled'].includes(op.state);
const canCancel=(op:Operation)=>op?.mode==='drain'&&op.state==='running'&&op.cancellable===true&&
  !op.cancelRequested&&(op.progress?.phase==='sessions'||op.progress?.phase==='models');

export function PoolUpdatePanel() {
  const rpc=useRpc<typeof accountPoolRpcContract>();
  const [operation,setOperation]=useState<z.infer<typeof updateStatusSchema>>(null);
  const [loading,setLoading]=useState(true);
  const [starting,setStarting]=useState(false);
  const [error,setError]=useState<string|null>(null);
  const [statusError,setStatusError]=useState<string|null>(null);
  const [confirmation,setConfirmation]=useState<{action:'pause'|'cancel';operationId:string|null}|null>(null);
  const generation=useRef(0);
  const request=useRef<number|null>(null);
  const startPending=useRef(false);
  const unconfirmed=useRef<{previousId:string|null}|null>(null);
  const refresh=useCallback(async()=>{
    const current=generation.current;
    if(startPending.current||request.current===current)return;
    request.current=current;
    try {
      const next=await rpc.call('update.status',null);
      if(current!==generation.current)return;
      setOperation(next);
      setConfirmation(prior=>prior&&prior.operationId===(next?.operationId??null)
        &&(prior.action==='pause' ? !isActive(next) : canCancel(next))?prior:null);
      if(next?.state==='cancelled'||next?.cancelRequested)setError(null);
      setStatusError(null);
      if(unconfirmed.current){
        const foundNewOperation=next!==null&&next.operationId!==unconfirmed.current.previousId;
        unconfirmed.current=null;
        setError(foundNewOperation?null:'Сервер не подтвердил запуск обновления. Можно повторить попытку.');
      }
    } catch {
      if(current===generation.current){
        setConfirmation(null);
        setStatusError('Не удалось проверить состояние обновления. Запуск пока недоступен.');
      }
    } finally {
      if(request.current===current)request.current=null;
      if(current===generation.current)setLoading(false);
    }
  },[rpc]);
  useEffect(()=>{void refresh();const timer=window.setInterval(()=>void refresh(),3000);return()=>{window.clearInterval(timer);generation.current++;};},[refresh]);
  const busy=starting||loading||statusError!==null||isActive(operation);
  async function submit(action:'drain'|'pause'|'cancel') {
    if(startPending.current||statusError||loading)return;
    const previousId=operation?.operationId??null;
    if(action==='cancel' ? !canCancel(operation) : busy)return;
    startPending.current=true;
    const submission=++generation.current;
    setStarting(true);setError(null);setConfirmation(null);
    const cancelError='Отмена не подтверждена. Проверяю состояние обновления.';
    let sent=false;
    try {
      if(action!=='drain'){
        // A confirmation can outlive the snapshot between two status polls.
        const current=await rpc.call('update.status',null);
        if(submission!==generation.current)return;
        setOperation(current);
        if((current?.operationId??null)!==previousId ||
           (action==='cancel' ? !canCancel(current) : isActive(current))){
          setError('Состояние обновления изменилось. Проверьте его и повторите действие.');
          return;
        }
      }
      sent=true;
      if(action==='cancel'){
        const result=await rpc.call('update.cancel',{operationId:previousId!});
        if(!result.requested)setError(cancelError);
      }else{
        const result=await rpc.call('update.start',{mode:action});
        if('error' in result)setError(startErrors[result.error]);
        else setOperation(result);
      }
    } catch {
      if(!sent)setError('Не удалось проверить состояние обновления. Действие не выполнено.');
      else if(action==='cancel')setError(cancelError);
      else {
        unconfirmed.current={previousId};
        setError('Не удалось подтвердить запуск. Проверяю состояние операции…');setLoading(true);
      }
    } finally {startPending.current=false;setStarting(false);void refresh();}
  }
  return <PoolUpdateView operation={operation} busy={busy} error={statusError??error}
    statusUnavailable={statusError!==null} confirmation={confirmation?.action}
    onCancel={starting||!operation?undefined:()=>setConfirmation({action:'cancel',operationId:operation.operationId})}
    onStart={mode=>mode==='drain'?void submit('drain'):setConfirmation({action:'pause',operationId:operation?.operationId??null})}
    onClose={()=>setConfirmation(null)}
    onConfirm={()=>{if(confirmation&&confirmation.operationId===(operation?.operationId??null))void submit(confirmation.action);}}/>;
}

function UpdateConfirmation({action,confirm,close}:{
  action:'cancel'|'pause';confirm:()=>void;close:()=>void;
}){
  return <div role="group" aria-label="Подтверждение операции" className="space-y-2 rounded-md border border-border p-3 text-xs">
    <p className="font-medium">{action==='pause'?'Остановить все активные и тёплые сессии на всех хостах?':'Отменить ожидание и разблокировать очередь?'}</p>
    {action==='pause'?<p>История сохранится. Текущий ход прервётся. Уже выполненные действия останутся в силе.
      После обновления BB возобновит очередь. Для неизменённых задач без новых сообщений Pooler попытается начать новый ход с просьбой продолжить.
      Точное продолжение не гарантировано. Тёплые сессии запустятся по мере необходимости.</p>:null}
    {action==='cancel'?<p>Обновление не запустится. Текущие сессии продолжат работу, а сообщения из очереди снова начнут поступать.</p>:null}
    <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" variant={action==='pause'?'destructive':'default'} className="h-auto max-w-full whitespace-normal py-2" onClick={confirm}>
        {action==='pause'?'Подтвердить остановку и обновить':'Подтвердить отмену'}
      </Button>
      <Button type="button" size="sm" variant="outline" onClick={close}>Назад</Button>
    </div>
  </div>;
}

export function PoolUpdateView({operation,busy,error,statusUnavailable=false,onStart,onCancel,confirmation,onClose,onConfirm}:{
  operation:z.infer<typeof updateStatusSchema>;busy:boolean;error:string|null;statusUnavailable?:boolean;onStart:(mode:'drain'|'pause')=>void;onCancel?:()=>void;
  confirmation?:'pause'|'cancel';onClose?:()=>void;onConfirm?:()=>void;
}) {
  const progress=operation?.progress;
  const waiting=operation?.state==='running'&&operation.mode==='drain'&&progress&&['sessions','models'].includes(progress.phase);
  return <section aria-label="Обновление Pooler" className="space-y-2 rounded-lg border border-border p-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="space-y-1">
        <h2 className="text-sm font-medium">Обновление Pooler</h2>
        <p className="text-xs text-muted-foreground">Версия Pooler {version}</p>
      </div>
      <Button size="sm" disabled={busy||!!confirmation} onClick={()=>onStart('drain')}>{busy&&!statusUnavailable?'Проверяю обновление…':'Обновить Pooler'}</Button>
    </div>
    <p className="text-xs text-muted-foreground">{operation?.mode==='pause'&&busy?
      'Обновление с остановкой сессий на всех хостах. История сохранится.':
      'Новые сообщения подождут в очереди. Обновление начнётся после завершения текущей работы и освобождения допусков Antigravity.'}</p>
    <Button size="sm" variant="outline" className="h-auto max-w-full whitespace-normal py-2" disabled={busy||!!confirmation} onClick={()=>onStart('pause')}>
      Остановить все сессии и обновить сейчас
    </Button>
    {progress&&(waiting||progress.uncertainAGY>0)?<div role="status" className="space-y-1 text-xs">
      <p>{progress.uncertainAGY?'Остановка AGY не подтверждена. Обновление заблокировано.':
        operation?.cancelRequested?'Отмена запрошена. Жду снятия блокировок…':
        progress.phase==='sessions'?'Жду завершения сессий':'Жду завершения запросов'} · {progress.seconds} с</p>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
        <span>Активные BB · {progress.activeBB}</span>
        <span>Тёплые AGY · {progress.warmAGY}</span>
        <span>Фоновые AGY · {progress.backgroundAGY}</span>
        <span>Неподтверждённые AGY · {progress.uncertainAGY}</span>
        <span>Запросы моделей · {progress.modelRequests}</span>
      </div>
      {progress.transportBusy?<p>Транспорт Pooler ещё занят.</p>:null}
    </div>:null}
    {confirmation&&onConfirm&&onClose?<UpdateConfirmation action={confirmation} confirm={onConfirm} close={onClose}/>:null}
    {!confirmation&&canCancel(operation)&&onCancel&&!statusUnavailable?
      <Button size="sm" variant="outline" onClick={onCancel}>Отменить ожидание</Button>:null}
    {operation&&!waiting?<p role="status" className="text-xs text-muted-foreground">
      {operation.mode==='pause'&&operation.state==='running'?'После проверки Pooler попытается возобновить прерванные задачи.':
        operation.alreadyCurrent ? 'Уже установлена последняя версия.' : labels[operation.state]}
    </p>:null}
    {error?<p role="alert" className="text-xs text-destructive-text">{error}</p>:null}
  </section>;
}

function PoolDisclosure({title, children}: {title: string; children: ReactNode}) {
  return (
    <details className="rounded-lg border border-border px-4">
      <summary className="cursor-pointer py-2.5 text-sm font-medium">
        {title}
      </summary>
      {children}
    </details>
  );
}

export function PoolSelectedAccounts({accounts}: {
  accounts: ReadonlyArray<{ provider: string; account: string }>;
}) {
  return (
    <PoolDisclosure title="Выбранные аккаунты">
      <section aria-label="Выбранные аккаунты" className="space-y-3 border-t border-border py-3">
        <p className="text-xs text-subtle-foreground">Pooler показывает последний выбор. У проектов и тредов могут быть свои аккаунты.</p>
        <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {accounts.map(({provider, account}) => (
            <div key={provider} className="min-w-0 rounded-md border border-border px-3 py-2">
              <dt className="text-xs text-subtle-foreground">{provider}</dt>
              <dd className="m-0 break-words text-sm font-medium">{account}</dd>
            </div>
          ))}
        </dl>
      </section>
    </PoolDisclosure>
  );
}

export function PoolTechnicalDetails({children}: {children: ReactNode}) {
  return (
    <PoolDisclosure title="Технические детали">
      <p className="break-words pb-3 text-xs text-muted-foreground">{children}</p>
    </PoolDisclosure>
  );
}
