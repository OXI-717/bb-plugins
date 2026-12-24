import type {NativeProbeInput,NativeProbeResult} from './src/native-probe-wire';
import {useEffect, useState, type ReactNode} from 'react';
import {Icon} from './ui/components/ui/icon';
import {Button} from './ui/components/ui/button';
import {ResourceOverflowMenu} from './ui/components/ui/resource/row';
import {AccountListRow, AccountRowStatus, QuotaEmpty, SettingsBadge} from './account-list-row';
import {AccountProjectsForm} from './account-projects-form';
import type {NativeAccounts, NativeAccountUpdate} from './src/native-accounts.js';
import {NATIVE_MAX_CONCURRENT_SESSIONS} from './src/contracts.js';
import {NativeCallersForm, type NativeCallersAccess} from './native-callers-form';
import {NativeExitForm, type NativeExitAccess} from './native-exit-form';
import {NativePriorityReserveForm, type NativePriorityReserveAccess} from './native-priority-reserve-form';
type Account=NativeAccounts['accounts'][number];
type Projects=Array<{id:string;name:string}>;
type Patch=Omit<NativeAccountUpdate,'accountId'|'expectedRevision'>;
export function nativePriority(account: Account) {
  return account.priority ?? (account.executors.some(executor => executor.preferred) ? 0 : 10);
}

export function NativeAccountRow({
  account,
  open,
  expanded,
  canEditPriority = false,
  managed = true,
  quota,
}: {
  account: Account;
  open: () => void;
  expanded?: boolean;
  canEditPriority?: boolean;
  managed?: boolean;
  quota?: ReactNode;
}) {
  const name = account.label ?? 'Аккаунт Google';
  const enabled = managed && account.executors.some((executor) => executor.enabled);
  const status = !managed
    ? {label: 'Управляемый режим выключен', dot: 'bg-muted-foreground'}
    : account.uncertain > 0
      ? {label: `Остановка не подтверждена: ${account.uncertain}`, dot: 'bg-warning'}
      : enabled
        ? {label: 'Включён', dot: 'bg-success'}
        : {label: 'Выключен', dot: 'bg-muted-foreground'};
  const projects = account.projects;
  const maxSessions = account.maxConcurrentSessions ?? 1;
  const activeSessions = account.leases?.filter(lease => lease.phase === "active" && lease.kind !== "catalog").length
    ?? account.active;

  return (
    <AccountListRow
      name={name}
      enabled={enabled}
      leading={canEditPriority ? (
        <Button type="button" variant="ghost" size="icon" className="mt-1.5 size-8 shrink-0 text-muted-foreground"
          aria-label={`Настроить приоритет: ${name}`} aria-expanded={expanded} onClick={open}>
          <Icon name="ListView" aria-hidden="true" />
        </Button>
      ) : undefined}
      badges={
        <>
          {projects?.rules.length ? (
            <SettingsBadge>
              {projects.onlySelected ? 'Только проекты' : 'Роли проектов'} · {projects.rules.length}
            </SettingsBadge>
          ) : null}
          {account.role === 'reserve' ? <SettingsBadge>Резерв</SettingsBadge> : null}
          <SettingsBadge>Приоритет {nativePriority(account)}</SettingsBadge>
          {account.reservedSlots ? <SettingsBadge>Приоритетным тредам: {account.reservedSlots}</SettingsBadge> : null}
        </>
      }
      status={
        <>
          <AccountRowStatus {...status} />
          {account.active > 0 && <span>Активные допуски: {account.active}</span>}
          {account.queued > 0 ? <span>В очереди: {account.queued}</span> : null}
        </>
      }
      metrics={
        <div className="text-left text-xs tabular-nums" title="Сеансы в работе / предел">
          <div className="font-semibold text-foreground">Сеансы <span>{activeSessions} / {maxSessions}</span></div>
          {quota ?? <QuotaEmpty state={managed ? "stale" : "no-data"} />}
        </div>
      }
      actions={
        <ResourceOverflowMenu
          label={`Действия: ${name}`}
          items={[{label: 'Настроить', onSelect: open}]}
        />
      }
      onOpen={open}
      expanded={expanded}
      controls={expanded ? `pool-native-${account.accountId}` : undefined}
    />
  );
}
export function NativeAccountSettings({account,revision,save,loadProjects,probe,callers,reserve,exit}:{exit?:NativeExitAccess;probe?:(input:NativeProbeInput)=>Promise<NativeProbeResult>;callers?:NativeCallersAccess;reserve?:NativePriorityReserveAccess;account:Account;revision:string;save:(input:NativeAccountUpdate)=>Promise<void>;loadProjects:()=>Promise<Projects>}) {
  const priority = nativePriority(account);
  const capacity=account.maxConcurrentSessions??1;
  const busy=account.active+account.queued+account.uncertain>0;
  const [draft,setDraft]=useState(String(priority));
  const [label,setLabel]=useState(account.label??'');
  useEffect(()=>setLabel(account.label??''),[account.label]);
  const [pending,setPending]=useState(false);
  const [error,setError]=useState('');
  const [probeMessage,setProbeMessage]=useState('');
  const [probeProjects,setProbeProjects]=useState<Projects>([]);
  const [probeProject,setProbeProject]=useState('');
  const [probeModel,setProbeModel]=useState('');
  useEffect(()=>{let live=true;void loadProjects().then(value=>{if(live)setProbeProjects(value);}).catch(()=>{});return()=>{live=false;};},[]);
  const probeText:Record<NativeProbeResult['status'],string>={
    'not-started':'Проверка не запускалась. Проверьте доступность исполнителя и настройки проекта.',
    'runtime-unavailable':'Установленная версия исполнителя не поддерживает адресную проверку.',
    'catalog-received':'Каталог получен. Ответ модели ещё не проверен.',
    'model-responded':'Модель ответила. Аккаунт и исполнитель сверены; диагностический процесс остановлен.',
    'verification-required':'Google требует подтверждения. Пройдите проверку в браузере вместе с владельцем. Повторного запроса не было.',
    'model-unavailable':'Модель отсутствует в свежем каталоге этого аккаунта. Запрос модели не выполнялся.',
    'provider-error':'Официальный клиент не подтвердил ответ модели. Причина не установлена.',
    'stop-unconfirmed':'Остановка проверки не подтверждена. Повторный запуск заблокирован занятой сессией.',
  };
  useEffect(()=>setDraft(String(priority)),[priority]);
  const change=async(patch:Patch)=>{
    setPending(true);setError('');
    try{await save({accountId:account.accountId,expectedRevision:revision,...patch});}
    catch(reason){
      const text=reason instanceof Error?reason.message:'';
      setError(text.includes('native-reserve-exceeds-capacity')?'Предел должен быть больше числа сеансов, которые держим для приоритетных тредов. Сначала уменьшите это число.':text.includes('native-executor-busy')?'Изменить проекты, места запуска или снизить предел можно, когда аккаунт освободится.':text.includes('native-selection-changed')?'Настройки изменились в другой сессии. Обновите данные и повторите.':'Не удалось сохранить настройки. Обновите данные и повторите.');
      throw reason;
    }finally{setPending(false);}
  };
  const apply=(patch:Patch)=>{void change(patch).catch(()=>{});};
  return <div className="space-y-4">
    <section className="pool-settings-section" aria-label="Выбор аккаунта">
      <h3 className="pool-settings-heading">Аккаунт Google</h3>
      <p className="pool-settings-help">{account.label??'Имя ещё не задано'}</p>
      <p className="pool-settings-help">Имя служит подписью в пуле. Подтверждённый email и подписку проверяет официальный клиент Google.</p>
      <fieldset disabled={pending} className="pool-settings-fields">
        <label className="pool-settings-field pool-settings-inline">Имя аккаунта<input className="pool-settings-control" aria-label="Имя аккаунта" maxLength={120} value={label} onChange={e=>setLabel(e.target.value)} onBlur={()=>{if(label.trim()&&label.trim()!==account.label)apply({label:label.trim()});}}/></label>
        <label className="pool-settings-field pool-settings-inline">Роль по умолчанию<select className="pool-settings-control" aria-label="Роль по умолчанию" value={account.role??'primary'} onChange={e=>apply({role:e.target.value as 'primary'|'reserve'})}><option value="primary">Основной</option><option value="reserve">Резервный</option></select></label>
        <label className="pool-settings-field pool-settings-inline">Приоритет<input className="pool-settings-control" type="number" min="-10000" max="10000" step="1" aria-label="Приоритет аккаунта" value={draft} onChange={e=>setDraft(e.target.value)} onKeyDown={e=>{if(e.key==='Enter')e.currentTarget.blur();}} onBlur={()=>{
          const next=Number(draft);if(draft.trim()===''||!Number.isInteger(next)||Math.abs(next)>10000){setError('Приоритет должен быть целым числом от −10000 до 10000.');return;}
          if(next!==priority)apply({priority:next});
        }}/></label>
      </fieldset>
      <p className="pool-settings-help">Меньшее число выбирается раньше среди аккаунтов с одинаковой ролью и привязкой к проекту. Изменения действуют на новые сессии; текущие продолжаются на прежнем аккаунте.</p>
      <label className="pool-settings-field pool-settings-inline">Одновременных сеансов
        <select className="pool-settings-control" disabled={pending||(busy&&capacity===NATIVE_MAX_CONCURRENT_SESSIONS)} value={capacity} onChange={event=>apply({maxConcurrentSessions:Number(event.target.value)})}>
          {Array.from({length:NATIVE_MAX_CONCURRENT_SESSIONS},(_,index)=>index+1).map(value=><option key={value} value={value} disabled={busy&&value<capacity}>{value}</option>)}
        </select>
      </label>
      <p className="pool-settings-help">Общий предел для этого аккаунта на всех машинах, включая автопилот. Повышение действует сразу, в том числе для очереди. Снизить предел можно, когда аккаунт освободится.</p>
      {reserve&&<NativePriorityReserveForm accountId={account.accountId} capacity={capacity} reserved={account.reservedSlots??0} access={reserve}/>}
    </section>
    {exit&&<NativeExitForm accountId={account.accountId} busy={busy} access={exit}/>}
    <section className="pool-settings-section" aria-label="Доступ Google и модель">
      <h3 className="pool-settings-heading">Доступ Google и модель</h3>
      <p className="pool-settings-help">{account.executors.some(e=>e.enabled)?'Запуск разрешён настройками пула. Ответ Google пока не проверен этой страницей.':'Обычные сессии выключены. Адресная проверка запускается отдельно кнопкой ниже.'}</p>
      <p className="pool-settings-help">Модель выбирается в форме новой сессии BB для Antigravity. Сохранённый каталог не подтверждает доступ этой подписки к модели; он проверяется при запросе.</p>
      <p className="pool-settings-help">При Verification Required завершите проверку Google в браузере с владельцем. Успешный вход и оплата сами по себе не подтверждают доступ к модели.</p>
    </section>
    {account.mixedProjects&&<p role="status">У мест запуска разные проекты. Сохранение проектов применит одну настройку ко всему аккаунту.</p>}
    <fieldset disabled={pending}><AccountProjectsForm account={{role:account.role??'primary',projects:account.projects}} showQuotaHelp={false} loadProjects={loadProjects} save={projects=>change({projects})}/></fieldset>
    <section className="pool-settings-section" aria-label="Места запуска">
      <h3 className="pool-settings-heading">Места запуска и автопилот</h3>
      <p className="pool-settings-help">Вход Google хранится отдельно на каждой машине. Выключенное место запуска не участвует в новых сессиях.</p>
      <div className="pool-settings-fields"><label className="pool-settings-field">Проект для проверки<select className="pool-settings-control" aria-label="Проект для проверки" value={probeProject} onChange={event=>setProbeProject(event.target.value)}><option value="">Выберите проект</option>{probeProjects.map(project=><option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
      <label className="pool-settings-field">Модель для проверки<input className="pool-settings-control" aria-label="Модель для проверки" maxLength={160} placeholder="Только каталог" value={probeModel} onChange={event=>setProbeModel(event.target.value)}/></label></div>
      <p className="pool-settings-help">Проверка выполняет один запрос указанной модели без инструментов. Пустое поле получает только каталог. Включать аккаунт и менять основной для этого не требуется.</p>
      <fieldset disabled={pending} className="pool-settings-fields">{account.executors.map(e=><div key={e.id} className="space-y-2 py-2">
        <p className="pool-settings-help break-all">Исполнитель: {e.id}</p><p className="pool-settings-help break-all">Машина: {e.hostId??'не указана'} · {e.enabled?'разрешён настройками':'выключен'}</p>
        <Button size="sm" variant="outline" disabled={pending||!probe||!probeProject||!e.hostId} onClick={()=>{setPending(true);setProbeMessage('');void probe!({accountId:account.accountId,executorId:e.id,hostId:e.hostId!,projectId:probeProject,...(probeModel.trim()?{model:probeModel.trim()}:{} )}).then(result=>setProbeMessage(`${new Date(result.observedAt).toISOString().replace('T',' ').slice(0,19)+' UTC'} · ${result.model??'Каталог'} · ${probeText[result.status]}${result.catalog.length?` Моделей в каталоге: ${result.catalog.length}.`:''}`)).catch(()=>setProbeMessage('Проверка не запускалась или результат не подтверждён. Проверьте разрешения проекта и занятость аккаунта.')).finally(()=>setPending(false));}}>Проверить аккаунт</Button>
        <label className="pool-settings-toggle"><input type="checkbox" aria-label={`Включить ${e.id}`} checked={e.enabled} onChange={event=>apply({executor:{id:e.id,enabled:event.target.checked}})}/>Включён</label>
        <label className="pool-settings-toggle"><input type="checkbox" aria-label={`Разрешить автопилоту ${e.id}`} checked={e.autopilotAllowed} onChange={event=>apply({executor:{id:e.id,autopilotAllowed:event.target.checked}})}/>Разрешить автопилоту</label>
        {callers&&<NativeCallersForm accountId={account.accountId} executorId={e.id} access={callers}/>}
      </div>)}</fieldset>
    </section>
    {probeMessage&&<p role="status" className="pool-settings-help">{probeMessage}</p>}
    {pending&&<p role="status">Сохраняем…</p>}
    {error&&<p role="alert" className="pool-settings-error">{error}</p>}
  </div>;
}
