import {useEffect, useRef, useState} from 'react';
import type {NativeEgressView} from './src/native-egress-wire.js';

const REFRESH_MS = 3000;
const time = (at: number) => `${new Date(at).toISOString().replace('T', ' ').slice(0, 16)} UTC`;

/** Where the official client on the machine of the account connects once the account has an exit. */
export function NativeLaunchAddress({accountId, saves, load}: {accountId: string; /** Grows with every saved exit: the address is read again at once. */ saves: number; load: (accountId: string) => Promise<NativeEgressView | null>}) {
  const [view, setView] = useState<NativeEgressView | null>(null);
  // The page passes a new callback on every status refresh; it must not restart the reading.
  const current = useRef(load);
  current.current = load;
  useEffect(() => {
    let live = true, reading = false;
    const read = () => {
      if (reading) return;
      reading = true;
      // A failed refresh keeps the last known state; the next one follows soon.
      current.current(accountId).then(next => { if (live) setView(next); }, () => {}).finally(() => { reading = false; });
    };
    read();
    // The address opens a moment after the exit is saved, and connections come later.
    const timer = setInterval(read, REFRESH_MS);
    return () => { live = false; clearInterval(timer); };
  }, [accountId, saves]);
  if (!view?.ref || view.port === null) return null;
  return <p className="pool-settings-help">
    Адрес для запуска: 127.0.0.1:{view.port}. {!view.listening ? 'Адрес пока не открыт.'
      : view.lastConnectedAt === null ? 'Соединений после запуска пула ещё не было.' : `Последнее соединение: ${time(view.lastConnectedAt)}.`}
  </p>;
}
