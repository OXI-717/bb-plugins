import {StaleNote, useKeptData} from './kept-data';
import type {NativeEgressView} from './src/native-egress-wire.js';

const REFRESH_MS = 3000;
const time = (at: number) => `${new Date(at).toISOString().replace('T', ' ').slice(0, 16)} UTC`;

/** Where the official client on the machine of the account connects once the account has an exit. */
export function NativeLaunchAddress({accountId, saves, load}: {accountId: string; /** Grows with every saved exit: the address is read again at once. */ saves: number; load: (accountId: string) => Promise<NativeEgressView | null>}) {
  // The address opens a moment after the exit is saved, and connections come later.
  const {data: view, staleSince} = useKeptData(() => load(accountId), {key: accountId, every: REFRESH_MS, again: saves});
  if (!view?.ref || view.port === null) return null;
  return <><p className="pool-settings-help">
    Адрес для запуска: 127.0.0.1:{view.port}. {!view.listening ? 'Адрес пока не открыт.'
      : view.lastConnectedAt === null ? 'Соединений после запуска пула ещё не было.' : `Последнее соединение: ${time(view.lastConnectedAt)}.`}
  </p><StaleNote since={staleSince} /></>;
}
