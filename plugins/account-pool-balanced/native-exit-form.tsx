import {useEffect, useRef, useState} from 'react';
import {Button} from './ui/components/ui/button';
import {selectableProfiles, type EgressSnapshot} from './account-egress-form';
import {exitNames} from './account-labels';
import type {NativeEgressRef, NativeEgressView, NativeSetEgressResult} from './src/native-egress-wire.js';

export interface NativeExitAccess {
  profiles: () => Promise<EgressSnapshot>;
  load: (accountId: string) => Promise<NativeEgressView | null>;
  save: (input: {accountId: string; ref: NativeEgressRef | null}) => Promise<NativeSetEgressResult>;
}
const REFUSAL: Record<Extract<NativeSetEgressResult, {state: 'refused'}>['code'], string> = {
  'account-not-found': 'Аккаунт не найден. Обновите страницу.',
  'unsupported-host': 'Выбор узла работает для аккаунтов, которые запускаются на сервере пула.',
  'account-busy': 'У аккаунта есть сеансы. Сменить узел можно, когда они завершатся.',
  'profile-unavailable': 'Этот узел недоступен на сервере пула. Выберите другой.',
  'port-limit': 'На сервере пула закончились адреса для аккаунтов Google.',
};
const REFRESH_MS = 3000;
const time = (at: number) => `${new Date(at).toISOString().replace('T', ' ').slice(0, 16)} UTC`;

/** The exit of an official Google account, chosen like the exit of a Claude or Codex account. */
export function NativeExitForm({accountId, busy, access}: {accountId: string; busy: boolean; access: NativeExitAccess}) {
  const [profiles, setProfiles] = useState<EgressSnapshot | null>(null);
  const [view, setView] = useState<NativeEgressView | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  // The page passes new callbacks on every status refresh; they must not reload the form.
  const current = useRef(access);
  current.current = access;
  useEffect(() => {
    let live = true;
    setView(null); setError('');
    Promise.all([current.current.profiles(), current.current.load(accountId)])
      .then(([nextProfiles, nextView]) => { if (live) { setProfiles(nextProfiles); setView(nextView); } })
      .catch(() => { if (live) setError('Не удалось получить выходные узлы.'); });
    return () => { live = false; };
  }, [accountId]);
  // The address opens a moment after the exit is saved, and connections come later.
  const changes = useRef(0);
  const assigned = !!view?.ref;
  useEffect(() => {
    if (!assigned) return;
    let live = true, reading = false;
    const timer = setInterval(() => {
      if (reading) return;
      reading = true;
      const seen = changes.current;
      // A failed refresh keeps the last known state; the next one follows soon.
      current.current.load(accountId).then(next => { if (live && seen === changes.current) setView(next); }, () => {})
        .finally(() => { reading = false; });
    }, REFRESH_MS);
    return () => { live = false; clearInterval(timer); };
  }, [accountId, assigned]);
  const choices = selectableProfiles(profiles, view?.ref);
  const names = exitNames(profiles?.profiles ?? [], profiles?.displayNames);
  const newest = view?.ref ? choices.get(view.ref.id) : undefined;
  const save = async (ref: NativeEgressRef | null) => {
    setPending(true); setError('');
    changes.current++;
    try {
      const result = await current.current.save({accountId, ref});
      if (result.state === 'saved') setView(result.egress); else setError(REFUSAL[result.code]);
    } catch { setError('Не удалось сохранить выходной узел.'); }
    finally { changes.current++; setPending(false); }
  };
  return <section className="pool-settings-section" aria-label="Выходной узел">
    <h3 className="pool-settings-heading">Выходной узел</h3>
    <label className="pool-settings-field"><span>Выходной профиль</span>
      <select className="pool-settings-control pool-settings-wide" aria-label="Выходной профиль Google"
        disabled={!profiles || !view?.supported || pending || busy} value={view?.ref ? view.ref.id : ''}
        onChange={event => {
          const profile = choices.get(event.currentTarget.value);
          void save(profile ? {id: profile.id, version: profile.version} : null);
        }}>
        <option value="">Не выбран</option>
        {Array.from(choices.values(), profile => <option key={profile.id} value={profile.id}>
          {names.get(`${profile.id}:${profile.version}`)}
        </option>)}
      </select>
    </label>
    {view?.supported && view.ref && newest && newest.version > view.ref.version && <Button size="sm" variant="outline" disabled={pending || busy}
      onClick={() => void save({id: newest.id, version: newest.version})}>Применить актуальную конфигурацию</Button>}
    {view && !view.supported && <p className="pool-settings-help">{REFUSAL['unsupported-host']}</p>}
    {view?.supported && <p className="pool-settings-help">{busy ? REFUSAL['account-busy']
      : view.ref ? 'Вход Google и запросы модели идут только через этот узел. При отказе узла запрос завершается, прямого обхода нет.'
      : 'Пул не управляет выходом этого аккаунта: действует настройка его запуска на сервере.'}</p>}
    {view?.ref && view.port !== null && <p className="pool-settings-help">
      Адрес для запуска: 127.0.0.1:{view.port}. {!view.listening ? 'Адрес пока не открыт.'
        : view.lastConnectedAt === null ? 'Соединений после запуска пула ещё не было.' : `Последнее соединение: ${time(view.lastConnectedAt)}.`}
    </p>}
    {error && <p role="alert" className="pool-settings-error">{error}</p>}
  </section>;
}
