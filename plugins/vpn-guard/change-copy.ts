import type {Language} from './copy.js';
import type {Author,ProtectionChange} from './protection-changes.js';

/** Before → after. */
const labels:Record<Language,Record<ProtectionChange['kind'],string>>={
 ru:{manual_block_released:'Ручной блок: включён → снят',mode_observe:'Защита по VPN: включена → только наблюдение',host_unprotected:'Машина: под защитой → вне защиты',host_direct:'Машина: нужен VPN → прямой выход',native_suspension_off:'Остановка встроенных Codex и Claude без VPN: включена → выключена',native_restored:'Встроенный плагин: остановлен Guard → включён',ambiguous_acknowledged:'Плагин на ручной проверке: удержан → отпущен',automation_disconnected:'Защита расписаний: подключена → отключена',automation_controller:'Контроллер расписаний: прежний → другой',automation_released:'Расписания: удержаны Guard → блок Guard снят',automation_resumed:'Расписания: на паузе → возобновлены',state_reset:'Сохранённое состояние защиты: не прочитано → начальное'},
 en:{manual_block_released:'Manual block: on → released',mode_observe:'VPN protection: enforced → observe only',host_unprotected:'Machine: protected → not protected',host_direct:'Machine: VPN required → direct egress',native_suspension_off:'Suspension of native Codex and Claude without VPN: on → off',native_restored:'Native plugin: paused by Guard → enabled',ambiguous_acknowledged:'Plugin awaiting review: held → released',automation_disconnected:'Schedule protection: connected → disconnected',automation_controller:'Schedule controller: previous → another',automation_released:'Schedules: held by Guard → Guard hold released',automation_resumed:'Schedules: paused → resumed',state_reset:'Saved protection state: unreadable → initial'},
};
export function authorText(by:Author,language:Language):string {
 const ru=language==='ru';
 switch(by.kind) {
  case 'plugin':return `${ru?'плагин':'plugin'} ${by.pluginId}`;
  case 'thread':return ru?`тред ${by.threadId} (со слов клиента)`:`thread ${by.threadId} (as reported by the client)`;
  case 'cli':return ru?'команда bb (со слов клиента)':'bb command (as reported by the client)';
  case 'client':return ru?'страница Guard или другой клиент BB':'Guard page or another BB client';
  case 'guard':return ru?'сам Guard':'Guard itself';
 }
}
export function changeText(change:Omit<ProtectionChange,'at'>,language:Language,hostName?:string):string {
 const all=change.kind==='manual_block_released'&&!change.hostId?(language==='ru'?'все выбранные машины':'all selected machines'):null;
 return [labels[language][change.kind],hostName??change.hostId??all,change.pluginId].filter(Boolean).join(' · ');
}
